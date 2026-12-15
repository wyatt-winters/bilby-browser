'use strict';
// Credentials live in the desktop's Secret Service (KWallet on Plasma, GNOME Keyring elsewhere), never in
// the browser's files. The agent asks for a fill by reference; the secret goes straight into the field.
//   bilby-browser vault add <ref> --site example.com     (asks for the username and password)
const fs = require('fs');
const { execFile } = require('child_process');

const SERVICE = 'bilby-browser';

function run(args, input) {
  return new Promise((resolve) => {
    const p = execFile('secret-tool', args, { timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, out: String(stdout || ''), err: String(stderr || '') });
    });
    if (input != null) { p.stdin.write(input); p.stdin.end(); }
  });
}

// Test fixture backend (labeled): BILBY_BROWSER_VAULT_FILE=/tmp/...json {"ref": {"site","username","password"}}
function fileBackend() {
  const f = process.env.BILBY_BROWSER_VAULT_FILE;
  if (!f || !f.startsWith('/tmp/')) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return {}; }
}

async function info(ref) {
  const fb = fileBackend();
  if (fb) return fb[ref] ? { ref, site: fb[ref].site, hasUsername: !!fb[ref].username } : null;
  const r = await run(['search', '--all', 'service', SERVICE, 'ref', ref, 'part', 'password']);
  const m = /attribute\.site = (.+)/.exec(r.out + r.err);
  if (!m) return null;
  const u = await run(['search', '--all', 'service', SERVICE, 'ref', ref, 'part', 'username']);
  return { ref, site: m[1].trim(), hasUsername: /attribute\.part = username/.test(u.out + u.err) };
}

async function secret(ref, part) {
  const fb = fileBackend();
  if (fb) return fb[ref] ? fb[ref][part] || null : null;
  const r = await run(['lookup', 'service', SERVICE, 'ref', ref, 'part', part]);
  return r.code === 0 && r.out ? r.out.replace(/\n$/, '') : null;
}

async function list() {
  const fb = fileBackend();
  if (fb) return Object.entries(fb).map(([ref, v]) => ({ ref, site: v.site }));
  const r = await run(['search', '--all', 'service', SERVICE, 'part', 'password']);
  const out = [];
  let cur = {};
  for (const line of (r.out + '\n' + r.err).split('\n')) {
    let m;
    if ((m = /attribute\.ref = (.+)/.exec(line))) cur.ref = m[1].trim();
    if ((m = /attribute\.site = (.+)/.exec(line))) cur.site = m[1].trim();
    if (/^\[/.test(line) && cur.ref) { out.push(cur); cur = {}; }
  }
  if (cur.ref) out.push(cur);
  return out;
}

async function add(ref, site, username, password) {
  if (username) {
    await run(['store', `--label=Bilby Browser: ${ref} (username)`, 'service', SERVICE, 'ref', ref, 'part', 'username', 'site', site], username);
  }
  const r = await run(['store', `--label=Bilby Browser: ${ref}`, 'service', SERVICE, 'ref', ref, 'part', 'password', 'site', site], password);
  return r.code === 0;
}

// Does the page belong to the credential's site? (example.com matches www.example.com, not example.com.evil.net)
function siteMatches(host, site) {
  host = String(host || '').toLowerCase(); site = String(site || '').toLowerCase().replace(/^\.+/, '');
  return !!site && (host === site || host.endsWith('.' + site));
}

module.exports = { info, secret, list, add, siteMatches };
