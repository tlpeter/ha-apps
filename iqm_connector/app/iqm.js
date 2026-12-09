// Client voor de IQ Messenger REST API v3.
// Bearer-token via /api/v2/token (zelfde endpoint als de IQM API Tool), vernieuwd vóór het verloopt:
// eerst met refresh_token, anders opnieuw inloggen. deviceCode gaat mee als configurationItemCode.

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
  const p = String(conn.eventPath || '').trim() || '/api/v3/event';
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
export function buildEvent(ev) {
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
  body.configurationItemCode = ev.deviceCode || '';
  return compact(body);
}

export class IqmClient {
  constructor(conn) {
    this.conn = conn;
    this.token = null;
    this.tokenExpires = 0;
    this.refreshToken = null;
    this.refreshExpires = 0;
  }

  async fetchToken(useRefresh = false) {
    const clientId = this.conn.clientId || 'web-rest-api';
    const params = useRefresh && this.refreshToken
      ? { grant_type: 'refresh_token', client_id: clientId, refresh_token: this.refreshToken }
      : {
        grant_type: 'password',
        client_id: clientId,
        username: this.conn.username || '',
        password: this.conn.password || '',
        scope: 'openid',
      };
    const body = new URLSearchParams(params).toString();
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
    const now = Date.now();
    this.token = parsed.access_token;
    this.tokenExpires = now + Math.max((Number(parsed.expires_in) || 300) - 30, 10) * 1000;
    this.refreshToken = parsed.refresh_token || null;
    // refresh_expires_in 0 betekent bij Keycloak: geldig zolang de sessie loopt
    const refreshIn = Number(parsed.refresh_expires_in) || 0;
    this.refreshExpires = this.refreshToken && refreshIn ? now + Math.max(refreshIn - 30, 0) * 1000 : 0;
    return { expiresIn: parsed.expires_in, refreshExpiresIn: parsed.refresh_expires_in, refreshed: !!(useRefresh && params.refresh_token) };
  }

  async authHeader(forceNew = false) {
    const now = Date.now();
    if (forceNew || !this.token) {
      await this.fetchToken();
    } else if (now >= this.tokenExpires) {
      const canRefresh = this.refreshToken && (this.refreshExpires === 0 || now < this.refreshExpires);
      if (canRefresh) {
        try { await this.fetchToken(true); } catch { await this.fetchToken(); }
      } else {
        await this.fetchToken();
      }
    }
    return `Bearer ${this.token}`;
  }

  async test() {
    const t = await this.fetchToken();
    const refresh = this.refreshToken ? `, refresh-token ${t.refreshExpiresIn ? `${t.refreshExpiresIn} s` : 'zolang de sessie loopt'}` : ', geen refresh-token';
    return { ok: true, message: `Token ontvangen (geldig ${t.expiresIn ?? '?'} s${refresh}).` };
  }

  async api(method, path, bodyObject) {
    const url = `${baseUrl(this.conn)}${path}`;
    for (const attempt of [1, 2]) {
      const body = bodyObject ? JSON.stringify(bodyObject) : '';
      const headers = { Authorization: await this.authHeader(attempt === 2), Accept: 'application/json, text/plain, */*' };
      if (body) headers['Content-Type'] = 'application/json';
      const res = await request(url, this.conn, { method, headers, body });
      if (res.status === 401 && attempt === 1) continue;
      return res;
    }
  }

  async sendEvent(ev) {
    const payload = buildEvent(ev);
    const res = await this.api('POST', eventPath(this.conn), payload);
    return { ...res, payload };
  }

  // Keuzelijsten (configuration item codes, event codes, …) uit IQM.
  async loadOptions() {
    const base = '/api/v3/configuration-items';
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
