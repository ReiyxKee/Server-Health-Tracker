'use strict';
// sht plugin standard: a plugin = one tab. sht gives each enabled plugin its own tab in
// the terminal UI and the web dashboard; everything inside that tab (its sub-tabs and their
// content) is defined by the plugin.
//
// A plugin is a folder plugins/<name>/ whose index.js exports:
//   name, title, description, version     identity (name = folder name, [a-z0-9-])
//   defaults                               default settings (stored under config.plugins.<name>)
//   intervalMs                             how often collect() runs (default 10000; users can set plugins.<name>.intervalMs, min 2000)
//   setup(ctx)          optional, async    interactive setup, runs as root; returns the settings to save
//   scan()              optional, sync     look at the machine (only when the user asks: sht plugin scan <name>)
//   create(api)         required           returns an instance:
//       collect()       async              gather data (inside the daemon, as the service user)
//       issues(data)                       [{ level: 'warn'|'crit', area, text }] -> notification button + alerts
//       view(data)                         the tab's content (below)
//       stop()          optional
// api: { name, settings, aliasOf(key), state(), log(msg), refresh() }   refresh() = collect + publish now (event-driven plugins)
//   teardown(ctx)       optional, async    undo what setup changed on the system (runs as root on `sht plugin disable`)
//
// view(data) returns   { tab: 'VPN', subtabs: [{ id, title, badge?, blocks: [...] }] }
// blocks (data only: the UIs render them, a plugin never ships HTML or scripts):
//   { type: 'stats', items: [{ label, value, status? }] }
//   { type: 'table', title?, columns: [{ key, label, type?, right? }], rows: [...], empty? }
//        column types: text num bytes rate ago time list   (row extras: _status, _alias, _aliasKey)
//        _aliasKey "<plugin>:<id>" makes the row renameable (sht alias / ✎ in the web)
//   { type: 'list', title?, items: [{ text, status?, time? }], empty? }
//   { type: 'text', text, status? }
//
// view(data) may also offer sections for sht's default pages (e.g. Overview):
//   sections: { <id>: { title, blocks: [...] } }      at most 4, each at most 3 blocks
// Offering is all a plugin can do: the user decides which sections a page shows
// (sht page overview add <plugin>:<id>). Plugins never change a default page by themselves.
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const BUILTIN_DIR = path.join(__dirname, '..', 'plugins');

// Limits enforced on every plugin, so no plugin can clutter or break the UIs.
const LIMITS = {
  plugins: 5, sections: 4, sectionBlocks: 3, tabTitle: 16, subtabs: 6, subtabTitle: 20, blocks: 6, columns: 10, rows: 500,
  cell: 200, stats: 12, listItems: 100, issues: 10, issueText: 200, viewBytes: 256 * 1024, minIntervalMs: 2000,
};
const CORE_TABS = new Set(['overview', 'ports', 'services', 'alerts', 'processes']);
const STATUSES = new Set(['ok', 'warn', 'crit', 'off']);
const COLUMN_TYPES = new Set(['text', 'num', 'bytes', 'rate', 'ago', 'time', 'list']);

const str = (v, max) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max);
const status = (v) => (STATUSES.has(v) ? v : undefined);
const cell = (v, max = LIMITS.cell) => (typeof v === 'number' && Number.isFinite(v) ? v
  : Array.isArray(v) ? v.slice(0, 20).map((x) => str(x, 60)) : v == null ? '' : str(v, max));

// Clean a plugin's view to the standard shape and the limits above.
function sanitizeView(name, title, view) {
  if (!view || typeof view !== 'object') return null;
  let tab = str(view.tab || title || name, LIMITS.tabTitle).trim() || name;
  if (CORE_TABS.has(tab.toLowerCase())) tab = `${tab} (${name})`.slice(0, LIMITS.tabTitle);
  const subtabs = (Array.isArray(view.subtabs) ? view.subtabs : []).slice(0, LIMITS.subtabs).map((st, i) => ({
    id: str(st.id || `s${i}`, 32).replace(/[^\w-]/g, '') || `s${i}`,
    title: str(st.title || `Part ${i + 1}`, LIMITS.subtabTitle),
    badge: st.badge == null ? undefined : str(st.badge, 8),
    blocks: (Array.isArray(st.blocks) ? st.blocks : []).slice(0, LIMITS.blocks).map((b) => block(name, b)).filter(Boolean),
  }));
  const sections = {};
  for (const [id, sec] of Object.entries(view.sections && typeof view.sections === 'object' ? view.sections : {}).slice(0, LIMITS.sections)) {
    const sid = str(id, 32).replace(/[^\w-]/g, '');
    if (sid && sec) sections[sid] = { title: str(sec.title || sid, 40), blocks: (Array.isArray(sec.blocks) ? sec.blocks : []).slice(0, LIMITS.sectionBlocks).map((b) => block(name, b)).filter(Boolean) };
  }
  const out = { tab, subtabs, sections };
  if (Buffer.byteLength(JSON.stringify(out)) > LIMITS.viewBytes) {
    return { tab, subtabs: [{ id: 'error', title: 'Error', blocks: [{ type: 'text', status: 'warn', text: `this plugin's content is larger than ${LIMITS.viewBytes / 1024} KB and was not shown` }] }] };
  }
  return out;
}

function block(name, b) {
  if (!b || typeof b !== 'object') return null;
  const title = b.title == null ? undefined : str(b.title, 60);
  switch (b.type) {
    case 'stats':
      return { type: 'stats', title, items: (b.items || []).slice(0, LIMITS.stats).map((it) => ({ label: str(it.label, 40), value: cell(it.value, 60), status: status(it.status) })) };
    case 'text':
      return { type: 'text', text: str(b.text, 1000), status: status(b.status) };
    case 'list': {
      const items = (b.items || []);
      return { type: 'list', title, empty: b.empty == null ? undefined : str(b.empty, 100), more: Math.max(0, items.length - LIMITS.listItems),
        items: items.slice(0, LIMITS.listItems).map((it) => ({ text: str(it.text, LIMITS.cell), status: status(it.status), time: Number.isFinite(it.time) ? it.time : undefined })) };
    }
    case 'table': {
      const columns = (b.columns || []).slice(0, LIMITS.columns).map((c) => ({
        key: str(c.key, 32), label: str(c.label ?? c.key, 24), type: COLUMN_TYPES.has(c.type) ? c.type : 'text', right: !!c.right,
      })).filter((c) => c.key && !c.key.startsWith('_'));
      const rows = (b.rows || []);
      const prefix = `${name}:`;
      return {
        type: 'table', title, empty: b.empty == null ? undefined : str(b.empty, 100), columns, more: Math.max(0, rows.length - LIMITS.rows),
        rows: rows.slice(0, LIMITS.rows).map((r) => {
          const o = {};
          for (const c of columns) o[c.key] = cell(r[c.key]);
          if (status(r._status)) o._status = r._status;
          if (r._alias) o._alias = str(r._alias, 64);
          if (typeof r._aliasKey === 'string' && r._aliasKey.startsWith(prefix) && r._aliasKey.length <= 200) o._aliasKey = r._aliasKey;
          return o;
        }),
      };
    }
    default: return null;
  }
}

function sanitizeIssues(name, list) {
  return (Array.isArray(list) ? list : []).filter((i) => i && (i.level === 'warn' || i.level === 'crit')).slice(0, LIMITS.issues)
    .map((i) => ({ level: i.level, area: str(i.area || name, 40), text: str(i.text, LIMITS.issueText) }));
}
const NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

function available() {
  const out = {};
  for (const d of fs.existsSync(BUILTIN_DIR) ? fs.readdirSync(BUILTIN_DIR) : []) {
    if (!NAME_RE.test(d) || !fs.existsSync(path.join(BUILTIN_DIR, d, 'index.js'))) continue;
    try {
      const mod = require(path.join(BUILTIN_DIR, d, 'index.js'));
      if (mod.name === d && typeof mod.create === 'function') out[d] = mod;
    } catch (e) { console.error(`plugin ${d}: cannot load (${e.message})`); }
  }
  return out;
}

const enabledNames = (cfg) => Object.entries(cfg.plugins || {}).filter(([, v]) => v && v.enabled).map(([k]) => k);
const settingsOf = (cfg, mod) => ({ ...(mod.defaults || {}), ...((cfg.plugins || {})[mod.name] || {}) });

// Runs the enabled plugins inside the daemon: one timer each, every call guarded so a
// failing plugin shows up as a warning instead of taking sht down.
class PluginHost extends EventEmitter {
  constructor(cfg, getState) {
    super();
    this.getState = getState;
    this.mods = available();
    this.running = new Map();
    this.results = {};
    this.version = 0;
    this.cfg = cfg;
  }

  configure(cfg) {
    this.cfg = cfg;
    const want = new Set(enabledNames(cfg).slice(0, LIMITS.plugins));
    for (const n of enabledNames(cfg).slice(LIMITS.plugins)) console.error(`plugin ${n}: not started, at most ${LIMITS.plugins} plugins can be enabled`);
    for (const [n, r] of this.running) {
      if (!want.has(n) || JSON.stringify(settingsOf(cfg, this.mods[n])) !== r.key) this.stopOne(n);
    }
    for (const n of want) {
      if (!this.mods[n]) { this.results[n] = { name: n, title: n, view: null, issues: [{ level: 'warn', area: n, text: `plugin "${n}" is enabled but not installed` }] }; continue; }
      if (!this.running.has(n)) this.startOne(n);
    }
    for (const n of Object.keys(this.results)) if (!want.has(n)) delete this.results[n];
    // re-render with the new config (aliases) right away
    for (const [n, r] of this.running) if (r.data !== undefined) { r.sig = null; this.publish(n, r, null); }
    this.bump();
  }

  startOne(n) {
    const mod = this.mods[n];
    const settings = settingsOf(this.cfg, mod);
    const { aliasOf } = require('./config');
    const r = { mod, key: JSON.stringify(settings), timer: null, busy: false, data: undefined, inst: null };
    const api = {
      name: n, settings,
      aliasOf: (key) => aliasOf(this.cfg, key),
      state: () => this.getState(),
      log: (msg) => console.log(`[${n}] ${msg}`),
      refresh: () => { clearTimeout(r.soon); r.soon = setTimeout(() => run(), 100); },
    };
    try { r.inst = mod.create(api); } catch (e) { this.results[n] = { name: n, title: mod.title || n, view: null, issues: [{ level: 'warn', area: n, text: `plugin failed to start: ${e.message}` }] }; return; }
    const run = async () => {
      if (r.busy) return;
      r.busy = true;
      try { r.data = await r.inst.collect(); this.publish(n, r, null); }
      catch (e) { this.publish(n, r, e); }
      finally { r.busy = false; }
    };
    r.timer = setInterval(run, Math.max(LIMITS.minIntervalMs, Number(settings.intervalMs) || mod.intervalMs || 10000));
    this.running.set(n, r);
    run();
  }

  publish(n, r, err) {
    let view = null, issues = [];
    if (r.data !== undefined) {
      try { view = sanitizeView(n, r.mod.title, r.inst.view(r.data)); } catch (e) { err ||= e; }
      try { issues = sanitizeIssues(n, r.inst.issues ? r.inst.issues(r.data) : []); } catch (e) { err ||= e; }
    }
    if (err) issues = [...issues, { level: 'warn', area: n, text: str(`plugin error: ${err.message}`, LIMITS.issueText) }];
    // only announce real changes, so clients aren't re-sent an identical tab every interval
    const sig = JSON.stringify([view, issues, err ? err.message : null]);
    if (sig === r.sig && this.results[n]) return;
    r.sig = sig;
    this.results[n] = { name: n, title: r.mod.title || n, view, issues, updatedAt: Date.now(), error: err ? err.message : null };
    this.bump();
  }

  bump() { this.version++; this.emit('update'); }

  stopOne(n) {
    const r = this.running.get(n);
    if (!r) return;
    clearInterval(r.timer);
    clearTimeout(r.soon);
    try { r.inst.stop?.(); } catch { /* ignore */ }
    this.running.delete(n);
    delete this.results[n];
  }

  stopAll() { for (const n of [...this.running.keys()]) this.stopOne(n); }
  snapshot() { return this.results; }
}

module.exports = { available, enabledNames, settingsOf, PluginHost, sanitizeView, sanitizeIssues, LIMITS, NAME_RE, BUILTIN_DIR };
