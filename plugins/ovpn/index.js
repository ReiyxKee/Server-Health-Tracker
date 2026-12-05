'use strict';
// OpenVPN plugin for sht: who is connected to the OpenVPN servers on this machine,
// from where, how much traffic, and which of this machine's ports each client is using.
// Data: OpenVPN's status file (status-version 1, 2 or 3) and /proc/net/tcp. Read-only.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { hexAddr } = require('../../lib/ports');

const CONF_DIRS = [['/etc/openvpn', 'openvpn@'], ['/etc/openvpn/server', 'openvpn-server@']];
const MAX_EVENTS = 100;
// Standard OpenVPN values (Debian/Ubuntu openvpn@server), used as defaults when nothing else is set.
const HOOK = '/usr/local/libexec/sht-ovpn-hook';   // installed by setup; outside /opt/sht on purpose
const EVENTS = '/run/sht/ovpn-events';             // the hook appends here, the plugin watches it
const HOOK_MARK = '# sht: instant connect/disconnect events (hook always exits 0)';
const STATUS_EVERY = 2; // seconds between OpenVPN status writes that setup recommends
const STANDARD = { name: 'server', port: 1194, proto: 'udp', status: '/run/openvpn/server.status', unit: 'openvpn@server', config: '/etc/openvpn/server.conf' };

// ---------- discovery (detect / setup) ----------
function readConf(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }
function directive(text, name) {
  const m = text.match(new RegExp(`^\\s*${name}\\s+(.+?)\\s*$`, 'm'));
  return m ? m[1].replace(/\s+#.*$/, '') : null;
}
function findServers() {
  const out = [];
  for (const [dir, unitPrefix] of CONF_DIRS) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.conf')); } catch { continue; }
    for (const f of files) {
      const conf = path.join(dir, f);
      const text = readConf(conf);
      if (!text || !/^\s*(server|server-bridge|mode\s+server)\b/m.test(text)) continue;
      const name = f.replace(/\.conf$/, '');
      const statusLine = directive(text, 'status');
      const defaultStatus = unitPrefix === 'openvpn@' ? `/run/openvpn/${name}.status` : `/run/openvpn-server/status-${name}.log`;
      out.push({
        name, config: conf, unit: `${unitPrefix}${name}`,
        port: Number(directive(text, 'port') || 1194), proto: (directive(text, 'proto') || 'udp').replace(/\d$/, ''),
        status: statusLine ? path.resolve(path.dirname(conf), statusLine.split(/\s+/)[0]) : defaultStatus,
        statusFromConfig: !!statusLine,
      });
    }
  }
  return out;
}

// Running openvpn processes: their --config / --status / --port / --proto / --cd arguments.
function scanProcesses() {
  const out = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch { return out; }
  for (const pid of pids) {
    let comm = '';
    try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { continue; }
    if (comm !== 'openvpn') continue;
    let args = [];
    try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { continue; }
    const arg = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
    const cd = arg('cd') || '/';
    const config = arg('config') ? path.resolve(cd, arg('config')) : '';
    let unit = '';
    try { unit = (fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/\/([^/\n]+)\.service/) || [])[1] || ''; } catch { /* ignore */ }
    out.push({ pid: Number(pid), config, unit, status: arg('status') ? path.resolve(cd, arg('status')) : '', port: Number(arg('port')) || 0, proto: (arg('proto') || '').replace(/\d$/, '') });
  }
  return out;
}

// Everything that looks like an OpenVPN server here, configs and running processes merged.
// The config file's own "status"/"port" lines win over command-line ones (OpenVPN reads them later).
function scan() {
  const found = findServers();
  for (const p of scanProcesses()) {
    const s = found.find((f) => f.config && f.config === p.config) || found.find((f) => f.unit && f.unit === p.unit);
    if (s) {
      s.running = true; s.pid = p.pid;
      if (!s.statusFromConfig && p.status) s.status = p.status;
      continue;
    }
    const name = p.config ? path.basename(p.config).replace(/\.conf$/, '') : p.unit.replace(/^openvpn(-server)?@/, '') || `pid${p.pid}`;
    found.push({ name, config: p.config, unit: p.unit, port: p.port || 1194, proto: p.proto || 'udp', status: p.status, running: true, pid: p.pid, source: 'process' });
  }
  for (const s of found) {
    s.source ||= 'config';
    try { const st = fs.statSync(s.status); s.statusAge = Date.now() - st.mtimeMs; } catch { s.statusAge = null; }
  }
  return found;
}

function describe(s) {
  const status = s.statusAge == null ? 'status file missing' : s.statusAge < 5 * 60 * 1000 ? 'status OK' : 'status file stale';
  return `${s.name}  ${s.proto}/${s.port}  ${s.unit || 'no unit'}  ${s.running ? 'running' : 'not running'}  ${s.config || ''}  (${status}: ${s.status || '?'})`;
}

// ---------- status file ----------
// Handles status-version 1 (sections), 2 (CSV with HEADER lines) and 3 (same, tab separated).
function parseStatus(text) {
  const lines = text.split(/\r?\n/);
  const clients = [];
  const routes = new Map();
  let updated = null;
  if (/^TITLE[,\t]/m.test(text) || /^HEADER[,\t]/m.test(text)) {
    const sep = /^HEADER\t/m.test(text) ? '\t' : ',';
    const headers = {};
    for (const l of lines) {
      const f = l.split(sep);
      if (f[0] === 'HEADER') { headers[f[1]] = f.slice(2); continue; }
      if (f[0] === 'TIME') updated = Number(f[2]) * 1000 || Date.parse(f[1]) || null;
      if (f[0] === 'CLIENT_LIST' && headers.CLIENT_LIST) {
        const o = Object.fromEntries(headers.CLIENT_LIST.map((h, i) => [h, f[i + 1]]));
        clients.push({
          cn: o['Common Name'], real: o['Real Address'], vip: o['Virtual Address'] || '',
          rx: Number(o['Bytes Received']) || 0, tx: Number(o['Bytes Sent']) || 0,
          since: Number(o['Connected Since (time_t)']) * 1000 || Date.parse(o['Connected Since']) || null,
        });
      }
    }
  } else {
    let section = '';
    for (const l of lines) {
      if (l === 'OpenVPN CLIENT LIST') { section = 'clients'; continue; }
      if (l === 'ROUTING TABLE') { section = 'routes'; continue; }
      if (l === 'GLOBAL STATS' || l === 'END') { section = ''; continue; }
      const f = l.split(',');
      if (f[0] === 'Updated') { updated = Date.parse(f[1]) || null; continue; }
      if (section === 'clients' && f.length >= 5 && f[0] !== 'Common Name') {
        clients.push({ cn: f[0], real: f[1], vip: '', rx: Number(f[2]) || 0, tx: Number(f[3]) || 0, since: Date.parse(f[4]) || null });
      }
      if (section === 'routes' && f.length >= 3 && f[0] !== 'Virtual Address' && !f[0].includes('/')) routes.set(`${f[1]}|${f[2]}`, f[0]);
    }
    for (const c of clients) c.vip = routes.get(`${c.cn}|${c.real}`) || '';
  }
  return { clients, updated };
}

// Established TCP connections from VPN client addresses to this machine's ports.
// Only ports that are listening services here count (never the client-side end of a connection).
function connectionsByClient(vips, services) {
  const out = new Map();
  if (!vips.size) return out;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const l of text.split('\n').slice(1)) {
      const f = l.trim().split(/\s+/);
      if (f.length < 4 || f[3] !== '01') continue; // ESTABLISHED
      const [, lp] = f[1].split(':');
      const [ra] = f[2].split(':');
      const remote = hexAddr(ra);
      if (!vips.has(remote)) continue;
      const port = parseInt(lp, 16);
      if (services && !services.has(port)) continue;
      const m = out.get(remote) || new Map();
      m.set(port, (m.get(port) || 0) + 1);
      out.set(remote, m);
    }
  }
  return out;
}

// ---------- setup (root) ----------
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
// Every value is the user's: detected configs only pre-fill the answers.
async function askServer(ask, log, d) {
  const name = (await ask('    name', d.name || STANDARD.name)).replace(/[^\w.@-]/g, '') || STANDARD.name;
  let port;
  for (;;) { port = Number(await ask('    port OpenVPN listens on', String(d.port || 1194))); if (Number.isInteger(port) && port > 0 && port < 65536) break; log('    a port number 1-65535'); }
  const proto = /^tcp/i.test(await ask('    protocol (udp/tcp)', d.proto || 'udp')) ? 'tcp' : 'udp';
  const status = await ask('    status file (OpenVPN "status" output)', d.status || `/run/openvpn/${name}.status`);
  const unit = (await ask('    systemd unit, or "-" for none (then sht checks the port instead)', d.unit || `openvpn@${name}`)).trim();
  const config = unit.startsWith('openvpn@') ? (d.config || `/etc/openvpn/${unit.slice(8)}.conf`) : (d.config || '');
  return { name, port, proto, status, unit: unit === '-' ? '' : unit, config: fs.existsSync(config) ? config : '', hooks: !!d.hooks };
}

// The sht service runs as user "sht"; OpenVPN writes its status file root-only (0600).
async function grantRead(ask, log, s) {
  if (process.getuid() !== 0 || spawnSync('getent', ['-s', 'files', 'passwd', 'sht']).status !== 0) return;
  if (!fs.existsSync(s.status)) return;
  if (spawnSync('runuser', ['-u', 'sht', '--', 'test', '-r', s.status]).status === 0) { log('    the sht service can read it'); return; }
  log(`    ${s.status} is readable by root only, so the sht service cannot read it.`);
  log('    sht can give its user read-only access to this one file (ACL), and re-apply that after');
  log(`    ${s.unit || 'OpenVPN'} restarts${s.unit ? ' (a small systemd drop-in)' : ''}. Nothing else about OpenVPN changes.`);
  if (!/^y/i.test(await ask('    grant read access? Y/n', 'Y'))) { log('    skipped; sht warns that the status file is not readable'); return; }
  try { execFileSync('setfacl', ['-m', 'u:sht:r', s.status]); }
  catch { log('    setfacl failed — install the "acl" package and run setup again'); return; }
  if (s.unit) {
    const dir = `/etc/systemd/system/${s.unit}.service.d`;
    fs.mkdirSync(dir, { recursive: true });
    const q = s.status.replace(/'/g, '');
    fs.writeFileSync(path.join(dir, 'sht-status-read.conf'), `# added by sht (ovpn plugin): lets the sht service read the status file
[Service]
ExecStartPost=-/bin/sh -c 'for i in 1 2 3 4 5 6 7 8 9 10; do [ -e "${q}" ] && exec setfacl -m u:sht:r "${q}"; sleep 1; done'
`);
    execFileSync('systemctl', ['daemon-reload']);
  }
  log('    done: read access granted');
}

async function fixStatus(ask, log, s) {
  let st = null;
  try { st = fs.statSync(s.status); } catch { /* missing */ }
  const conf = s.config ? readConf(s.config) || '' : '';
  const line = conf.match(/^\s*status\s+(\S+)(?:\s+(\d+))?\s*$/m);
  const every = line && path.resolve(path.dirname(s.config), line[1]) === s.status ? Number(line[2] || 60) : null;
  const fresh = st && Date.now() - st.mtimeMs < 5 * 60 * 1000;
  if (fresh && (every == null || every <= STATUS_EVERY)) { log(`    status data OK (${s.status})`); await grantRead(ask, log, s); return; }
  if (fresh) log(`    status data OK, but OpenVPN writes it only every ${every} s (joins/leaves show up that late)`);
  else log(`    no fresh status data at ${s.status}`);
  if (!s.config || !s.unit) { log(`    point OpenVPN at it with: status <file> ${STATUS_EVERY} and status-version 2 in its config`); return; }
  log(`    sht can set "status ${s.status} ${STATUS_EVERY}" + "status-version 2" in ${s.config} and restart ${s.unit}.`);
  log('    Restarting briefly disconnects VPN clients; an SSH session over this VPN drops for a few seconds.');
  if (!/^y/i.test(await ask(`    edit ${s.config} (a backup is kept) and restart ${s.unit} now? y/N`, 'N'))) { log(fresh ? '    skipped; kept as it is' : '    skipped; sht warns until status data appears'); if (fresh) await grantRead(ask, log, s); return; }
  const text = fs.readFileSync(s.config, 'utf8');
  fs.copyFileSync(s.config, `${s.config}.bak.${stamp()}`);
  let next = text.replace(/^(\s*)status\s+.*$/m, `$1status ${s.status} ${STATUS_EVERY}`);
  if (next === text && !/^\s*status\s/m.test(text)) next = `${text.replace(/\n?$/, '\n')}status ${s.status} ${STATUS_EVERY}\n`;
  next = /^\s*status-version\b/m.test(next) ? next.replace(/^(\s*)status-version\s+.*$/m, '$1status-version 2') : next.replace(/^(\s*status\s+.*)$/m, '$1\nstatus-version 2');
  fs.writeFileSync(s.config, next);
  execFileSync('systemctl', ['restart', '--no-block', s.unit]); // returns at once; survives our SSH session dropping
  log(`    ${s.config} updated, ${s.unit} restarting`);
  for (let i = 0; i < 15 && !fs.existsSync(s.status); i++) await new Promise((r) => setTimeout(r, 1000));
  await grantRead(ask, log, s);
}

// Pure text edits of an OpenVPN config (tested on copies).
function withHook(text) {
  // everything sht adds sits in one block under its marker, so it can be removed exactly
  const block = [HOOK_MARK, ...(/^\s*script-security\s+[23]/m.test(text) ? [] : ['script-security 2']), `client-connect ${HOOK}`, `client-disconnect ${HOOK}`];
  return `${text.replace(/\n?$/, '\n')}${block.join('\n')}\n`;
}
function withoutHook(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === HOOK_MARK) { if (lines[i + 1] === 'script-security 2') i++; continue; }
    if (lines[i].includes(HOOK)) continue;
    out.push(lines[i]);
  }
  return out.join('\n');
}

// OpenVPN tells sht about connects/disconnects through client-connect/client-disconnect.
async function setupHooks(ask, log, s) {
  if (!s.config || !s.unit) return false;
  const text = readConf(s.config) || '';
  if (text.includes(HOOK)) { log('    instant events: already set up'); installHook(); return true; }
  const other = text.match(/^\s*client-(connect|disconnect)\s+(.+)$/m);
  if (other) { log(`    instant events: skipped, ${s.config} already runs its own client-${other[1]} script (${other[2].trim()})`); return false; }
  log('    Instant join/leave: OpenVPN runs a tiny sht hook on each connect/disconnect');
  log(`    (${HOOK}; it only writes one line for sht and always exits 0, so it can never block a client).`);
  log(`    This adds client-connect/client-disconnect to ${s.config} and restarts ${s.unit}.`);
  if (!/^y/i.test(await ask('    set up instant events? Y/n', 'Y'))) { log('    skipped; joins/leaves come from the status file instead'); return false; }
  installHook();
  fs.copyFileSync(s.config, `${s.config}.bak.${stamp()}`);
  fs.writeFileSync(s.config, withHook(text));
  execFileSync('systemctl', ['restart', '--no-block', s.unit]);
  log(`    ${s.config} updated, ${s.unit} restarting`);
  return true;
}
function installHook() {
  fs.mkdirSync(path.dirname(HOOK), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'hook.sh'), `${HOOK}.new`);
  fs.chmodSync(`${HOOK}.new`, 0o755);
  fs.renameSync(`${HOOK}.new`, HOOK);
}

// `sht plugin disable ovpn`: undo the OpenVPN changes setup made.
async function teardown({ ask, log, current = {} }) {
  for (const s of current.servers || []) {
    const text = s.config ? readConf(s.config) : null;
    if (!text || !text.includes(HOOK)) continue;
    if (!/^y/i.test(await ask(`  remove sht's connect/disconnect hook from ${s.config} and restart ${s.unit || 'OpenVPN'}? Y/n`, 'Y'))) continue;
    fs.copyFileSync(s.config, `${s.config}.bak.${stamp()}`);
    fs.writeFileSync(s.config, withoutHook(text));
    if (s.unit) execFileSync('systemctl', ['restart', '--no-block', s.unit]);
    log(`  removed from ${s.config}`);
  }
  const still = (current.servers || []).some((s) => (readConf(s.config) || '').includes(HOOK));
  if (!still) fs.rmSync(HOOK, { force: true });
  for (const s of current.servers || []) {
    if (s.unit) fs.rmSync(`/etc/systemd/system/${s.unit}.service.d/sht-status-read.conf`, { force: true });
  }
  try { execFileSync('systemctl', ['daemon-reload']); } catch { /* ignore */ }
}

async function setup({ ask, log, current = {} }) {
  const existing = current.servers || [];
  let candidates = existing;
  let found = [];
  // the machine is only scanned when the user asks for it
  if (/^y/i.test(await ask('  scan this machine for OpenVPN servers? y/N', 'N'))) {
    found = scan();
    if (found.length) found.forEach((f, i) => log(`    ${i + 1}. ${describe(f)}`));
    else log('    nothing found');
    candidates = [...existing, ...found.filter((f) => !existing.some((e) => e.name === f.name))];
  }
  if (!candidates.length) candidates = [{ ...STANDARD, standard: true }];
  const servers = [];
  for (const d of candidates) {
    const was = existing.some((e) => e.name === d.name);
    const yes = was || d.standard || candidates.length === 1;
    if (!/^y/i.test(await ask(`\n  ${d.standard ? 'set up a server' : `watch "${d.name}" (${d.proto}/${d.port})`}? ${yes ? 'Y/n' : 'y/N'}`, yes ? 'Y' : 'N'))) continue;
    log(`  press Enter to keep a value in [brackets] (${d.standard ? 'standard OpenVPN defaults' : was ? 'your current settings' : 'found by the scan'})`);
    const merged = { ...d };
    if (found.length && merged.status && !fs.existsSync(merged.status) && (merged.unit || '').startsWith('openvpn@')) merged.status = `/run/openvpn/${merged.name}.status`;
    const sv = await askServer(ask, log, merged);
    await fixStatus(ask, log, sv);
    sv.hooks = await setupHooks(ask, log, sv);
    servers.push(sv);
  }
  while (/^y/i.test(await ask('\n  add another server? y/N', 'N'))) {
    const sv = await askServer(ask, log, { ...STANDARD, name: `server${servers.length + 1}` });
    await fixStatus(ask, log, sv);
    sv.hooks = await setupHooks(ask, log, sv);
    servers.push(sv);
  }
  if (!servers.length) { log('no server set up'); return null; }
  return { servers };
}

// ---------- the plugin ----------
module.exports = {
  name: 'ovpn',
  title: 'OpenVPN',
  description: 'OpenVPN servers: connected clients, traffic, which ports each client uses, joins and leaves',
  version: '1.0.0',
  intervalMs: 2000, // with OpenVPN writing its status every 2 s, joins and leaves show up within seconds
  defaults: { servers: [] },
  sections: { clients: 'VPN clients: who is connected, traffic, ports in use' },
  setup,
  teardown,
  scan: () => scan().map(describe),
  parseStatus, findServers, withHook, withoutHook,

  create(api) {
    const prev = new Map();   // client key -> { rx, tx, t }
    let known = null;         // client keys from the last collect (null = first run)
    const events = [];
    const eventsFile = api.settings.eventsFile || EVENTS;
    const live = new Map();   // cn -> { cn, real, vip, since } from hook events (ahead of the status file)
    const gone = new Map();   // cn -> time it left (hides it while the status file still lists it)
    let hookSeen = false, offset = 0, watcher = null;

    // instant events: OpenVPN's hook appends a line, inotify wakes us, the tab updates now
    const readEvents = () => {
      let buf;
      try {
        const st = fs.statSync(eventsFile);
        if (st.size < offset) offset = 0; // truncated
        if (st.size === offset) return;
        const fd = fs.openSync(eventsFile, 'r');
        buf = Buffer.alloc(Math.min(st.size - offset, 1 << 20));
        fs.readSync(fd, buf, 0, buf.length, offset);
        fs.closeSync(fd);
        offset += buf.length;
        if (offset > 256 * 1024 && offset === st.size) { fs.truncateSync(eventsFile, 0); offset = 0; }
      } catch { return; }
      let changed = false;
      for (const line of buf.toString('utf8').split('\n')) {
        const [t, type, cn, ip, port, vip, rx, tx, dur] = line.split('\t');
        if (!cn || !/^client-(connect|disconnect)$/.test(type)) continue;
        hookSeen = true; changed = true;
        const time = Number(t) * 1000 || Date.now();
        const real = ip ? `${ip}${port ? `:${port}` : ''}` : '';
        if (type === 'client-connect') {
          live.set(cn, { cn, real, vip: vip || '', since: time }); gone.delete(cn);
          events.push({ time, type: 'join', cn, real, server: 'vpn', source: 'hook' });
        } else {
          live.delete(cn); gone.set(cn, time);
          events.push({ time, type: 'leave', cn, real, server: 'vpn', source: 'hook', rx: Number(rx) || 0, tx: Number(tx) || 0, duration: Number(dur) || 0 });
        }
      }
      while (events.length > MAX_EVENTS) events.shift();
      if (changed) api.refresh();
    };
    try {
      if (!fs.existsSync(eventsFile)) fs.writeFileSync(eventsFile, '', { mode: 0o644 }); // owned by the sht service; the hook appends
      offset = fs.statSync(eventsFile).size;
      watcher = fs.watch(eventsFile, () => readEvents());
    } catch { /* no runtime dir (e.g. dev without the service): status file only */ }

    return {
      async collect() {
        const now = Date.now();
        const servers = (api.settings.servers || []).map((s) => {
          let text = null, st = null, error = null;
          try { st = fs.statSync(s.status); text = fs.readFileSync(s.status, 'utf8'); }
          catch (e) { error = e.code === 'ENOENT' ? 'status file not found' : e.code === 'EACCES' ? 'status file not readable' : e.message; }
          const parsed = text ? parseStatus(text) : { clients: [], updated: null };
          return { ...s, error, mtime: st ? st.mtimeMs : null, clients: parsed.clients };
        });
        let clients = [];
        for (const s of servers) for (const c of s.clients) clients.push({ ...c, server: s.name, key: `${s.name}|${c.cn}|${c.real}` });
        // hook events are newer than the status file: drop clients that left, add ones that just joined
        const statusTime = Math.max(0, ...servers.map((s) => s.mtime || 0));
        clients = clients.filter((c) => !(gone.has(c.cn) && gone.get(c.cn) >= statusTime - 1000));
        for (const [cn, t] of gone) if (t < statusTime - 5000) gone.delete(cn);
        for (const l of live.values()) {
          if (clients.some((c) => c.cn === l.cn)) { if (statusTime > l.since) live.delete(l.cn); continue; }
          clients.push({ ...l, rx: 0, tx: 0, server: servers[0]?.name || 'vpn', key: `${servers[0]?.name || 'vpn'}|${l.cn}|${l.real}`, pending: true });
        }
        const services = new Set((api.state()?.services?.ports || []).filter((p) => p.listening && p.proto === 'tcp').map((p) => p.port));
        const conns = connectionsByClient(new Set(clients.map((c) => c.vip).filter(Boolean)), services);
        for (const c of clients) {
          const p = prev.get(c.key);
          const dt = p ? (now - p.t) / 1000 : 0;
          c.rxRate = p && dt > 0 && c.rx >= p.rx ? (c.rx - p.rx) / dt : 0;
          c.txRate = p && dt > 0 && c.tx >= p.tx ? (c.tx - p.tx) / dt : 0;
          prev.set(c.key, { rx: c.rx, tx: c.tx, t: now });
          c.ports = [...(conns.get(c.vip) || new Map()).entries()].map(([port, n]) => ({ port, n }));
        }
        const keys = new Set(clients.map((c) => c.key));
        for (const k of prev.keys()) if (!keys.has(k)) prev.delete(k);
        if (known && !hookSeen) { // without the hook, joins/leaves are worked out by comparing status files
          for (const c of clients) if (!known.has(c.key)) events.push({ time: now, type: 'join', cn: c.cn, real: c.real, server: c.server });
          for (const k of known) if (!keys.has(k)) { const [server, cn, real] = k.split('|'); events.push({ time: now, type: 'leave', cn, real, server }); }
          while (events.length > MAX_EVENTS) events.shift();
        }
        known = keys;
        return { servers, clients, events: [...events], at: now, instant: hookSeen || servers.some((s) => s.hooks) };
      },

      issues(data) {
        const out = [];
        const st = api.state();
        const running = new Set((st?.services?.running || []).map((r) => r.name));
        const listening = new Set((st?.services?.ports || []).filter((p) => p.listening).map((p) => p.key));
        const ready = !!st?.services?.checkedAt;
        for (const s of data.servers) {
          if (ready && s.unit && !running.has(s.unit)) out.push({ level: 'crit', area: 'OpenVPN', text: `OpenVPN server ${s.name} (${s.unit}) is not running` });
          else if (ready && s.port && !listening.has(`${s.proto}/${s.port}`)) out.push({ level: 'crit', area: 'OpenVPN', text: `OpenVPN server ${s.name} is not listening on ${s.proto}/${s.port}` });
          else if (s.error) out.push({ level: 'warn', area: 'OpenVPN', text: `${s.name}: ${s.error} (${s.status}) — run: sht plugin setup ovpn` });
          else if (s.mtime && data.at - s.mtime > 5 * 60 * 1000) out.push({ level: 'warn', area: 'OpenVPN', text: `${s.name}: status data is stale (last written ${Math.round((data.at - s.mtime) / 60000)} min ago)` });
        }
        if (!data.servers.length) out.push({ level: 'warn', area: 'OpenVPN', text: 'no OpenVPN server set up — run: sht plugin setup ovpn' });
        return out;
      },

      stop() { try { watcher?.close(); } catch { /* ignore */ } },

      view(data) {
        const st = api.state();
        const portName = new Map((st?.services?.ports || []).map((p) => [p.port, p.alias || p.name]));
        const label = (c) => api.aliasOf(`ovpn:${c.cn}`);
        const usePorts = (c) => c.ports.map((p) => `${portName.get(p.port) || 'port'} ${p.port}`);
        const totalIn = data.clients.reduce((n, c) => n + c.rxRate, 0);
        const totalOut = data.clients.reduce((n, c) => n + c.txRate, 0);

        const byPort = new Map();
        for (const c of data.clients) for (const p of c.ports) {
          const e = byPort.get(p.port) || { port: p.port, users: [], conns: 0 };
          e.users.push(label(c) || c.cn); e.conns += p.n; byPort.set(p.port, e);
        }

        return {
          sections: {
            clients: { title: 'VPN clients', blocks: [
              { type: 'stats', items: [
                { label: 'Connected', value: data.clients.length },
                { label: 'In', value: fmtRate(totalIn) }, { label: 'Out', value: fmtRate(totalOut) },
              ] },
              { type: 'list', empty: 'Nobody is connected.', items: data.clients.slice(0, 8).map((c) => ({ status: 'ok', text: `${label(c) || c.cn} · ${c.vip}${c.ports.length ? ` · ${usePorts(c).join(', ')}` : ''}` })) },
            ] },
          },
          tab: 'VPN',
          subtabs: [
            { id: 'clients', title: 'Clients', badge: String(data.clients.length), blocks: [
              { type: 'stats', items: [
                { label: 'Connected', value: data.clients.length },
                { label: 'In (from clients)', value: `${fmtRate(totalIn)}` },
                { label: 'Out (to clients)', value: `${fmtRate(totalOut)}` },
                { label: 'Servers', value: data.servers.length, status: data.servers.some((s) => s.error) ? 'warn' : 'ok' },
              ] },
              { type: 'table', empty: 'No clients connected.', columns: [
                { key: 'name', label: 'Client' }, { key: 'cn', label: 'Certificate' }, { key: 'vip', label: 'VPN IP' },
                { key: 'real', label: 'From' }, { key: 'since', label: 'Connected', type: 'ago' },
                { key: 'rxRate', label: 'In/s', type: 'rate', right: true }, { key: 'txRate', label: 'Out/s', type: 'rate', right: true },
                { key: 'rx', label: 'Received', type: 'bytes', right: true }, { key: 'tx', label: 'Sent', type: 'bytes', right: true },
                { key: 'ports', label: 'Using', type: 'list' },
              ], rows: data.clients.map((c) => ({
                name: label(c) || c.cn, cn: c.cn, vip: c.vip, real: c.real.replace(/:\d+$/, ''), since: c.since,
                rxRate: c.rxRate, txRate: c.txRate, rx: c.rx, tx: c.tx, ports: usePorts(c),
                _status: 'ok', _alias: label(c) || undefined, _aliasKey: `ovpn:${c.cn}`,
              })) },
            ] },
            { id: 'ports', title: 'Ports', badge: String(byPort.size), blocks: [
              { type: 'text', text: 'Which of this machine\'s services each VPN client is using right now (open TCP connections).' },
              { type: 'table', empty: 'No VPN client is using a service on this machine right now.', columns: [
                { key: 'port', label: 'Port', type: 'num', right: true }, { key: 'service', label: 'Service' },
                { key: 'users', label: 'Clients', type: 'list' }, { key: 'conns', label: 'Connections', type: 'num', right: true },
              ], rows: [...byPort.values()].sort((a, b) => a.port - b.port).map((e) => ({ port: e.port, service: portName.get(e.port) || '', users: e.users, conns: e.conns })) },
            ] },
            { id: 'servers', title: 'Servers', blocks: [
              { type: 'table', empty: 'No server selected — run: sht plugin setup ovpn', columns: [
                { key: 'name', label: 'Server' }, { key: 'unit', label: 'Unit' }, { key: 'listen', label: 'Port' },
                { key: 'clients', label: 'Clients', type: 'num', right: true }, { key: 'status', label: 'Status data' }, { key: 'updated', label: 'Updated', type: 'ago' },
              ], rows: data.servers.map((s) => ({
                name: s.name, unit: s.unit || '—', listen: `${s.port}/${s.proto}`, clients: s.clients.length,
                status: s.error ? `${s.error}: ${s.status}` : s.status, updated: s.mtime, _status: s.error ? 'warn' : 'ok',
              })) },
            ] },
            { id: 'activity', title: 'Activity', blocks: [
              { type: 'text', text: data.instant ? 'Instant: OpenVPN reports each join and leave as it happens.' : 'Joins and leaves are noticed when OpenVPN rewrites its status file. Run `sht plugin setup ovpn` for instant events.' },
              { type: 'list', empty: 'No joins or leaves since sht started.', items: [...data.events].reverse().map((e) => ({
                time: e.time, status: e.type === 'join' ? 'ok' : 'off',
                text: `${api.aliasOf(`ovpn:${e.cn}`) || e.cn} ${e.type === 'join' ? 'joined' : 'left'}${e.real ? ` from ${String(e.real).replace(/:\d+$/, '')}` : ''}${e.type === 'leave' && e.duration ? ` after ${Math.round(e.duration / 60)} min (${fmtBytes(e.rx)} in, ${fmtBytes(e.tx)} out)` : ''}`,
              })) },
            ] },
          ],
        };
      },
    };
  },
};

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtRate(n) {
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}/s`;
}
