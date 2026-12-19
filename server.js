const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy; needed for real client IPs
// No cross-site CORS: the page and the API are served from the same origin.
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
// No default: the admin dashboard stays disabled until ADMIN_PASSWORD is set.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const MAX_TOKENS = 8000;            // room for thinking plus a short note
// Shared team access code for /api/generate. Flexologists enter it once per device.
// TEAM_ACESS_CODE (one C) is also accepted, since that spelling is already set on Render.
const TEAM_ACCESS_CODE = process.env.TEAM_ACCESS_CODE || process.env.TEAM_ACESS_CODE || '';
if (!TEAM_ACCESS_CODE) console.warn('WARNING: TEAM_ACCESS_CODE is not set. /api/generate is only protected by the same-site check.');
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR) || 60;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function hasTeamCode(req) {
  if (!TEAM_ACCESS_CODE) return true;
  const code = req.get('x-team-code') || '';
  return Boolean(code) && safeEqual(code, TEAM_ACCESS_CODE);
}

function checkAdmin(req) {
  return ADMIN_PASSWORD && req.query.pw === ADMIN_PASSWORD;
}

// Only accept note requests sent by this site's own page.
function sameSite(req) {
  const src = req.get('origin') || req.get('referer') || '';
  try { return new URL(src).host === req.get('host'); } catch (e) { return false; }
}

// Simple per-IP limit so a leaked URL can't run up the API bill.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now(), hour = 60 * 60 * 1000;
  const recent = (hits.get(ip) || []).filter(t => now - t < hour);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > RATE_LIMIT_PER_HOUR;
}

// Usage log. /tmp is wiped on every restart, so default to ./data and let
// USAGE_LOG_PATH point at a persistent disk (on Render: add a Disk mounted at
// /var/data and set USAGE_LOG_PATH=/var/data/sl_usage.json).
const LOG_FILE = process.env.USAGE_LOG_PATH || path.join(__dirname, 'data', 'sl_usage.json');
try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); } catch (e) {}
console.log('Usage log file:', LOG_FILE);

function loadLog() {
  try {
    if (fs.existsSync(LOG_FILE)) return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
  } catch(e) {}
  return { total: 0, byDate: {}, byFlex: {} };
}

function saveLog(log) {
  try {
    // Write then rename, so a crash mid-write can't corrupt the log.
    const tmp = LOG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(log, null, 2));
    fs.renameSync(tmp, LOG_FILE);
  } catch(e) {
    console.error('Could not save usage log:', e.message);
  }
}

function recordUsage(flexologist) {
  const log = loadLog();
  const today = new Date().toISOString().slice(0, 10);
  log.total = (log.total || 0) + 1;
  log.byDate[today] = (log.byDate[today] || 0) + 1;
  const key = String(flexologist || 'unknown').slice(0, 120).toLowerCase().trim();
  log.byFlex[key] = (log.byFlex[key] || 0) + 1;
  saveLog(log);
}

// Last note per IP address, so a flexologist can get it back after a reload or
// a lost page. Devices on the same Wi-Fi usually share one IP, so this is the
// last note made from that network. Kept next to the usage log, for 7 days.
const LAST_NOTES_FILE = path.join(path.dirname(LOG_FILE), 'sl_last_notes.json');
const LAST_NOTE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LAST_NOTE_MAX_ENTRIES = 1000;
let lastNotes = {};
try {
  if (fs.existsSync(LAST_NOTES_FILE)) lastNotes = JSON.parse(fs.readFileSync(LAST_NOTES_FILE, 'utf8')) || {};
} catch (e) { lastNotes = {}; }

function saveLastNotes() {
  try {
    const tmp = LAST_NOTES_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(lastNotes));
    fs.renameSync(tmp, LAST_NOTES_FILE);
  } catch (e) {
    console.error('Could not save last notes:', e.message);
  }
}

function rememberLastNote(ip, text, kind) {
  const now = Date.now();
  lastNotes[ip] = { text, kind: kind === 'quick' ? 'quick' : 'full', savedAt: new Date(now).toISOString() };
  // Drop old entries and keep the file small.
  const entries = Object.entries(lastNotes)
    .filter(([, n]) => now - Date.parse(n.savedAt) < LAST_NOTE_MAX_AGE_MS)
    .sort(([, a], [, b]) => Date.parse(b.savedAt) - Date.parse(a.savedAt))
    .slice(0, LAST_NOTE_MAX_ENTRIES);
  lastNotes = Object.fromEntries(entries);
  saveLastNotes();
}

// ─────────────────────────────────────────────────────────────────────────────
// API ENDPOINTS
// ─────────────────────────────────────────────────────────────────────────────

app.post('/api/generate', async (req, res) => {
  const { messages, flexologist, kind } = req.body || {};

  if (!sameSite(req)) {
    return res.status(403).json({ error: 'Requests must come from the Notes Hub page.' });
  }
  if (!hasTeamCode(req)) {
    return res.status(401).json({ error: 'Team access code required.', code: 'team_code_required' });
  }
  if (rateLimited(req.ip)) {
    return res.status(429).json({ error: 'Too many notes this hour. Please try again later.' });
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 4 ||
      !messages.every(m => m && m.role === 'user' && typeof m.content === 'string' && m.content.length <= 20000)) {
    return res.status(400).json({ error: 'Invalid note request.' });
  }
  if (!ANTHROPIC_KEY) {
    return res.status(500).json({ error: 'API key not configured on server.' });
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'server-side-fallback-2026-07-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        output_config: { effort: 'low' },
        // If the model declines a request, retry it on a fallback model in the same call.
        fallbacks: 'default',
        messages: messages.map(m => ({ role: 'user', content: m.content }))
      })
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('Anthropic API error', response.status, JSON.stringify(data));
      return res.status(response.status).json(data);
    }
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (data.stop_reason === 'refusal' || !text) {
      console.error('No note text returned', data.stop_reason, JSON.stringify(data.stop_details || null));
      return res.status(502).json({ error: 'The note service returned no note. Please try again.' });
    }
    recordUsage(flexologist);
    rememberLastNote(req.ip, text, kind);
    res.json(data);
  } catch (err) {
    console.error('Generate failed', err);
    res.status(500).json({ error: 'Could not reach the note service.' });
  }
});

app.get('/api/last-note', (req, res) => {
  if (!sameSite(req)) return res.status(403).json({ error: 'Requests must come from the Notes Hub page.' });
  if (!hasTeamCode(req)) return res.status(401).json({ error: 'Team access code required.', code: 'team_code_required' });
  const note = lastNotes[req.ip];
  if (!note || Date.now() - Date.parse(note.savedAt) >= LAST_NOTE_MAX_AGE_MS) return res.json({ note: null });
  res.json({ note });
});

app.get('/api/stats', (req, res) => {
  if (!checkAdmin(req)) {
    return res.status(401).json({ error: 'Invalid admin password.' });
  }
  const log = loadLog();
  const estimatedCost = ((log.total || 0) * 0.004).toFixed(2);
  res.json({
    total_notes: log.total || 0,
    estimated_api_cost_usd: '$' + estimatedCost,
    by_flexologist: Object.fromEntries(Object.entries(log.byFlex || {}).sort(([,a],[,b]) => b - a)),
    last_30_days: Object.fromEntries(Object.entries(log.byDate || {}).sort(([a],[b]) => b.localeCompare(a)).slice(0,30))
  });
});

app.get('/api/dashboard', (req, res) => {
  if (!checkAdmin(req)) {
    return res.status(401).send('<h2>Not authorized.</h2>');
  }
  const log = loadLog();
  const byDate = log.byDate || {};
  const byFlex = log.byFlex || {};
  const estimatedCost = ((log.total || 0) * 0.004).toFixed(2);
  const sortedDates = Object.entries(byDate).sort(([a],[b]) => b.localeCompare(a)).slice(0,30);
  const sortedFlex  = Object.entries(byFlex).sort(([,a],[,b]) => b - a);
  const dateRows = sortedDates.map(([d,n]) => `<tr><td>${escapeHtml(d)}</td><td>${Number(n)}</td></tr>`).join('');
  const flexRows = sortedFlex.map(([f,n]) => `<tr><td>${escapeHtml(f)}</td><td>${Number(n)}</td></tr>`).join('');

  res.send(`<!DOCTYPE html><html><head><title>StretchLab Usage</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{font-family:system-ui,sans-serif;background:#f0f7f6;color:#1b2631;margin:0;padding:24px}
  h1{color:#1a7a6e;margin-bottom:4px}
  .sub{color:#4a5568;font-size:.85rem;margin-bottom:24px}
  .cards{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:28px}
  .card{background:white;border-radius:12px;padding:20px 28px;border:1.5px solid #d1e8e4;min-width:150px}
  .card .num{font-size:2rem;font-weight:700;color:#1a7a6e}
  .card .lbl{font-size:.75rem;color:#4a5568;margin-top:2px;text-transform:uppercase;letter-spacing:1px}
  h2{color:#1a7a6e;font-size:.9rem;margin-bottom:10px;text-transform:uppercase;letter-spacing:1px}
  table{background:white;border-radius:12px;border:1.5px solid #d1e8e4;border-collapse:collapse;width:100%;max-width:460px;margin-bottom:28px}
  th{background:#1a7a6e;color:white;padding:10px 16px;text-align:left;font-size:.78rem;letter-spacing:1px}
  th:first-child{border-radius:10px 0 0 0}th:last-child{border-radius:0 10px 0 0}
  td{padding:9px 16px;border-top:1px solid #e8f5f3;font-size:.88rem}
  tr:hover td{background:#f0f7f6}
</style></head><body>
<h1>🤸 StretchLab Note Usage</h1>
<div class="sub">Live stats · refresh page to update</div>
<div class="cards">
  <div class="card"><div class="num">${log.total||0}</div><div class="lbl">Total Notes</div></div>
  <div class="card"><div class="num">$${estimatedCost}</div><div class="lbl">Est. API Cost</div></div>
  <div class="card"><div class="num">${sortedFlex.length}</div><div class="lbl">Flexologists</div></div>
</div>
<h2>By Flexologist</h2>
<table><thead><tr><th>Flexologist (email)</th><th>Notes Generated</th></tr></thead>
<tbody>${flexRows||'<tr><td colspan="2">No data yet</td></tr>'}</tbody></table>
<h2>Last 30 Days</h2>
<table><thead><tr><th>Date</th><th>Notes Generated</th></tr></thead>
<tbody>${dateRows||'<tr><td colspan="2">No data yet</td></tr>'}</tbody></table>
</body></html>`);
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ─────────────────────────────────────────────────────────────────────────────
// Fallback: serve index.html for client-side routing
// ─────────────────────────────────────────────────────────────────────────────

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => console.log('StretchLab Notes Hub running on port', PORT));
