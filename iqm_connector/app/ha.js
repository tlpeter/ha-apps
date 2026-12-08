// Koppeling met Home Assistant via de Supervisor.
// Buiten HA (testen) kun je HA_URL, HA_WS_URL en HA_TOKEN zelf zetten.

const TOKEN = process.env.HA_TOKEN || process.env.SUPERVISOR_TOKEN;
const BASE = process.env.HA_URL || 'http://supervisor/core';
const WS_URL = process.env.HA_WS_URL || 'ws://supervisor/core/websocket';

export const haStatus = { connected: false, lastError: null, since: null };

export async function getStates() {
  const res = await fetch(`${BASE}/api/states`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!res.ok) throw new Error(`HA REST API gaf status ${res.status}`);
  return res.json();
}

// Render een HA-template (Jinja), zodat berichten sensorwaarden kunnen bevatten.
export async function renderTemplate(template, variables = {}) {
  if (!template || !/{[{%]/.test(template)) return template || '';
  const res = await fetch(`${BASE}/api/template`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ template, variables }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Template-fout: ${text.slice(0, 200)}`);
  return text;
}

// Blijvende abonnement op state_changed, met automatisch herverbinden.
export function subscribeStateChanges(onChange, log = console.log) {
  let delay = 2000;
  let ws;

  const connect = () => {
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      haStatus.lastError = err.message;
      setTimeout(connect, delay);
      return;
    }

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: TOKEN }));
      } else if (msg.type === 'auth_ok') {
        ws.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'state_changed' }));
      } else if (msg.type === 'auth_invalid') {
        haStatus.lastError = 'HA WebSocket authenticatie mislukt';
        ws.close();
      } else if (msg.type === 'result' && msg.id === 1) {
        haStatus.connected = !!msg.success;
        haStatus.since = new Date().toISOString();
        haStatus.lastError = msg.success ? null : 'Abonneren op state_changed mislukt';
        delay = 2000;
        log('Verbonden met Home Assistant, luistert naar statuswijzigingen');
      } else if (msg.type === 'event' && msg.event?.event_type === 'state_changed') {
        Promise.resolve(onChange(msg.event.data)).catch((err) => log(`Fout in regelverwerking: ${err.message}`));
      }
    };

    ws.onerror = () => {
      haStatus.lastError = 'Kan geen verbinding maken met HA WebSocket';
    };

    ws.onclose = () => {
      haStatus.connected = false;
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 60000);
    };
  };

  connect();
}
