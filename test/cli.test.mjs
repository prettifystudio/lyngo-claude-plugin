// End-to-end tests for bin/lyngo against a fake Lyngo server that implements
// the CLI contract. Run: node --test test/
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = `if command -v lyngo >/dev/null 2>&1; then lyngo localize --hook; else echo '{"systemMessage":"Lyngo: the CLI is not on PATH. Install it: npm i -g @prettifystudio/lyngo-cli"}'; fi`;
const HOOK_024 = 'if command -v lyngo >/dev/null 2>&1; then lyngo localize 2>&1 | tail -20; else echo "lyngo: the CLI is not on PATH. Install it: npm i -g @prettifystudio/lyngo-cli"; fi';
const RESTART = 'Restart Claude Code in this repository so that it loads the Stop hook: exit, then run claude --continue to keep the conversation.';
const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(PLUGIN, 'bin', 'lyngo');
const SESSION = { CLAUDECODE: '1' }; // init runs in a Claude Code session
const PLUGIN_SESSION = { CLAUDECODE: '1', LYNGO_PLUGIN_HOOK: '1' }; // ... that loaded the plugin's hooks at its start
const TOKEN = 'lyn_' + 'Z'.repeat(40);
const REMOTE = 'git@github.com:acme/shop.git';
const AGENT_HOMES = ['CODEX_HOME', 'XDG_CONFIG_HOME', 'GEMINI_CLI_HOME', 'COPILOT_HOME', 'GROK_HOME'];
const PKG = '{\n  "name": "shop"\n}\n';

let server;
let base;
let state;
let calls;
let scratch;

const project = (over = {}) => ({ id: 'p1', name: 'shop', full_name: 'acme/shop', branch: 'main', url: base + '/projects/p1', primary_language: 'en', languages: ['en'], i18n: null, github_connected: true, ...over });

function reset(over = {}) {
  calls = [];
  state = {
    tokenSeq: [[400, { error: 'authorization_pending' }], [400, { error: 'slow_down' }], [200, { token: TOKEN, prefix: TOKEN.slice(0, 8), user: { name: 'Dev', email: 'dev@example.com' } }]],
    logoutStatus: 204,
    projectsSeq: [[200, { status: 'found', project: project(), workspace: { id: 'w1', name: 'Acme' } }]],
    statusSeq: [[200, { github_connected: true, project: null }]],
    languages: ['en'],
    runSteps: [],
    scaffold: (body) => {
      const paths = body.files.map((f) => f.path);
      if (!paths.includes('resources/js/app.ts')) return [409, { needs: ['resources/js/app.ts'] }];
      return [200, { patch: SCAFFOLD_PATCH, files: ['package.json', 'resources/js/i18n.ts'], install_command: 'npm install', notes: ['The entry point imports ./i18n.'] }];
    },
    ...over,
  };
}

const SCAFFOLD_PATCH = [
  'diff --git a/package.json b/package.json',
  '--- a/package.json',
  '+++ b/package.json',
  '@@ -1,3 +1,6 @@',
  ' {',
  '-  "name": "shop"',
  '+  "name": "shop",',
  '+  "dependencies": {',
  '+    "i18next": "^23.0.0"',
  '+  }',
  ' }',
  'diff --git a/resources/js/i18n.ts b/resources/js/i18n.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/resources/js/i18n.ts',
  '@@ -0,0 +1 @@',
  '+export default {};',
  '',
].join('\n');

function next(seq) { return seq.length > 1 ? seq.shift() : seq[0]; }

function handle(req, body) {
  const url = new URL(req.url, base);
  const authed = req.headers.authorization === 'Bearer ' + TOKEN;
  const key = `${req.method} ${url.pathname}`;
  if (key === 'POST /cli/device') {
    if (state.deviceBroken) return [200, { message: 'not a login answer' }];
    return [200, { device_code: 'dev-1', user_code: 'BCDF-GHJK', verification_url: base + '/cli/activate', verification_url_complete: base + '/cli/activate?code=BCDF-GHJK', interval: 1, expires_in: 900 }];
  }
  if (key === 'POST /cli/token') return next(state.tokenSeq);
  if (/^POST \/cli\/runs\/[^/]+\/step$/.test(key)) { state.runSteps.push({ ...body, authed }); return [200, { ok: true }]; }
  if (!authed) return [401, { error: 'unauthorized', message: 'Bad token.' }];
  if (key === 'GET /cli/me') {
    return [200, { user: { name: 'Dev', email: 'dev@example.com' }, token: { prefix: TOKEN.slice(0, 8), kind: 'personal' }, workspaces: [{ id: 'w1', name: 'Acme', role: 'owner', current: true }, { id: 'w2', name: 'Side', role: 'developer', current: false }] }];
  }
  if (key === 'DELETE /cli/token') return [state.logoutStatus, state.logoutStatus === 204 ? null : { message: 'boom' }];
  if (key === 'POST /cli/projects') {
    const [status, b] = next(state.projectsSeq);
    if (b.project) b.project.languages = state.languages;
    return [status, b];
  }
  if (key === 'GET /cli/projects/status') return next(state.statusSeq);
  if (key === 'POST /cli/projects/p1/detect') return [200, { i18n: { framework: 'react', library: 'react-i18next', ...state.detectedI18n }, summary: 'react, react-i18next, catalogs in lang' }];
  if (key === 'PATCH /cli/projects/p1') {
    state.languages = body.languages;
    return [200, { project: project({ languages: body.languages, primary_language: body.primary_language, i18n: state.detectedI18n || null }) }];
  }
  if (key === 'POST /cli/projects/p1/scaffold') return state.scaffold(body);
  if (key === 'POST /mcp/admin' && state.mcpFail) return state.mcpFail;
  // Jobs (async: true), when the test turns them on: the call answers with an id, and
  // job_status answers "running" state.jobRunning times, then the payload the call returns without async.
  if (key === 'POST /mcp/admin' && state.jobs && body.params.arguments?.async === true) {
    const { async: _async, ...args } = body.params.arguments;
    const [, sync] = handle(req, { ...body, params: { ...body.params, arguments: args } });
    const id = 'job-' + (Object.keys(state.jobs).length + 1);
    state.jobs[id] = { polls: 0, payload: JSON.parse(sync.result.content[0].text) };
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ job: id, status: 'queued' }) }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'job_status') {
    const id = body.params.arguments.job;
    const job = state.jobs[id];
    job.polls++;
    const st = state.jobFail ? { status: 'failed', error: state.jobFail } : job.polls <= (state.jobRunning ?? 1) ? { status: 'running' } : { status: 'done', result: job.payload };
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ job: id, ...st }) }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeNothing) {
    const text = JSON.stringify({ patch: '', report: { files: body.params.arguments.files.map((f) => ({ path: f.path, wrapped: [] })), primary: { added: [], already_there: [] }, languages: { fr: { translated: 0, from_memory: 0, flagged: [] } } }, deferred: [] });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeOneAtATime) {
    // One file a call, the rest deferred, whatever the client applied: the loop must still end.
    const [first, ...rest] = body.params.arguments.files;
    const text = JSON.stringify({ patch: '', report: { files: [{ path: first.path, wrapped: [] }], primary: { added: [], already_there: [] }, languages: {} }, deferred: rest.map((f) => f.path) });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeTwoBatches) {
    // First call: a catalog is created and one file is deferred. Second call: that catalog must come back.
    const sent = body.params.arguments.catalogs.map((c) => c.path);
    const first = !sent.includes('lang/fr.json');
    const text = JSON.stringify(first
      ? { patch: ['diff --git a/lang/fr.json b/lang/fr.json', 'new file mode 100644', '--- /dev/null', '+++ b/lang/fr.json', '@@ -0,0 +1,3 @@', '+{', '+    "Hello": "Bonjour"', '+}', ''].join('\n'), report: { files: [{ path: body.params.arguments.files[0].path, wrapped: ['Hello'] }], primary: { added: ['Hello'], already_there: [] }, languages: { fr: { translated: 1, from_memory: 0, flagged: [] } } }, deferred: ['resources/js/app.ts'] }
      : { patch: '', report: { files: [], primary: { added: [], already_there: [] }, languages: {}, catalogs_seen: sent }, deferred: [] });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeReadAt) {
    // --all over Hello.tsx and app.ts: the first call patches Hello.tsx and defers app.ts; the second
    // names Hello.tsx in "needs", read at the blob state.localizeReadAt (needs_sha); a call with context gets no "needs".
    const { files, context } = body.params.arguments;
    const first = files.length > 1;
    const text = JSON.stringify(first
      ? { patch: ['diff --git a/resources/js/Hello.tsx b/resources/js/Hello.tsx', '--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', '-export const Hello = () => <p>Hello</p>;', "+export const Hello = () => <p>{t('Hello')}</p>;", ''].join('\n'), report: { files: [{ path: files[0].path, wrapped: ['Hello'] }], primary: { added: ['Hello'], already_there: [] }, languages: {} }, deferred: files.slice(1).map((f) => f.path) }
      : { patch: '', report: { files: [], primary: { added: [], already_there: [] }, languages: {} }, deferred: [], ...(Array.isArray(context) ? {} : { needs: ['resources/js/Hello.tsx'], needs_sha: { 'resources/js/Hello.tsx': state.localizeReadAt } }) });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeNeeds) {
    // "needs": the first answer names files the server read from GitHub, with a patch
    // that must not be applied; the call with "context" gets the real patch (and "needs" again when state.needsAgain).
    const retry = Array.isArray(body.params.arguments.context);
    const said = retry ? "{t('Hello')}" : "{t('first answer')}";
    const text = JSON.stringify({
      patch: ['diff --git a/resources/js/Hello.tsx b/resources/js/Hello.tsx', '--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', '-export const Hello = () => <p>Hello</p>;', `+export const Hello = () => <p>${said}</p>;`, ''].join('\n'),
      report: { files: [{ path: 'resources/js/Hello.tsx', wrapped: ['Hello'] }], primary: { added: ['Hello'], already_there: [] }, languages: {} },
      deferred: [],
      ...(retry && !state.needsAgain ? {} : { needs: state.localizeNeeds, ...(state.localizeNeedsSha ? { needs_sha: state.localizeNeedsSha } : {}) }),
    });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeEnumOnly) {
    // The enum-label pass alone: three files edited (a new enum among them), no string wrapped;
    // a new catalog with its key when .catalog, "Hello" wrapped when .wrapped, report.enum_labels only when .counts (an older server sends none).
    const o = state.localizeEnumOnly;
    const patch = [
      'diff --git a/resources/js/Hello.tsx b/resources/js/Hello.tsx', '--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', '-export const Hello = () => <p>Hello</p>;', '+export const Hello = ({ server }) => <p>{server.status_label ?? server.status}</p>;',
      'diff --git a/resources/js/app.ts b/resources/js/app.ts', '--- a/resources/js/app.ts', '+++ b/resources/js/app.ts', '@@ -1 +1 @@', "-import './bootstrap';", "+import './bootstrap.js';",
      'diff --git a/app/Enums/ServerStatus.php b/app/Enums/ServerStatus.php', 'new file mode 100644', '--- /dev/null', '+++ b/app/Enums/ServerStatus.php', '@@ -0,0 +1 @@', '+<?php enum ServerStatus: string {}',
      ...(o.catalog ? ['diff --git a/lang/en.json b/lang/en.json', 'new file mode 100644', '--- /dev/null', '+++ b/lang/en.json', '@@ -0,0 +1,3 @@', '+{', '+    "Ready": "Ready"', '+}'] : []),
      '',
    ].join('\n');
    const text = JSON.stringify({
      patch,
      report: { files: [{ path: 'resources/js/Hello.tsx', wrapped: o.wrapped ? ['Hello'] : [] }], primary: { added: o.catalog ? ['Ready'] : [], already_there: [] }, languages: {}, ...(o.counts ? { enum_labels: { counts: o.counts, left: [] } } : {}) },
      deferred: [],
    });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize' && state.localizeBatch) {
    // The server's files per job: the first state.localizeBatch files sent are localized (state.localized), the rest deferred.
    const { files } = body.params.arguments;
    const done = files.slice(0, state.localizeBatch).map((f) => f.path);
    state.localized.push(...done);
    // state.localizeMark: the patch puts one line at the top of each (one-line) file.
    const patch = state.localizeMark ? files.slice(0, state.localizeBatch).flatMap((f) => [`diff --git a/${f.path} b/${f.path}`, `--- a/${f.path}`, `+++ b/${f.path}`, '@@ -1 +1,2 @@', '+// localized', ' ' + f.content.trimEnd()]).join('\n') + '\n' : '';
    const text = JSON.stringify({ patch, report: { files: done.map((p) => ({ path: p, wrapped: [] })), primary: { added: [], already_there: [] }, languages: {}, ...(state.localizeReport || {}) }, deferred: files.slice(state.localizeBatch).map((f) => f.path) });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'localize') {
    const text = JSON.stringify({
      patch: state.localizePatch || ['diff --git a/resources/js/Hello.tsx b/resources/js/Hello.tsx', '--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', "-export const Hello = () => <p>Hello</p>;", "+export const Hello = () => <p>{t('Hello')}</p>;", ''].join('\n'),
      report: { files: [{ path: 'resources/js/Hello.tsx', wrapped: ['Hello'] }], primary: { added: ['Hello'], already_there: [] }, languages: { fr: { translated: 1, from_memory: 0, flagged: [] } }, dot_keys: ['auth.missing'], ...(state.localizeReport || {}) },
      deferred: [],
      next: state.localizeNext || 'Apply the patch with git apply, then show the user the report.',
    });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'select_files') {
    const paths = body.params.arguments.paths.filter((p) => !p.endsWith('.d.ts'));
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ paths, count: paths.length, of: body.params.arguments.paths.length }) }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'lookup') {
    // "Save" has a key and a French value, "save." differs only by case and punctuation, "Admin" is refused.
    const results = body.params.arguments.texts.map((text) => ({ text, key_exists: text === 'Save', translations: text === 'Save' ? { fr: 'Enregistrer' } : {}, similar_keys: text === 'save.' ? ['Save'] : [], refused: text === 'Admin' }));
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ primary: 'en', languages: ['fr'], results }) }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'check') {
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(state.check) }] } }];
  }
  if (key === 'POST /mcp/admin' && body.params.name === 'translate') {
    // Fills every requested key with "[code] key", in the groups the primary holds it in; keeps what the caller sent.
    // state.leaves: keys the translator answers nothing for. state.oldServer: it fills lang whatever folder it is sent.
    // state.fillsAll: a job fills every flat key the primary holds, as the server does up to its budget.
    // state.splitsKeys: it cuts every key at its dots, as the server did in a nested catalog.
    const a = body.params.arguments;
    const code = a.languages[0];
    const target = a.catalogs.find((c) => c.path.endsWith('/' + code + '.json'));
    if (state.oldServer && !target.path.startsWith('lang/')) {
      const text = JSON.stringify({ catalogs: [{ path: `lang/${code}.json`, content: '{"wrong": "folder"}' }], report: { languages: { [code]: { path: `lang/${code}.json`, translated: 1, from_memory: 0, flagged: [] } } } });
      return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
    }
    const primary = JSON.parse(a.catalogs.find((c) => c !== target).content);
    const pathIn = (o, k) => {
      if (Object.hasOwn(o, k)) return [k];
      for (const [g, v] of Object.entries(o)) if (v && typeof v === 'object' && k.startsWith(g + '.')) { const rest = pathIn(v, k.slice(g.length + 1)); if (rest) return [g, ...rest]; }
      return null;
    };
    const current = JSON.parse(target.content.trim() || '{}');
    for (const k of state.fillsAll ? Object.keys(primary) : a.keys) {
      if (state.leaves?.includes(k)) continue;
      const groups = state.splitsKeys ? k.split('.') : pathIn(primary, k) || [k];
      const leaf = groups.pop();
      groups.reduce((o, g) => (o[g] ??= {}), current)[leaf] = `[${code}] ${k}`;
    }
    const text = JSON.stringify({ catalogs: [{ path: target.path, content: JSON.stringify(current, null, 2) + '\n' }], report: { languages: { [code]: { translated: a.keys.length, from_memory: 0, flagged: [] } }, ...(state.translateReport || {}) } });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  if (key === 'POST /mcp/admin') {
    const text = JSON.stringify({ project: 'shop', primary_language: 'en', languages: ['fr'], i18n: { framework: 'react', library: 'react-i18next', function: 't', catalog_folder: 'lang', js_catalog_folder: state.jsCatalogFolder || null }, refused_strings: [] });
    return [200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }];
  }
  return [404, { message: 'no route ' + key }];
}

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method, path: new URL(req.url, 'http://x').pathname, url: req.url, headers: req.headers, body, at: Date.now() });
      // state.faults: one entry per request ('reset' drops the connection, a number is that status, with state.headers), the last one repeats.
      const fault = state.faults && next(state.faults);
      if (fault === 'reset') { req.socket.resetAndDestroy(); return; }
      if (fault) { res.writeHead(fault, { 'Content-Type': 'text/html', ...state.headers }); res.end(`<html>error ${fault}</html>`); return; }
      // state.headers ride on every answer (X-Lyngo-Cli-Latest...); state.tooOld answers every request with 426 and that body.
      if (state.tooOld) { res.writeHead(426, { 'Content-Type': 'application/json', ...state.headers }); res.end(JSON.stringify(state.tooOld)); return; }
      const [status, payload] = handle(req, body);
      res.writeHead(status, { 'Content-Type': 'application/json', ...state.headers });
      res.end(payload === null ? '' : JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lyngo-cli-'));
  reset();
});

function home() { const h = path.join(scratch, 'home'); fs.mkdirSync(h, { recursive: true }); return h; }
function loggedIn() {
  const dir = path.join(home(), '.config', 'lyngo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'token'), TOKEN + '\n', { mode: 0o600 });
}

// `notRegistered`: `claude mcp remove` fails, as when no lyngo MCP server is registered yet.
// `plugins`: what `claude plugin list --json` prints (nothing by default, as an older Claude Code).
// `updateTo`: what it prints after `claude plugin update`; `updateFails`: `claude plugin marketplace update` fails.
// It never touches a real Claude Code configuration.
function stubClaude({ notRegistered = false, plugins, updateTo, updateFails = false } = {}) {
  const dir = path.join(scratch, 'stub');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(scratch, 'claude.log');
  const fail = notRegistered ? `if [ "$1 $2" = "mcp remove" ]; then exit 1; fi\n` : '';
  let list = '';
  if (plugins) {
    const file = path.join(scratch, 'plugins.json');
    fs.writeFileSync(file, JSON.stringify(plugins));
    list = `if [ "$1 $2 $3" = "plugin list --json" ]; then cat "${file}"; fi\n`;
    if (updateFails) list += `if [ "$1 $2 $3" = "plugin marketplace update" ]; then echo 'network down' >&2; exit 1; fi\n`;
    if (updateTo) {
      const after = path.join(scratch, 'plugins-after.json');
      fs.writeFileSync(after, JSON.stringify(updateTo));
      list += `if [ "$1 $2" = "plugin update" ]; then cp "${after}" "${file}"; fi\n`;
    }
  }
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done\nprintf -- '---\\n' >> "${log}"\n${fail}${list}`, { mode: 0o755 });
  return { dir, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('---\n').filter(Boolean).map((b) => b.trim().split('\n')) : []) };
}

// An installed Lyngo plugin as `claude plugin list --json` shows it; `hook`: its folder has hooks/hooks.json (0.2.22 and newer).
// By default the plugin with the hook is at the CLI's version, so init has nothing to update.
const CLI_VERSION = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8')).version;
function installedPlugin({ hook = true, enabled = true, version = hook ? CLI_VERSION : '0.2.6' } = {}) {
  const installPath = path.join(scratch, 'plugin-cache', 'lyngo', version);
  fs.mkdirSync(path.join(installPath, 'hooks'), { recursive: true });
  if (hook) fs.copyFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), path.join(installPath, 'hooks', 'hooks.json'));
  return [{ id: 'ponytail@ponytail', version: '5.3.2', scope: 'user', enabled: true, installPath: scratch }, { id: 'lyngo@lyngo', version, scope: 'user', enabled, installPath }];
}
const UPDATE_CALLS = [['plugin', 'list', '--json'], ['plugin', 'marketplace', 'update', 'lyngo'], ['plugin', 'update', 'lyngo@lyngo', '--scope', 'user'], ['plugin', 'list', '--json']];
const updatedLine = (v) => `Claude Code: the Lyngo plugin is updated to ${v}.`;

// Fake package managers, first on every test PATH after the test's own stubs:
// init runs the install the scaffold names, and a test never runs a real one.
// Each logs its arguments, its folder and the package.json it saw, then exits with `code`.
function fakeInstallers(code = 0) {
  const dir = path.join(scratch, code ? 'pm-fail' : 'pm');
  const log = path.join(scratch, 'install.log');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['npm', 'pnpm', 'yarn', 'bun']) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nprintf '%s %s in %s\\n' "${name}" "$*" "$(pwd -P)" >> "${log}"\ncat package.json >> "${log}"\necho "${name}: installed"\nexit ${code}\n`, { mode: 0o755 });
  }
  return { dir, log };
}

function safePath(extra = []) {
  const dirs = [...extra, path.dirname(process.execPath), path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim()), '/usr/bin', '/bin'];
  for (const d of dirs.slice(extra.length)) assert.ok(!fs.existsSync(path.join(d, 'claude')), `a real claude sits in ${d}; the test PATH must not reach it`);
  return [...new Set(dirs)].join(path.delimiter);
}

// onChild gets the process, for a test that signals it while it runs.
function run(args, { cwd = scratch, pathDirs = [], input, env: extra = {}, bin = BIN, onChild } = {}) {
  const env = { ...process.env, HOME: home(), LYNGO_HOST: base, LYNGO_NO_BROWSER: '1', LYNGO_TICK_MS: '1', PATH: safePath([...pathDirs, fakeInstallers().dir]), GIT_TERMINAL_PROMPT: '0', ...extra };
  delete env.LYNGO_TOKEN;
  delete env.LYNGO_URL;
  if (!('CI' in extra)) delete env.CI; // a CI runner sets it; init sees it only where a test says so
  if (!('CLAUDE_PROJECT_DIR' in extra)) delete env.CLAUDE_PROJECT_DIR; // set when the suite runs inside Claude Code: the hook would go there
  for (const k of AGENT_HOMES) if (!(k in extra)) delete env[k]; // the agents' own config of the person who runs the suite
  for (const k of ['CLAUDECODE', 'LYNGO_PLUGIN_HOOK', 'GROK_HOOK_EVENT']) if (!(k in extra)) delete env[k]; // a terminal, unless the test says a session
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) child.stdin.end(input);
    if (onChild) onChild(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
  });
}

function g(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); }
function makeRepo(remote = REMOTE) {
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(path.join(repo, 'resources', 'js'), { recursive: true });
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'package.json'), PKG);
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'app.ts'), "import './bootstrap';\n");
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'init');
  g(repo, 'remote', 'add', 'origin', remote);
  return repo;
}

test('help and version', async () => {
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /lyngo init \[--languages fr,de\] \[--primary en\] \[--workspace <name>\] \[--yes\] \[--github\]/);
  const v = await run(['--version']);
  assert.equal(v.stdout.trim(), JSON.parse(fs.readFileSync(path.resolve(path.dirname(BIN), '..', 'package.json'), 'utf8')).version);
});

test('login polls through pending and slow_down, then saves the token with mode 600', async () => {
  const r = await run(['login']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, new RegExp(`Open ${base}/cli/activate and enter BCDF-GHJK`));
  assert.match(r.stdout, /Logged in as dev@example\.com/);
  assert.ok(!r.out.includes(TOKEN), 'the full token never reaches the terminal');
  const dir = path.join(home(), '.config', 'lyngo');
  assert.equal(fs.readFileSync(path.join(dir, 'token'), 'utf8').trim(), TOKEN);
  assert.equal(fs.statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(calls.filter((c) => c.path === '/cli/token').length, 3);
  assert.equal(calls[0].body.hostname, os.hostname());
});

test('login stops when the person cancels in the browser', async () => {
  reset({ tokenSeq: [[400, { error: 'access_denied' }]] });
  const r = await run(['login']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the login was cancelled in the browser/);
  assert.ok(!fs.existsSync(path.join(home(), '.config', 'lyngo', 'token')));
});

test('whoami prints the account, the token prefix and the current workspace, never the token', async () => {
  loggedIn();
  const r = await run(['whoami']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Dev <dev@example\.com>/);
  assert.match(r.stdout, /token: lyn_ZZZZ \(personal\)/);
  assert.match(r.stdout, /\* Acme \(owner\)/);
  assert.match(r.stdout, / {3}Side \(developer\)/);
  assert.ok(!r.out.includes(TOKEN));
});

test('logout revokes the token and deletes the file', async () => {
  loggedIn();
  const r = await run(['logout']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /is revoked/);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/cli/token' && c.headers.authorization === 'Bearer ' + TOKEN));
  assert.ok(!fs.existsSync(path.join(home(), '.config', 'lyngo', 'token')));
});

test('logout deletes the file even when the server fails', async () => {
  loggedIn();
  reset({ logoutStatus: 500 });
  const r = await run(['logout']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /did not confirm/);
  assert.ok(!fs.existsSync(path.join(home(), '.config', 'lyngo', 'token')));
});

test('init on a found project sets everything up, and a second run changes nothing', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  const r = await run(['init', '--languages', 'en,fr'], { cwd: repo, pathDirs: [claude.dir], env: SESSION });
  assert.equal(r.code, 0, r.out);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], 'Workspace: Acme');
  assert.match(r.stdout, /Set up on shop \(workspace Acme\)\./);
  assert.match(r.stdout, /Detection reads main on GitHub\. Push first for an exact result\./);
  assert.match(r.stdout, /Detected: react, react-i18next, catalogs in lang/);
  assert.match(r.stdout, /Languages: en -> fr/);
  assert.match(r.stdout, /Scaffolding applied:\n {2}package\.json\n {2}resources\/js\/i18n\.ts/);
  assert.match(r.stdout, /Restart your dev server so Vite picks up the new packages\./);
  assert.match(r.stdout, /Done\. Build as usual; lyngo localize runs when your agent finishes, or run it yourself before committing\./);
  assert.match(r.stdout, /Slash commands for Claude Code \(\/lyngo:localize, \/lyngo:init, \/lyngo:status\): claude plugin marketplace add prettifystudio\/lyngo-claude-plugin && claude plugin install lyngo@lyngo/);
  assert.ok(r.stdout.includes(RESTART), 'a new hook in a settings file, no plugin: the open session must restart to load it');
  assert.ok(!r.out.includes(TOKEN), 'the token never reaches the terminal');
  assert.equal(g(repo, 'config', '--local', '--get', 'lyngo.project'), 'true\n', 'the marker the plugin\'s Stop hook reads');

  // Every call inside the repository names it.
  for (const c of calls) assert.equal(c.headers['x-lyngo-remote'], REMOTE, c.path);
  assert.deepEqual(calls.find((c) => c.path === '/cli/projects').body, { remote: REMOTE, branch: 'main' });
  assert.deepEqual(calls.find((c) => c.method === 'PATCH').body, { languages: ['en', 'fr'], primary_language: 'en' });

  // Scaffold: one needs round, the tree, then the patch applied on disk.
  const scaffolds = calls.filter((c) => c.path === '/cli/projects/p1/scaffold');
  assert.equal(scaffolds.length, 2);
  assert.deepEqual(scaffolds[0].body.files.map((f) => f.path), ['package.json']);
  assert.ok(scaffolds[0].body.tree.includes('resources/js/app.ts'));
  assert.deepEqual(scaffolds[1].body.files.map((f) => f.path), ['package.json', 'resources/js/app.ts']);
  assert.match(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), /"i18next": "\^23\.0\.0"/);
  assert.equal(fs.readFileSync(path.join(repo, 'resources/js/i18n.ts'), 'utf8'), 'export default {};\n');

  // Claude Code: local-scope MCP entry with fixed headers, one Stop hook, excluded from git.
  const claudeCalls = fs.readFileSync(claude.log, 'utf8').split('---\n').filter(Boolean).map((b) => b.trim().split('\n'));
  assert.deepEqual(claudeCalls[0], ['mcp', 'remove', 'lyngo', '-s', 'local']);
  assert.deepEqual(claudeCalls[1], ['mcp', 'add', '--transport', 'http', '--scope', 'local', 'lyngo', base + '/mcp', '-H', 'Authorization: Bearer ' + TOKEN, '-H', 'X-Lyngo-Remote: ' + REMOTE]);
  assert.ok(!fs.existsSync(path.join(repo, '.mcp.json')), 'never a .mcp.json');
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', command: HOOK }] }]);
  const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split('\n').filter((l) => l === '.claude/settings.local.json').length, 1);
  assert.equal(g(repo, 'status', '--porcelain', '--', '.claude'), '');

  // Second run: same project, nothing to scaffold, no second hook, no second PATCH.
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const again = await run(['init'], { cwd: repo, pathDirs: [claude.dir], env: SESSION });
  assert.equal(again.code, 0, again.out);
  assert.match(again.stdout, /Set up on shop/);
  assert.match(again.stdout, /Languages: en -> fr/);
  assert.match(again.stdout, /Scaffolding: nothing to add\./);
  assert.match(again.stdout, /Stop hook was already in/);
  assert.ok(!again.stdout.includes('Restart Claude Code'), 'nothing new: no restart');
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0);
  const settings2 = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(settings2.hooks.Stop.length, 1);
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l === '.claude/settings.local.json').length, 1);
});

test('init prints the server notes when there is nothing to scaffold, the project brief among them', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  const brief = 'Project brief: A planner for students. … (edit it in the project settings)';
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [], notes: [brief] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Scaffolding: nothing to add\.\n {2}Project brief: A planner for students\. … \(edit it in the project settings\)\n/);
});

const scaffoldWith = (install_command) => () => [200, { patch: SCAFFOLD_PATCH, files: ['package.json', 'resources/js/i18n.ts'], install_command, notes: [] }];

test('init runs the install command the server names in the repository root, after the patch', async () => {
  loggedIn();
  reset({ scaffold: scaffoldWith('pnpm install') });
  const repo = makeRepo();
  const r = await run(['init', '--yes', '--languages', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const log = fs.readFileSync(path.join(scratch, 'install.log'), 'utf8');
  assert.ok(log.startsWith(`pnpm install in ${fs.realpathSync(repo)}\n`), log);
  assert.match(log, /"i18next": "\^23\.0\.0"/, 'the install sees the patched package.json');
  assert.match(r.stdout, /pnpm: installed/, 'the install output reaches the user');
  assert.match(r.stdout, /Restart your dev server so Vite picks up the new packages\./);
  assert.doesNotMatch(r.stdout, /Run pnpm install/);
});

// ai-Personal-Task-Manager (2026-12-14): one file block that does not apply
// (a setup file the working tree already holds) never drops the others.
test('init applies the scaffold files that apply, names the ones that do not, and exits non-zero', async () => {
  loggedIn();
  reset({ scaffold: scaffoldWith('npm install') });
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'resources/js'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'resources/js/i18n.ts'), 'export const mine = true;\n');
  const r = await run(['init', '--yes', '--languages', 'fr'], { cwd: repo });
  assert.equal(r.code, 1, r.out);
  assert.match(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), /"i18next": "\^23\.0\.0"/, 'the block that applies is applied');
  assert.equal(fs.readFileSync(path.join(repo, 'resources/js/i18n.ts'), 'utf8'), 'export const mine = true;\n', 'the developer\'s file stays');
  assert.match(r.stderr, /lyngo: part of the scaffolding patch did not apply\. The parts that did not apply are at \S+\.patch/);
  assert.match(r.stderr, /not applied: resources\/js\/i18n\.ts \(resources\/js\/i18n\.ts: already exists in working directory\)/);
  assert.match(r.stdout, /Scaffolding applied:\n {2}package\.json\n/);
  assert.doesNotMatch(r.stdout, /^ {2}resources\/js\/i18n\.ts$/m);
  assert.ok(fs.existsSync(path.join(scratch, 'install.log')), 'package.json applied: the install runs');
  const kept = r.stderr.match(/at (\S+\.patch)/)[1];
  assert.match(fs.readFileSync(kept, 'utf8'), /^\+\+\+ b\/resources\/js\/i18n\.ts$/m);
  assert.doesNotMatch(fs.readFileSync(kept, 'utf8'), /package\.json/);
  fs.unlinkSync(kept);
});

test('init --no-install prints the install command and runs nothing', async () => {
  loggedIn();
  reset({ scaffold: scaffoldWith('yarn install') });
  const repo = makeRepo();
  const r = await run(['init', '--yes', '--languages', 'fr', '--no-install'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(scratch, 'install.log')), 'no install ran');
  assert.match(r.stdout, /Run yarn install/);
  assert.match(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), /"i18next"/, 'the patch still applies');
});

test('init in --hook mode never runs an install: the command goes to the output', async () => {
  loggedIn();
  const repo = makeRepo();
  const r = await run(['init', '--yes', '--languages', 'fr', '--hook'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(scratch, 'install.log')), 'no install ran');
  assert.match(r.stdout, /Run npm install/);
});

test('init exits non-zero with the command to run when the install fails', async () => {
  loggedIn();
  const repo = makeRepo();
  const failing = fakeInstallers(1);
  const r = await run(['init', '--yes', '--languages', 'fr'], { cwd: repo, pathDirs: [failing.dir] });
  assert.equal(r.code, 1, r.out);
  assert.ok(fs.existsSync(failing.log), 'the install ran');
  assert.match(r.stderr, /lyngo: npm install failed \(exit 1\)\. Run npm install in .+ before you start the dev server\./);
  assert.doesNotMatch(r.stdout, /Restart your dev server/);
});

test('init exits non-zero with the command to run when the package manager is not installed', async (t) => {
  const dirs = [path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim()), '/usr/bin', '/bin'];
  if (dirs.some((d) => fs.existsSync(path.join(d, 'bun')))) { t.skip('bun is installed next to git'); return; }
  loggedIn();
  reset({ scaffold: scaffoldWith('bun install') });
  const repo = makeRepo();
  const r = await run(['init', '--yes', '--languages', 'fr'], { cwd: repo, env: { PATH: [...new Set(dirs)].join(path.delimiter) } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /lyngo: bun is not installed, so the new packages are not\. Run bun install in .+ before you start the dev server\./);
});

test('init does not ask for a restart for a new MCP server: it loads at the next session, and the CLI does its work until then', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ notRegistered: true });
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK }] }] } }));
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir], env: SESSION });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Stop hook was already in/);
  assert.ok(!r.stdout.includes('Restart Claude Code'), r.stdout);
  const claudeCalls = fs.readFileSync(claude.log, 'utf8').split('---\n').filter(Boolean).map((b) => b.trim().split('\n'));
  assert.equal(claudeCalls[1][1], 'add', 'the MCP server is still registered');
});

test('init in a session that loaded the plugin\'s hooks: no settings hook, no restart, the plugin\'s hook runs from the next stop', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ plugins: installedPlugin() });
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir], env: PLUGIN_SESSION });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Claude Code: the lyngo MCP server is registered for this repository\. The Stop hook comes from the Lyngo plugin and runs in this session from the next stop\./);
  assert.ok(!r.stdout.includes('Restart Claude Code'), r.stdout);
  assert.ok(!r.stdout.includes('claude plugin install'), 'the plugin is installed: no install line');
  assert.ok(!fs.existsSync(path.join(repo, '.claude')), 'no settings hook beside the plugin\'s');
  assert.equal(g(repo, 'config', '--local', '--get', 'lyngo.project'), 'true\n');
  // The same with a Claude Code too old for `plugin list --json`: the session signal decides alone.
  fs.rmSync(path.join(scratch, 'claude.log'));
  const old = stubClaude();
  const r2 = await run(['init'], { cwd: repo, pathDirs: [old.dir], env: PLUGIN_SESSION });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.stdout, /The Stop hook comes from the Lyngo plugin and runs in this session from the next stop\./);
  assert.ok(!fs.existsSync(path.join(repo, '.claude')));
});

test('init with the plugin installed: no settings hook; a restart only for an open session that started before the plugin', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ plugins: installedPlugin() });
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  // A terminal: the next session loads the plugin's hook when it starts.
  const term = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(term.code, 0, term.out);
  assert.match(term.stdout, /The Stop hook comes from the Lyngo plugin\.\n/);
  assert.ok(!term.stdout.includes('Restart Claude Code'), term.stdout);
  assert.ok(!fs.existsSync(path.join(repo, '.claude')));
  const listed = fs.readFileSync(claude.log, 'utf8').split('---\n').filter(Boolean).map((b) => b.trim().split('\n'));
  assert.deepEqual(listed[2], ['plugin', 'list', '--json']);
  // A session without the plugin's signal (the plugin was installed after it started): restart.
  const open = await run(['init'], { cwd: repo, pathDirs: [claude.dir], env: SESSION });
  assert.equal(open.code, 0, open.out);
  assert.ok(open.stdout.includes(RESTART), open.stdout);
  assert.ok(!fs.existsSync(path.join(repo, '.claude')));
});

test('init with a plugin that has no Stop hook (older than 0.2.22) or is disabled writes the settings hook as before', async () => {
  for (const opts of [{ hook: false }, { enabled: false }]) {
    loggedIn();
    const repo = makeRepo();
    const claude = stubClaude({ plugins: installedPlugin(opts) });
    reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
    const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
    assert.equal(r.code, 0, r.out);
    assert.match(r.stdout, /and the Stop hook is in \.claude\/settings\.local\.json\./);
    assert.ok(!r.stdout.includes('Restart Claude Code'), 'a terminal: no restart line');
    assert.ok(!r.stdout.includes('claude plugin install'), 'installed: no install line');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8')).hooks.Stop, [{ hooks: [{ type: 'command', command: HOOK }] }]);
    fs.rmSync(scratch, { recursive: true, force: true });
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lyngo-cli-'));
  }
});

test('init updates a plugin older than the CLI; the updated plugin brings the Stop hook, so no settings hook; one line says when it loads', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ plugins: installedPlugin({ hook: false }), updateTo: installedPlugin() });
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(claude.calls().slice(2), UPDATE_CALLS);
  assert.ok(r.stdout.includes(`${updatedLine(CLI_VERSION)} It loads when Claude Code starts next.\nClaude Code: the lyngo MCP server is registered for this repository. The Stop hook comes from the Lyngo plugin.\n`), r.stdout);
  assert.ok(!r.stdout.includes('Restart Claude Code'), 'a terminal: no restart line');
  assert.ok(!r.stdout.includes('claude plugin install'), r.stdout);
  assert.ok(!fs.existsSync(path.join(repo, '.claude')), 'the updated plugin has the hook: no settings hook');
  assert.equal(r.stderr, '');
});

test('init updates the plugin in an open session: one line for the update, then the one restart line; with the plugin\'s signal, no restart', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ plugins: installedPlugin({ hook: false }), updateTo: installedPlugin() });
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir], env: SESSION });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.includes(`${updatedLine(CLI_VERSION)}\nClaude Code: the lyngo MCP server is registered for this repository. The Stop hook comes from the Lyngo plugin.\n${RESTART}\n`), r.stdout);
  assert.equal(r.stdout.split(RESTART).length, 2, 'one restart line');
  assert.ok(!fs.existsSync(path.join(repo, '.claude')));
  // A session that runs an older plugin with the hook: the hook runs now, the new version loads at the next start.
  fs.rmSync(path.join(scratch, 'claude.log'));
  const older = stubClaude({ plugins: installedPlugin({ version: '0.2.0' }), updateTo: installedPlugin() });
  const s = await run(['init'], { cwd: repo, pathDirs: [older.dir], env: PLUGIN_SESSION });
  assert.equal(s.code, 0, s.out);
  assert.ok(s.stdout.includes(`${updatedLine(CLI_VERSION)} It loads when Claude Code starts next.\nClaude Code: the lyngo MCP server is registered for this repository. The Stop hook comes from the Lyngo plugin and runs in this session from the next stop.\n`), s.stdout);
  assert.ok(!s.stdout.includes('Restart Claude Code'), s.stdout);
});

test('init with a plugin at the CLI\'s version updates nothing; a failed update is silent and changes nothing', async () => {
  loggedIn();
  const repo = makeRepo();
  const current = stubClaude({ plugins: installedPlugin() });
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [current.dir] });
  assert.equal(r.code, 0, r.out);
  assert.ok(!current.calls().some((c) => c.includes('update')), 'no update call');
  assert.ok(!r.stdout.includes('is updated to'), r.stdout);
  fs.rmSync(path.join(scratch, 'claude.log'));
  const failing = stubClaude({ plugins: installedPlugin({ hook: false }), updateTo: installedPlugin(), updateFails: true });
  const f = await run(['init'], { cwd: repo, pathDirs: [failing.dir] });
  assert.equal(f.code, 0, f.out);
  assert.ok(!failing.calls().some((c) => c[1] === 'update'), 'no plugin update after the marketplace refresh failed');
  assert.ok(!f.out.includes('is updated to') && !f.out.includes('network down'), f.out);
  assert.match(f.stdout, /and the Stop hook is in \.claude\/settings\.local\.json\./, 'the old plugin has no hook: the settings hook, as before');
});

test('a command a person runs updates the plugin once a day, on stderr; the Stop hook never calls claude', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ plugins: installedPlugin({ hook: false }), updateTo: installedPlugin() });
  const r = await run(['status'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /^shop: react \/ react-i18next \/ t\(\), catalogs in lang\n/, 'stdout stays the command\'s own output');
  assert.equal(r.stderr, `${updatedLine(CLI_VERSION)} It loads when Claude Code starts next.\n`);
  assert.deepEqual(claude.calls(), UPDATE_CALLS);
  // The same day: no check at all.
  const again = await run(['status'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(again.code, 0, again.out);
  assert.equal(again.stderr, '');
  assert.equal(claude.calls().length, UPDATE_CALLS.length);
  // The hook, with no check done today: it never calls claude and writes no check.
  fs.rmSync(path.join(home(), '.config', 'lyngo', 'plugin-check.json'));
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  const hook = await run(['localize', '--hook'], { cwd: repo, pathDirs: [claude.dir], input: '{"stop_hook_active":false}' });
  assert.equal(hook.code, 0, hook.out);
  assert.equal(hook.stderr, '');
  assert.equal(hook.stdout.trim().split('\n').length, 1, 'one JSON object');
  JSON.parse(hook.stdout);
  assert.equal(claude.calls().length, UPDATE_CALLS.length, 'no claude call from the hook');
  assert.ok(!fs.existsSync(path.join(home(), '.config', 'lyngo', 'plugin-check.json')));
});

test('init beside a settings hook an earlier init wrote, in a session with the plugin: the hook stays (upgraded), no second one, no restart', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude({ plugins: installedPlugin() });
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK_024 }] }] } }));
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir], env: PLUGIN_SESSION });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Stop hook was already in \.claude\/settings\.local\.json/);
  assert.ok(!r.stdout.includes('Restart Claude Code'), r.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8')).hooks.Stop, [{ hooks: [{ type: 'command', command: HOOK }] }]);
});

test('init in a terminal without the plugin writes the settings hook and prints no restart line', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /and the Stop hook is in \.claude\/settings\.local\.json\./);
  assert.ok(!r.stdout.includes('Restart Claude Code'), r.stdout);
  assert.match(r.stdout, /claude plugin install lyngo@lyngo/);
});

test('init keeps an existing settings file and adds the hook beside it', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] } }));
  reset({ scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init', '--yes'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(settings.permissions, { allow: ['Bash(ls)'] });
  assert.equal(settings.hooks.Stop.length, 2);
  assert.equal(settings.hooks.Stop[1].hooks[0].command, HOOK);
});

test('init writes the hook and registers the MCP server before the language question, so a run that stops there still leaves them', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  reset({ languages: [], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.notEqual(r.code, 0, 'no languages, no TTY: init stops at the question');
  assert.match(r.out, /choose the languages with --languages/);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', command: HOOK }] }]);
  const claudeCalls = fs.readFileSync(claude.log, 'utf8').split('---\n').filter(Boolean).map((b) => b.trim().split('\n'));
  assert.equal(claudeCalls[1][1], 'add');
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('init upgrades the old Stop hook to the one that says when the CLI is missing', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'lyngo localize 2>&1 | tail -20' }] }] } }));
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', command: HOOK }] }]);
});

test('init upgrades the 0.2.4 Stop hook in place to the --hook one', async () => {
  loggedIn();
  const repo = makeRepo();
  const claude = stubClaude();
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK_024 }] }] } }));
  reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init'], { cwd: repo, pathDirs: [claude.dir] });
  assert.equal(r.code, 0, r.out);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', command: HOOK }] }]);
});

test('the hook command prints valid JSON when the CLI is not on PATH, and passes stdin through when it is', () => {
  const missing = execFileSync('/bin/sh', ['-c', HOOK], { cwd: scratch, encoding: 'utf8', env: { PATH: '' } });
  assert.deepEqual(JSON.parse(missing), { systemMessage: 'Lyngo: the CLI is not on PATH. Install it: npm i -g @prettifystudio/lyngo-cli' });
  // A stand-in lyngo that echoes its stdin: nothing between Claude Code and the CLI eats the input.
  const dir = path.join(scratch, 'fake-lyngo');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'lyngo'), '#!/bin/sh\ncat\n', { mode: 0o755 });
  const through = execFileSync('/bin/sh', ['-c', HOOK], { cwd: scratch, encoding: 'utf8', input: '{"stop_hook_active":false}', env: { PATH: dir + ':/usr/bin:/bin' } });
  assert.equal(through, '{"stop_hook_active":false}');
});

// The plugin's hooks (hooks/hooks.json), run as Claude Code runs a shell-form
// command: ${CLAUDE_PLUGIN_ROOT} substituted, sh -c, the variables exported.
const PLUGIN_HOOKS = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;
function pluginHook(event, { cwd = scratch, projectDir, pathDirs = [], input = '', env = {} } = {}) {
  const command = PLUGIN_HOOKS[event][0].hooks[0].command.split('${CLAUDE_PLUGIN_ROOT}').join(PLUGIN);
  const base = [path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim()), '/usr/bin', '/bin'];
  for (const d of base) assert.ok(!fs.existsSync(path.join(d, 'lyngo')), `a real lyngo sits in ${d}; the hook test PATH must not reach it`);
  return spawnSync('/bin/sh', ['-c', command], { cwd, input, encoding: 'utf8', env: { PATH: [...new Set([...pathDirs, ...base])].join(':'), HOME: home(), CLAUDE_PLUGIN_ROOT: PLUGIN, ...(projectDir ? { CLAUDE_PROJECT_DIR: projectDir } : {}), ...env } });
}
// A stand-in lyngo that logs its arguments and its stdin, and answers like the hook does.
function stubLyngo() {
  const dir = path.join(scratch, 'stub-lyngo');
  const log = path.join(scratch, 'lyngo.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lyngo'), `#!/bin/sh\nprintf 'lyngo %s\\n' "$*" >> "${log}"\ncat >> "${log}"\nprintf '\\n' >> "${log}"\necho '{"systemMessage":"Lyngo: stub"}'\n`, { mode: 0o755 });
  return { dir, log, runs: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('lyngo ')) : []) };
}
const STOP_INPUT = '{"hook_event_name":"Stop","stop_hook_active":false}';

test('the plugin\'s Stop hook is silent and calls nothing outside a Lyngo project: no git repository, or a repository init never set up', () => {
  const lyngo = stubLyngo();
  const plain = path.join(scratch, 'plain');
  fs.mkdirSync(plain);
  const repo = makeRepo();
  for (const dir of [plain, repo]) {
    for (const r of [pluginHook('Stop', { cwd: dir, projectDir: dir, pathDirs: [lyngo.dir], input: STOP_INPUT }), pluginHook('Stop', { cwd: dir, pathDirs: [lyngo.dir], input: STOP_INPUT })]) {
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, '');
    }
  }
  // Without git on PATH too (where /bin holds no git).
  if (!fs.existsSync('/bin/git')) {
    const r = spawnSync('/bin/sh', ['-c', PLUGIN_HOOKS.Stop[0].hooks[0].command.split('${CLAUDE_PLUGIN_ROOT}').join(PLUGIN)], { cwd: repo, input: STOP_INPUT, encoding: 'utf8', env: { PATH: [lyngo.dir, '/bin'].join(':'), CLAUDE_PROJECT_DIR: repo } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '');
  }
  assert.deepEqual(lyngo.runs(), []);
});

test('the plugin\'s Stop hook runs lyngo localize --hook once in a Lyngo project, with Claude Code\'s JSON on stdin, in the project where the session started', () => {
  const lyngo = stubLyngo();
  const repo = makeRepo();
  g(repo, 'config', '--local', 'lyngo.project', 'true');
  const r = pluginHook('Stop', { cwd: repo, projectDir: repo, pathDirs: [lyngo.dir], input: STOP_INPUT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '{"systemMessage":"Lyngo: stub"}\n', 'the CLI\'s JSON reaches Claude Code as is');
  assert.deepEqual(lyngo.runs(), ['lyngo localize --hook']);
  assert.ok(fs.readFileSync(lyngo.log, 'utf8').includes(STOP_INPUT), 'stdin reaches the CLI');
  // The agent works in another folder: the project is where the session started.
  const elsewhere = path.join(scratch, 'elsewhere');
  fs.mkdirSync(elsewhere);
  assert.equal(pluginHook('Stop', { cwd: elsewhere, projectDir: repo, pathDirs: [lyngo.dir], input: STOP_INPUT }).status, 0);
  assert.equal(lyngo.runs().length, 2);
  // A session that started in another folder does not run in this repository.
  assert.equal(pluginHook('Stop', { cwd: repo, projectDir: elsewhere, pathDirs: [lyngo.dir], input: STOP_INPUT }).stdout, '');
  assert.equal(lyngo.runs().length, 2);
  // A worktree of the repository is a Lyngo project too: the marker is in the shared config.
  const tree = path.join(scratch, 'tree');
  g(repo, 'worktree', 'add', '-q', tree);
  assert.equal(pluginHook('Stop', { cwd: tree, projectDir: tree, pathDirs: [lyngo.dir], input: STOP_INPUT }).status, 0);
  assert.equal(lyngo.runs().length, 3);
});

test('the plugin\'s Stop hook leaves the stop to the settings hook an earlier init wrote, and a permission rule does not count as one', () => {
  const lyngo = stubLyngo();
  const repo = makeRepo();
  g(repo, 'config', '--local', 'lyngo.project', 'true');
  fs.mkdirSync(path.join(repo, '.claude'));
  const stopHook = (command) => ({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
  for (const [file, settings, indent] of [
    ['settings.local.json', stopHook(HOOK), 2],
    ['settings.local.json', stopHook(HOOK_024), 2],
    ['settings.local.json', stopHook('lyngo localize 2>&1 | tail -20'), 0],
    ['settings.json', stopHook(HOOK), 2],
  ]) {
    fs.writeFileSync(path.join(repo, '.claude', file), JSON.stringify(settings, null, indent));
    const r = pluginHook('Stop', { cwd: repo, projectDir: repo, pathDirs: [lyngo.dir], input: STOP_INPUT });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '', file);
    fs.rmSync(path.join(repo, '.claude', file));
  }
  assert.deepEqual(lyngo.runs(), []);
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(lyngo localize:*)', 'Bash(lyngo localize --hook)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] } }, null, 2));
  assert.equal(pluginHook('Stop', { cwd: repo, projectDir: repo, pathDirs: [lyngo.dir], input: STOP_INPUT }).status, 0);
  assert.deepEqual(lyngo.runs(), ['lyngo localize --hook']);
});

test('the plugin\'s Stop hook in a Lyngo project says in valid JSON when the CLI is not on PATH', () => {
  const repo = makeRepo();
  g(repo, 'config', '--local', 'lyngo.project', 'true');
  const r = pluginHook('Stop', { cwd: repo, projectDir: repo, input: STOP_INPUT });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { systemMessage: 'Lyngo: the CLI is not on PATH. Install it: npm i -g @prettifystudio/lyngo-cli' });
});

test('the plugin\'s SessionStart hook sets LYNGO_PLUGIN_HOOK=1 for the session\'s commands, prints nothing, and does nothing without CLAUDE_ENV_FILE', () => {
  const envFile = path.join(scratch, 'session-env.sh');
  fs.writeFileSync(envFile, 'export OTHER=1\n');
  const r = pluginHook('SessionStart', { env: { CLAUDE_ENV_FILE: envFile } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '', 'a SessionStart hook\'s stdout goes to the model');
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'export OTHER=1\nexport LYNGO_PLUGIN_HOOK=1\n');
  assert.equal(execFileSync('/bin/sh', ['-c', `. "${envFile}"; ${JSON.stringify(process.execPath)} -e 'process.stdout.write(process.env.LYNGO_PLUGIN_HOOK)'`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }), '1');
  const none = pluginHook('SessionStart');
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout + none.stderr, '');
});

test('a command the server answers for the repository sets the marker for the plugin\'s hook; a refused one does not', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ mcpFail: [404, { error: 'no_project', message: 'No Lyngo project for this repository. Run lyngo init.' }] });
  assert.equal((await run(['status'], { cwd: repo })).code, 1);
  assert.equal(spawnSync('git', ['config', '--local', '--get', 'lyngo.project'], { cwd: repo }).status, 1, 'no project, no marker');
  reset();
  const r = await run(['status'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(g(repo, 'config', '--local', '--get', 'lyngo.project'), 'true\n');
  // It survives git reset --hard and git clean, and the working tree stays clean.
  g(repo, 'reset', '-q', '--hard');
  g(repo, 'clean', '-qfdx');
  assert.equal(g(repo, 'config', '--local', '--get', 'lyngo.project'), 'true\n');
  assert.equal(g(repo, 'status', '--porcelain'), '');
});

test('lookup prints one line per text: key exists, similar keys, refused, the languages that have it', async () => {
  loggedIn();
  const repo = makeRepo();
  const r = await run(['lookup', 'Save', 'save.', 'Admin', 'Hello there'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, [
    '"Save": key exists; translated: fr',
    '"save.": no key; similar keys: "Save"',
    '"Admin": refused: leave it as written',
    '"Hello there": no key',
    '',
  ].join('\n'));
  const c = calls.find((x) => x.path === '/mcp/admin' && x.body.params.name === 'lookup');
  assert.deepEqual(c.body.params, { name: 'lookup', arguments: { texts: ['Save', 'save.', 'Admin', 'Hello there'] } });
  const none = await run(['lookup'], { cwd: repo });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /usage: lyngo lookup/);
});

test('lookup answers the texts the working tree\'s primary catalogs hold from disk, nested keys and the frontend folder too, and sends only the rest; near matches on disk join the server\'s', async () => {
  loggedIn();
  const repo = makeRepo();
  // Keys a run created and nobody committed or pushed: the server cannot see them.
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify({ Preview: 'Preview', Save: 'Save', nav: { home: 'Home' } }));
  fs.writeFileSync(path.join(repo, 'lang', 'fr.json'), JSON.stringify({ Preview: 'Aperçu', Save: '' }));
  fs.mkdirSync(path.join(repo, 'resources', 'js', 'locales'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'locales', 'en.json'), JSON.stringify({ Dashboard: 'Dashboard' }));
  reset({ jsCatalogFolder: 'resources/js/locales' });
  const r = await run(['lookup', 'Preview', 'Save', 'nav.home', 'Dashboard', 'preview!', 'Admin', 'Hello there'], { cwd: path.join(repo, 'resources') });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, [
    '"Preview": key exists; translated: fr',
    '"Save": key exists',
    '"nav.home": key exists',
    '"Dashboard": key exists',
    '"preview!": no key; similar keys: "Preview"',
    '"Admin": refused: leave it as written',
    '"Hello there": no key',
    '',
  ].join('\n'));
  const lookups = mcpCalls().filter((x) => x.body.params.name === 'lookup');
  assert.deepEqual(lookups.map((x) => x.body.params.arguments.texts), [['preview!', 'Admin', 'Hello there']]);
  // Every text on disk: the server's lookup is not called.
  calls.length = 0;
  const all = await run(['lookup', 'Preview', 'Dashboard'], { cwd: repo });
  assert.equal(all.code, 0, all.out);
  assert.equal(all.stdout, '"Preview": key exists; translated: fr\n"Dashboard": key exists\n');
  assert.equal(mcpCalls().filter((x) => x.body.params.name === 'lookup').length, 0);
});

test('init does not warn when the branch is pushed and package.json is clean', async () => {
  loggedIn();
  const bare = path.join(scratch, 'origin.git');
  g(scratch, 'init', '-q', '--bare', bare);
  const repo = makeRepo(bare);
  g(repo, 'push', '-q', '-u', 'origin', 'main');
  reset({ scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.stdout, /Push first/);
});

test('init waits for the GitHub App when the owner connects it, then creates the project', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({
    projectsSeq: [
      [409, { status: 'needs_github_app', owner: true, connect_url: base + '/source-control', message: 'Connect GitHub for acme/shop:' }],
      [201, { status: 'created', project: project(), workspace: { id: 'w1', name: 'Acme' } }],
    ],
    statusSeq: [[200, { github_connected: false, project: null }], [200, { github_connected: true, project: null }]],
    scaffold: () => [200, { patch: '', files: [] }],
  });
  const r = await run(['init', '--github', '--languages', 'en,de'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, new RegExp(`Connect GitHub for acme/shop:\\n {2}${base}/source-control`));
  assert.match(r.stdout, /Waiting for GitHub/);
  assert.match(r.stdout, /Created shop in workspace Acme\./);
  const st = calls.filter((c) => c.path === '/cli/projects/status');
  assert.equal(st.length, 2);
  assert.equal(new URL(st[0].url, base).searchParams.get('remote'), REMOTE);
  assert.equal(calls.filter((c) => c.path === '/cli/projects').length, 2);
});

// ── 0.2.9: init waits for the GitHub App like npm login, also for an agent ──

const APP_URL = 'https://github.com/apps/lyngo/installations/new?state=abc';
const needsApp = (statusSeq) => reset({
  projectsSeq: [
    [409, { status: 'needs_github_app', owner: true, repository: 'acme/shop', connect_url: APP_URL, message: 'The Lyngo GitHub App cannot read acme/shop yet.' }],
    [201, { status: 'created', project: project(), workspace: { id: 'w1', name: 'Acme' } }],
  ],
  statusSeq,
  scaffold: () => [200, { patch: '', files: [] }],
});
// A stand-in browser opener (LYNGO_OPENER): it logs each URL it gets.
function stubOpener() {
  const log = path.join(scratch, 'opened.log');
  const bin = path.join(scratch, 'opener');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${log}"\n`, { mode: 0o755 });
  return { env: { LYNGO_NO_BROWSER: '', LYNGO_OPENER: bin }, opened: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}
const LINK = /The Lyngo GitHub App cannot read acme\/shop yet\.\n {2}https:\/\/github\.com\/apps\/lyngo\/installations\/new\?state=abc\n/;
const STOPPED = /WAITING FOR THE PERSON: open the link above, add the repository to the Lyngo GitHub App, then run lyngo init again\./;

test('init without a terminal prints the link, opens it, waits for the GitHub App and finishes in one run', async () => {
  loggedIn();
  const repo = makeRepo();
  needsApp([[200, { github_connected: false, project: null }], [200, { github_connected: true, project: null }]]);
  const opener = stubOpener();
  const r = await run(['init', '--languages', 'en,fr'], { cwd: repo, env: opener.env });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, LINK);
  assert.ok(r.stdout.indexOf(APP_URL) < r.stdout.indexOf('Waiting for GitHub (up to 9 minutes)...'), 'the link comes before the wait');
  assert.match(r.stdout, /GitHub is connected\.\nCreated shop in workspace Acme\./);
  assert.match(r.stdout, /Done\. Build as usual/);
  assert.doesNotMatch(r.stdout, /WAITING FOR THE PERSON/);
  assert.deepEqual(opener.opened(), [APP_URL]);
  assert.equal(calls.filter((c) => c.path === '/cli/projects/status').length, 2);
  assert.equal(calls.filter((c) => c.path === '/cli/projects').length, 2);
});

test('init with CI set stops at the missing GitHub App with exit 3, opens nothing and does not wait', async () => {
  loggedIn();
  const repo = makeRepo();
  needsApp([[200, { github_connected: true, project: null }]]);
  const opener = stubOpener();
  const r = await run(['init', '--languages', 'en,fr'], { cwd: repo, env: { ...opener.env, CI: 'true' } });
  assert.equal(r.code, 3, r.out);
  assert.match(r.stdout, LINK);
  assert.match(r.stdout, STOPPED);
  assert.doesNotMatch(r.stdout, /Waiting for GitHub/);
  assert.deepEqual(opener.opened(), []);
  assert.equal(calls.filter((c) => c.path === '/cli/projects/status').length, 0);
  assert.equal(calls.filter((c) => c.path === '/cli/projects').length, 1);
});

test('init --no-wait stops at the missing GitHub App with exit 3, opens nothing and does not wait', async () => {
  loggedIn();
  const repo = makeRepo();
  needsApp([[200, { github_connected: true, project: null }]]);
  const opener = stubOpener();
  const r = await run(['init', '--languages', 'en,fr', '--no-wait'], { cwd: repo, env: { ...opener.env, CI: 'false' } });
  assert.equal(r.code, 3, r.out);
  assert.match(r.stdout, LINK);
  assert.match(r.stdout, STOPPED);
  assert.doesNotMatch(r.stdout, /Waiting for GitHub/);
  assert.deepEqual(opener.opened(), []);
  assert.equal(calls.filter((c) => c.path === '/cli/projects/status').length, 0);
});

test('init without a terminal gives up after 9 minutes with a clear message and a line each minute', async () => {
  loggedIn();
  const repo = makeRepo();
  needsApp([[200, { github_connected: false, project: null }]]);
  const r = await run(['init', '--languages', 'en,fr'], { cwd: repo, env: { LYNGO_TICK_MS: '2' } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /lyngo: GitHub is still not connected after 9 minutes\. Add the repository to the Lyngo GitHub App, then run lyngo init again\./);
  const progress = r.stdout.match(/Still waiting for GitHub \(\d of 9 minutes\)\.\.\./g) || [];
  assert.ok(progress.length >= 1 && progress.length <= 8, r.stdout);
  assert.ok(calls.filter((c) => c.path === '/cli/projects/status').length > 2);
  assert.equal(calls.filter((c) => c.path === '/cli/projects').length, 1);
  assert.equal(calls.filter((c) => c.path.endsWith('/detect')).length, 0);
});

test('init asks for the GitHub status every 2 s while it waits (0.2.17; was 5 s)', async () => {
  loggedIn();
  const repo = makeRepo();
  const no = [200, { github_connected: false, project: null }];
  needsApp([no, no, no, [200, { github_connected: true, project: null }]]);
  // One tick is 25 ms: a 2 s poll is 50 ms apart, the old 5 s one 125 ms.
  const r = await run(['init', '--languages', 'en,fr'], { cwd: repo, env: { LYNGO_TICK_MS: '25' } });
  assert.equal(r.code, 0, r.out);
  const asked = calls.filter((c) => c.path === '/cli/projects' || c.path === '/cli/projects/status').slice(0, 5);
  assert.deepEqual(asked.map((c) => c.path), ['/cli/projects', ...Array(4).fill('/cli/projects/status')]);
  const gaps = asked.slice(1).map((c, i) => c.at - asked[i].at);
  assert.ok(gaps.every((g) => g >= 45 && g < 120), `gaps ${gaps.join(', ')} ms`);
  assert.match(r.stdout, /GitHub is connected\.\nCreated shop in workspace Acme\./);
});

test('init stops a member when GitHub is not connected', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ projectsSeq: [[409, { status: 'needs_github_app', owner: false, connect_url: base + '/source-control', message: 'GitHub is not connected; Owner Name can connect it at ' + base + '/source-control' }]] });
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Owner Name can connect it/);
  assert.equal(calls.filter((c) => c.path === '/cli/projects/status').length, 0);
  assert.equal(calls.filter((c) => c.path.endsWith('/detect')).length, 0);
});

test('init stops on the free plan limit and prints the billing link', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ projectsSeq: [[402, { status: 'plan_limit', message: 'The free plan includes one project.', billing_url: base + '/settings/billing' }]] });
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /The free plan includes one project\./);
  assert.match(r.stderr, new RegExp(`${base}/settings/billing`));
});

test('init stops a member with no project and names the owner', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ projectsSeq: [[403, { status: 'not_allowed', message: 'No Lyngo project for this repository. Ask Owner Name to run lyngo init.' }]] });
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Ask Owner Name to run lyngo init\./);
});

test('init with no agent on the machine writes no agent config and says so', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ scaffold: () => [200, { patch: '', files: [] }] });
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /No coding agent has the Lyngo hook here\. Run lyngo localize before you commit\./);
  assert.ok(!fs.existsSync(path.join(repo, '.claude')));
  assert.deepEqual(fs.readdirSync(home()), ['.config']);
  assert.deepEqual(fs.readdirSync(path.join(home(), '.config')), ['lyngo']);
});

test('init needs a login first', async () => {
  const repo = makeRepo();
  const r = await run(['init'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not logged in\. Run lyngo login first\./);
  assert.equal(calls.length, 0);
});

test('status goes to the admin MCP endpoint with the token and the remote', async () => {
  loggedIn();
  const repo = makeRepo();
  const r = await run(['status'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /shop: react \/ react-i18next \/ t\(\), catalogs in lang/);
  const c = calls.find((x) => x.path === '/mcp/admin');
  assert.equal(c.headers.authorization, 'Bearer ' + TOKEN);
  assert.equal(c.headers['x-lyngo-remote'], REMOTE);
  assert.equal(c.body.params.name, 'status');
});

test('check prints the strings of one file: the text, path keys on a path-key project, the note when nothing changes', async () => {
  loggedIn();
  const repo = makeRepo();
  const file = 'resources/js/Hello.tsx';
  fs.writeFileSync(path.join(repo, file), 'export const Hello = () => <p>Hello</p>;\n');
  const answer = (over) => ({ file, project: 'shop', key_style: 'text', user_facing_strings: ['Hello', 'Sign in'], keys: { Hello: 'Hello', 'Sign in': 'Sign in' }, count: 2, changed: true, rewritten: 'x', existing_keys: [], note: 'Write "rewritten" back to the file.', ...over });

  state.check = answer();
  let r = await run(['check', file], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, `${file}: 2 user-facing strings\n  "Hello"\n  "Sign in"\n`);
  const c = calls.find((x) => x.path === '/mcp/admin');
  assert.deepEqual(c.body.params, { name: 'check', arguments: { path: file, content: 'export const Hello = () => <p>Hello</p>;\n' } });

  state.check = answer({ key_style: 'path', keys: { 'hello.title': 'Hello', 'hello.sign_in': 'Sign in' } });
  r = await run(['check', file], { cwd: repo });
  assert.equal(r.stdout, `${file}: 2 user-facing strings\n  hello.title => "Hello"\n  hello.sign_in => "Sign in"\n`);

  state.check = answer({ user_facing_strings: [], keys: [], count: 0, changed: false, rewritten: null, note: 'Nothing to localize.' });
  r = await run(['check', file], { cwd: repo });
  assert.equal(r.stdout, `${file}: 0 user-facing strings\nNothing to localize.\n`);
});

test('localize sends the changed files to the admin MCP endpoint and applies the patch', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /1 string localized in 1 file; 1 new key, 0 reused\./);
  assert.match(r.stdout, /fr: 1 translated, 0 from memory/);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  const loc = calls.find((c) => c.path === '/mcp/admin' && c.body.params.name === 'localize');
  assert.deepEqual(loc.body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx']);
  assert.equal(loc.body.params.arguments.format, 'patch');
  assert.equal(loc.headers['x-lyngo-remote'], REMOTE);
});

test('localize --all sends every tracked source file the server selects, committed or not, in batches', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'types.d.ts'), 'export {};\n');
  fs.mkdirSync(path.join(repo, 'vendor', 'x'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'vendor', 'x', 'a.php'), '<?php\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'files');
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /localizing 2 files in batches; each batch applies before the next\./);
  assert.match(r.stdout, /batch 1: 2\/2 files, 1 string localized/);
  assert.match(r.stdout, /1 string localized in 1 file; 1 new key, 0 reused\./);
  const sel = calls.find((c) => c.path === '/mcp/admin' && c.body.params.name === 'select_files');
  assert.deepEqual(sel.body.params.arguments.paths, ['resources/js/Hello.tsx', 'resources/js/app.ts', 'resources/js/types.d.ts']);
  const loc = calls.find((c) => c.path === '/mcp/admin' && c.body.params.name === 'localize');
  assert.deepEqual(loc.body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx', 'resources/js/app.ts']);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
});

test('localize sends both catalog folders, read again before every batch', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  fs.mkdirSync(path.join(repo, 'resources', 'js', 'locales'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'locales', 'en.json'), '{}\n');
  fs.mkdirSync(path.join(repo, 'lang'));
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), '{}\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'files');
  reset({ jsCatalogFolder: 'resources/js/locales', localizeTwoBatches: true });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const locs = calls.filter((c) => c.path === '/mcp/admin' && c.body.params.name === 'localize');
  assert.equal(locs.length, 2);
  assert.deepEqual(locs[0].body.params.arguments.catalogs.map((c) => c.path), ['lang/en.json', 'resources/js/locales/en.json']);
  assert.deepEqual(locs[1].body.params.arguments.catalogs.map((c) => c.path), ['lang/en.json', 'lang/fr.json', 'resources/js/locales/en.json']);
  assert.equal(fs.readFileSync(path.join(repo, 'lang', 'fr.json'), 'utf8'), '{\n    "Hello": "Bonjour"\n}\n');
});

test('init treats --languages as targets: a new project keeps English as its source unless --primary says otherwise', async () => {
  loggedIn();
  reset({ projectsSeq: [[201, { status: 'created', project: project({ primary_language: null, languages: [] }), workspace: { id: 'w1', name: 'Acme' } }]], languages: [] });
  const repo = makeRepo();
  const r = await run(['init', '--yes', '--languages', 'fr,de'], { cwd: repo, pathDirs: [stubClaude().dir] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls.find((c) => c.method === 'PATCH').body, { languages: ['en', 'fr', 'de'], primary_language: 'en' });
});

test('init --primary sets another source language', async () => {
  loggedIn();
  reset({ projectsSeq: [[201, { status: 'created', project: project({ primary_language: null, languages: [] }), workspace: { id: 'w1', name: 'Acme' } }]], languages: [] });
  const r2 = await run(['init', '--yes', '--languages', 'en', '--primary', 'de'], { cwd: makeRepo(), pathDirs: [stubClaude().dir] });
  assert.equal(r2.code, 0, r2.out);
  assert.deepEqual(calls.find((c) => c.method === 'PATCH').body, { languages: ['de', 'en'], primary_language: 'de' });
});

test('login stops with a plain message when the server does not answer with a code', async () => {
  reset({ deviceBroken: true });
  const r = await run(['login']);
  assert.notEqual(r.code, 0);
  assert.ok(!r.out.includes('undefined'), r.out);
  assert.match(r.out, /did not answer with a login code/);
});

test('translate fills a missing catalog from the primary one, in chunks of 100', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  const en = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`Key ${i}`, `Key ${i}`]));
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify(en, null, 2) + '\n');
  const r = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /fr: 130 translated, 0 from memory -> lang\/fr\.json/);
  const fr = JSON.parse(fs.readFileSync(path.join(repo, 'lang', 'fr.json'), 'utf8'));
  assert.equal(Object.keys(fr).length, 130);
  assert.equal(fr['Key 7'], '[fr] Key 7');
  const chunks = calls.filter((c) => c.path === '/mcp/admin' && c.body.params.name === 'translate');
  assert.deepEqual(chunks.map((c) => c.body.params.arguments.keys.length), [100, 30]);
  // A second run has nothing left to do.
  const again = await run(['translate', 'fr'], { cwd: repo });
  assert.match(again.stdout, /fr: complete, 130 keys\./);
});

test('translate refuses a language the project does not have', async () => {
  loggedIn();
  const repo = makeRepo();
  const r = await run(['translate', 'xx'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.out, /xx is not one of the project's languages/);
});

test('init names the languages that have no catalog yet and says how to fill them', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify({ Hello: 'Hello', Save: 'Save' }) + '\n');
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'app.ts'), "import './bootstrap';\n");
  const r = await run(['init', '--languages', 'fr,de', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /No catalog yet for fr, de: lang\/<code>\.json is missing, and en\.json holds 2 keys/);
  // --yes fills them right away.
  assert.match(r.stdout, /fr: 2 translated/);
  assert.match(r.stdout, /de: 2 translated/);
  assert.ok(fs.existsSync(path.join(repo, 'lang', 'de.json')));
});

test('localize --no-translate sends translate: false and says the catalogs were left alone', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  const r = await run(['localize', '--no-translate'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const loc = calls.find((c) => c.path === '/mcp/admin' && c.body.params.name === 'localize');
  assert.equal(loc.body.params.arguments.translate, false);
  assert.match(r.stdout, /catalogs: not translated \(keys only\)\./);
});

test('onboard: an agent runs it four times and the person acts twice', async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'composer.json'), '{ "require": { "laravel/framework": "^13.0" } }\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'laravel');
  const id = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  reset({ tokenSeq: [[400, { error: 'authorization_pending' }]], scaffold: () => [200, { patch: '', files: [] }] });

  // 1. No token: it starts a login and stops with the instruction.
  let r = await run(['onboard', '--run=' + id], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\[1\/7\] Checking the repository/);
  assert.match(r.stdout, /WAITING FOR THE PERSON\n {2}Ask the person to open .*enter the code BCDF-GHJK/);
  assert.match(r.stdout, new RegExp(`Then run: lyngo onboard --run=${id}`));
  assert.deepEqual(state.runSteps.map((x) => [x.step, x.state]), [['cli', 'done'], ['login', 'waiting']]);

  // 2. The person confirmed: the pending code is approved, the project is found, languages are missing.
  state.tokenSeq = [[200, { token: TOKEN, prefix: TOKEN.slice(0, 8), user: { name: 'Dev', email: 'dev@example.com' } }]];
  state.runSteps = [];
  r = await run(['onboard', '--run=' + id], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Logged in as dev@example.com/);
  assert.match(r.stdout, /Found shop\./);
  assert.match(r.stdout, /Ask the person which languages to translate into/);
  assert.deepEqual(state.runSteps.map((x) => [x.step, x.state]), [['cli', 'done'], ['login', 'done'], ['github', 'done'], ['setup', 'running'], ['languages', 'waiting']]);
  assert.ok(state.runSteps.every((x) => x.step === 'cli' || x.authed), 'steps after the login carry the token');

  // 3. With the languages: setup, hook, and it asks for one change.
  state.runSteps = [];
  r = await run(['onboard', '--run=' + id, '--languages', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Languages: en -> fr/);
  assert.match(r.stdout, /Make one change a person can see/);
  const steps3 = state.runSteps.map((x) => x.step);
  assert.ok(['languages', 'setup', 'hook', 'localize'].every((k) => steps3.includes(k)), steps3.join(','));
  assert.equal(state.runSteps.find((x) => x.step === 'localize').state, 'waiting');

  // 4. One changed file: localized, done.
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  state.runSteps = [];
  r = await run(['onboard', '--run=' + id, '--languages', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /DONE\. 1 strings localized in 1 files; 1 new keys, 0 reused; 1 languages filled\./);
  assert.equal(state.runSteps.find((x) => x.step === 'localize').state, 'done');
});

test('onboard refuses a folder that is not a Laravel repository', async () => {
  const repo = makeRepo();
  const r = await run(['onboard', '--run=0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.out, /not a Laravel application/);
  assert.deepEqual(state.runSteps.map((x) => [x.step, x.state]), [['cli', 'failed']]);
});

// ── lyngo localize --hook ─────────────────────────────────────────────────

const STOP = '{"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}';
const sha1 = (file) => createHash('sha1').update(fs.readFileSync(file)).digest('hex');
const hookState = (repo) => path.join(repo, '.git', 'lyngo-hook.json');
const mcpCalls = () => calls.filter((c) => c.path === '/mcp/admin');
function helloRepo() {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  return repo;
}

test('localize --hook prints one JSON object: a line for the person, the report for the agent; the files are patched and the state is written', async () => {
  loggedIn();
  const repo = helloRepo();
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout.trim().split('\n').length, 1, 'one line on stdout');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out).sort(), ['hookSpecificOutput', 'systemMessage']);
  assert.equal(out.systemMessage, 'Lyngo: 1 string localized in 1 file, 1 new key; fr: 1 translated');
  assert.equal(out.hookSpecificOutput.hookEventName, 'Stop');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /^lyngo: 1 string localized in 1 file; 1 new key, 0 reused\.\n {2}resources\/js\/Hello\.tsx: "Hello"\n {2}files changed: 1\n {2}fr: 1 translated, 0 from memory\n/);
  assert.match(ctx, /\n {2}path keys no catalog holds: "auth\.missing"\n/);
  assert.match(ctx, /already updated these files and the catalogs on disk\. Tell the user in one or two sentences what Lyngo changed\. Do not edit those files or the catalogs again\./);
  const file = path.join(repo, 'resources', 'js', 'Hello.tsx');
  assert.equal(fs.readFileSync(file, 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(hookState(repo), 'utf8')), { 'resources/js/Hello.tsx': sha1(file) });
  assert.doesNotMatch(g(repo, 'status', '--porcelain', '--untracked-files=all'), /lyngo-hook/);
});

test('localize runs the project\'s formatter on the files it changed; the hook state keeps the formatted sha1; --no-format runs none', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, '.prettierrc'), '{}\n');
  const log = path.join(repo, '..', 'prettier.log');
  fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
  // The fake prettier adds a line to each file it gets, as a formatter would change it.
  fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'prettier'), `#!/bin/sh\necho "$*" >> "${log}"\nfor f in "$@"; do case "$f" in --*) ;; *) echo '// formatted' >> "$f";; esac; done\n`, { mode: 0o755 });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /\n {2}files changed: 1\n {2}Formatted 1 file with prettier\.\n/);
  assert.equal(fs.readFileSync(log, 'utf8'), '--write --ignore-unknown resources/js/Hello.tsx\n');
  const file = path.join(repo, 'resources', 'js', 'Hello.tsx');
  assert.equal(fs.readFileSync(file, 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n// formatted\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(hookState(repo), 'utf8')), { 'resources/js/Hello.tsx': sha1(file) }, 'the next stop does not send the formatted file again');

  fs.writeFileSync(file, 'export const Hello = () => <p>Hello</p>;\n');
  reset();
  const off = await run(['localize', '--no-format'], { cwd: repo });
  assert.equal(off.code, 0, off.out);
  assert.doesNotMatch(off.stdout, /Formatted|formatter/);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').length, 2, 'not called again');
});

test('localize --hook stays silent while Claude is already continuing for a stop hook', async () => {
  loggedIn();
  const repo = helloRepo();
  const r = await run(['localize', '--hook'], { cwd: repo, input: '{"stop_hook_active":true}' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, '');
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
});

test('localize --hook with no changed files prints nothing and calls nobody', async () => {
  loggedIn();
  const repo = makeRepo();
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, '');
  assert.equal(calls.length, 0);
});

test('localize --hook sends nothing when nothing changed since its last run, and sends a file again once it is edited', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Other.tsx'), 'export const Other = 1;\n');
  const first = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(mcpCalls().find((c) => c.body.params.name === 'localize').body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx', 'resources/js/Other.tsx']);

  reset();
  const again = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(again.code, 0, again.out);
  assert.equal(again.stdout, '');
  assert.equal(calls.length, 0, 'no status call, no localize call');

  // Plain localize ignores the hook state: it sends every changed file.
  reset({ localizeNothing: true });
  const plain = await run(['localize'], { cwd: repo });
  assert.equal(plain.code, 0, plain.out);
  assert.equal(mcpCalls().find((c) => c.body.params.name === 'localize').body.params.arguments.files.length, 2);

  reset({ localizeNothing: true });
  fs.appendFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Bye = () => <p>Bye</p>;\n');
  const edited = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(edited.code, 0, edited.out);
  assert.deepEqual(mcpCalls().find((c) => c.body.params.name === 'localize').body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx']);
  assert.deepEqual(JSON.parse(edited.stdout), { systemMessage: 'Lyngo: checked 1 file, nothing to localize' });
});

test('localize --hook with nothing to localize prints only the line for the person', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeNothing: true });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(r.stdout), { systemMessage: 'Lyngo: checked 1 file, nothing to localize' });
  assert.ok(fs.existsSync(hookState(repo)), 'a checked file is not sent again');
});

test('localize --hook turns every failure into one JSON object with the fix, exits 0 and records nothing', async () => {
  const repo = helloRepo();
  const cases = [
    [() => {}, /^Lyngo: not logged in\. Run lyngo login first$/, /Tell the user, with the fix: run \/lyngo:login/],
    [() => { loggedIn(); reset({ mcpFail: [404, { error: 'no_project', message: 'No Lyngo project for this repository. Run lyngo init.' }] }); }, /^Lyngo: No Lyngo project for this repository\. Run lyngo init$/, /with the fix: run \/lyngo:init/],
    [() => { reset({ mcpFail: [500, { message: 'Server Error' }] }); }, /^Lyngo: Server Error$/, /with the fix: run \/lyngo:localize to try again\.$/],
  ];
  for (const [setup, line, fix] of cases) {
    setup();
    const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    const out = JSON.parse(r.stdout);
    assert.match(out.systemMessage, line);
    assert.equal(out.hookSpecificOutput.hookEventName, 'Stop');
    assert.match(out.hookSpecificOutput.additionalContext, /^Lyngo could not localize the changes: /);
    assert.match(out.hookSpecificOutput.additionalContext, fix);
    assert.ok(!r.out.includes(TOKEN));
    assert.ok(!fs.existsSync(hookState(repo)));
  }
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
});

// ── 0.2.7: localize and translate run as server jobs ──────────────────────

test('localize starts a job, polls job_status until it is done, applies the result and shows progress', async () => {
  loggedIn();
  reset({ jobs: {}, jobRunning: 7 });
  const repo = helloRepo();
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const loc = mcpCalls().find((c) => c.body.params.name === 'localize');
  assert.equal(loc.body.params.arguments.async, true);
  const polls = mcpCalls().filter((c) => c.body.params.name === 'job_status');
  assert.equal(polls.length, 8);
  assert.ok(polls.every((c) => c.body.params.arguments.job === 'job-1'));
  assert.match(r.stdout, /Lyngo is still working \(running, 15 s\)/);
  assert.match(r.stdout, /1 string localized in 1 file; 1 new key, 0 reused\./);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
});

test('localize --hook waits for the job and still prints one JSON object, no progress lines', async () => {
  loggedIn();
  reset({ jobs: {}, jobRunning: 7 });
  const repo = helloRepo();
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout.trim().split('\n').length, 1, 'one line on stdout');
  const out = JSON.parse(r.stdout);
  assert.equal(out.systemMessage, 'Lyngo: 1 string localized in 1 file, 1 new key; fr: 1 translated');
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /still working/);
});

test('a failed job stops localize with the server\'s message and changes nothing', async () => {
  loggedIn();
  reset({ jobs: {}, jobFail: 'Lyngo could not finish this job on the server. Run the command again; if it fails again, send us the job id job-1.' });
  const repo = helloRepo();
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /lyngo: Lyngo could not finish this job on the server\. Run the command again; if it fails again, send us the job id job-1\./);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
});

test('a job that never finishes gives up after the timeout with a clear message', async () => {
  loggedIn();
  reset({ jobs: {}, jobRunning: 1e9 });
  const r = await run(['localize'], { cwd: helloRepo(), env: { LYNGO_JOB_TIMEOUT: '60' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the server did not finish within 1 minutes \(job job-1\)\. Run the command again later\./);
});

test('localize sends Laravel\'s lang/<code>/*.php files with the catalogs', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.mkdirSync(path.join(repo, 'lang', 'en'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'lang', 'fr'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), '{}\n');
  fs.writeFileSync(path.join(repo, 'lang', 'en', 'orders.php'), "<?php\n\nreturn ['title' => 'Orders'];\n");
  fs.writeFileSync(path.join(repo, 'lang', 'en', 'auth.php'), "<?php\n\nreturn [];\n");
  fs.writeFileSync(path.join(repo, 'lang', 'fr', 'orders.php'), "<?php\n\nreturn ['title' => 'Commandes'];\n");
  fs.writeFileSync(path.join(repo, 'lang', 'fr', 'notes.txt'), 'not a lang file\n');
  reset({ jobs: {} });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const loc = mcpCalls().find((c) => c.body.params.name === 'localize');
  assert.deepEqual(loc.body.params.arguments.catalogs.map((c) => c.path), ['lang/en.json', 'lang/en/auth.php', 'lang/en/orders.php', 'lang/fr/orders.php']);
  assert.equal(loc.body.params.arguments.catalogs.find((c) => c.path === 'lang/fr/orders.php').content, "<?php\n\nreturn ['title' => 'Commandes'];\n");
});

test('localize prints what the server skipped, the keys a language did not get and its notes', async () => {
  loggedIn();
  reset({
    jobs: {},
    localizeReport: { skipped: [{ path: 'resources/js/Data.tsx', reason: 'too large for one call: split it, or let a scan localize it' }], languages: { fr: { translated: 1, from_memory: 0, flagged: [], untranslated: ['Goodbye', 'Thanks'] } } },
    localizeNext: 'Apply the patch with git apply, then show the user the report. Some translations did not fit in this call: run `lyngo translate fr`.',
  });
  const r = await run(['localize'], { cwd: helloRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /fr: 2 keys not translated yet \("Goodbye", "Thanks"\): run lyngo translate fr/);
  assert.match(r.stdout, /skipped resources\/js\/Data\.tsx: too large for one call: split it, or let a scan localize it/);
  assert.match(r.stdout, /\n {2}Some translations did not fit in this call: run `lyngo translate fr`\.\n/);
  assert.doesNotMatch(r.stdout, /Apply the patch/);
});

test('localize prints each flagged key with its file:line and the reason', async () => {
  loggedIn();
  const flagged = [
    { key: 'How do I get a token?', reason: 'untranslated word "token"', file: 'resources/js/pages/canvas.tsx', line: 215 },
    { key: 'Save', reason: null },
    'Old server key',
  ];
  reset({ jobs: {}, localizeReport: { languages: { fr: { translated: 3, from_memory: 0, flagged } } } });
  const r = await run(['localize'], { cwd: helloRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\n {2}fr: 3 translated, 0 from memory; 3 flagged for review\n/);
  assert.match(r.stdout, /\n {4}resources\/js\/pages\/canvas\.tsx:215 "How do I get a token\?": untranslated word "token"\n/);
  assert.match(r.stdout, /\n {4}"Save"\n/);
  assert.match(r.stdout, /\n {4}"Old server key"\n/);
});

test('localize and translate print every flagged key, none cut', async () => {
  loggedIn();
  const flagged = Array.from({ length: 14 }, (_, i) => ({ key: `Key ${i}`, reason: 'untranslated', file: 'resources/js/A.tsx', line: i + 1 }));
  reset({ jobs: {}, localizeReport: { languages: { fr: { translated: 14, from_memory: 0, flagged } } } });
  const repo = helloRepo();
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.includes(['  fr: 14 translated, 0 from memory; 14 flagged for review', ...flagged.map((f) => `    resources/js/A.tsx:${f.line} "${f.key}": untranslated`)].join('\n') + '\n'), r.stdout);
  assert.doesNotMatch(r.stdout, /more/);
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify({ Hello: 'Hello' }));
  reset({ translateReport: { languages: { fr: { translated: 1, from_memory: 0, flagged: flagged.map((f) => f.key) } } } });
  const t = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(t.code, 0, t.out);
  assert.ok(t.stdout.includes(flagged.map((f) => `    "${f.key}"`).join('\n') + '\n'), t.stdout);
});

test('translate prints each flagged key with the reason', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify({ 'How do I get a token?': 'How do I get a token?' }));
  reset({ translateReport: { languages: { fr: { translated: 1, from_memory: 0, flagged: [{ key: 'How do I get a token?', reason: 'untranslated word "token"' }] } } } });
  const t = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(t.code, 0, t.out);
  assert.match(t.stdout, /fr: 1 translated, 0 from memory; 1 flagged for review -> lang\/fr\.json\n {4}"How do I get a token\?": untranslated word "token"\n/);
});

test('localize --dry with jobs ends: each call sends only what the last one deferred', async () => {
  loggedIn();
  const repo = makeRepo();
  for (const name of ['A', 'B', 'C']) fs.writeFileSync(path.join(repo, 'resources', 'js', name + '.tsx'), `export const ${name} = () => <p>${name}</p>;\n`);
  reset({ jobs: {}, localizeOneAtATime: true });
  const r = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const locs = mcpCalls().filter((c) => c.body.params.name === 'localize');
  assert.deepEqual(locs.map((c) => c.body.params.arguments.files.length), [3, 2, 1]);
});

test('translate runs each chunk as a job and writes the catalog', async () => {
  loggedIn();
  reset({ jobs: {}, jobRunning: 2 });
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify({ Hello: 'Hello', Save: 'Save' }, null, 2) + '\n');
  const r = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /fr: 2 translated, 0 from memory -> lang\/fr\.json/);
  assert.equal(mcpCalls().find((c) => c.body.params.name === 'translate').body.params.arguments.async, true);
  assert.equal(mcpCalls().filter((c) => c.body.params.name === 'job_status').length, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'lang', 'fr.json'), 'utf8')).Save, '[fr] Save');
});

// ── 0.2.8: a dropped connection is tried again ─────────────────────────────

const RETRY_LINE = /lyngo: connection problem \([^)]+\), trying again in \d+ s \(\d\/4\)\./g;

test('a dropped connection is tried again: the command succeeds and says so in one line', async () => {
  loggedIn();
  reset({ faults: ['reset', null] });
  const r = await run(['status'], { cwd: makeRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /shop: react \/ react-i18next \/ t\(\), catalogs in lang/);
  assert.equal(r.stderr, 'lyngo: connection problem (ECONNRESET), trying again in 2 s (1/4).\n');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, calls[0].body, 'the same body goes again');
});

test('a proxy error before the origin answered (524) is tried again', async () => {
  loggedIn();
  reset({ faults: [524, 524, null] });
  const r = await run(['status'], { cwd: makeRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /shop: react/);
  assert.equal(r.stderr.match(RETRY_LINE).length, 2);
  assert.match(r.stderr, /connection problem \(HTTP 524\), trying again in 5 s \(2\/4\)\./);
  assert.equal(calls.length, 3);
});

test('a connection that keeps dropping stops after 4 attempts with the could-not-reach message', async () => {
  loggedIn();
  reset({ faults: ['reset'] });
  const r = await run(['status'], { cwd: makeRepo() });
  assert.equal(r.code, 1);
  assert.equal(calls.length, 4);
  assert.equal(r.stderr.match(RETRY_LINE).length, 3);
  assert.match(r.stderr, /trying again in 10 s \(3\/4\)\.\nlyngo: could not reach http:\/\/127\.0\.0\.1:\d+ \(ECONNRESET\)\.\n$/);
});

test('a 400 or a 404 is never tried again', async () => {
  loggedIn();
  const repo = makeRepo();
  for (const status of [400, 404]) {
    reset({ faults: [status] });
    const r = await run(['status'], { cwd: repo });
    assert.equal(r.code, 1);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(r.stderr, /trying again/);
  }
});

// ── HTTP 429: the server's limit of calls per minute ───────────────────────

const throttleLine = (wait, n) => `lyngo: too many calls, trying again in ${wait} s (${n}/6).\n`;

test('localize --all waits on a 429 in the middle of a run and applies every batch, each job started once', async () => {
  loggedIn();
  const repo = makeRepo();
  for (const name of ['A', 'B']) fs.writeFileSync(path.join(repo, 'resources', 'js', name + '.tsx'), `export const ${name} = 1;\n`);
  // select_files, status, batch 1 (start, 429 on its poll, running, done), batch 2 (429 on its start, then as usual).
  reset({ jobs: {}, localizeBatch: 1, localized: [], localizeMark: true, headers: { 'Retry-After': '7' }, faults: [null, null, null, 429, null, null, 429, null] });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, throttleLine(7, 1) + throttleLine(7, 1));
  const files = ['resources/js/A.tsx', 'resources/js/B.tsx', 'resources/js/app.ts'];
  assert.deepEqual([...state.localized].sort(), files);
  for (const f of files) assert.match(fs.readFileSync(path.join(repo, f), 'utf8'), /^\/\/ localized\n[^\n]+\n$/);
  assert.equal(Object.keys(state.jobs).length, 3);
  assert.deepEqual(calls[4].body, calls[3].body, 'the same poll goes again');
  assert.equal(calls[6].body.params.name, 'localize');
  assert.deepEqual(calls[7].body, calls[6].body, 'the same batch goes again');
});

test('a server that always answers 429 stops the command after 5 waits; a wait is 15 s without a usable Retry-After, 60 s at most', async () => {
  loggedIn();
  const repo = makeRepo();
  for (const [header, wait] of [[undefined, 15], ['0', 15], ['soon', 15], ['3600', 60]]) {
    reset({ faults: [429], headers: header === undefined ? {} : { 'Retry-After': header } });
    const r = await run(['status'], { cwd: repo });
    assert.equal(r.code, 1);
    assert.equal(calls.length, 6);
    assert.equal(r.stderr, [1, 2, 3, 4, 5].map((n) => throttleLine(wait, n)).join('') + 'lyngo: too many calls. Wait a minute and try again.\n');
  }
});

test('429 waits and connection problems are counted apart', async () => {
  loggedIn();
  reset({ faults: ['reset', 429, 'reset', 429, 429, 'reset', 429, 429, null] });
  const r = await run(['status'], { cwd: makeRepo() });
  assert.equal(r.code, 0, r.out);
  assert.equal(calls.length, 9);
  assert.equal(r.stderr.match(RETRY_LINE).length, 3);
  assert.equal(r.stderr.match(/too many calls, trying again/g).length, 5);
});

test('429 waits while a job is polled count in the job time limit', async () => {
  loggedIn();
  // status, start, then one 429 before each "running": 62.5 s a poll, so the second one passes the limit.
  reset({ jobs: {}, jobRunning: 1e9, headers: { 'Retry-After': '60' }, faults: [null, null, 429, null, 429, null] });
  const r = await run(['localize'], { cwd: helloRepo(), env: { LYNGO_JOB_TIMEOUT: '120' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the server did not finish within 2 minutes \(job job-1\)/);
  assert.equal(state.jobs['job-1'].polls, 2);
});

test('localize --hook does not wait on a 429: one JSON object, nothing on stderr', async () => {
  loggedIn();
  reset({ faults: [429, null], headers: { 'Retry-After': '7' } });
  const r = await run(['localize', '--hook'], { cwd: helloRepo(), input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, '');
  assert.equal(calls.length, 1);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(r.stdout).systemMessage, 'Lyngo: too many calls. Wait a minute and try again');
});

test('onboard does not wait on a 429 for a progress report', async () => {
  loggedIn();
  reset({ faults: [429, null] });
  const r = await run(['onboard', '--run=' + 'a'.repeat(24)], { cwd: scratch });
  assert.equal(r.code, 1);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(r.stderr, /too many calls/);
});

test('localize --hook tries again without a word on the terminal', async () => {
  loggedIn();
  reset({ faults: ['reset', null] });
  const r = await run(['localize', '--hook'], { cwd: helloRepo(), input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, '');
  assert.equal(JSON.parse(r.stdout).systemMessage, 'Lyngo: 1 string localized in 1 file, 1 new key; fr: 1 translated');
});

// ── 0.2.10: the server's warnings reach the terminal and the agent ─────────

const ENUM_WARNING = 'Enum labels, left as written: app/Tables/ServerTable.php:31 ServerTable status (ServerStatus): app/Enums/ServerStatus.php is not in this change';
const warnings = (n) => Array.from({ length: n }, (_, i) => (i === 0 ? ENUM_WARNING : `Left as written: resources/js/Page${i}.tsx "Text ${i}"`));

test('localize prints the server warnings once each, after the other report lines', async () => {
  loggedIn();
  const repo = helloRepo();
  const three = warnings(3);
  reset({ localizeReport: { warnings: [...three, three[0]] } });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.endsWith(['  warnings (3):', ...three.map((w) => '    ' + w)].join('\n') + '\n'), r.stdout);
});

test('localize prints every warning, none cut; no warnings, no header', async () => {
  loggedIn();
  const repo = helloRepo();
  const many = warnings(25);
  reset({ localizeReport: { warnings: many } });
  const r = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.endsWith(['  warnings (25):', ...many.map((w) => '    ' + w)].join('\n') + '\n'), r.stdout);
  assert.doesNotMatch(r.stdout, /more/);
  reset();
  const none = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(none.code, 0, none.out);
  assert.doesNotMatch(none.stdout, /warnings \(/);
});

test('localize --hook passes the warnings to the agent', async () => {
  loggedIn();
  reset({ localizeReport: { warnings: warnings(3) } });
  const r = await run(['localize', '--hook'], { cwd: helloRepo(), input: STOP });
  assert.equal(r.code, 0, r.out);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes(['  warnings (3):', ...warnings(3).map((w) => '    ' + w)].join('\n') + '\n\nLyngo has already updated'), ctx);
});

test('a hook report past the clip is cut for the agent, and written whole to a file the agent gives the user; a run by hand prints it all', async () => {
  loggedIn();
  const many = warnings(200); // about 9,000 characters, past the 7,000 the agent gets
  reset({ localizeReport: { warnings: many } });
  const repo = helloRepo();
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout.trim().split('\n').length, 1, 'one JSON object');
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  const m = /\n\nThe report is cut here\. The whole report is in (\S+lyngo-report-\d+\.txt): give the user that path\.\n\nLyngo has already updated/.exec(ctx);
  assert.ok(m, ctx.slice(-400));
  assert.ok(ctx.indexOf('\n\nLyngo has already updated') <= 7000, 'the report part stays within the clip');
  assert.ok(!ctx.includes(many[199]), 'the last warning is past the clip');
  const whole = fs.readFileSync(m[1], 'utf8');
  fs.rmSync(m[1]);
  assert.ok(whole.endsWith(['  warnings (200):', ...many.map((w) => '    ' + w)].join('\n') + '\n'), whole.slice(-300));
  reset({ localizeReport: { warnings: many } });
  const byHand = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(byHand.code, 0, byHand.out);
  assert.ok(byHand.stdout.endsWith(['  warnings (200):', ...many.map((w) => '    ' + w)].join('\n') + '\n'), byHand.stdout.slice(-300));
});

test('translate prints the server warnings of every chunk once each', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), JSON.stringify(Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`Key ${i}`, `Key ${i}`]))) + '\n');
  reset({ translateReport: { warnings: ['Machine text kept in the catalog: Key 3'] } });
  const r = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /fr: 130 translated, 0 from memory -> lang\/fr\.json\n {2}warnings \(1\):\n {4}Machine text kept in the catalog: Key 3\n$/);
});

// ── needs and context: the working tree's copy of what the server read from GitHub ──

const SERVER_STATUS = "<?php\n\nnamespace App\\Enums;\n\nenum ServerStatus: string\n{\n    case READY = 'ready';\n\n    public function getLabel(): string\n    {\n        return __('Ready');\n    }\n}\n";

// Hello.tsx changed; the enum committed, so only the server's "needs" sends it.
function needsRepo() {
  const repo = helloRepo();
  fs.mkdirSync(path.join(repo, 'app', 'Enums'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'Enums', 'ServerStatus.php'), SERVER_STATUS);
  g(repo, 'add', 'app/Enums/ServerStatus.php');
  g(repo, 'commit', '-q', '-m', 'enum');
  return repo;
}

const localizeCalls = () => mcpCalls().filter((c) => c.body.params.name === 'localize');

test('localize does not apply an answer with "needs": it sends the batch again with those files from disk as context, applies the second answer, and never loops', async () => {
  loggedIn();
  const repo = needsRepo();
  // Outside the repository, a symlink out of it, missing, absolute, or already in the batch: all left out.
  fs.writeFileSync(path.join(scratch, 'outside.php'), '<?php // secret\n');
  fs.symlinkSync(path.join(scratch, 'outside.php'), path.join(repo, 'app', 'Link.php'));
  fs.writeFileSync(path.join(repo, '.env'), 'APP_KEY=secret\n');
  fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'config', 'services.php'), "<?php return ['key' => 'secret'];\n");
  reset({ jobs: {}, localizeNeeds: ['app/Enums/ServerStatus.php', '.env', 'config/services.php', '../outside.php', 'app/Link.php', 'app/Missing.php', path.join(scratch, 'outside.php'), 'resources/js/Hello.tsx'], needsAgain: true });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const [first, second, ...more] = localizeCalls();
  assert.equal(more.length, 0, 'one retry, whatever the second answer says');
  assert.equal(first.body.params.arguments.context, undefined);
  assert.deepEqual(second.body.params.arguments.context, [{ path: 'app/Enums/ServerStatus.php', content: SERVER_STATUS }]);
  assert.deepEqual(second.body.params.arguments.files, first.body.params.arguments.files);
  assert.deepEqual(second.body.params.arguments.catalogs, first.body.params.arguments.catalogs);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.ok(!r.out.includes('secret'));
  assert.match(r.stdout, /sending 1 file the server reads from this working tree, and the batch again/);
  assert.match(r.stdout, /1 string localized in 1 file; 1 new key, 0 reused\./);
});

test('localize --hook retries a batch with "needs" the same way, without a word on the terminal', async () => {
  loggedIn();
  const repo = needsRepo();
  reset({ localizeNeeds: ['app/Enums/ServerStatus.php'] });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(r.stdout).systemMessage, 'Lyngo: 1 string localized in 1 file, 1 new key');
  assert.deepEqual(localizeCalls().map((c) => c.body.params.arguments.context), [undefined, [{ path: 'app/Enums/ServerStatus.php', content: SERVER_STATUS }]]);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
});

test('localize applies an answer with "needs" when none of the needed files can be read from the repository', async () => {
  loggedIn();
  const repo = needsRepo();
  reset({ localizeNeeds: ['app/Missing.php', '../outside.php'] });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(localizeCalls().length, 1);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('first answer')}</p>;\n");
});

// ── 0.2.18: "needs_sha" names the blob the server read; a copy with that blob is not sent again ──

test('localize leaves out a needed file whose blob is the one the server read, and keeps the answer when none is left', async () => {
  loggedIn();
  const repo = needsRepo();
  const enumPath = 'app/Enums/ServerStatus.php';
  fs.mkdirSync(path.join(repo, 'app', 'Models'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'Models', 'Server.php'), '<?php class Server {}\n');
  g(repo, 'add', 'app/Models/Server.php');
  g(repo, 'commit', '-q', '-m', 'model');
  const blob = g(repo, 'hash-object', enumPath).trim();
  reset({ localizeNeeds: [enumPath, 'app/Models/Server.php'], localizeNeedsSha: { [enumPath]: blob, 'app/Models/Server.php': '0'.repeat(40) } });
  let r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(localizeCalls().map((c) => c.body.params.arguments.context), [undefined, [{ path: 'app/Models/Server.php', content: '<?php class Server {}\n' }]]);

  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  reset({ localizeNeeds: [enumPath], localizeNeedsSha: { [enumPath]: blob } });
  r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(localizeCalls().length, 1);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('first answer')}</p>;\n");
});

test('localize --all compares a file an earlier batch patched by the content it sent, and sends the disk\'s copy only when the server read another', async () => {
  loggedIn();
  const hello = 'export const Hello = () => <p>Hello</p>;\n';
  const allRepo = () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), hello);
    g(repo, 'add', '.');
    g(repo, 'commit', '-q', '-m', 'files');
    return repo;
  };
  let repo = allRepo();
  reset({ localizeReadAt: g(repo, 'hash-object', 'resources/js/Hello.tsx').trim() });
  let r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(localizeCalls().length, 2, 'the patched file is what the server read before the patch: no third call');

  fs.rmSync(repo, { recursive: true, force: true });
  repo = allRepo();
  reset({ localizeReadAt: '0'.repeat(40) });
  r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const locs = localizeCalls();
  assert.equal(locs.length, 3);
  assert.deepEqual(locs[2].body.params.arguments.context, [{ path: 'resources/js/Hello.tsx', content: "export const Hello = () => <p>{t('Hello')}</p>;\n" }]);
});

// ── 0.2.11: the report counts every file the patch changed; the hook localizes the session's project ──

const ENUM_COUNTS = { enums_read: 2, enums_targeted: 1, enums_added: 1, enums_existing: 0, resource: 2, prop: 0, text: 0, blade: 0, livewire: 0, table: 5, components: 0, types: 0, filament: 0, tables_reported: 1, left: 1 };

test('localize counts the files a patch changes with no string wrapped, names the enum-label parts, and does not say "Nothing to change"', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeEnumOnly: { counts: ENUM_COUNTS } });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /lyngo: 0 strings localized in 0 files; 0 new keys, 0 reused\.\n {2}files changed: 3\n {2}enum labels: 1 enum, 2 resources, 5 table columns\n/);
  assert.doesNotMatch(r.stdout, /Nothing to change/);
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'Enums', 'ServerStatus.php'), 'utf8'), '<?php enum ServerStatus: string {}\n');
});

test('localize counts the catalogs apart, and an older server without enum_labels gets no enum-labels line', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeEnumOnly: { catalog: true } });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /lyngo: 0 strings localized in 0 files; 1 new key, 0 reused\.\n {2}files changed: 3, catalogs changed: 1\n/);
  assert.doesNotMatch(r.stdout, /enum labels/);
  assert.doesNotMatch(r.stdout, /Nothing to change/);
});

test('localize with no patch still says "Nothing to change" and counts no file', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeNothing: true });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Nothing to change: every string a person reads already goes through an i18n call\./);
  assert.doesNotMatch(r.stdout, /files changed|enum labels/);
});

test('localize --hook says what an enum-label patch changed when no string was wrapped, and gives the agent the new lines', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeEnumOnly: { counts: ENUM_COUNTS } });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  const out = JSON.parse(r.stdout);
  assert.equal(out.systemMessage, 'Lyngo: 3 files changed (enum labels)');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /^lyngo: 0 strings localized in 0 files; 0 new keys, 0 reused\.\n {2}files changed: 3\n {2}enum labels: 1 enum, 2 resources, 5 table columns\n/);
  assert.match(ctx, /Lyngo has already updated these files/);
  assert.doesNotMatch(ctx, /Nothing to change/);
});

test('localize --hook keeps the strings line when strings were wrapped and adds the files the patch also changed', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeEnumOnly: { counts: ENUM_COUNTS, wrapped: true, catalog: true } });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(r.stdout).systemMessage, 'Lyngo: 1 string localized in 1 file, 1 new key, 2 more files changed (enum labels)');
});

function otherRepo() {
  const other = path.join(scratch, 'other');
  fs.mkdirSync(other, { recursive: true });
  g(other, 'init', '-q', '-b', 'main');
  return other;
}

test('localize --hook run from another repository localizes the project in CLAUDE_PROJECT_DIR', async () => {
  loggedIn();
  const repo = helloRepo();
  const r = await run(['localize', '--hook'], { cwd: otherRepo(), input: STOP, env: { CLAUDE_PROJECT_DIR: repo } });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(r.stdout).systemMessage, 'Lyngo: 1 string localized in 1 file, 1 new key; fr: 1 translated');
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.ok(fs.existsSync(hookState(repo)));
});

test('localize --hook stays in the current directory when CLAUDE_PROJECT_DIR is unset, missing or not in a git repository; plain localize never reads it', async () => {
  loggedIn();
  const repo = helloRepo();
  const other = otherRepo();
  const plain = path.join(scratch, 'plain');
  fs.mkdirSync(plain);
  for (const env of [{}, { CLAUDE_PROJECT_DIR: plain }, { CLAUDE_PROJECT_DIR: path.join(scratch, 'missing') }]) {
    const r = await run(['localize', '--hook'], { cwd: other, input: STOP, env });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.stdout, '', JSON.stringify(env));
  }
  const r = await run(['localize'], { cwd: other, env: { CLAUDE_PROJECT_DIR: repo } });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, 'lyngo: nothing changed in the working tree.\n');
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
});

// ── 0.2.12: the version in User-Agent, the update line, the refusal of an old CLI ──

const VERSION = JSON.parse(fs.readFileSync(path.resolve(path.dirname(BIN), '..', 'package.json'), 'utf8')).version;
const UPDATE = 'npm i -g @prettifystudio/lyngo-cli';
const TOO_OLD = { error: 'cli_too_old', message: `This lyngo CLI (${VERSION}) is too old; Lyngo needs 9.0.0 or newer. Update it: ${UPDATE}` };
const noticeFile = () => path.join(home(), '.config', 'lyngo', 'update-notice.json');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bumped = (v) => { const [a, b, c] = v.split('.').map(Number); return `${a}.${b}.${c + 1}`; };

// A copy of the CLI that reports `version`: the comparison runs on chosen numbers.
function cliAt(version) {
  const dir = path.join(scratch, 'cli-' + version);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.copyFileSync(BIN, path.join(dir, 'bin', 'lyngo'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  return path.join(dir, 'bin', 'lyngo');
}

test('every request names the CLI version in User-Agent: the /cli calls and the MCP calls', async () => {
  loggedIn();
  const repo = makeRepo();
  assert.equal((await run(['whoami'], { cwd: repo })).code, 0);
  assert.equal((await run(['status'], { cwd: repo })).code, 0);
  assert.deepEqual([...new Set(calls.map((c) => c.path))], ['/cli/me', '/mcp/admin']);
  for (const c of calls) assert.match(c.headers['user-agent'], new RegExp(`^lyngo-cli/${esc(VERSION)} \\(node v\\d+\\.\\d+\\.\\d+; ${process.platform}\\)$`));
});

test('a newer CLI on the server prints one line on stderr, once a day per latest version', async () => {
  loggedIn();
  const latest = bumped(VERSION);
  reset({ headers: { 'X-Lyngo-Cli-Latest': latest, 'X-Lyngo-Cli-Minimum': '0.2.0' } });
  const line = `Lyngo CLI ${latest} is available (you have ${VERSION}): ${UPDATE}\n`;
  const first = await run(['whoami']);
  assert.equal(first.code, 0, first.out);
  assert.equal(first.stderr, line);
  assert.doesNotMatch(first.stdout, /available/);
  assert.equal(JSON.parse(fs.readFileSync(noticeFile(), 'utf8')).latest, latest);
  assert.equal(fs.statSync(noticeFile()).mode & 0o777, 0o600);

  // The same day: no second line.
  const again = await run(['whoami']);
  assert.equal(again.code, 0, again.out);
  assert.equal(again.stderr, '');

  // A day later, or a newer latest the same day: the line again.
  fs.writeFileSync(noticeFile(), JSON.stringify({ latest, shown_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }));
  assert.equal((await run(['whoami'])).stderr, line);
  const newer = bumped(latest);
  reset({ headers: { 'X-Lyngo-Cli-Latest': newer } });
  assert.equal((await run(['whoami'])).stderr, `Lyngo CLI ${newer} is available (you have ${VERSION}): ${UPDATE}\n`);
});

test('versions compare as numbers: 0.2.10 is newer than 0.2.9, and an equal or older latest prints nothing', async () => {
  loggedIn();
  reset({ headers: { 'X-Lyngo-Cli-Latest': '0.2.10' } });
  const old = await run(['whoami'], { bin: cliAt('0.2.9') });
  assert.equal(old.code, 0, old.out);
  assert.equal(old.stderr, `Lyngo CLI 0.2.10 is available (you have 0.2.9): ${UPDATE}\n`);
  assert.match(calls[0].headers['user-agent'], /^lyngo-cli\/0\.2\.9 \(node /);
  fs.rmSync(noticeFile());
  for (const v of ['0.2.10', '0.2.11', '0.10.0']) {
    const r = await run(['whoami'], { bin: cliAt(v) });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.stderr, '', v);
  }
  reset(); // no header: no line
  assert.equal((await run(['whoami'], { bin: cliAt('0.0.1') })).stderr, '');
});

test('localize --dry keeps the update line off stdout', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ headers: { 'X-Lyngo-Cli-Latest': bumped(VERSION) } });
  const r = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /^diff --git a\/resources\/js\/Hello\.tsx/);
  assert.doesNotMatch(r.stdout, /is available/);
  assert.equal(r.stderr, `Lyngo CLI ${bumped(VERSION)} is available (you have ${VERSION}): ${UPDATE}\n`);
});

test('localize --hook puts the update line in its JSON, for the person and the agent, once a day; nothing on stderr', async () => {
  loggedIn();
  const repo = helloRepo();
  const latest = bumped(VERSION);
  const notice = `Lyngo CLI ${latest} is available (you have ${VERSION}): ${UPDATE}`;
  reset({ headers: { 'X-Lyngo-Cli-Latest': latest } });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.systemMessage, `Lyngo: 1 string localized in 1 file, 1 new key; fr: 1 translated. ${notice}`);
  assert.match(out.hookSpecificOutput.additionalContext, new RegExp(`Do not edit those files or the catalogs again\\..*\\n\\n${esc(notice)}\\. Tell the user in one sentence that a newer Lyngo CLI is available, with that command\\.$`, 's'));

  // The next stop the same day: the report alone.
  reset({ localizeNothing: true, headers: { 'X-Lyngo-Cli-Latest': latest } });
  fs.appendFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Bye = 1;\n');
  const again = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(JSON.parse(again.stdout), { systemMessage: 'Lyngo: checked 1 file, nothing to localize' });
});

test('a CLI the server refuses (426) prints the server message and exits 1, on /cli and on MCP calls, with no update line', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ tooOld: TOO_OLD, headers: { 'X-Lyngo-Cli-Latest': '9.0.0', 'X-Lyngo-Cli-Minimum': '9.0.0' } });
  for (const cmd of [['whoami'], ['status'], ['login'], ['logout']]) {
    const r = await run(cmd, { cwd: repo });
    assert.equal(r.code, 1, cmd[0]);
    assert.equal(r.stderr, `lyngo: ${TOO_OLD.message}\n`, cmd[0]);
  }
  assert.deepEqual([...new Set(calls.map((c) => c.path))], ['/cli/me', '/mcp/admin', '/cli/device', '/cli/token']);
  assert.ok(!fs.existsSync(path.join(home(), '.config', 'lyngo', 'token')), 'logout still deletes the token file');
  assert.ok(!fs.existsSync(noticeFile()));

  // A body without a message (a proxy in between): the CLI says it itself.
  loggedIn();
  reset({ tooOld: {}, headers: { 'X-Lyngo-Cli-Minimum': '9.0.0' } });
  const r = await run(['whoami'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, `lyngo: this lyngo CLI (${VERSION}) is too old; Lyngo needs 9.0.0 or newer. Update it: ${UPDATE}\n`);
});

test('localize --hook turns a refusal (426) into its error line with the update command, and exits 0', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ tooOld: TOO_OLD, headers: { 'X-Lyngo-Cli-Latest': '9.0.0' } });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stderr, '');
  const out = JSON.parse(r.stdout);
  assert.equal(out.systemMessage, `Lyngo: ${TOO_OLD.message}`);
  assert.equal(out.hookSpecificOutput.additionalContext, `Lyngo could not localize the changes: ${TOO_OLD.message}. Tell the user, with the fix: update the CLI with ${UPDATE}, then run /lyngo:localize.`);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
});

// ── 0.2.13: a file that is not UTF-8 is never sent; a patch that fails as a whole applies file by file ──

// Not UTF-8, and not Windows-1252 text either (0x81 is unassigned there): never sent (0.2.14 converts Windows-1252).
const LATIN1 = Buffer.concat([Buffer.from('export const Cafe = () => <p>Caf'), Buffer.from([0xe9, 0x81]), Buffer.from('</p>;\n')]);
function latin1Repo() {
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Cafe.tsx'), LATIN1);
  return repo;
}

test('localize never sends a file that is not UTF-8 and names it; the hook records it and does not name it again', async () => {
  loggedIn();
  const repo = latin1Repo();
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx']);
  assert.match(r.stdout, /\n {2}left as written, not UTF-8: resources\/js\/Cafe\.tsx\n/);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'resources', 'js', 'Cafe.tsx')), LATIN1);

  // The run by hand recorded Hello.tsx in the hook state, but never Cafe.tsx: the hook sends nothing and names Cafe.tsx once.
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(hookState(repo), 'utf8'))), ['resources/js/Hello.tsx']);
  reset({ localizeNothing: true });
  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.equal(localizeCalls().length, 0);
  assert.equal(JSON.parse(h.stdout).systemMessage, 'Lyngo: 1 file left as written (not UTF-8)');
  assert.match(JSON.parse(h.stdout).hookSpecificOutput.additionalContext, /left as written, not UTF-8: resources\/js\/Cafe\.tsx/);
  assert.ok(Object.keys(JSON.parse(fs.readFileSync(hookState(repo), 'utf8'))).includes('resources/js/Cafe.tsx'));
  reset();
  const again = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(again.code, 0, again.out);
  assert.equal(again.stdout, '');
  assert.equal(localizeCalls().length, 0);
});

test('localize with only files that are not UTF-8 calls nothing; check refuses one', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Cafe.tsx'), LATIN1);
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(localizeCalls().length, 0);
  assert.match(r.stdout, /nothing sent; 1 file is not UTF-8\.\n {2}left as written, not UTF-8: resources\/js\/Cafe\.tsx/);
  const c = await run(['check', 'resources/js/Cafe.tsx'], { cwd: repo });
  assert.equal(c.code, 1);
  assert.match(c.stderr, /resources\/js\/Cafe\.tsx is not UTF-8; it is not sent, and left as written\./);
  assert.equal(mcpCalls().filter((x) => x.body.params.name === 'check').length, 0);
});

const TWO_BLOCKS = [
  'diff --git a/resources/js/app.ts b/resources/js/app.ts', '--- a/resources/js/app.ts', '+++ b/resources/js/app.ts', '@@ -1 +1 @@', "-import './not-what-is-there';", "+import './bootstrap.js';",
  'diff --git a/resources/js/Hello.tsx b/resources/js/Hello.tsx', '--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', '-export const Hello = () => <p>Hello</p>;', "+export const Hello = () => <p>{t('Hello')}</p>;",
  '',
].join('\n');

test('a patch that does not apply as a whole applies file by file: the good file changes, the failed one is named with git\'s reason, exit 1', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizePatch: TWO_BLOCKS });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 1, r.out);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'app.ts'), 'utf8'), "import './bootstrap';\n");
  assert.match(r.stdout, /the patch did not apply as a whole; each file alone:\n {4}applied: resources\/js\/Hello\.tsx\n {4}failed: resources\/js\/app\.ts \(patch failed: resources\/js\/app\.ts:1; resources\/js\/app\.ts: patch does not apply\)/);
  assert.match(r.stdout, /1 file not changed, the patch did not apply: resources\/js\/app\.ts\. The blocks are at /);
  assert.match(r.stdout, /files changed: 1\n/);
});

test('localize --hook records only the files that applied, so a failed one goes again at the next stop; it exits 0', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'app.ts'), "import './bootstrap';\nimport './echo';\n");
  reset({ localizePatch: TWO_BLOCKS });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /; 1 file not changed \(the patch did not apply\)$/);
  assert.match(out.hookSpecificOutput.additionalContext, /failed: resources\/js\/app\.ts/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(hookState(repo), 'utf8'))), ['resources/js/Hello.tsx']);
});

// ── 0.2.14: Windows-1252 becomes UTF-8; submodules are localized and named; Laravel lang files are named ──

test('localize converts a Windows-1252 file to UTF-8 on disk, sends it and names it; its charset declaration follows', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.mkdirSync(path.join(repo, 'resources', 'views'), { recursive: true });
  const cafe = path.join(repo, 'resources', 'views', 'cafe.blade.php');
  fs.writeFileSync(cafe, Buffer.from('<meta charset="ISO-8859-1"><p>Caf\xe9 \x80 d\xe9j\xe0 vu</p>\n', 'latin1'));
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const want = '<meta charset="UTF-8"><p>Café € déjà vu</p>\n';
  assert.equal(fs.readFileSync(cafe, 'utf8'), want);
  assert.equal(localizeCalls()[0].body.params.arguments.files.find((f) => f.path === 'resources/views/cafe.blade.php').content, want);
  assert.match(r.stdout, /\n {2}converted to UTF-8 \(was Windows-1252\): resources\/views\/cafe\.blade\.php\n/);
  assert.doesNotMatch(r.stdout, /not UTF-8/);
});

test('localize --dry converts nothing on disk', async () => {
  loggedIn();
  const repo = helloRepo();
  const bytes = Buffer.from('export const Cafe = () => <p>Caf\xe9</p>;\n', 'latin1');
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Cafe.tsx'), bytes);
  const r = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'resources', 'js', 'Cafe.tsx')), bytes);
  assert.match(r.stdout, /left as written, not UTF-8: resources\/js\/Cafe\.tsx/);
});

function submoduleRepo() {
  const repo = makeRepo();
  const ui = path.join(scratch, 'ui');
  fs.mkdirSync(path.join(ui, 'components'), { recursive: true });
  g(ui, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(ui, 'components', 'banner.blade.php'), '<p>Hello there</p>\n');
  g(ui, 'add', '.');
  g(ui, 'commit', '-q', '-m', 'ui');
  g(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', ui, 'packages/ui');
  g(repo, 'commit', '-q', '-m', 'ui');
  return repo;
}
const BANNER_PATCH = ['diff --git a/packages/ui/components/banner.blade.php b/packages/ui/components/banner.blade.php', '--- a/packages/ui/components/banner.blade.php', '+++ b/packages/ui/components/banner.blade.php', '@@ -1 +1 @@', '-<p>Hello there</p>', "+<p>{{ __('Hello there') }}</p>", ''].join('\n');

test('localize --all sends the files of a submodule, patches them in place and names the submodule; a later run sends its changed files', async () => {
  loggedIn();
  const repo = submoduleRepo();
  reset({ localizePatch: BANNER_PATCH });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const sel = calls.find((c) => c.path === '/mcp/admin' && c.body.params.name === 'select_files');
  assert.ok(sel.body.params.arguments.paths.includes('packages/ui/components/banner.blade.php'), JSON.stringify(sel.body.params.arguments.paths));
  assert.equal(fs.readFileSync(path.join(repo, 'packages', 'ui', 'components', 'banner.blade.php'), 'utf8'), "<p>{{ __('Hello there') }}</p>\n");
  assert.match(r.stdout, /\n {2}packages\/ui is a submodule: commit it there too\n/);

  // The submodule's change is a changed file of the working tree for the next run (and the hook).
  reset({ localizeNothing: true });
  const again = await run(['localize'], { cwd: repo });
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['packages/ui/components/banner.blade.php']);
  assert.doesNotMatch(again.stdout, /is a submodule/);
});

test('localize names the Laravel lang files the server added', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeReport: { laravel_lang: ['lang/fr/validation.php', 'lang/fr/auth.php'] } });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\n {2}Laravel lang files added: lang\/fr\/validation\.php, lang\/fr\/auth\.php\n/);
});

// ── 0.2.15: the server build (X-Lyngo-Server) in status and in the localize summary ──

test('status prints the server build from X-Lyngo-Server, and nothing without the header', async () => {
  loggedIn();
  const repo = makeRepo();
  reset({ headers: { 'X-Lyngo-Server': 'eff6d5f' } });
  let r = await run(['status'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\nserver: eff6d5f\n$/);

  reset();
  r = await run(['status'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.stdout, /server/);

  // A header that is not a commit is never printed.
  reset({ headers: { 'X-Lyngo-Server': 'main; echo hi' } });
  r = await run(['status'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.stdout, /server/);
});

test('the localize summary line ends with the server build, and has none without the header', async () => {
  loggedIn();
  reset({ headers: { 'X-Lyngo-Server': 'eff6d5f' } });
  let r = await run(['localize'], { cwd: helloRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /lyngo: 1 string localized in 1 file; 1 new key, 0 reused\. \(server eff6d5f\)\n/);

  fs.rmSync(path.join(scratch, 'repo'), { recursive: true, force: true });
  reset();
  r = await run(['localize'], { cwd: helloRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /lyngo: 1 string localized in 1 file; 1 new key, 0 reused\.\n/);
  assert.doesNotMatch(r.stdout, /server/);
});

// ── 0.2.16: the rebuild line after a frontend change, and the detection note of init ──

test('the localize summary ends with the rebuild line when the patch changed a frontend file, with the lockfile\'s package manager', async () => {
  loggedIn();
  let r = await run(['localize'], { cwd: helloRepo() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\nRebuild your assets to see the changes: npm run build \(or npm run dev\)\.\n$/);

  fs.rmSync(path.join(scratch, 'repo'), { recursive: true, force: true });
  reset();
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\nRebuild your assets to see the changes: pnpm run build \(or pnpm run dev\)\.\n$/);
});

test('no rebuild line when the patch changed only PHP files and catalogs, or with --dry', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'Hello.php'), "<?php return 'Hello';\n");
  reset({ localizePatch: ['diff --git a/app/Hello.php b/app/Hello.php', '--- a/app/Hello.php', '+++ b/app/Hello.php', '@@ -1 +1 @@', "-<?php return 'Hello';", "+<?php return __('Hello');", 'diff --git a/lang/fr.json b/lang/fr.json', 'new file mode 100644', '--- /dev/null', '+++ b/lang/fr.json', '@@ -0,0 +1 @@', '+{"Hello": "Bonjour"}', ''].join('\n'), localizeReport: { files: [{ path: 'app/Hello.php', wrapped: ['Hello'] }] } });
  let r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /files changed: 1, catalogs changed: 1/);
  assert.doesNotMatch(r.stdout, /Rebuild/);

  fs.rmSync(path.join(scratch, 'repo'), { recursive: true, force: true });
  reset();
  r = await run(['localize', '--dry'], { cwd: helloRepo() });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.stdout, /Rebuild/);
});

test('init prints the server\'s detection note: the session is the only source, confirm the order with the user, the file to change', async () => {
  loggedIn();
  const note = 'Language detection: the language switcher stores the choice in the session, and app/Http/Middleware/SetLocale.php reads it from there. No other source is on. Confirm the detection order with the user: their saved language (a users.locale column), the browser language (Accept-Language), a language in the URL. Change the order in app/Http/Middleware/SetLocale.php.';
  reset({ scaffold: () => [200, { patch: SCAFFOLD_PATCH, files: ['package.json', 'resources/js/i18n.ts'], install_command: null, notes: [note] }] });
  const r = await run(['init', '--yes', '--languages', 'fr'], { cwd: makeRepo() });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.includes('Scaffolding applied:\n  package.json\n  resources/js/i18n.ts\n  ' + note + '\n'), r.stdout);
});

// ── 2026-11-14: one run at a time, the file-by-file fallback on the server's patch, the hook state after a run by hand ──

const lockOf = (repo) => path.join(repo, '.git', 'lyngo.lock');
// A lock file as another run writes it: this test process is alive, so its pid holds the lock until the file goes.
function holdFakeLock(repo, over = {}) {
  const file = lockOf(repo);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), command: 'localize --hook', started_at: new Date().toISOString(), token: 'other', ...over }) + '\n');
  return file;
}
async function waitFor(cond, what, ms = 10000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const statusCalls = () => mcpCalls().filter((c) => c.body.params.name === 'status');
const BUSY = { systemMessage: 'Lyngo: another Lyngo run is in progress in this repository; the changes go in the next stop' };

test('the hook skips while a run by hand holds the lock: one line, no call, no state; the run by hand records its files, and the next stop sends nothing', async () => {
  loggedIn();
  reset({ jobs: {}, jobRunning: 40 });
  const repo = helloRepo();
  const manual = run(['localize'], { cwd: repo, env: { LYNGO_TICK_MS: '10' } });
  await waitFor(() => fs.existsSync(lockOf(repo)) && localizeCalls().length === 1, 'the run by hand to start its job');
  const held = JSON.parse(fs.readFileSync(lockOf(repo), 'utf8'));
  assert.equal(held.command, 'localize');
  assert.equal(held.host, os.hostname());
  assert.ok(Number.isInteger(held.pid) && held.pid !== process.pid);
  assert.doesNotMatch(g(repo, 'status', '--porcelain', '--untracked-files=all'), /lyngo\.lock/, 'git never tracks the lock');

  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.deepEqual(JSON.parse(h.stdout), BUSY);
  assert.equal(h.stderr, '');
  assert.ok(!fs.existsSync(hookState(repo)), 'the hook records nothing');
  assert.ok(fs.existsSync(lockOf(repo)), 'the hook leaves the lock of the other run alone');

  const m = await manual;
  assert.equal(m.code, 0, m.out);
  assert.equal(statusCalls().length, 1, 'the hook called nobody');
  assert.equal(localizeCalls().length, 1);
  assert.ok(!fs.existsSync(lockOf(repo)), 'the run by hand released the lock at its end');
  const file = path.join(repo, 'resources', 'js', 'Hello.tsx');
  assert.equal(fs.readFileSync(file, 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(hookState(repo), 'utf8')), { 'resources/js/Hello.tsx': sha1(file) });

  // The next stop: nothing new since the run by hand, so no call and no line.
  reset();
  const after = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(after.code, 0, after.out);
  assert.equal(after.stdout, '');
  assert.equal(calls.length, 0);
});

test('the hook with nothing new stays silent while another run holds the lock', async () => {
  loggedIn();
  const repo = makeRepo();
  holdFakeLock(repo, { command: 'localize' });
  const r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout, '');
  assert.equal(calls.length, 0);
});

test('a run by hand waits for the hook to end, then runs; it gives up after 2 minutes with the holder and the lock file named', async () => {
  loggedIn();
  const repo = helloRepo();
  const file = holdFakeLock(repo);
  setTimeout(() => fs.unlinkSync(file), 400);
  const r = await run(['localize'], { cwd: repo, env: { LYNGO_TICK_MS: '20' } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stderr, new RegExp(`^lyngo: another Lyngo run is in progress in this repository \\(lyngo localize --hook, pid ${process.pid}, started \\d\\d:\\d\\d:\\d\\d\\)\\. Waiting for it to end, up to 2 minutes\\.\\n`));
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.ok(!fs.existsSync(file));

  // Never released: the run stops at 2 minutes (240 ms here), changes nothing and leaves the other lock in place.
  reset();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  holdFakeLock(repo);
  const t = await run(['localize'], { cwd: repo, env: { LYNGO_TICK_MS: '2' } });
  assert.equal(t.code, 1, t.out);
  assert.ok(t.stderr.includes(`lyngo: another Lyngo run still holds this repository after 2 minutes (lyngo localize --hook, pid ${process.pid}, started `), t.stderr);
  assert.ok(t.stderr.includes(`Run this command again when it ends. If no Lyngo run is going on, delete ${fs.realpathSync(lockOf(repo))}.`) || t.stderr.includes(`delete ${lockOf(repo)}.`), t.stderr);
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
  assert.equal(JSON.parse(fs.readFileSync(lockOf(repo), 'utf8')).token, 'other');
});

test('localize --all holding the lock stops a run by hand, init and translate at once, with no wait', async () => {
  loggedIn();
  const repo = helloRepo();
  holdFakeLock(repo, { command: 'localize --all' });
  const busy = /another Lyngo run is in progress in this repository \(lyngo localize --all, pid \d+, started \d\d:\d\d:\d\d\)\. It can take a long time\. Run this command again when it ends\./;
  const l = await run(['localize'], { cwd: repo });
  assert.equal(l.code, 1, l.out);
  assert.match(l.stderr, busy);
  assert.doesNotMatch(l.stderr, /Waiting/);
  assert.equal(calls.length, 0);

  // init takes the lock before its scaffolding patch: nothing is patched.
  reset();
  const i = await run(['init', '--yes', '--languages', 'fr'], { cwd: repo });
  assert.equal(i.code, 1, i.out);
  assert.match(i.stderr, busy);
  assert.equal(calls.filter((c) => c.path === '/cli/projects/p1/scaffold').length, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), PKG);

  // translate writes whole catalogs: it waits for the lock too.
  reset();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), '{"Hello": "Hello"}\n');
  const t = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(t.code, 1, t.out);
  assert.match(t.stderr, busy);
  assert.ok(!fs.existsSync(path.join(repo, 'lang', 'fr.json')));
});

test('a stale lock is taken over: a dead pid, no heartbeat for 15 minutes, an empty file older than 10 s; by a run by hand and by the hook', async () => {
  loggedIn();
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const old = new Date(Date.now() - 20 * 60 * 1000);
  const cases = [
    ['dead pid', (repo) => holdFakeLock(repo, { pid: dead })],
    ['no heartbeat', (repo) => { const f = holdFakeLock(repo); fs.utimesSync(f, old, old); }],
    ['empty file', (repo) => { fs.writeFileSync(lockOf(repo), ''); fs.utimesSync(lockOf(repo), old, old); }],
  ];
  for (const hook of [false, true]) {
    for (const [name, make] of cases) {
      fs.rmSync(path.join(scratch, 'repo'), { recursive: true, force: true });
      reset();
      const repo = helloRepo();
      make(repo);
      const r = hook ? await run(['localize', '--hook'], { cwd: repo, input: STOP }) : await run(['localize'], { cwd: repo });
      assert.equal(r.code, 0, `${name}: ${r.out}`);
      assert.doesNotMatch(r.out, /another Lyngo run/, name);
      assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n", name);
      assert.ok(!fs.existsSync(lockOf(repo)), `${name}: released`);
      assert.deepEqual(fs.readdirSync(path.join(repo, '.git')).filter((n) => n.startsWith('lyngo.lock')), [], `${name}: no file left aside`);
    }
  }
});

test('the lock is released on an error and on SIGTERM', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ mcpFail: [500, { message: 'Server Error' }] });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /lyngo: Server Error/);
  assert.ok(!fs.existsSync(lockOf(repo)));

  // Killed while the job runs: the lock goes, the file is not touched, no state is written.
  reset({ jobs: {}, jobRunning: 1e9 });
  let child;
  const killed = run(['localize'], { cwd: repo, env: { LYNGO_TICK_MS: '10' }, onChild: (c) => { child = c; } });
  try { await waitFor(() => fs.existsSync(lockOf(repo)) && localizeCalls().length === 1, 'the job to start'); } catch (e) { child.kill('SIGKILL'); throw e; }
  child.kill('SIGTERM');
  const k = await killed;
  assert.equal(k.code, 143, k.out);
  assert.ok(!fs.existsSync(lockOf(repo)));
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
  assert.ok(!fs.existsSync(hookState(repo)));

  // The next run takes the lock at once.
  reset();
  const again = await run(['localize'], { cwd: repo });
  assert.equal(again.code, 0, again.out);
  assert.doesNotMatch(again.out, /another Lyngo run/);
});

// The server's own patch form: "--- a/" and "+++ b/" lines, no "diff --git" line (sebastian/diff).
const SERVER_PATCH = [
  '--- a/resources/js/app.ts', '+++ b/resources/js/app.ts', '@@ -1 +1 @@', "-import './not-what-is-there';", "+import './bootstrap.js';",
  '--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', '-export const Hello = () => <p>Hello</p>;', "+export const Hello = () => <p>{t('Hello')}</p>;",
  '--- a/resources/js/Other.tsx', '+++ b/resources/js/Other.tsx', '@@ -1 +1 @@', '-export const Other = () => <p>Not there</p>;', "+export const Other = () => <p>{t('Not there')}</p>;",
  '--- /dev/null', '+++ b/lang/en.json', '@@ -0,0 +1,3 @@', '+{', '+    "Hello": "Hello"', '+}',
  '',
].join('\n');

test('a server patch without "diff --git" lines that fails as a whole applies file by file: the good files change, each failed one is counted and named, and stays out of the hook state', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'app.ts'), "import './bootstrap';\nimport './echo';\n");
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Other.tsx'), 'export const Other = () => <p>Other</p>;\n');
  reset({ localizePatch: SERVER_PATCH });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 1, r.out);
  const hello = path.join(repo, 'resources', 'js', 'Hello.tsx');
  assert.equal(fs.readFileSync(hello, 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.equal(fs.readFileSync(path.join(repo, 'lang', 'en.json'), 'utf8'), '{\n    "Hello": "Hello"\n}\n');
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'app.ts'), 'utf8'), "import './bootstrap';\nimport './echo';\n");
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Other.tsx'), 'utf8'), 'export const Other = () => <p>Other</p>;\n');
  assert.match(r.stdout, /the patch did not apply as a whole; each file alone:\n {4}applied: resources\/js\/Hello\.tsx\n {4}applied: lang\/en\.json\n {4}failed: resources\/js\/app\.ts \(patch failed: resources\/js\/app\.ts:1; resources\/js\/app\.ts: patch does not apply\)\n {4}failed: resources\/js\/Other\.tsx \(patch failed: resources\/js\/Other\.tsx:1; resources\/js\/Other\.tsx: patch does not apply\)\n/);
  const summary = r.stdout.match(/lyngo: 2 files not changed, the patch did not apply: resources\/js\/app\.ts, resources\/js\/Other\.tsx\. The blocks are at (\S+)\n/);
  assert.ok(summary, r.stdout);
  const kept = fs.readFileSync(summary[1], 'utf8');
  assert.equal(kept, SERVER_PATCH.split('--- a/resources/js/Hello.tsx')[0] + '--- a/resources/js/Other.tsx' + SERVER_PATCH.split('--- a/resources/js/Other.tsx')[1].split('--- /dev/null')[0], 'only the two failed blocks are kept');
  fs.unlinkSync(summary[1]);
  assert.match(r.stdout, /files changed: 1, catalogs changed: 1\n/);
  assert.deepEqual(JSON.parse(fs.readFileSync(hookState(repo), 'utf8')), { 'resources/js/Hello.tsx': sha1(hello) });

  // The next stop sends the two files that did not change, never Hello.tsx.
  reset({ localizeNothing: true });
  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['resources/js/Other.tsx', 'resources/js/app.ts']);
});

test('a server patch that applies as a whole counts every file it names, with no "diff --git" line', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Other.tsx'), 'export const Other = () => <p>Not there</p>;\n');
  reset({ localizePatch: SERVER_PATCH.split('--- a/resources/js/Hello.tsx').map((part, i) => (i === 0 ? '' : '--- a/resources/js/Hello.tsx' + part)).join('') });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /files changed: 2, catalogs changed: 1\n/);
  assert.doesNotMatch(r.stdout, /did not apply/);
});

test('a catalog block that does not apply keeps every file of its batch out of the hook state: the next stop sends them again', async () => {
  loggedIn();
  const repo = helloRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), '{\n    "Other": "Other"\n}\n');
  reset({ localizePatch: ['--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1 +1 @@', '-export const Hello = () => <p>Hello</p>;', "+export const Hello = () => <p>{t('Hello')}</p>;", '--- a/lang/en.json', '+++ b/lang/en.json', '@@ -1,2 +1,3 @@', '-{', '+{', '+    "Hello": "Hello",', '     "Not": "there"', ''].join('\n') });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /lyngo: 1 file not changed, the patch did not apply: lang\/en\.json\./);
  assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\n");
  assert.ok(!fs.existsSync(hookState(repo)), 'Hello.tsx is not recorded: its key is not in the catalog');

  reset({ localizeNothing: true });
  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx']);
});

test('after localize --all the hook sends only the files edited since', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'hello');
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const hello = path.join(repo, 'resources', 'js', 'Hello.tsx');
  const app = path.join(repo, 'resources', 'js', 'app.ts');
  assert.deepEqual(JSON.parse(fs.readFileSync(hookState(repo), 'utf8')), { 'resources/js/Hello.tsx': sha1(hello), 'resources/js/app.ts': sha1(app) });

  // Hello.tsx is changed in the working tree (the patch), and recorded as it is: the stop sends nothing.
  reset();
  const quiet = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(quiet.code, 0, quiet.out);
  assert.equal(quiet.stdout, '');
  assert.equal(calls.length, 0);

  reset({ localizeNothing: true });
  fs.appendFileSync(app, "import './echo';\n");
  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['resources/js/app.ts']);
  // Recorded on top of the state of --all: Hello.tsx stays in it.
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(hookState(repo), 'utf8'))).sort(), ['resources/js/Hello.tsx', 'resources/js/app.ts']);
});

test('a file edited while the server works is not recorded, even when its patch still applies: the next stop sends it', async () => {
  loggedIn();
  const repo = makeRepo();
  const hello = path.join(repo, 'resources', 'js', 'Hello.tsx');
  const other = path.join(repo, 'resources', 'js', 'Other.tsx');
  fs.writeFileSync(hello, 'export const Hello = () => <p>Hello</p>;\nexport const X = 1;\n');
  fs.writeFileSync(other, 'export const Other = 1;\n');
  reset({ jobs: {}, jobRunning: 30, localizePatch: ['--- a/resources/js/Hello.tsx', '+++ b/resources/js/Hello.tsx', '@@ -1,2 +1,2 @@', '-export const Hello = () => <p>Hello</p>;', "+export const Hello = () => <p>{t('Hello')}</p>;", ' export const X = 1;', ''].join('\n') });
  const manual = run(['localize'], { cwd: repo, env: { LYNGO_TICK_MS: '10' } });
  await waitFor(() => localizeCalls().length === 1, 'the job to start');
  fs.appendFileSync(hello, 'export const Bye = () => <p>Bye</p>;\n');
  const m = await manual;
  assert.equal(m.code, 0, m.out);
  assert.equal(fs.readFileSync(hello, 'utf8'), "export const Hello = () => <p>{t('Hello')}</p>;\nexport const X = 1;\nexport const Bye = () => <p>Bye</p>;\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(hookState(repo), 'utf8')), { 'resources/js/Other.tsx': sha1(other) });

  reset({ localizeNothing: true });
  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['resources/js/Hello.tsx']);
});

test('localize --dry takes no lock and writes no hook state', async () => {
  loggedIn();
  const repo = helloRepo();
  holdFakeLock(repo, { command: 'localize --all' });
  const r = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /^--- a\/resources\/js\/Hello\.tsx|^diff --git/m);
  assert.ok(!fs.existsSync(hookState(repo)));
  assert.equal(JSON.parse(fs.readFileSync(lockOf(repo), 'utf8')).token, 'other');
});

test('localize --all sends the untracked source files git does not ignore, once each, and never an ignored one', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'resources', 'js', 'components'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'components', 'LanguageSwitcher.tsx'), 'export const LanguageSwitcher = () => <p>Language</p>;\n');
  fs.mkdirSync(path.join(repo, 'resources', 'js', 'generated'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'generated', 'routes.ts'), 'export const routes = {};\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'resources/js/generated/\n');
  fs.appendFileSync(path.join(repo, 'resources', 'js', 'app.ts'), "import './echo';\n"); // tracked and changed: listed once
  reset({ localizeNothing: true });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const sel = mcpCalls().find((c) => c.body.params.name === 'select_files');
  assert.deepEqual(sel.body.params.arguments.paths, ['resources/js/app.ts', 'resources/js/components/LanguageSwitcher.tsx']);
  assert.deepEqual(localizeCalls()[0].body.params.arguments.files.map((f) => f.path), ['resources/js/app.ts', 'resources/js/components/LanguageSwitcher.tsx']);
});

// ── 0.2.23: the validation field names line; a localize request stays within 20 MB ──

const FIELDS = { added: { fr: 29, de: 29, es: 29, en: 9 }, line: 'Validation field names: 29 added in fr, de, es; 9 in en.' };

test('localize prints the server\'s validation field names line with the summary, and the hook gives it to the agent in its one JSON object', async () => {
  loggedIn();
  const repo = helloRepo();
  reset({ localizeReport: { validation_attributes: FIELDS } });
  let r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\n {2}fr: 1 translated, 0 from memory\n {2}Validation field names: 29 added in fr, de, es; 9 in en\.\n/);

  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  r = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.stdout.trim().split('\n').length, 1, 'one line on stdout');
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /\n {2}fr: 1 translated, 0 from memory\n {2}Validation field names: 29 added in fr, de, es; 9 in en\.\n/);
});

test('localize sums the validation field names of several batches per language into one line', async () => {
  loggedIn();
  const repo = makeRepo();
  for (const n of ['A', 'B', 'C', 'D']) fs.writeFileSync(path.join(repo, 'resources', 'js', n + '.tsx'), `export const ${n} = () => <p>${n}</p>;\n`);
  reset({ localizeBatch: 2, localized: [], localizeReport: { validation_attributes: { added: { fr: 2, de: 2, en: 1 }, line: 'Validation field names: 2 added in fr, de; 1 in en.' } } });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(localizeCalls().length, 3);
  assert.equal(r.stdout.match(/Validation field names/g).length, 1);
  assert.match(r.stdout, /\n {2}Validation field names: 6 added in fr, de; 3 in en\.\n/);
});

const BUDGET = 20 * 1024 * 1024;
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v));
const requestBytes = (c) => { const a = c.body.params.arguments; return jsonBytes(a.files) + jsonBytes(a.catalogs) + (a.context ? jsonBytes(a.context) : 0); };

test('localize --all under 20 MB sends every remaining file whole in each request, as before', async () => {
  loggedIn();
  const repo = makeRepo();
  for (const n of ['A', 'B', 'C', 'D']) fs.writeFileSync(path.join(repo, 'resources', 'js', n + '.tsx'), `export const ${n} = () => <p>${n}</p>;\n`);
  reset({ localizeBatch: 2, localized: [] });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const js = (...names) => names.map((n) => `resources/js/${n}`);
  assert.deepEqual(localizeCalls().map((c) => c.body.params.arguments.files.map((f) => f.path)), [js('A.tsx', 'B.tsx', 'C.tsx', 'D.tsx', 'app.ts'), js('C.tsx', 'D.tsx', 'app.ts'), js('app.ts')]);
  assert.equal(localizeCalls()[0].body.params.arguments.files[3].content, 'export const D = () => <p>D</p>;\n');
});

test('localize --all over 20 MB sends only the next batch whole: each request stays within 20 MB, at most 100 files, and every file is localized once', async () => {
  loggedIn();
  const repo = makeRepo();
  const small = Array.from({ length: 120 }, (_, i) => `resources/js/a/S${String(i).padStart(3, '0')}.tsx`);
  const big = ['resources/js/b/Big0.tsx', 'resources/js/b/Big1.tsx', 'resources/js/b/Big2.tsx'];
  fs.mkdirSync(path.join(repo, 'resources', 'js', 'a'));
  fs.mkdirSync(path.join(repo, 'resources', 'js', 'b'));
  for (const p of small) fs.writeFileSync(path.join(repo, p), 'export const A = () => <p>A</p>;\n');
  // 9 MB on disk, 10.7 MB as JSON (quotes and line ends are escaped): two fit by size on disk, not as JSON.
  const line = 'const a = "x";\n';
  for (const p of big) fs.writeFileSync(path.join(repo, p), line.repeat((9 * 1024 * 1024) / line.length));
  // The server localizes 90 files of a call: 10 of the first 100 come back deferred, before the files not sent yet.
  reset({ localizeBatch: 90, localized: [] });
  const r = await run(['localize', '--all'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const locs = localizeCalls();
  for (const c of locs) assert.ok(requestBytes(c) <= BUDGET, `a request of ${requestBytes(c)} bytes`);
  assert.deepEqual(locs.map((c) => c.body.params.arguments.files.length), [100, 32, 1, 1]);
  assert.deepEqual(locs[1].body.params.arguments.files.slice(0, 10).map((f) => f.path), small.slice(90, 100));
  assert.deepEqual(locs.slice(2).map((c) => c.body.params.arguments.files[0].path), big.slice(1));
  assert.equal(locs[2].body.params.arguments.files[0].content, fs.readFileSync(path.join(repo, big[1]), 'utf8'), 'a file goes whole');
  assert.deepEqual([...state.localized].sort(), [...small, 'resources/js/app.ts', ...big].sort());
  assert.match(r.stdout, /batch 4: 124\/124 files/);
});

test('the context sent back for "needs" stays within the 20 MB too: a file that does not fit is left out', async () => {
  loggedIn();
  const repo = needsRepo();
  const ctx = Array.from({ length: 41 }, (_, i) => `app/Ctx/C${String(i).padStart(2, '0')}.php`);
  fs.mkdirSync(path.join(repo, 'app', 'Ctx'));
  for (const p of ctx) fs.writeFileSync(path.join(repo, p), '<?php\n' + 'a'.repeat(500 * 1024));
  g(repo, 'add', 'app/Ctx');
  g(repo, 'commit', '-q', '-m', 'ctx');
  reset({ localizeNeeds: ctx });
  const r = await run(['localize'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const [first, retry, ...more] = localizeCalls();
  assert.equal(more.length, 0);
  assert.equal(first.body.params.arguments.context, undefined);
  assert.ok(requestBytes(retry) <= BUDGET, `a request of ${requestBytes(retry)} bytes`);
  assert.deepEqual(retry.body.params.arguments.context.map((f) => f.path), ctx.slice(0, 40));
});

test('a request the server refuses as too large (413, an HTML page or JSON) stops with one clear line, never the page', async () => {
  loggedIn();
  const repo = helloRepo();
  const LINE = /^lyngo: the request is too large for the Lyngo server \(HTTP 413, \d+\.\d MB\)\. Send fewer files in one run, and keep very large files \(generated code, data\) out of the source folders\.\n$/;
  for (const over of [{ faults: [null, 413] }, { mcpFail: [413, { message: 'The POST data is too large.' }] }]) {
    reset(over);
    const r = await run(['localize'], { cwd: repo });
    assert.equal(r.code, 1);
    assert.match(r.stderr, LINE);
    assert.doesNotMatch(r.out, /<html>|POST data/);
    assert.equal(fs.readFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'utf8'), 'export const Hello = () => <p>Hello</p>;\n');
  }
  reset({ faults: [null, 413] });
  const h = await run(['localize', '--hook'], { cwd: repo, input: STOP });
  assert.equal(h.code, 0, h.out);
  assert.match(JSON.parse(h.stdout).systemMessage, /^Lyngo: the request is too large for the Lyngo server \(HTTP 413, \d+\.\d MB\)\. Send fewer files/);
});

// ── 0.2.24: warnings of one kind that each name one site are one line ──────

const fieldConflict = (f) => `Validation field name: ${f} has different labels ("${f}" in resources/views/a.blade.php; "Your ${f}" in resources/views/b.blade.php), so it gets its generic name.`;
const fixedLocale = (site, tail = "('en-US'). Dates there stay in that format in every language.") => `Formatting left as written, the locale is fixed in the code: ${site} ${tail}`;
const mayBeStored = (site) => `Left as written, may be stored: ${site} 'Untitled'`;
const rawEcho = (text) => `Left as written: text next to a raw echo, resources/views/x.blade.php:12: ${text}`;

test('localize gives one line to the warnings of one kind that name one site each, in the order they first appear', async () => {
  loggedIn();
  const repo = helloRepo();
  const sites = ['utils/formatDate.js:12', 'resources/js/Pages/Teams/Show.vue:138', ...[1, 2, 3, 4, 5].map((n) => `resources/js/a${n}.tsx:3`)];
  const numbers = fixedLocale('resources/js/Pages/Teams/Show.vue:140', "('en'). Numbers there stay in that format in every language.");
  const list = [
    fieldConflict('email'), fixedLocale(sites[0]), fieldConflict('name'), fixedLocale(sites[1]), numbers,
    mayBeStored('app/A.php:12'), mayBeStored('app/B.php:30'), fieldConflict('title'), fieldConflict('body'),
    ...sites.slice(2).map((s) => fixedLocale(s)), rawEcho('Node.js'), rawEcho('Vue.js'),
  ];
  reset({ localizeReport: { warnings: list } });
  const r = await run(['localize', '--dry'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.endsWith([
    '  warnings (16):',
    fieldConflict('email'),
    `Formatting left as written, the locale is fixed in the code (7): ${sites.join(', ')} ('en-US'). Dates there stay in that format in every language.`,
    fieldConflict('name'), numbers,
    // A snippet after the site, or a site before the last ": ", never groups.
    mayBeStored('app/A.php:12'), mayBeStored('app/B.php:30'),
    fieldConflict('title'), fieldConflict('body'), rawEcho('Node.js'), rawEcho('Vue.js'),
  ].map((l, i) => (i ? '    ' + l : l)).join('\n') + '\n'), r.stdout);
});

test('translate groups its warnings the same way', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang', 'en.json'), '{"Hello": "Hello"}\n');
  reset({ translateReport: { warnings: ['mixed-language source: resources/views/a.blade.php:3', 'Machine text kept in the catalog: Key 3', 'mixed-language source: resources/js/B.vue:9'] } });
  const r = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\n {2}warnings \(3\):\n {4}mixed-language source \(2\): resources\/views\/a\.blade\.php:3, resources\/js\/B\.vue:9\n {4}Machine text kept in the catalog: Key 3\n$/);
});

// ── translate: every key at its leaf, in every catalog folder ──────────────

const JS_DIR = 'resources/js/locales';
// A repository with these catalogs, translated to fr; `sent` is each job's keys with the catalogs' folder.
async function translateFr(files, over = {}) {
  loggedIn();
  const repo = makeRepo();
  for (const [p, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  }
  reset(over);
  const r = await run(['translate', 'fr'], { cwd: repo });
  const sent = mcpCalls().filter((c) => c.body.params.name === 'translate').map((c) => [path.dirname(c.body.params.arguments.catalogs[0].path), c.body.params.arguments.keys]);
  const read = (p) => { try { return JSON.parse(fs.readFileSync(path.join(repo, p), 'utf8')); } catch { return null; } };
  return { r, sent, read, repo };
}

const NESTED = { servers: { create: { title: 'Create server', help: 'Pick a name' } }, nav: { home: 'Home' } };
for (const [name, fr, keys] of [
  ['a missing leaf', { servers: { create: { title: 'Créer' } }, nav: { home: 'Accueil' } }, ['servers.create.help']],
  ['a blank leaf', { servers: { create: { title: '', help: 'Aide' } }, nav: { home: '  ' } }, ['servers.create.title', 'nav.home']],
  ['a missing group', { nav: { home: 'Accueil' } }, ['servers.create.title', 'servers.create.help']],
]) {
  test(`translate finds ${name} of a nested catalog`, async () => {
    const { r, sent, read, repo } = await translateFr({ 'lang/en.json': NESTED, 'lang/fr.json': fr });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(sent, [['lang', keys]]);
    const out = read('lang/fr.json');
    for (const k of keys) assert.equal(k.split('.').reduce((o, g) => o[g], out), `[fr] ${k}`);
    assert.deepEqual(Object.keys(out).sort(), ['nav', 'servers']);
    assert.match((await run(['translate', 'fr'], { cwd: repo })).stdout, /fr: complete, 3 keys\.\n/);
  });
}

test('translate keeps a flat key with dots whole, beside groups, and finds a key in the other form', async () => {
  const en = { 'All rights reserved.': 'All rights reserved.', 'flat.key': 'Flat', 'a.b': 'B', nav: { 'Sign out': 'Sign out', home: 'Home' } };
  const { r, sent, read } = await translateFr({ 'lang/en.json': en, 'lang/fr.json': { a: { b: 'Bé' }, 'nav.home': 'Accueil' } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent, [['lang', ['All rights reserved.', 'flat.key', 'nav.Sign out']]]);
  assert.equal(read('lang/fr.json')['All rights reserved.'], '[fr] All rights reserved.');
  assert.equal(read('lang/fr.json')['flat.key'], '[fr] flat.key');
});

test('translate neither sends nor counts a leaf with no text: blank in the primary, a list, a number, null', async () => {
  const en = { a: 'A', blank: '', g: { blank: '  ', n: 5, z: null, on: true, steps: ['One', 'Two'], rows: [{ t: 'T' }] } };
  const { r, sent, repo } = await translateFr({ 'lang/en.json': en });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent, [['lang', ['a']]]);
  assert.match((await run(['translate', 'fr'], { cwd: repo })).stdout, /fr: complete, 1 keys\.\n/);
});

test('translate reads a number the target holds as a value', async () => {
  const { r, sent } = await translateFr({ 'lang/en.json': { a: 'A', b: 'B' }, 'lang/fr.json': { a: 5, b: null } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent, [['lang', ['b']]]);
});

test('translate fills the JS catalog folder when it alone holds a primary catalog', async () => {
  const { r, sent, read } = await translateFr({ [`${JS_DIR}/en.json`]: NESTED, 'lang/en.json': '' }, { jsCatalogFolder: JS_DIR });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent, [[JS_DIR, ['servers.create.title', 'servers.create.help', 'nav.home']]]);
  assert.equal(read(`${JS_DIR}/fr.json`).nav.home, '[fr] nav.home');
  assert.equal(read('lang/fr.json'), null);
});

test('translate fills both catalog folders and names each file', async () => {
  const { r, sent, repo } = await translateFr({ 'lang/en.json': { Save: 'Save' }, 'lang/fr.json': { Save: 'Enregistrer' }, [`${JS_DIR}/en.json`]: NESTED }, { jsCatalogFolder: JS_DIR });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent.map(([dir]) => dir), [JS_DIR]);
  assert.match(r.stdout, /fr: complete, 1 keys \(lang\/fr\.json\)\.\nfr: 3 translated, 0 from memory -> resources\/js\/locales\/fr\.json\n/);
  assert.match((await run(['translate', 'fr'], { cwd: repo })).stdout, /complete, 1 keys \(lang\/fr\.json\)\.\nfr: complete, 3 keys \(resources\/js\/locales\/fr\.json\)\./);
});

test('translate fails when no folder holds a primary catalog, and when one is broken', async () => {
  const none = await translateFr({}, { jsCatalogFolder: JS_DIR });
  assert.equal(none.r.code, 1);
  assert.match(none.r.stderr, /lang\/en\.json and resources\/js\/locales\/en\.json is missing or not valid JSON/);
  fs.rmSync(none.repo, { recursive: true });
  const broken = await translateFr({ 'lang/en.json': { a: 'A' }, [`${JS_DIR}/en.json`]: '{oops' }, { jsCatalogFolder: JS_DIR });
  assert.equal(broken.r.code, 1);
  assert.match(broken.r.stderr, /resources\/js\/locales\/en\.json is missing or not valid JSON/);
});

test('translate names the keys the server left untranslated, asks for each once, and does not call the language complete', async () => {
  const left = { leaves: ['nav.home'], translateReport: { languages: { fr: { translated: 2, from_memory: 0, flagged: [], untranslated: ['nav.home', 'Held text'] } } } };
  const { r, sent, repo } = await translateFr({ 'lang/en.json': NESTED }, left);
  assert.equal(r.code, 0, r.out);
  assert.equal(sent.length, 1);
  assert.match(r.stdout, /fr: 2 translated, 0 from memory -> lang\/fr\.json\n {2}fr: 2 keys not translated yet \("nav\.home", "Held text"\): run lyngo translate fr\n/);
  assert.doesNotMatch(r.stdout, /complete/);
  // An older server does not report the key: the file says it.
  reset({ leaves: ['nav.home'] });
  assert.match((await run(['translate', 'fr'], { cwd: repo })).stdout, /fr: 1 key not translated yet \("nav\.home"\)/);
});

test('translate writes nothing an older server gets wrong: the other folder\'s catalog, a text key cut at its dots', async () => {
  const js = await translateFr({ [`${JS_DIR}/en.json`]: NESTED }, { jsCatalogFolder: JS_DIR, oldServer: true });
  assert.equal(js.r.code, 1);
  assert.match(js.r.stderr, /the server returned no catalog for resources\/js\/locales\/fr\.json/);
  assert.equal(js.sent.length, 1);
  assert.equal(js.read(`${JS_DIR}/fr.json`) ?? js.read('lang/fr.json'), null);
  fs.rmSync(js.repo, { recursive: true });
  const cut = await translateFr({ 'lang/en.json': { ...NESTED, 'Loading...': 'Loading...' }, 'lang/fr.json': { nav: { home: 'Accueil' } } }, { splitsKeys: true });
  assert.equal(cut.r.code, 1);
  assert.match(cut.r.stderr, /split the key "Loading\.\.\." at its dots, so lang\/fr\.json was not written/);
  assert.deepEqual(cut.read('lang/fr.json'), { nav: { home: 'Accueil' } });
});

test('translate leaves a target catalog it cannot read as it is, and fills an empty file', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'lang/en.json'), JSON.stringify(NESTED));
  const target = path.join(repo, 'lang/fr.json');
  for (const bytes of [Buffer.from('{"nav": {"home": "Accueil",}}'), Buffer.from('{"nav": "\xe9"}', 'latin1')]) {
    fs.writeFileSync(target, bytes);
    reset();
    const r = await run(['translate', 'fr'], { cwd: repo });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /lang\/fr\.json is not valid JSON, so it was not written/);
    assert.deepEqual(fs.readFileSync(target), bytes);
  }
  fs.writeFileSync(target, '\n');
  reset();
  const r = await run(['translate', 'fr'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).nav.home, '[fr] nav.home');
});

test('translate sends no second job for keys the first one filled', async () => {
  const { r, sent } = await translateFr({ 'lang/en.json': Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`Key ${i}`, 'x'])) }, { fillsAll: true });
  assert.equal(r.code, 0, r.out);
  assert.equal(sent.length, 1);
});

test('init offers to fill the JS catalog folder too, with its true key count', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, JS_DIR), { recursive: true });
  fs.writeFileSync(path.join(repo, JS_DIR, 'en.json'), JSON.stringify(NESTED));
  reset({ detectedI18n: { js_catalog_dir: JS_DIR } });
  const r = await run(['init', '--languages', 'fr', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /No catalog yet for fr: resources\/js\/locales\/<code>\.json is missing, and en\.json holds 3 keys/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, JS_DIR, 'fr.json'), 'utf8')).nav.home, '[fr] nav.home');
});

// ── the hooks of the other agents ──────────────────────────────────────────

const AGENT_FILES = { codex: '.codex/hooks.json', opencode: '.config/opencode/plugins/lyngo.js', grok: '.grok/hooks/lyngo.json', cursor: '.cursor/hooks.json', gemini: '.gemini/settings.json', copilot: '.copilot/hooks/lyngo.json' };
const AGENT_NAMES = { codex: 'Codex', opencode: 'OpenCode', grok: 'Grok Build CLI', cursor: 'Grok Build desktop app (Cursor)', gemini: 'Gemini CLI', copilot: 'GitHub Copilot' };
const agentFile = (agent) => path.join(home(), AGENT_FILES[agent]);
const readAgent = (agent) => JSON.parse(fs.readFileSync(agentFile(agent), 'utf8'));
// Stand-ins on PATH: finding an agent never runs it.
function stubAgents(...names) {
  const dir = path.join(scratch, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) fs.writeFileSync(path.join(dir, n), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return dir;
}
const ALL_AGENTS = Object.keys(AGENT_FILES);
const quietScaffold = () => reset({ languages: ['en', 'fr'], scaffold: () => [200, { patch: '', files: [] }] });
// The command each JSON config runs, with its time limit in seconds.
const installed = {
  codex: () => { const [h] = readAgent('codex').hooks.Stop[0].hooks; return [h.command, h.timeout]; },
  grok: () => { const [h] = readAgent('grok').hooks.Stop[0].hooks; return [h.command, h.timeout]; },
  cursor: () => { const c = readAgent('cursor'); assert.equal(c.version, 1); return [c.hooks.stop[0].command, c.hooks.stop[0].timeout]; },
  gemini: () => { const [h] = readAgent('gemini').hooks.AfterAgent[0].hooks; return [h.command, h.timeout / 1000]; },
  copilot: () => { const c = readAgent('copilot'); assert.equal(c.version, 1); return [c.hooks.agentStop[0].command, c.hooks.agentStop[0].timeoutSec]; },
};
function markedRepo() { const repo = helloRepo(); g(repo, 'config', '--local', 'lyngo.project', 'true'); return repo; }

test('init adds the hook to every agent on the machine, in the person\'s own config, and a second init changes nothing', async () => {
  loggedIn();
  const repo = makeRepo();
  const pathDirs = [stubAgents(...ALL_AGENTS)];
  quietScaffold();
  const r = await run(['init', '--yes'], { cwd: repo, pathDirs });
  assert.equal(r.code, 0, r.out);
  for (const a of ALL_AGENTS) assert.ok(r.stdout.includes(`${AGENT_NAMES[a]}: the Lyngo hook is in ${agentFile(a)}.`), r.stdout);
  assert.match(r.stdout, /open Codex, type \/hooks and trust the Lyngo hook/);
  assert.match(r.stdout, /Grok runs it only in folders you trust/);
  assert.doesNotMatch(r.stdout, /No coding agent|Claude Code/);
  for (const [a, read] of Object.entries(installed)) {
    const [command, seconds] = read();
    assert.match(command, new RegExp(`exec lyngo localize --hook ${a}\\b`));
    assert.equal(seconds, 600, a);
  }
  assert.doesNotMatch(g(repo, 'status', '--porcelain', '--untracked-files=all'), /codex|grok|cursor|gemini|copilot|opencode/);
  const before = ALL_AGENTS.map((a) => fs.readFileSync(agentFile(a), 'utf8'));
  quietScaffold();
  const again = await run(['init', '--yes'], { cwd: repo, pathDirs });
  assert.equal(again.code, 0, again.out);
  assert.match(again.stdout, /Grok Build desktop app \(Cursor\): the Lyngo hook was already in /);
  assert.deepEqual(ALL_AGENTS.map((a) => fs.readFileSync(agentFile(a), 'utf8')), before);
});

test('init finds an app by its config folder, follows the agents\' own folder variables, and leaves absent agents alone', async () => {
  loggedIn();
  const repo = makeRepo();
  fs.mkdirSync(path.join(home(), '.cursor', 'extensions'), { recursive: true });
  const at = (n) => path.join(scratch, 'moved', n);
  fs.mkdirSync(at('codex'), { recursive: true });
  quietScaffold();
  const r = await run(['init', '--yes'], { cwd: repo, pathDirs: [stubAgents('opencode', 'grok', 'gemini', 'copilot')], env: { GROK_HOME: at('grok'), CODEX_HOME: at('codex'), XDG_CONFIG_HOME: at('xdg'), GEMINI_CLI_HOME: at('gemini'), COPILOT_HOME: at('copilot') } });
  assert.equal(r.code, 0, r.out);
  for (const f of ['codex/hooks.json', 'xdg/opencode/plugins/lyngo.js', 'grok/hooks/lyngo.json', 'gemini/.gemini/settings.json', 'copilot/hooks/lyngo.json']) assert.ok(fs.existsSync(at(f)), f);
  assert.ok(fs.existsSync(agentFile('cursor')));
  for (const a of ['codex', 'opencode', 'grok', 'gemini', 'copilot']) assert.ok(!fs.existsSync(agentFile(a)), a);
});

test('the Grok CLI alone is not the desktop app: its cursor-agent link and its folder in ~/.cursor add no hook there; the older cursor-agent CLI does', async () => {
  loggedIn();
  const repo = makeRepo();
  const pathDirs = [stubAgents('grok')];
  fs.symlinkSync('grok', path.join(pathDirs[0], 'cursor-agent'));
  fs.mkdirSync(path.join(home(), '.cursor', 'sandbox-policies'), { recursive: true });
  assert.match((await run(['status'], { cwd: repo, pathDirs })).stderr, /^Grok Build CLI: the Lyngo hook is in .*\n$/);
  assert.ok(!fs.existsSync(agentFile('cursor')));
  fs.rmSync(path.join(pathDirs[0], 'cursor-agent'));
  stubAgents('cursor-agent');
  assert.match((await run(['status'], { cwd: repo, pathDirs })).stderr, /^Grok Build desktop app \(Cursor\): the Lyngo hook is in .*\n$/);
});

test('init merges into an agent\'s config: other keys and hooks stay, the indent and a symlink stay, an older Lyngo entry is upgraded in place, a person\'s own Lyngo command stays', async () => {
  loggedIn();
  const repo = makeRepo();
  const write = (agent, text) => { fs.mkdirSync(path.dirname(agentFile(agent)), { recursive: true }); fs.writeFileSync(agentFile(agent), text); };
  const mine = { matcher: 'x', hooks: [{ type: 'command', command: 'say done' }] };
  // Codex: a dotfile kept elsewhere, with tabs.
  const dotfile = path.join(scratch, 'dotfiles', 'codex-hooks.json');
  fs.mkdirSync(path.dirname(dotfile));
  fs.writeFileSync(dotfile, JSON.stringify({ description: 'mine', hooks: { Stop: [mine], SessionStart: [mine] } }, null, '\t'), { mode: 0o640 });
  fs.mkdirSync(path.join(home(), '.codex'));
  fs.symlinkSync(dotfile, agentFile('codex'));
  write('gemini', JSON.stringify({ theme: 'dark', hooks: { AfterAgent: [{ hooks: [{ type: 'command', command: 'lyngo localize --hook', timeout: 90000 }] }, mine] } }));
  write('cursor', JSON.stringify({ version: 1, hooks: { stop: [{ command: 'lyngo localize --hook cursor && say done' }] } }));
  const cursor = fs.readFileSync(agentFile('cursor'), 'utf8');
  quietScaffold();
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.lstatSync(agentFile('codex')).isSymbolicLink());
  assert.equal(fs.statSync(dotfile).mode & 0o777, 0o640);
  assert.match(fs.readFileSync(dotfile, 'utf8'), /^\{\n\t"description": "mine"/);
  const codex = readAgent('codex');
  assert.deepEqual(codex.hooks.Stop[0], mine);
  assert.deepEqual(codex.hooks.SessionStart, [mine]);
  assert.match(codex.hooks.Stop[1].hooks[0].command, /lyngo localize --hook codex/);
  const gemini = readAgent('gemini');
  assert.equal(gemini.theme, 'dark');
  assert.equal(gemini.hooks.AfterAgent.length, 2);
  assert.match(gemini.hooks.AfterAgent[0].hooks[0].command, /^sh -c '.*lyngo localize --hook gemini/);
  assert.equal(gemini.hooks.AfterAgent[0].hooks[0].timeout, 90000, 'the person\'s own limit');
  assert.deepEqual(gemini.hooks.AfterAgent[1], mine);
  assert.match(r.stdout, /Gemini CLI: the Lyngo hook is updated in /);
  assert.equal(fs.readFileSync(agentFile('cursor'), 'utf8'), cursor);
  assert.deepEqual(fs.readdirSync(path.dirname(dotfile)), ['codex-hooks.json'], 'no temporary file left');
});

test('init leaves a config it cannot read as it is and prints the lines to add', async () => {
  loggedIn();
  const repo = makeRepo();
  const files = { gemini: '{\n  // my theme\n  "theme": "dark"\n}\n', cursor: '{"version":1,"hooks":[]}', codex: '{"hooks":{"Stop":"no"}}', opencode: 'export const Mine = 1;\n' };
  for (const [a, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(agentFile(a)), { recursive: true }); fs.writeFileSync(agentFile(a), text); }
  quietScaffold();
  const r = await run(['init', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  for (const [a, text] of Object.entries(files)) {
    assert.equal(fs.readFileSync(agentFile(a), 'utf8'), text, a);
    assert.ok(r.stdout.includes(`${AGENT_NAMES[a]}: the Lyngo hook was not added. ${agentFile(a)} is left as it is`), r.stdout);
  }
  assert.match(r.stdout, /Add this to it yourself:\n\{\n {2}"hooks": \{\n {4}"AfterAgent": \[/);
  assert.match(r.stdout, /No coding agent has the Lyngo hook here/);
});

test('an agent installed after init gets its hook from the next command, once; a hook the person removed stays out until init --hooks', async () => {
  loggedIn();
  const repo = makeRepo();
  const pathDirs = [stubAgents('codex', 'opencode')];
  const plain = path.join(scratch, 'plain');
  fs.mkdirSync(plain);
  assert.equal((await run(['whoami'], { cwd: plain, pathDirs })).code, 0);
  assert.ok(!fs.existsSync(agentFile('codex')), 'not outside a Lyngo project');
  const first = await run(['status'], { cwd: repo, pathDirs });
  assert.match(first.stderr, /Codex: the Lyngo hook is in .*\/hooks and trust the Lyngo hook\.\nOpenCode: the Lyngo hook is in /);
  assert.doesNotMatch(first.stdout, /Codex|OpenCode/);
  assert.equal((await run(['status'], { cwd: repo, pathDirs })).stderr, '');
  fs.writeFileSync(agentFile('codex'), '{"hooks":{}}');
  fs.rmSync(agentFile('opencode'));
  assert.equal((await run(['status'], { cwd: repo, pathDirs })).stderr, '');
  quietScaffold();
  const init = await run(['init', '--yes'], { cwd: repo, pathDirs });
  assert.match(init.stdout, /Codex: you removed the Lyngo hook from .* It stays out\. To add it again: lyngo init --hooks/);
  assert.equal(fs.readFileSync(agentFile('codex'), 'utf8'), '{"hooks":{}}');
  assert.ok(!fs.existsSync(agentFile('opencode')));
  quietScaffold();
  assert.equal((await run(['init', '--yes', '--hooks'], { cwd: repo, pathDirs })).code, 0);
  assert.match(installed.codex()[0], /lyngo localize --hook codex/);
  assert.ok(fs.existsSync(agentFile('opencode')));
});

test('the installed commands run once in a Lyngo project with the agent\'s JSON on stdin, do nothing outside one, and say when the CLI is missing', async () => {
  loggedIn();
  const repo = makeRepo();
  quietScaffold();
  assert.equal((await run(['init', '--yes'], { cwd: repo, pathDirs: [stubAgents(...ALL_AGENTS)] })).code, 0);
  const lyngo = stubLyngo();
  const plain = path.join(scratch, 'plain');
  fs.mkdirSync(plain);
  const system = [path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim()), '/usr/bin', '/bin'].join(':');
  // The desktop app runs a user hook in ~/.cursor and names the project in CURSOR_PROJECT_DIR.
  const sh = (agent, project, PATH) => spawnSync('/bin/sh', ['-c', installed[agent]()[0]], { cwd: agent === 'cursor' ? path.dirname(agentFile(agent)) : project, input: STOP, encoding: 'utf8', env: { PATH, HOME: home(), ...(agent === 'cursor' ? { CURSOR_PROJECT_DIR: project } : {}) } });
  for (const agent of Object.keys(installed)) {
    const out = sh(agent, plain, `${lyngo.dir}:${system}`);
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, agent === 'cursor' ? '{}\n' : '', ''], agent);
    assert.equal(lyngo.runs().length, 0, agent);
    assert.equal(sh(agent, repo, `${lyngo.dir}:${system}`).status, 0, agent);
    assert.deepEqual(lyngo.runs(), [`lyngo localize --hook ${agent}`]);
    assert.ok(fs.readFileSync(lyngo.log, 'utf8').includes(STOP), 'stdin reaches the CLI');
    fs.rmSync(lyngo.log);
    const missing = sh(agent, repo, system);
    if (agent === 'cursor') assert.notEqual(missing.status, 0, 'Cursor lists it as failed');
    else assert.match(JSON.parse(missing.stdout)[agent === 'copilot' ? 'message' : 'systemMessage'], /^Lyngo: the CLI is not on PATH/);
  }
});

test('localize --hook <agent> answers in the format of each agent', async () => {
  loggedIn();
  const line = 'Lyngo: 1 string localized in 1 file, 1 new key; fr: 1 translated';
  const report = /^\[Report of the Lyngo hook, not written by the user\]\nLyngo: 1 string .*\n\nlyngo: 1 string localized in 1 file; 1 new key, 0 reused\.\n[\s\S]*Do not edit those files or the catalogs again\./;
  const repo = markedRepo();
  const file = path.join(repo, 'resources', 'js', 'Hello.tsx');
  for (const agent of ALL_AGENTS) {
    fs.rmSync(hookState(repo), { force: true });
    fs.writeFileSync(file, 'export const Hello = () => <p>Hello</p>;\n');
    const input = JSON.stringify(agent === 'cursor' ? { status: 'completed', loop_count: 0, workspace_roots: [repo] } : { cwd: repo, stop_hook_active: false });
    const r = await run(['localize', '--hook', agent], { cwd: agent === 'cursor' ? home() : repo, input });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.stderr, '', agent);
    const out = JSON.parse(r.stdout);
    assert.match(fs.readFileSync(file, 'utf8'), /t\('Hello'\)/, agent);
    const kept = path.join(fs.realpathSync(repo), '.git', 'lyngo-report.txt');
    if (agent === 'cursor') { assert.deepEqual(Object.keys(out), ['followup_message']); assert.match(out.followup_message, report); }
    else if (agent === 'opencode') { assert.equal(out.message, line); assert.match(out.report, report); }
    else if (agent === 'grok') { assert.equal(out.systemMessage, line); assert.equal(out.hookSpecificOutput.hookEventName, 'Stop'); assert.match(out.hookSpecificOutput.additionalContext, report); }
    else {
      assert.deepEqual(out, agent === 'copilot' ? { type: 'progress', message: `${line}. Report: ${kept}` } : { systemMessage: `${line}. Report: ${kept}` });
      assert.match(fs.readFileSync(kept, 'utf8'), /^lyngo: 1 string localized in 1 file; 1 new key, 0 reused\.\n/);
      fs.rmSync(kept);
    }
  }
});

test('localize --hook <agent> with nothing to localize takes no extra turn; an error names a command every agent has, and exits 0', async () => {
  loggedIn();
  const repo = markedRepo();
  reset({ localizeNothing: true });
  const cursor = await run(['localize', '--hook', 'cursor'], { cwd: repo, input: '{"status":"completed","loop_count":0}' });
  assert.equal(cursor.stdout, '{}\n');
  fs.rmSync(hookState(repo));
  const opencode = JSON.parse((await run(['localize', '--hook', 'opencode'], { cwd: repo, input: '{}' })).stdout);
  assert.deepEqual(opencode, { message: 'Lyngo: checked 1 file, nothing to localize' });
  fs.rmSync(hookState(repo));
  reset({ mcpFail: [401, { error: 'unauthorized' }] });
  const refused = await run(['localize', '--hook', 'cursor'], { cwd: repo, input: '{}' });
  assert.equal(refused.code, 0);
  assert.match(JSON.parse(refused.stdout).followup_message, /with the fix: run lyngo login in a terminal\.$/);
  const codex = await run(['localize', '--hook', 'codex'], { cwd: repo, input: '{}' });
  assert.deepEqual(JSON.parse(codex.stdout), { systemMessage: 'Lyngo: the token was refused (revoked or expired). Run lyngo login' });
});

test('localize --hook <agent> never loops, and does nothing outside a Lyngo project or for an agent it does not know', async () => {
  loggedIn();
  const repo = markedRepo();
  for (const [agent, input] of [['codex', { stop_hook_active: true }], ['gemini', { stop_hook_active: true }], ['copilot', { stop_hook_active: true }], ['grok', { reason: 'end_turn', stop_hook_active: true }], ['grok', { reason: 'shutdown', stop_hook_active: false }], ['cursor', { status: 'completed', loop_count: 1 }], ['cursor', { status: 'aborted', loop_count: 0 }]]) {
    const r = await run(['localize', '--hook', agent], { cwd: repo, input: JSON.stringify(input) });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, agent === 'cursor' ? '{}\n' : '', ''], agent);
  }
  const unknown = await run(['localize', '--hook', 'other'], { cwd: repo, input: '{}' });
  assert.deepEqual([unknown.code, unknown.stdout], [0, '']);
  g(repo, 'config', '--local', '--unset', 'lyngo.project');
  const outside = await run(['localize', '--hook', 'codex'], { cwd: repo, input: '{}' });
  assert.deepEqual([outside.code, outside.out], [0, '']);
  assert.equal(calls.length, 0);
});

test('Claude Code\'s hook leaves the stop to the agent\'s own Lyngo hook when the desktop app or Copilot runs it too, and runs as before without one', async () => {
  loggedIn();
  const repo = markedRepo();
  const inputs = { cursor: { hook_event_name: 'stop', cursor_version: '2026.12.29', status: 'completed', loop_count: 0 }, copilot: { hook_event_name: 'Stop', timestamp: '2026-12-30T15:20:19.948Z', stop_reason: 'end_turn', stop_hook_active: false } };
  for (const agent of ['cursor', 'copilot']) {
    assert.equal((await run(['status'], { cwd: repo, pathDirs: [stubAgents(agent)] })).code, 0);
    calls = [];
    const r = await run(['localize', '--hook'], { cwd: repo, input: JSON.stringify(inputs[agent]) });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, agent === 'cursor' ? '{}\n' : '', '']);
    assert.equal(calls.length, 0);
    fs.rmSync(agentFile(agent));
  }
  const alone = await run(['localize', '--hook'], { cwd: repo, input: JSON.stringify(inputs.copilot) });
  assert.deepEqual(Object.keys(JSON.parse(alone.stdout)), ['systemMessage', 'hookSpecificOutput']);
  // In the desktop app only a follow-up message is read at a stop.
  fs.rmSync(hookState(repo), { force: true });
  fs.writeFileSync(path.join(repo, 'resources', 'js', 'Hello.tsx'), 'export const Hello = () => <p>Hello</p>;\n');
  const app = await run(['localize', '--hook'], { cwd: repo, input: JSON.stringify(inputs.cursor) });
  assert.deepEqual(Object.keys(JSON.parse(app.stdout)), ['followup_message']);
});

// What Grok 2.0.31 sends: its own fields to its own and Claude Code's hooks, Cursor's fields to a hook of ~/.cursor/hooks.json, one hook after the other.
test('one stop of the Grok CLI is one Lyngo run, whichever hooks are installed, in the format of the hook that does it; a closing session runs none', async () => {
  loggedIn();
  const repo = markedRepo();
  const file = path.join(repo, 'resources', 'js', 'Hello.tsx');
  const env = { GROK_HOOK_EVENT: 'stop', CLAUDE_PROJECT_DIR: repo };
  const grok = (reason) => JSON.stringify({ hookEventName: 'stop', hook_event_name: 'Stop', cwd: repo, workspaceRoot: repo, timestamp: '2026-12-31T14:58:34.577830+00:00', reason, stopHookActive: false, stop_hook_active: false });
  const cursor = JSON.stringify({ hook_event_name: 'stop', cursor_version: 'headless', status: 'completed', loop_count: 0, workspace_roots: [repo] });
  const hook = (name, reason = 'end_turn') => run(['localize', '--hook', ...(name === 'claude' ? [] : [name])], { cwd: repo, env, input: name === 'cursor' ? cursor : grok(reason) });
  const format = { grok: 'systemMessage,hookSpecificOutput', claude: 'systemMessage,hookSpecificOutput', cursor: 'followup_message' };
  for (const hooks of [['grok'], ['claude'], ['cursor'], ['grok', 'claude'], ['claude', 'grok'], ['grok', 'cursor', 'claude'], ['claude', 'cursor', 'grok'], ['cursor', 'claude']]) {
    fs.rmSync(path.join(home(), '.grok'), { recursive: true, force: true });
    fs.rmSync(path.join(home(), '.config', 'lyngo', 'agent-hooks.json'), { force: true });
    if (hooks.includes('grok')) assert.equal((await run(['status'], { cwd: repo, pathDirs: [stubAgents('grok')] })).code, 0);
    fs.rmSync(hookState(repo), { force: true });
    fs.writeFileSync(file, 'export const Hello = () => <p>Hello</p>;\n');
    calls = [];
    for (const h of hooks.filter((h) => h !== 'cursor')) assert.equal((await hook(h, 'shutdown')).out, '', `${hooks}: ${h} at the end of the session`);
    assert.equal(calls.length, 0);
    const worker = hooks.includes('grok') ? 'grok' : hooks[0];
    for (const h of hooks) {
      const r = await hook(h);
      assert.equal(r.code, 0, r.out);
      if (h === worker) assert.equal(Object.keys(JSON.parse(r.stdout)).join(), format[h], `${hooks}: ${h}`);
      else assert.equal(r.out, h === 'cursor' ? '{}\n' : '', `${hooks}: ${h}`);
    }
    assert.equal(calls.filter((c) => c.body?.params?.name === 'localize').length, 1, `${hooks}`);
  }
});

test('the OpenCode plugin localizes when a session ends, not for a subagent, and hands the report over without a new turn, in both releases', async () => {
  loggedIn();
  const repo = markedRepo();
  assert.equal((await run(['status'], { cwd: repo, pathDirs: [stubAgents('opencode')] })).code, 0);
  const lyngo = path.join(scratch, 'plugin-lyngo');
  fs.mkdirSync(lyngo);
  fs.writeFileSync(path.join(lyngo, 'lyngo'), `#!/bin/sh\necho "$*" >> "${lyngo}/log"\necho '{"message":"Lyngo: done","report":"the report"}'\n`, { mode: 0o755 });
  // In a process of its own: the plugin reads PATH.
  const script = `
    const plugin = (await import(process.argv[1])).default;
    const said = [];
    const get = (id) => ({ id, location: { directory: process.cwd() }, ...(id === 'child' ? { parentID: 'top' } : {}) });
    const client = { session: { get: async ({ path }) => ({ data: get(path.id) }), prompt: async (x) => { said.push(x); } }, tui: { showToast: async (x) => { said.push(x); } } };
    const one = await plugin.server({ client, directory: process.cwd() });
    for (const id of ['child', 'top']) { await one.event({ event: { type: 'session.idle', properties: { sessionID: id } } }); await one.dispose(); }
    await one.event({ event: { type: 'session.status', properties: { sessionID: 'top' } } });
    await new Promise((resolve) => {
      const event = { subscribe: async function* ({ types }) { for (const id of ['child', 'top']) yield { type: types[0], data: { sessionID: id } }; } };
      plugin.setup({ event, location: { directory: process.cwd() }, session: { get: async ({ sessionID }) => get(sessionID), synthetic: async (x) => { said.push(x); resolve(); } } });
    });
    console.log(JSON.stringify(said));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, agentFile('opencode')], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: safePath([lyngo]) } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    { body: { message: 'Lyngo: done', variant: 'info', duration: 10000 } },
    { path: { id: 'top' }, body: { noReply: true, parts: [{ type: 'text', text: 'the report', synthetic: true }] } },
    { sessionID: 'top', text: 'the report', description: 'Lyngo: done', resume: false },
  ]);
  assert.equal(fs.readFileSync(path.join(lyngo, 'log'), 'utf8'), 'localize --hook opencode\nlocalize --hook opencode\n');
});
