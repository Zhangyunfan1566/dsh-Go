// dsh-app-preflight — fail-open guard that runs inside the guest right before `dsh web`.
//
// Why this exists: DSH parses /root/.dsh/cordis.patch.yml and every
// profiles/*/cordis.patch.yml as YAML overlays and exits on the first parse error
// (fail-closed). A single duplicated mapping key made the engine unusable, and safe mode
// re-parses the same files, so the only way out was clearing app data. This script renames
// such files aside before the engine can read them. It never deletes anything and it never
// blocks the boot: on any unexpected problem it logs and lets the launch continue.
//
// It is invoked from the launch command itself (runtime/lib/rtbuild.py launch_template), so
// it covers every launch mode (proot / direct / tawcroot) and the safe profile too.
// Output goes to stdout, which the app forwards as `[dsh-app] ...` log lines.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const DSH_HOME = '/root/.dsh';

// Bootstrap-only names: DSH refuses to start when a .env sets one of them.
// Keep in sync with SafeMode.kt (BOOTSTRAP_NAMES / BOOTSTRAP_PREFIXES / HOME_PROXY_NAMES).
const BOOTSTRAP_NAMES = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'SHELL', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS',
  'PERL5OPT', 'PERL5LIB', 'PYTHONSTARTUP', 'PYTHONPATH', 'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'PYTHONHOME', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF',
  'GIT_PAGER', 'GIT_EDITOR', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT', 'EDITOR', 'VISUAL', 'PAGER', 'BROWSER', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_SEARCH_BASE_URL',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_TLS_REJECT_UNAUTHORIZED',
]);
const BOOTSTRAP_PREFIXES = ['DSH_', 'XDG_', 'DYLD_', 'BASH_FUNC_'];
// The $DSH_HOME/.env may point DSH at a proxy; the guest cwd .env may not.
const HOME_PROXY_NAMES = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
const ENV_NAME = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/;

const KEEP_BROKEN = 10;
const BROKEN = '.broken-';

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** File text, or null when there is nothing to vet. Absent is normal; unreadable is not. */
function readText(file, log) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      log(`[dsh-app] preflight: could not read ${file} (${e?.code || e}); left in place`);
    }
    return null;
  }
}

/** Where the engine reads overlays, as host paths under the rootfs. */
function overlayPaths(guestRoot) {
  const home = path.join(guestRoot, DSH_HOME);
  const found = [path.join(home, 'cordis.patch.yml')];
  const profiles = path.join(home, 'profiles');
  let names = [];
  try {
    names = fs.readdirSync(profiles);
  } catch {
    return found;
  }
  for (const name of names.sort()) {
    const file = path.join(profiles, name, 'cordis.patch.yml');
    try {
      if (fs.statSync(file).isFile()) found.push(file);
    } catch {
      // no overlay for this profile
    }
  }
  return found;
}

/** Parse result for a patch layer: null when it is fine, else a short reason. */
function patchError(yaml, text) {
  try {
    const doc = yaml.parseDocument(text);
    const errors = doc?.errors ?? [];
    if (errors.length === 0) return null;
    const first = errors[0];
    return `${first.name || 'YAMLException'}: ${first.message}`;
  } catch (e) {
    return `${e?.name || 'YAMLException'}: ${e?.message || e}`;
  }
}

/** Names in a .env that DSH refuses to start with. */
function launchOnlyNames(text, home) {
  const names = [];
  for (const line of text.split('\n')) {
    const m = ENV_NAME.exec(line);
    if (!m) continue;
    const upper = m[1].toUpperCase();
    const bootstrap = BOOTSTRAP_NAMES.has(upper) || BOOTSTRAP_PREFIXES.some((p) => upper.startsWith(p));
    if (bootstrap && !(home && HOME_PROXY_NAMES.has(upper))) names.push(m[1]);
  }
  return [...new Set(names)];
}

/** Rename `file` to `<name>.broken-<ts>`, keeping only the newest KEEP_BROKEN siblings. */
function quarantine(file, reason, log) {
  const dir = path.dirname(file);
  const target = path.join(dir, `${path.basename(file)}${BROKEN}${stamp()}`);
  try {
    fs.renameSync(file, target);
  } catch (e) {
    log(`[dsh-app] preflight: could not quarantine ${file} (${e?.code || e}); starting anyway`);
    return false;
  }
  log(`[dsh-app] preflight: quarantined ${file} -> ${path.basename(target)} (${reason})`);
  prune(dir, `${path.basename(file)}${BROKEN}`, log);
  return true;
}

function prune(dir, prefix, log) {
  let broken = [];
  try {
    broken = fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
  } catch {
    return;
  }
  for (const name of broken.slice(0, Math.max(0, broken.length - KEEP_BROKEN))) {
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch (e) {
      log(`[dsh-app] preflight: could not remove old ${name} (${e?.code || e})`);
    }
  }
}

/**
 * Quarantine invalid engine config. Returns the quarantined guest paths.
 * `yaml` is the parser module the engine itself uses; without it only the .env checks run.
 */
export function checkEngineConfig({ guestRoot = '', yaml = null, log = (line) => console.log(line) } = {}) {
  const moved = [];
  if (yaml) {
    for (const file of overlayPaths(guestRoot)) {
      const text = readText(file, log);
      if (text === null) continue;
      const reason = patchError(yaml, text);
      if (reason && quarantine(file, reason, log)) moved.push(file);
    }
  }
  const envs = [
    [path.join(guestRoot, DSH_HOME, '.env'), true],
    [path.join(guestRoot, '/root/.env'), false],
  ];
  for (const [file, home] of envs) {
    const text = readText(file, log);
    if (text === null) continue;
    const names = launchOnlyNames(text, home);
    if (names.length > 0 && quarantine(file, `sets ${names.join(', ')}`, log)) moved.push(file);
  }
  return moved;
}

function main() {
  let yaml = null;
  try {
    yaml = createRequire('/opt/dsh/preflight.cjs')('yaml');
  } catch (e) {
    console.log(`[dsh-app] preflight: yaml module unavailable (${e?.code || e}); overlay checks skipped`);
  }
  try {
    checkEngineConfig({ yaml });
  } catch (e) {
    console.log(`[dsh-app] preflight: ${e?.name || 'error'}: ${e?.message || e}; starting anyway`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
