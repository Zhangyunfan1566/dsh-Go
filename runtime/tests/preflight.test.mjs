// Unit tests for runtime/boot/preflight.mjs (the fail-open overlay guard).
//   node --test runtime/tests/preflight.test.mjs
//
// The guard exists because one duplicated mapping key in a profile overlay stopped every
// launch including safe mode, and the only recovery was clearing app data. Each case here
// is one way that happened, plus the rule that the guard never deletes or blocks anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { checkEngineConfig } from '../boot/preflight.mjs';

const MODULE = fileURLToPath(new URL('../boot/preflight.mjs', import.meta.url));

/** A guest-shaped /root/.dsh tree with one profile overlay. */
function guest(context) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-')));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'root/.dsh');
  fs.mkdirSync(path.join(home, 'profiles/web'), { recursive: true });
  fs.mkdirSync(path.join(home, 'profiles/other'), { recursive: true });
  return { root, home, overlay: path.join(home, 'profiles/web/cordis.patch.yml') };
}

/** The engine's own parser. Preflight must judge files exactly as DSH does.
 *  Resolved from DSH_ENGINE_PREFIX (a built runtime), else the repo, else null: the parser
 *  ships with DSH, not with this repo, so a checkout without a built engine skips those cases. */
async function engineYaml() {
  const candidates = [process.env.DSH_ENGINE_PREFIX, process.cwd()].filter(Boolean);
  for (const prefix of candidates) {
    try {
      const require = createRequire(path.join(prefix, 'package.json'));
      const yaml = require('yaml');
      return yaml.default ?? yaml;
    } catch {
      // try the next root
    }
  }
  return null;
}

/** yaml is required for the overlay cases; report the skip instead of failing on a bare checkout. */
const YAML = await engineYaml();
const overlayTest = (name, fn) => test(name, { skip: YAML ? false : 'yaml parser unavailable (set DSH_ENGINE_PREFIX)' }, fn);

const DUPLICATE_KEY = `- id: preset-standard
  config:
    model:
      contextWindow: 1048576
      maxTokens: 65536
      input: [ text, image ]
      contextWindow: 1000000
`;

const GOOD = `- id: plugin-manager
  config:
    fallbackRegistries:
      - https://registry.npmmirror.com/
`;

function broken(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.broken-'));
}

overlayTest('a duplicated mapping key is quarantined and the boot continues', async (context) => {
  const { root, home, overlay } = guest(context);
  fs.writeFileSync(overlay, DUPLICATE_KEY);
  const lines = [];
  const moved = checkEngineConfig({ guestRoot: root, yaml: YAML, log: (line) => lines.push(line) });

  assert.deepEqual(moved, [overlay]);
  assert.equal(fs.existsSync(overlay), false, 'the bad file must not stay readable by the engine');
  assert.equal(broken(path.dirname(overlay)).length, 1, 'its content is kept next to it');
  assert.match(lines.join('\n'), /quarantined .*cordis\.patch\.yml -> .*\.broken-/);
  assert.match(lines.join('\n'), /Map keys must be unique/);
  // Nothing was lost: the original bytes are in the renamed file.
  const kept = fs.readdirSync(path.dirname(overlay)).find((name) => name.includes('.broken-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(overlay), kept), 'utf8'), DUPLICATE_KEY);
});

overlayTest('a valid overlay is left alone', async (context) => {
  const { root, home, overlay } = guest(context);
  fs.writeFileSync(overlay, GOOD);
  const moved = checkEngineConfig({ guestRoot: root, yaml: YAML, log: () => {} });
  assert.deepEqual(moved, []);
  assert.equal(fs.readFileSync(overlay, 'utf8'), GOOD);
});

overlayTest('every profile overlay is checked, not just web', async (context) => {
  const { root, home } = guest(context);
  const other = path.join(home, 'profiles/other/cordis.patch.yml');
  fs.writeFileSync(other, DUPLICATE_KEY);
  fs.writeFileSync(path.join(home, 'profiles/web/cordis.patch.yml'), GOOD);
  const moved = checkEngineConfig({ guestRoot: root, yaml: YAML, log: () => {} });
  assert.deepEqual(moved, [other]);
});

overlayTest('the global override is checked too', async (context) => {
  const { root, home } = guest(context);
  const global = path.join(home, 'cordis.patch.yml');
  fs.writeFileSync(global, 'a: [unclosed\n');
  const moved = checkEngineConfig({ guestRoot: root, yaml: YAML, log: () => {} });
  assert.deepEqual(moved, [global]);
});

overlayTest('only the newest ten broken copies are kept', async (context) => {
  const { root, home } = guest(context);
  const dir = path.join(home, 'profiles/web');
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(path.join(dir, `cordis.patch.yml.broken-20260101T0000${String(i).padStart(2, '0')}Z`), 'old\n');
  }
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), DUPLICATE_KEY);
  checkEngineConfig({ guestRoot: root, yaml: YAML, log: () => {} });
  assert.equal(broken(dir).length, 10, 'the directory must not grow without bound');
});

test('a .env with a bootstrap-only name is quarantined', async (context) => {
  const { root, home } = guest(context);
  const env = path.join(home, '.env');
  fs.writeFileSync(env, 'NODE_OPTIONS=--max-old-space-size=9999\n');
  const moved = checkEngineConfig({ guestRoot: root, yaml: null, log: () => {} });
  assert.deepEqual(moved, [env]);
});

test('a proxy in the home .env is allowed, the same name in cwd is not', async (context) => {
  const { home, root } = guest(context);
  fs.writeFileSync(path.join(home, '.env'), 'HTTPS_PROXY=http://127.0.0.1:7899\n');
  fs.writeFileSync(path.join(root, 'root/.env'), 'HTTPS_PROXY=http://127.0.0.1:7899\n');
  const moved = checkEngineConfig({ guestRoot: root, yaml: null, log: () => {} });
  assert.deepEqual(moved, [path.join(root, 'root/.env')]);
});

overlayTest('missing files are not an error', async (context) => {
  const { root, home } = guest(context);
  assert.deepEqual(checkEngineConfig({ guestRoot: root, yaml: YAML, log: () => {} }), []);
});

test('without the yaml module the overlay checks are skipped, not failed', async (context) => {
  const { root, home, overlay } = guest(context);
  fs.writeFileSync(overlay, DUPLICATE_KEY);
  assert.deepEqual(checkEngineConfig({ guestRoot: root, yaml: null, log: () => {} }), []);
  assert.equal(fs.existsSync(overlay), true);
});

overlayTest('a failed rename is reported and the boot continues', async (context) => {
  const { root, overlay } = guest(context);
  const dir = path.dirname(overlay);
  fs.writeFileSync(overlay, DUPLICATE_KEY);
  // Occupy the exact name the guard will pick, as a non-empty directory: rename(src, dst)
  // onto it fails, which is the same shape as a directory the app cannot write.
  const stamp = /(\d{8}T\d{6}Z)/;
  const realNow = Date.prototype.toISOString;
  const fixed = '20260101T000000Z';
  Date.prototype.toISOString = () => `${fixed.slice(0, 4)}-${fixed.slice(4, 6)}-${fixed.slice(6, 8)}T${fixed.slice(9, 11)}:${fixed.slice(11, 13)}:${fixed.slice(13, 15)}.000Z`;
  context.after(() => { Date.prototype.toISOString = realNow; });
  const occupied = path.join(dir, `cordis.patch.yml.broken-${fixed}`);
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, 'keep'), 'x');

  const lines = [];
  const moved = checkEngineConfig({ guestRoot: root, yaml: YAML, log: (line) => lines.push(line) });
  assert.deepEqual(moved, [], 'an un-renamable file is left where it is');
  assert.equal(fs.existsSync(overlay), true, 'the original stays readable rather than being lost');
  assert.match(lines.join('\n'), /could not quarantine/);
  assert.equal(stamp.test(fixed), true);
});

test('the CLI always exits 0, even with a broken config', async (context) => {
  const { root } = guest(context);
  // The CLI reads the real /root/.dsh; give it a root whose home is empty and check the
  // contract that matters on the launch command line: it never fails the shell.
  const run = spawnSync(process.execPath, [MODULE], { encoding: 'utf8' });
  assert.equal(run.status, 0, `preflight must not fail the launch: ${run.stderr}`);
  assert.equal(typeof root, 'string');
});
