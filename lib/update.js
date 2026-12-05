'use strict';
// sht check-update / sht update: compare with the npm registry and update the
// command and the installed service. Talks only to registry.npmjs.org.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const pkg = require('../package.json');

const REGISTRY = `https://registry.npmjs.org/${pkg.name}`;
const ROOT = path.resolve(__dirname, '..');
const SERVICE_APP = '/opt/sht/app';
const UNIT_FILE = process.env.SHT_UNIT_FILE || '/etc/systemd/system/sht.service'; // override only for tests

// semver order: numbers, then a prerelease sorts before its release
function cmp(a, b) {
  const p = (v) => { const [m, pre] = String(v).split('-'); return { n: m.split('.').map(Number), pre: pre || null }; };
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x.n[i] || 0) !== (y.n[i] || 0)) return (x.n[i] || 0) - (y.n[i] || 0);
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, undefined, { numeric: true });
}

// how this copy of sht was installed
function whereAmI() {
  if (ROOT === SERVICE_APP) return 'opt';
  if (fs.existsSync(path.join(ROOT, '.git'))) return 'dev';
  if (ROOT.endsWith(`${path.sep}node_modules${path.sep}${pkg.name}`)) return 'npm';
  return 'other';
}
// npm global prefix this copy lives under: <prefix>/lib/node_modules/<name>
const npmPrefix = () => path.resolve(ROOT, '..', '..', '..');

function serviceVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(SERVICE_APP, 'package.json'), 'utf8')).version; } catch { return null; }
}

async function registry() {
  const res = await fetch(REGISTRY, { headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`npm registry answered ${res.status}`);
  return res.json();
}

async function check(opts = {}) {
  const meta = await registry();
  const current = pkg.version;
  const channel = opts.experimental ? 'experimental' : opts.stable ? 'stable' : current.includes('-') ? 'experimental' : 'stable';
  const tag = channel === 'experimental' ? (meta['dist-tags'].experimental ? 'experimental' : 'latest') : 'latest';
  // on the experimental channel a newer stable also counts
  let latest = meta['dist-tags'][tag];
  if (channel === 'experimental' && meta['dist-tags'].latest && cmp(meta['dist-tags'].latest, latest) > 0) latest = meta['dist-tags'].latest;
  const service = fs.existsSync(UNIT_FILE) ? serviceVersion() : null;
  return {
    channel, latest, current, service, where: whereAmI(),
    dist: meta.versions?.[latest]?.dist,
    commandOutdated: cmp(latest, current) > 0,
    serviceOutdated: !!service && cmp(latest, service) > 0,
  };
}

// Download a release tarball from npm, verify its integrity, unpack it; returns the package dir.
async function fetchRelease(version, dist) {
  const res = await fetch(dist.tarball, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const [alg, want] = String(dist.integrity || '').split('-');
  if (alg !== 'sha512' || crypto.createHash('sha512').update(buf).digest('base64') !== want) throw new Error('integrity check failed: tarball does not match the registry');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sht-update-'));
  fs.writeFileSync(path.join(dir, 'sht.tgz'), buf);
  execFileSync('tar', ['-xzf', path.join(dir, 'sht.tgz'), '-C', dir]);
  const p = path.join(dir, 'package');
  if (JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8')).version !== version) throw new Error('unexpected package version in tarball');
  return p;
}

module.exports = { check, cmp, whereAmI, npmPrefix, fetchRelease, serviceVersion, UNIT_FILE };
