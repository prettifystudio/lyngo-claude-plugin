// The project's own formatter on the files a run wrote (formatFiles in bin/lyngo).
// Fake tools in node_modules/.bin and vendor/bin record their arguments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lyngo');
const { formatFiles, detectFormatters } = createRequire(import.meta.url)(BIN);

function project(files = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'lyngo-fmt-'));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(top, p)), { recursive: true });
    fs.writeFileSync(path.join(top, p), c);
  }
  return top;
}
// A fake tool: writes its arguments, one call per line, to <top>/<name>.log; exits with code, after sleep seconds.
function tool(top, dir, name, { code = 0, sleep = 0 } = {}) {
  const p = path.join(top, dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `#!/bin/sh\n${sleep ? `sleep ${sleep}\n` : ''}echo "$*" >> "${path.join(top, name + '.log')}"\necho noise\nexit ${code}\n`, { mode: 0o755 });
}
const calls = (top, name) => { try { return fs.readFileSync(path.join(top, name + '.log'), 'utf8').trim().split('\n'); } catch { return []; } };
const SRC = { 'resources/js/a.tsx': 'x', 'resources/js/b.ts': 'x', 'lang/fr.json': '{}', 'app/A.php': '<?php', 'resources/views/w.blade.php': 'x', 'resources/js/c.svelte': 'x' };
const written = Object.keys(SRC).sort();

test('vp formats the JS files when vite.config has fmt; Pint formats PHP, never a Blade view', () => {
  const top = project({ ...SRC, 'vite.config.ts': 'export default defineConfig({ fmt: { tabWidth: 4 } });', 'composer.json': JSON.stringify({ 'require-dev': { 'laravel/pint': '^1' } }), 'pint.json': '{}' });
  tool(top, 'node_modules/.bin', 'vp');
  tool(top, 'node_modules/.bin', 'prettier');
  tool(top, 'vendor/bin', 'pint');
  fs.writeFileSync(path.join(top, '.prettierrc'), '{}');
  assert.deepEqual(formatFiles(top, written), ['Formatted 3 files with vp.', 'Formatted 1 file with pint.']);
  assert.deepEqual(calls(top, 'vp'), ['fmt --write --no-error-on-unmatched-pattern lang/fr.json resources/js/a.tsx resources/js/b.ts']);
  assert.deepEqual(calls(top, 'prettier'), [], 'the first configured tool only');
  assert.deepEqual(calls(top, 'pint'), ['app/A.php']);
});

test('detection order and config: vp, Biome, Prettier, oxfmt; a binary without a config is never run', () => {
  const pick = (files) => {
    const top = project({ ...SRC, ...files });
    for (const t of ['vp', 'biome', 'prettier', 'oxfmt']) tool(top, 'node_modules/.bin', t);
    return detectFormatters(top, written).plans.map((p) => `${p.tool} ${p.args.join(' ')}: ${p.files.join(',')}`);
  };
  assert.deepEqual(pick({}), [], 'binaries only: nothing runs');
  assert.deepEqual(pick({ 'vite.config.ts': 'export default {}' }), [], 'a vite config without fmt');
  assert.deepEqual(pick({ 'biome.json': '{}', '.prettierrc': '{}' }), ['biome format --write --no-errors-on-unmatched: lang/fr.json,resources/js/a.tsx,resources/js/b.ts']);
  assert.deepEqual(pick({ '.prettierrc': '{}' }), ['prettier --write --ignore-unknown: lang/fr.json,resources/js/a.tsx,resources/js/b.ts,resources/js/c.svelte']);
  assert.deepEqual(pick({ 'package.json': JSON.stringify({ prettier: { semi: false } }) }).map((l) => l.split(' ')[0]), ['prettier']);
  assert.deepEqual(pick({ 'package.json': JSON.stringify({ devDependencies: { prettier: '^3' } }) }).map((l) => l.split(' ')[0]), ['prettier']);
  assert.deepEqual(pick({ '.oxfmtrc.json': '{}' }).map((l) => l.split(':')[0]), ['vp fmt --write --no-error-on-unmatched-pattern'], 'vp reads the oxfmt config');
  // A configured tool that is not installed is skipped for the next one.
  const top = project({ ...SRC, 'biome.json': '{}', '.prettierrc': '{}' });
  tool(top, 'node_modules/.bin', 'prettier');
  assert.deepEqual(detectFormatters(top, written).plans.map((p) => p.tool), ['prettier']);
});

test('Pint runs only when composer.json lists laravel/pint and the project configures or scripts it', () => {
  const pint = (files) => {
    const top = project({ 'app/A.php': '<?php', ...files });
    tool(top, 'vendor/bin', 'pint');
    return detectFormatters(top, ['app/A.php']).plans.map((p) => p.tool);
  };
  assert.deepEqual(pint({ 'pint.json': '{}' }), [], 'not listed in composer.json');
  assert.deepEqual(pint({ 'composer.json': JSON.stringify({ 'require-dev': { 'laravel/pint': '^1' } }) }), [], 'listed, but no pint.json and no script');
  assert.deepEqual(pint({ 'composer.json': JSON.stringify({ 'require-dev': { 'laravel/pint': '^1' } }), 'pint.json': '{}' }), ['pint']);
  assert.deepEqual(pint({ 'composer.json': JSON.stringify({ require: { 'laravel/pint': '^1' }, scripts: { lint: ['pint --parallel'] } }) }), ['pint']);
  const top = project({ 'app/A.php': '<?php', 'composer.json': JSON.stringify({ 'require-dev': { 'laravel/pint': '^1' } }), 'pint.json': '{}' });
  assert.deepEqual(detectFormatters(top, ['app/A.php']).plans, [], 'not installed in vendor/bin');
});

test('long file lists go in batches of 100', () => {
  const files = Array.from({ length: 250 }, (_, i) => `resources/js/f${i}.ts`);
  const top = project({ ...Object.fromEntries(files.map((f) => [f, 'x'])), '.prettierrc': '{}' });
  tool(top, 'node_modules/.bin', 'prettier');
  assert.deepEqual(formatFiles(top, files), ['Formatted 250 files with prettier.']);
  assert.deepEqual(calls(top, 'prettier').map((l) => l.split(' ').length - 2), [100, 100, 50]);
});

test('a failure, a time out or no time left keeps the files and prints one line with the project\'s script', () => {
  const top = project({ 'resources/js/a.ts': 'x', '.prettierrc': '{}', 'package.json': JSON.stringify({ scripts: { 'check:fix': 'vp check --fix', format: 'prettier --write .' } }) });
  tool(top, 'node_modules/.bin', 'prettier', { code: 2 });
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts']), ['Your formatter was not run on the 1 file Lyngo changed: run npm run format.']);
  fs.writeFileSync(path.join(top, 'pnpm-lock.yaml'), '');
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts'], { until: Date.now() + 1000 }), ['Your formatter was not run on the 1 file Lyngo changed: run pnpm run format.'], 'no time left: not called');
  assert.equal(calls(top, 'prettier').length, 1);
  // A tool that runs past its time limit is stopped (the limit here: the 6 s left).
  const slow = project({ 'resources/js/a.ts': 'x', '.prettierrc': '{}' });
  tool(slow, 'node_modules/.bin', 'prettier', { sleep: 30 });
  const start = Date.now();
  assert.deepEqual(formatFiles(slow, ['resources/js/a.ts'], { until: Date.now() + 6000 }), ['Your formatter was not run on the 1 file Lyngo changed.']);
  assert.ok(Date.now() - start < 15000);
});

test('no formatter: a line only when the project has a script that formats; --no-format, LYNGO_NO_FORMAT and --dry run nothing', () => {
  const top = project({ 'resources/js/a.ts': 'x', 'app/A.php': '<?php' });
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts', 'app/A.php']), []);
  fs.writeFileSync(path.join(top, 'composer.json'), JSON.stringify({ scripts: { lint: 'pint' } }));
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts', 'app/A.php']), ['Your formatter was not run on the 1 file Lyngo changed: run composer lint.']);
  fs.writeFileSync(path.join(top, '.prettierrc'), '{}');
  tool(top, 'node_modules/.bin', 'prettier');
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts'], { opts: { 'no-format': true } }), []);
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts'], { opts: { dry: true } }), []);
  process.env.LYNGO_NO_FORMAT = '1';
  try { assert.deepEqual(formatFiles(top, ['resources/js/a.ts']), []); } finally { delete process.env.LYNGO_NO_FORMAT; }
  assert.deepEqual(calls(top, 'prettier'), []);
  assert.deepEqual(formatFiles(top, ['resources/js/a.ts', 'resources/js/gone.ts']), ['Formatted 1 file with prettier.'], 'a file the run deleted is not passed');
});
