// Client voor de IQ Messenger REST API.
// Zelfde gedrag als de IQM API Tool (tlpeter/iqm-api-tool):
// v1 = Basic-auth, v2/v3 = bearer-token via /api/v2/token, v3 stuurt configurationItemCode.

import http from 'node:http';
import https from 'node:https';

const TIMEOUT_MS = 15000;

const ERROR_TEXT = {
  ECONNREFUSED: 'Het adres is bereikt, maar niets accepteert de verbinding op die poort.',
  EHOSTUNREACH: 'Het IP-adres is niet bereikbaar vanaf Home Assistant.',
  ENETUNREACH: 'Het netwerk is niet bereikbaar vanaf Home Assistant.',
  ETIMEDOUT: 'IQ Messenger antwoordde niet binnen 15 seconden.',
  ECONNRESET: 'IQ Messenger verbrak de verbinding onverwacht.',
  ENOTFOUND: 'De hostnaam is niet gevonden.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'HTTPS mislukt: zelfondertekend certificaat. Zet "Zelfondertekend certificaat toestaan" aan.',
  SELF_SIGNED_CERT_IN_CHAIN: 'HTTPS mislukt: zelfondertekend certificaat. Zet "Zelfondertekend certificaat toestaan" aan.',
  CERT_HAS_EXPIRED: 'HTTPS mislukt: het certificaat van IQ Messenger is verlopen.',
};

export function describeError(error) {
  const code = error.cause?.code || error.code;
  return (code && ERROR_TEXT[code]) || error.message;
}

export function baseUrl(conn) {
  const host = String(conn.host || '').trim();
  if (!host) throw new Error('Host is verplicht.');
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) throw new Error('Vul alleen een IP-adres of hostnaam in, zonder http:// of slashes.');
  const port = String(conn.port || '').trim();
  if (port && !/^\d{1,5}$/.test(port)) throw new Error('Poort moet een getal zijn.');
  const protocol = conn.protocol === 'http' ? 'http' : 'https';
  return `${protocol}://${host}${port ? `:${port}` : ''}`;
}

export function eventPath(conn) {
  const p = String(conn.eventPath || '').trim() || `/api/${conn.apiVersion || 'v3'}/event`;
  if (!p.startsWith('/') || p.includes('://')) throw new Error('Eventpad moet met / beginnen, bijvoorbeeld /api/v3/event.');
  return p;
}

function request(url, conn, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const isHttps = target.protocol === 'https:';
    const started = Date.now();
    const req = (isHttps ? https : http).request({
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      rejectUnauthorized: isHttps ? conn.allowPrivateCertificate !== true : undefined,
      timeout: TIMEOUT_MS,
      headers: body ? { ...headers, 'Content-Length': Buffer.byteLength(body) } : headers,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode || 0,
        body: text,
        durationMs: Date.now() - started,
      }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('Time-out na 15 seconden'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const nested = compact(v);
      if (Object.keys(nested).length) out[k] = nested;
    } else if (v !== '' && v !== undefined && v !== null) {
      out[k] = v;
    }
  }
  return out;
}

// Bouw de event-body. `ev` gebruikt de veldnamen van de API Tool.
export function buildEvent(apiVersion, ev) {
  const now = new Date().toISOString();
  const location = ev.locationName || '';
  const body = {
    id: ev.id || '',
    timestamp: now,
    eventCode: ev.eventCode || '',
    source: ev.source || '',
    category: ev.category || '',
    type: ev.type || '',
    phase: ev.phase || '',
    priority: ev.priority || '',
    message: ev.message || '',
    eventLocation: { name: location, geoName: location, timestamp: location ? now : '' },
  };
  if (apiVersion === 'v3') body.configurationItemCode = ev.deviceCode || '';
  else body.deviceCode = ev.deviceCode || '';
  return compact(body);
}

export class IqmClient {
  constructor(conn) {
    this.conn = conn;
    this.token = null;
    this.tokenExpires = 0;
  }

  get usesToken() {
    return this.conn.apiVersion === 'v2' || this.conn.apiVersion === 'v3';
  }

  async fetchToken() {
    const body = new URLSearchParams({
      grant_type: 'password',
      client_id: this.conn.clientId || 'web-rest-api',
      username: this.conn.username || '',
      password: this.conn.password || '',
      scope: 'openid',
    }).toString();
    const res = await request(`${baseUrl(this.conn)}/api/v2/token`, this.conn, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    });
    if (!res.ok) {
      const err = new Error(`Tokenaanvraag mislukt (HTTP ${res.status}). Controleer gebruikersnaam, wachtwoord en client-ID.`);
      err.status = res.status;
      err.responseBody = res.body;
      throw err;
    }
    let parsed;
    try { parsed = JSON.parse(res.body); } catch { throw new Error('Tokenantwoord is geen JSON.'); }
    if (!parsed.access_token) throw new Error('Geen access_token in het antwoord.');
    this.token = parsed.access_token;
    this.tokenExpires = Date.now() + Math.max((Number(parsed.expires_in) || 300) - 30, 10) * 1000;
    return { expiresIn: parsed.expires_in };
  }

  async authHeader(forceRefresh = false) {
    if (!this.usesToken) {
      return `Basic ${Buffer.from(`${this.conn.username || ''}:${this.conn.password || ''}`).toString('base64')}`;
    }
    if (forceRefresh || !this.token || Date.now() >= this.tokenExpires) await this.fetchToken();
    return `Bearer ${this.token}`;
  }

  async test() {
    if (this.usesToken) {
      const t = await this.fetchToken();
      return { ok: true, message: `Token ontvangen (geldig ${t.expiresIn ?? '?'} s).` };
    }
    const res = await request(baseUrl(this.conn), this.conn);
    return { ok: true, message: `Server antwoordt (HTTP ${res.status}). Bij v1 wordt de inlog pas bij het eerste event gecontroleerd.` };
  }

  async api(method, path, bodyObject) {
    const url = `${baseUrl(this.conn)}${path}`;
    for (const attempt of [1, 2]) {
      const body = bodyObject ? JSON.stringify(bodyObject) : '';
      const headers = { Authorization: await this.authHeader(attempt === 2), Accept: 'application/json, text/plain, */*' };
      if (body) headers['Content-Type'] = 'application/json';
      const res = await request(url, this.conn, { method, headers, body });
      if (res.status === 401 && this.usesToken && attempt === 1) continue;
      return res;
    }
  }

  async sendEvent(ev) {
    const payload = buildEvent(this.conn.apiVersion, ev);
    const res = await this.api('POST', eventPath(this.conn), payload);
    return { ...res, payload };
  }

  // Keuzelijsten (device codes, event codes, …) uit IQM, alleen v2/v3.
  async loadOptions() {
    if (!this.usesToken) throw new Error('Keuzelijsten laden kan alleen met API v2 of v3.');
    const base = this.conn.apiVersion === 'v2' ? '/api/v2/devices' : '/api/v3/configuration-items';
    const types = {
      deviceCode: 'REST_API_DEVICE_CODE',
      eventCode: 'REST_API_EVENT_CODE',
      source: 'REST_API_SOURCE',
      category: 'REST_API_CATEGORY',
      type: 'REST_API_TYPE',
      phase: 'REST_API_PHASE',
      priority: 'REST_API_PRIORITY',
    };
    const options = {};
    for (const [field, type] of Object.entries(types)) {
      const res = await this.api('GET', `${base}?type=${encodeURIComponent(type)}`);
      let list = [];
      try { list = res.ok ? JSON.parse(res.body) : []; } catch { list = []; }
      options[field] = (Array.isArray(list) ? list : [])
        .filter((i) => i.code)
        .map((i) => ({ value: i.code, label: i.name ? `${i.code} - ${i.name}` : i.code }));
    }
    return options;
  }
}
