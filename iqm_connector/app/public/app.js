// Frontend van de IQM Connector. Alle paden zijn relatief i.v.m. HA ingress.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const EVENT_FIELDS = [
  ['eventCode', 'Eventcode *'],
  ['deviceCode', 'Devicecode'],
  ['source', 'Source'],
  ['category', 'Category'],
  ['type', 'Type'],
  ['phase', 'Phase'],
  ['priority', 'Priority'],
  ['locationName', 'Locatie'],
  ['id', 'Event-ID (optioneel)'],
  ['message', 'Bericht'],
];

let state = { rules: [], connection: {} };

async function api(path, options = {}) {
  const res = await fetch(path.replace(/^\//, ''), {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
  });
  const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
  if (!res.ok && data.ok === undefined) data.ok = false;
  return data;
}

function msg(el, text, ok = true) {
  el.textContent = text;
  el.className = `msg ${ok ? 'ok' : 'err'}`;
}

function showResult(pre, r) {
  pre.classList.remove('hidden');
  pre.className = `result ${r.ok ? 'ok' : 'err'}`;
  pre.textContent = r.ok
    ? `✔ Verstuurd (HTTP ${r.status})\n\nBody:\n${JSON.stringify(r.payload, null, 2)}\n\nAntwoord:\n${r.response || '(leeg)'}`
    : `✖ ${r.message || `HTTP ${r.status}`}\n${r.response ? `\nAntwoord:\n${r.response}` : ''}${r.payload ? `\n\nBody:\n${JSON.stringify(r.payload, null, 2)}` : ''}`;
}

function renderEventFields(container) {
  container.innerHTML = EVENT_FIELDS.map(([k, label]) => {
    const list = $(`#dl-${k}`) ? `list="dl-${k}"` : '';
    const wide = k === 'message' ? ' class="wide"' : '';
    const input = k === 'message'
      ? `<textarea data-k="event.${k}" rows="2" placeholder="Bijv. {{ friendly_name }} is {{ to_state }}"></textarea>`
      : `<input data-k="event.${k}" ${list}>`;
    return `<label${wide}>${label}${input}</label>`;
  }).join('');
}

// --- tabs ---
$$('nav button').forEach((b) => b.addEventListener('click', () => {
  $$('nav button').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${b.dataset.tab}`));
  if (b.dataset.tab === 'log') loadLog();
}));

// --- regels ---
const get = (obj, k) => k.split('.').reduce((o, p) => (o ? o[p] : undefined), obj);
function set(obj, k, v) {
  const parts = k.split('.');
  const last = parts.pop();
  const target = parts.reduce((o, p) => (o[p] ??= {}), obj);
  target[last] = v;
}

function ruleSummary(r) {
  const when = `${r.entityId || '—'}${r.fromState ? ` ${r.fromState}` : ''} → ${r.toState || 'elke'}`;
  return `${when} · ${r.event?.eventCode || 'geen eventcode'}`;
}

function bindRule(el, rule) {
  renderEventFields($('.event-fields', el));
  $$('[data-k]', el).forEach((input) => {
    const k = input.dataset.k;
    const v = get(rule, k);
    if (input.type === 'checkbox') input.checked = k === 'enabled' ? v !== false : !!v;
    else input.value = v ?? '';
    input.addEventListener('input', () => {
      set(rule, k, input.type === 'checkbox' ? input.checked : input.value);
      updateSummary();
    });
  });
  const updateSummary = () => {
    $('.rule-title', el).textContent = rule.name || rule.entityId || 'Nieuwe regel';
    $('.rule-sub', el).textContent = ruleSummary(rule);
    el.classList.toggle('disabled', rule.enabled === false);
  };
  updateSummary();
  $('.remove', el).addEventListener('click', () => {
    if (!confirm(`Regel "${rule.name || rule.entityId}" verwijderen?`)) return;
    state.rules = state.rules.filter((r) => r !== rule);
    renderRules();
    msg($('#rulesMsg'), 'Regel verwijderd — vergeet niet op te slaan.', true);
  });
  $('.test', el).addEventListener('click', async () => {
    const pre = $('.result', el);
    pre.classList.remove('hidden');
    pre.textContent = 'Versturen…';
    showResult(pre, await api('/api/rules/test', { method: 'POST', body: JSON.stringify({ rule }) }));
  });
}

function renderRules() {
  const box = $('#rules');
  box.innerHTML = '';
  if (!state.rules.length) {
    box.innerHTML = '<p class="card muted">Nog geen regels. Voeg er een toe, bijvoorbeeld: brievenbus gaat aan → event naar IQ Messenger.</p>';
    return;
  }
  for (const rule of state.rules) {
    const el = $('#ruleTpl').content.firstElementChild.cloneNode(true);
    bindRule(el, rule);
    box.appendChild(el);
  }
}

$('#addRule').addEventListener('click', () => {
  state.rules.push({ enabled: true, name: '', entityId: '', fromState: '', toState: 'on', cooldownSec: 0, event: {}, reset: {} });
  renderRules();
  const all = $$('#rules details');
  all[all.length - 1].open = true;
});

$('#saveRules').addEventListener('click', async () => {
  const r = await api('/api/rules', { method: 'POST', body: JSON.stringify({ rules: state.rules }) });
  if (r.ok) {
    state.rules = r.rules;
    renderRules();
    msg($('#rulesMsg'), r.warnings?.length ? `Opgeslagen, let op: ${r.warnings.join('; ')}` : 'Regels opgeslagen.', !r.warnings?.length);
  } else msg($('#rulesMsg'), r.message || 'Opslaan mislukt', false);
});

// --- testen ---
renderEventFields($('#sendForm .event-fields'));
$('#sendForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const ev = {};
  $$('#sendForm [data-k]').forEach((i) => { ev[i.dataset.k.replace('event.', '')] = i.value.trim(); });
  const pre = $('#sendResult');
  pre.classList.remove('hidden');
  pre.textContent = 'Versturen…';
  showResult(pre, await api('/api/send', { method: 'POST', body: JSON.stringify(ev) }));
});

// --- verbinding ---
function fillConnection(c) {
  const f = $('#connForm');
  for (const [k, v] of Object.entries(c)) {
    const input = f.elements[k];
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = !!v;
    else if (k !== 'password') input.value = v ?? '';
  }
  f.elements.password.placeholder = c.hasPassword ? '•••••• (ongewijzigd)' : '';
  $('#iqmBadge').textContent = c.host ? `IQM ${c.host} · ${c.apiVersion}` : 'IQM niet ingesteld';
  $('#iqmBadge').className = `badge ${c.host ? '' : 'warn'}`;
}

$('#connForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const data = Object.fromEntries(new FormData(f));
  data.allowPrivateCertificate = f.elements.allowPrivateCertificate.checked;
  const r = await api('/api/connection', { method: 'POST', body: JSON.stringify(data) });
  if (r.ok) { fillConnection(r.connection); f.elements.password.value = ''; msg($('#connMsg'), 'Opgeslagen.'); }
  else msg($('#connMsg'), r.message, false);
});

$('#testConn').addEventListener('click', async () => {
  msg($('#connMsg'), 'Testen…');
  const r = await api('/api/test-connection', { method: 'POST' });
  msg($('#connMsg'), r.message, r.ok);
});

async function loadOptions(refresh = false) {
  const r = await api(`/api/options${refresh ? '?refresh=1' : ''}`);
  for (const [k, list] of Object.entries(r.options || {})) {
    const dl = $(`#dl-${k}`);
    if (dl) dl.innerHTML = list.map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('');
  }
  return r;
}

$('#loadOptions').addEventListener('click', async () => {
  msg($('#connMsg'), 'Keuzelijsten laden…');
  const r = await loadOptions(true);
  if (r.ok) {
    const counts = Object.entries(r.options).map(([k, l]) => `${k}: ${l.length}`).join(', ');
    msg($('#connMsg'), `Geladen — ${counts}`);
  } else msg($('#connMsg'), r.message, false);
});

// --- logboek ---
async function loadLog() {
  const entries = await api('/api/log');
  $('#log').innerHTML = (Array.isArray(entries) ? entries : []).map((e) => `
    <details class="log ${e.ok === false ? 'err' : e.ok ? 'ok' : ''}">
      <summary><span class="muted">${new Date(e.time).toLocaleString('nl-NL')}</span> ${escapeHtml(e.message)}</summary>
      ${e.payload ? `<pre>${escapeHtml(JSON.stringify(e.payload, null, 2))}</pre>` : ''}
      ${e.response ? `<pre>${escapeHtml(e.response)}</pre>` : ''}
    </details>`).join('') || '<p class="muted">Leeg.</p>';
}
$('#refreshLog').addEventListener('click', loadLog);

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- start ---
async function init() {
  const s = await api('/api/state');
  state.rules = s.rules || [];
  state.connection = s.connection || {};
  $('#version').textContent = s.version ? `v${s.version}` : '';
  fillConnection(state.connection);
  $('#haBadge').textContent = s.ha?.connected ? 'HA verbonden' : 'HA niet verbonden';
  $('#haBadge').className = `badge ${s.ha?.connected ? 'ok' : 'warn'}`;
  if (!state.connection.host) $('nav button[data-tab="connection"]').click();

  api('/api/entities').then((list) => {
    if (Array.isArray(list)) {
      $('#entityList').innerHTML = list.map((e) => `<option value="${escapeHtml(e.entity_id)}">${escapeHtml(e.name)} (${escapeHtml(e.state)})</option>`).join('');
    }
  });
  if (state.connection.host && state.connection.apiVersion !== 'v1') loadOptions();
  renderRules();
}

init();
