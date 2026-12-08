// IQM Connector — Home Assistant app die HA-gebeurtenissen als events naar IQ Messenger stuurt.

import http from 'node:http';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { IqmClient, describeError } from './iqm.js';
import { getStates, renderTemplate, subscribeStateChanges, haStatus } from './ha.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || '/data/iqm.json';
const PORT = Number(process.env.PORT || 8098);
const VERSION = process.env.APP_VERSION || '0.1.0';

// ---------- opslag ----------

const defaults = {
  connection: {
    protocol: 'https', host: '', port: '', apiVersion: 'v3', eventPath: '',
    username: '', password: '', clientId: 'web-rest-api', allowPrivateCertificate: false,
  },
  rules: [],
};

let store = structuredClone(defaults);

async function load() {
  try {
    const parsed = JSON.parse(await readFile(DATA_FILE, 'utf8'));
    store = { connection: { ...defaults.connection, ...parsed.connection }, rules: parsed.rules || [] };
  } catch {
    store = structuredClone(defaults);
  }
}

async function save() {
  const tmp = `${DATA_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(store, null, 2));
  await rename(tmp, DATA_FILE);
}

let client = new IqmClient(store.connection);
const resetClient = () => { client = new IqmClient(store.connection); optionsCache = null; };

// ---------- logboek ----------

const logEntries = [];
function log(message, extra = {}) {
  const entry = { time: new Date().toISOString(), message, ...extra };
  logEntries.unshift(entry);
  if (logEntries.length > 200) logEntries.pop();
  console.log(`[${entry.time}] ${message}`);
}

// ---------- versturen ----------

async function send(ev, origin) {
  if (!store.connection.host) throw new Error('Nog geen IQ Messenger verbinding ingesteld.');
  try {
    const res = await client.sendEvent(ev);
    log(`${origin}: ${ev.eventCode} → HTTP ${res.status}`, {
      ok: res.ok, status: res.status, payload: res.payload, response: res.body.slice(0, 1000),
    });
    return res;
  } catch (err) {
    log(`${origin}: ${ev.eventCode} mislukt — ${describeError(err)}`, { ok: false, error: describeError(err) });
    throw err;
  }
}

// ---------- regels ----------

const lastFired = new Map();   // ruleId -> timestamp
const activeEventId = new Map(); // ruleId -> event-id van het lopende alarm

const SKIP_STATES = new Set(['unavailable', 'unknown']);

async function renderEvent(rule, data, overrides = {}) {
  const ns = data.new_state;
  const variables = {
    entity_id: data.entity_id,
    from_state: data.old_state?.state ?? null,
    to_state: ns?.state ?? null,
    friendly_name: ns?.attributes?.friendly_name || data.entity_id,
  };
  const ev = { ...rule.event, ...overrides };
  ev.message = await renderTemplate(ev.message || '', variables);
  ev.locationName = await renderTemplate(ev.locationName || '', variables);
  return ev;
}

async function handleStateChange(data) {
  const oldS = data.old_state?.state;
  const newS = data.new_state?.state;
  if (oldS === undefined || newS === undefined || oldS === newS) return;
  if (SKIP_STATES.has(oldS) || SKIP_STATES.has(newS)) return;

  for (const rule of store.rules) {
    if (!rule.enabled || rule.entityId !== data.entity_id) continue;
    const toMatch = !rule.toState || rule.toState === newS;
    const fromMatch = !rule.fromState || rule.fromState === oldS;

    if (toMatch && fromMatch) {
      const cooldown = Number(rule.cooldownSec || 0) * 1000;
      const now = Date.now();
      if (cooldown && now - (lastFired.get(rule.id) || 0) < cooldown) {
        log(`Regel "${rule.name}": overgeslagen (cooldown)`);
        continue;
      }
      lastFired.set(rule.id, now);
      const id = rule.event.id || `ha-${rule.id.slice(0, 8)}-${now}`;
      activeEventId.set(rule.id, id);
      const ev = await renderEvent(rule, data, { id });
      await send(ev, `Regel "${rule.name}"`).catch(() => {});
    } else if (rule.reset?.enabled && rule.toState && oldS === rule.toState && activeEventId.has(rule.id)) {
      const id = activeEventId.get(rule.id);
      activeEventId.delete(rule.id);
      const ev = await renderEvent(rule, data, {
        id,
        phase: rule.reset.phase || rule.event.phase,
        message: rule.reset.message || rule.event.message,
      });
      await send(ev, `Regel "${rule.name}" (reset)`).catch(() => {});
    }
  }
}

function cleanRule(r) {
  const s = (v) => String(v ?? '').trim();
  const ev = r.event || {};
  return {
    id: s(r.id) || randomUUID(),
    name: s(r.name) || s(r.entityId) || 'Regel',
    enabled: r.enabled !== false,
    entityId: s(r.entityId),
    fromState: s(r.fromState),
    toState: s(r.toState),
    cooldownSec: Math.max(0, Number(r.cooldownSec) || 0),
    event: {
      id: s(ev.id), eventCode: s(ev.eventCode), deviceCode: s(ev.deviceCode), source: s(ev.source),
      category: s(ev.category), type: s(ev.type), phase: s(ev.phase), priority: s(ev.priority),
      message: String(ev.message ?? ''), locationName: s(ev.locationName),
    },
    reset: { enabled: !!r.reset?.enabled, phase: s(r.reset?.phase), message: String(r.reset?.message ?? '') },
  };
}

// ---------- HTTP ----------

let optionsCache = null;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function body(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error('Request te groot');
  }
  return text ? JSON.parse(text) : {};
}

const publicConnection = () => ({ ...store.connection, password: '', hasPassword: !!store.connection.password });

const routes = {
  'GET /api/state': async () => ({
    version: VERSION,
    connection: publicConnection(),
    rules: store.rules,
    ha: haStatus,
  }),

  'POST /api/connection': async (req) => {
    const b = await body(req);
    const c = { ...store.connection };
    for (const k of ['protocol', 'host', 'port', 'apiVersion', 'eventPath', 'username', 'clientId']) {
      if (k in b) c[k] = String(b[k] ?? '').trim();
    }
    if (b.password) c.password = String(b.password);
    c.allowPrivateCertificate = !!b.allowPrivateCertificate;
    store.connection = c;
    await save();
    resetClient();
    log(`Verbinding opgeslagen: ${c.protocol}://${c.host}${c.port ? `:${c.port}` : ''} (${c.apiVersion})`);
    return { ok: true, connection: publicConnection() };
  },

  'POST /api/test-connection': async () => {
    try {
      const r = await client.test();
      log(`Verbindingstest: ${r.message}`, { ok: true });
      return r;
    } catch (err) {
      log(`Verbindingstest mislukt: ${describeError(err)}`, { ok: false });
      return { ok: false, message: describeError(err) };
    }
  },

  'GET /api/options': async (req, url) => {
    if (optionsCache && url.searchParams.get('refresh') !== '1') return { ok: true, options: optionsCache };
    try {
      optionsCache = await client.loadOptions();
      return { ok: true, options: optionsCache };
    } catch (err) {
      return { ok: false, message: describeError(err), options: {} };
    }
  },

  'GET /api/entities': async () => {
    const states = await getStates();
    return states
      .map((s) => ({ entity_id: s.entity_id, name: s.attributes?.friendly_name || s.entity_id, state: s.state }))
      .sort((a, b) => a.entity_id.localeCompare(b.entity_id));
  },

  'POST /api/rules': async (req) => {
    const b = await body(req);
    store.rules = (Array.isArray(b.rules) ? b.rules : []).map(cleanRule);
    const invalid = store.rules.filter((r) => !r.entityId || !r.event.eventCode);
    await save();
    log(`Regels opgeslagen (${store.rules.length})`);
    return { ok: true, rules: store.rules, warnings: invalid.map((r) => `"${r.name}" mist een entity of eventcode`) };
  },

  'POST /api/send': async (req) => {
    const b = await body(req);
    if (!b.eventCode) return { ok: false, message: 'Eventcode is verplicht.' };
    try {
      const ev = { ...b, message: await renderTemplate(b.message || '') };
      const r = await send(ev, 'Handmatig');
      return { ok: r.ok, status: r.status, payload: r.payload, response: r.body };
    } catch (err) {
      return { ok: false, message: describeError(err) };
    }
  },

  'POST /api/rules/test': async (req) => {
    const { rule } = await body(req);
    const r = cleanRule(rule || {});
    const states = await getStates().catch(() => []);
    const st = states.find((s) => s.entity_id === r.entityId);
    const data = { entity_id: r.entityId, old_state: st, new_state: st };
    try {
      const ev = await renderEvent(r, data, { id: r.event.id || `ha-test-${Date.now()}` });
      const res = await send(ev, `Test regel "${r.name}"`);
      return { ok: res.ok, status: res.status, payload: res.payload, response: res.body };
    } catch (err) {
      return { ok: false, message: describeError(err) };
    }
  },

  'GET /api/log': async () => logEntries,
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      json(res, 200, await handler(req, url));
    } catch (err) {
      json(res, 500, { ok: false, message: describeError(err) });
    }
    return;
  }

  const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
  try {
    const content = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404); res.end('Niet gevonden');
  }
});

await load();
resetClient();
server.listen(PORT, () => log(`IQM Connector ${VERSION} gestart op poort ${PORT}`));
if (process.env.NO_HA !== '1') subscribeStateChanges(handleStateChange, log);

export { handleStateChange };
