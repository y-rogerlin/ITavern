#!/usr/bin/env node
/**
 * Real Edge E2E: pinned official SillyTavern/Extension-EmojiPicker inside an AUTH-ENABLED temp app.
 *
 * Everything is temporary: a fresh random test credential, auth file, data dir, fixture package dir
 * and pinned official tarball extracted under os.tmpdir(). No production credentials or data are
 * read. The existing temp fixture server is launched unchanged through a temp-only launcher that
 * forces backend.main.create_server(auth_enabled=True) and records whether the server received a
 * Cookie header for login, API and ST asset requests. Set ST_EMOJI_OFFICIAL_TARBALL to reuse a
 * previously downloaded official tarball.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const PYTHON = process.env.PYTHON || 'python';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const OWNER = 'SillyTavern';
const REPO = 'Extension-EmojiPicker';
const COMMIT = 'eee15e1598520747bd1ab382036f76910e043d1c';
const SOURCE_URL = `https://github.com/${OWNER}/${REPO}`;
const TARBALL_URL = `https://codeload.github.com/${OWNER}/${REPO}/tar.gz/${COMMIT}`;
const TARBALL_SHA256 = 'e09aef701f3b4cb52d3687886e17eb014c2b4a3c856326fca5216a07d16a1d6e';
const OFFICIAL_FILE_SHA256 = {
  'manifest.json': '4216f408ea1d6baddf28e6bf902fa6b50e3869e52068cb03656dba9a6c0161ae',
  'dist/index.js': '361e534e3478d4ab15a741072868950bcc49f8e9c6eb786546256e5110359bf4',
  'dist/714.index.js': 'cd82ee9d13ad3e1b98507e4cceea604a41b56adb98beff40e782005bbda79bbb',
};
const DISPLAY_NAME = 'Emoji Picker';
const EXT_ID = 'st-sillytavern-extension-emojipicker';
const FRAME_PATH = `/st-extensions/${EXT_ID}/__compat__/frame.html`;
const BRIDGE_PATH = `/st-extensions/${EXT_ID}/__compat__/bridge.js`;
const ENTRY_PATH = `/st-extensions/${EXT_ID}/dist/index.js`;
const CHUNK_PATH = '/scripts/extensions/third-party/Extension-EmojiPicker/dist/714.index.js';
const THIRD_PARTY_PREFIX = '/scripts/extensions/third-party/';
const EXPECTED_WARNINGS = ['npm-deps-not-installed', 'opaque-origin-localstorage', 'st-absolute-asset-path'];
const AUTH_ITERATIONS = 120000;

const results = [];
const failures = [];
const trace = {};
const backendLog = [];
let backend = null;
let backendExit = null;
let browser = null;
let context = null;
let page = null;
let tempDir = '';
let base = '';
let callLog = '';
let observationFile = '';
let credentials = null;

async function step(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  [PASS] ${name} (${Date.now() - startedAt}ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    failures.push(`${name}: ${err?.message || err}`);
    console.log(`  [FAIL] ${name} (${Date.now() - startedAt}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 12).join('\n    ')}`);
  }
}

async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
  server.on('error', reject);
});

// Plain Node fetch: never carries the browser's temporary login cookie.
async function request(pathname, opts = {}) {
  const res = await fetch(base + pathname, {
    redirect: 'manual',
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers };
}

function readGitHubCalls() {
  if (!callLog || !fs.existsSync(callLog)) return [];
  return fs.readFileSync(callLog, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function readObservations() {
  if (!observationFile || !fs.existsSync(observationFile)) return [];
  return fs.readFileSync(observationFile, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function listFiles(root, current = root, found = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) listFiles(root, full, found);
    else if (entry.isFile()) found.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return found;
}

async function prepareOfficialRoot() {
  const pinnedTarball = process.env.ST_EMOJI_OFFICIAL_TARBALL || '';
  const tarballPath = pinnedTarball || path.join(tempDir, `Extension-EmojiPicker-${COMMIT}.tar.gz`);
  let bytes = null;
  let source = 'cached-env';
  if (pinnedTarball) {
    bytes = fs.readFileSync(pinnedTarball);
  } else {
    source = 'download';
    let lastError = null;
    for (let attempt = 1; attempt <= 3 && !bytes; attempt += 1) {
      try {
        const res = await fetch(TARBALL_URL, { redirect: 'follow', headers: { 'User-Agent': 'ITavern-STCompat-AuthOfficialE2E' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        bytes = Buffer.from(await res.arrayBuffer());
      } catch (error) {
        lastError = error;
        if (attempt < 3) await sleep(500 * attempt);
      }
    }
    if (!bytes) throw new Error(`could not download pinned official tarball: ${lastError?.message || lastError}`);
    fs.writeFileSync(tarballPath, bytes);
  }
  const tarballHash = sha256(bytes);
  if (tarballHash !== TARBALL_SHA256) throw new Error(`pinned tarball hash mismatch: got ${tarballHash}, expected ${TARBALL_SHA256}`);
  const extractDir = path.join(tempDir, 'official-extracted');
  fs.mkdirSync(extractDir, { recursive: true });
  const extraction = spawnSync(PYTHON, ['-c', 'import sys,tarfile; t=tarfile.open(sys.argv[1]); t.extractall(sys.argv[2]); t.close()', tarballPath, extractDir], { encoding: 'utf8', windowsHide: true });
  if (extraction.status !== 0) throw new Error(`official tarball extraction failed: ${extraction.stderr || extraction.error}`);
  const top = fs.readdirSync(extractDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (top.length !== 1) throw new Error(`official tarball must contain one top directory, got ${top.length}`);
  const root = path.join(extractDir, top[0].name);
  for (const [rel, expected] of Object.entries(OFFICIAL_FILE_SHA256)) {
    const actual = sha256(fs.readFileSync(path.join(root, ...rel.split('/'))));
    if (actual !== expected) throw new Error(`official ${rel} hash mismatch after extraction: ${actual}`);
  }
  const files = listFiles(root);
  return { root, source, tarballBytes: bytes.length, tarballHash, fileCount: files.length, top: top[0].name };
}

function createTempCredentials() {
  const salt = randomBytes(16);
  const password = randomBytes(24).toString('base64url');
  const username = `temp-auth-e2e-${randomBytes(4).toString('hex')}`;
  const passwordHash = pbkdf2Sync(password, salt, AUTH_ITERATIONS, 32, 'sha256').toString('hex');
  return { username, password, salt: salt.toString('hex'), iterations: AUTH_ITERATIONS, password_hash: passwordHash };
}

// Temp-only launcher. The existing fixture server stays unchanged; this wrapper forces its
// backend.main.create_server call to auth_enabled=True and observes Cookie presence server-side.
function writeAuthFixtureLauncher(launcherPath) {
  const lines = [
    'import json, os, runpy, sys, threading',
    'from urllib.parse import urlsplit',
    'ROOT = os.environ["ITA_ROOT"]',
    'if ROOT not in sys.path:',
    '    sys.path.insert(0, ROOT)',
    'import backend.main as backend_main',
    'REAL_CREATE = backend_main.create_server',
    'def auth_create_server(*args, **kwargs):',
    '    kwargs["auth_enabled"] = True',
    '    return REAL_CREATE(*args, **kwargs)',
    'backend_main.create_server = auth_create_server',
    'OBS_PATH = os.environ.get("ITA_AUTH_OBSERVE_LOG", "")',
    'OBS_LOCK = threading.Lock()',
    'BASE_HANDLER = backend_main.Handler',
    'class ObservedHandler(BASE_HANDLER):',
    '    def log_request(self, code="-", size="-"):',
    '        try:',
    '            path = urlsplit(self.path).path',
    '            watched = path == "/" or path == "/login" or path.startswith("/api/") or path.startswith("/st-extensions/") or path.startswith("/scripts/extensions/third-party/")',
    '            if OBS_PATH and watched:',
    '                raw = self.headers.get("Cookie") or ""',
    '                names = sorted({part.split("=", 1)[0].strip() for part in raw.split(";") if "=" in part})',
    '                status = int(code) if str(code).isdigit() else str(code)',
    '                entry = {"method": self.command, "path": path, "status": status, "hasCookie": bool(raw), "cookieNames": names}',
    '                line = json.dumps(entry, ensure_ascii=False) + "\\n"',
    '                with OBS_LOCK:',
    '                    with open(OBS_PATH, "a", encoding="utf-8") as handle:',
    '                        handle.write(line)',
    '        except Exception:',
    '            pass',
    '        return super().log_request(code, size)',
    'backend_main.Handler = ObservedHandler',
    'FIXTURE = os.path.join(ROOT, "tools", "st-compat-real-fixture-server.py")',
    'sys.argv = [FIXTURE] + sys.argv[1:]',
    'runpy.run_path(FIXTURE, run_name="__main__")',
    '',
  ];
  fs.writeFileSync(launcherPath, lines.join('\n'), 'utf8');
}

async function browserFetch(pathname, opts = {}) {
  return page.evaluate(async ({ pathname, method, body }) => {
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const res = await fetch(pathname, { method, credentials: 'same-origin', headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: res.status, ok: res.ok, data, text };
  }, { pathname, method: opts.method || 'GET', body: opts.body });
}

async function cleanup() {
  const errors = [];
  if (browser) {
    try { await browser.close(); } catch (err) { errors.push(`browser: ${err?.message || err}`); }
    browser = null;
  }
  if (backend && backend.exitCode === null) {
    try {
      const exited = once(backend, 'exit');
      backend.kill();
      await Promise.race([exited, sleep(5000)]);
      if (backend.exitCode === null) {
        backend.kill('SIGKILL');
        await Promise.race([once(backend, 'exit'), sleep(2000)]);
      }
    } catch (err) { errors.push(`backend: ${err?.message || err}`); }
  }
  backend = null;
  if (tempDir && fs.existsSync(tempDir)) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
      if (fs.existsSync(tempDir)) throw new Error('temporary directory still exists');
      console.log(`  [cleanup] temp dir removed (official files, auth file and launcher included): ${tempDir}`);
    } catch (err) { errors.push(`temp: ${err?.message || err}`); }
  }
  if (errors.length) {
    failures.push(`cleanup: ${errors.join('; ')}`);
    console.log(`  [FAIL] cleanup: ${errors.join('; ')}`);
  } else {
    console.log('  [cleanup] Edge closed, temp fixture backend stopped, temp auth/data/extracted files removed');
  }
}

async function run() {
  console.log('\nITavern ST compatibility - REAL Edge E2E: official pinned EmojiPicker in an AUTH-ENABLED temporary app');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-st-auth-official-'));
  const dataDir = path.join(tempDir, 'data');
  const packageDir = path.join(tempDir, 'plugin-packages');
  const authFile = path.join(tempDir, 'auth.temp.json');
  const launcherPath = path.join(tempDir, 'auth-fixture-launcher.py');
  fs.mkdirSync(packageDir, { recursive: true });
  callLog = path.join(tempDir, 'github-calls.jsonl');
  observationFile = path.join(tempDir, 'server-observations.jsonl');

  let official = null;
  let frame = null;
  let firstNonce = '';
  const network = [];
  const networkTasks = [];
  const pageErrors = [];
  const consoleErrors = [];
  const lowerHeaders = (headers) => Object.fromEntries(Object.entries(headers || {}).map(([key, value]) => [key.toLowerCase(), value]));

  await step('1. Download/verify pinned official tarball to temp; start existing temp fixture backend with auth_enabled=True and a fresh temp auth file', async () => {
    official = await prepareOfficialRoot();
    trace.official = { owner: OWNER, repo: REPO, commit: COMMIT, tarballSource: official.source, tarballBytes: official.tarballBytes, tarballSha256: official.tarballHash, fileCount: official.fileCount };
    console.log(`    pinned ${OWNER}/${REPO}@${COMMIT.slice(0, 10)} · tarball ${official.tarballBytes} bytes sha256=${official.tarballHash.slice(0, 16)}… · ${official.fileCount} files extracted in temp only`);

    const config = createTempCredentials();
    credentials = { username: config.username, password: config.password };
    fs.writeFileSync(authFile, JSON.stringify({ username: config.username, salt: config.salt, iterations: config.iterations, password_hash: config.password_hash }), { encoding: 'utf8', mode: 0o600 });
    assert.ok(path.resolve(authFile).toLowerCase().startsWith(path.resolve(tempDir).toLowerCase()), 'auth file lives in temp dir');
    trace.authConfig = { generator: 'ephemeral-random-test-credential', algorithm: 'PBKDF2-HMAC-SHA256', iterations: config.iterations, authFileInTemp: true };
    writeAuthFixtureLauncher(launcherPath);

    const port = await freePort();
    base = `http://127.0.0.1:${port}/`;
    const env = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      ITA_ROOT: ROOT,
      ITA_AUTH_OBSERVE_LOG: observationFile,
      LIN_TAVERN_AUTH_REQUIRED: '1',
      LIN_TAVERN_AUTH_FILE: authFile,
      LIN_TAVERN_LOGIN_PAGE: path.join(ROOT, 'deploy', 'login.html'),
      LIN_TAVERN_DATA_DIR: dataDir,
      LIN_TAVERN_SITE: path.join(ROOT, 'dist'),
      LIN_TAVERN_PLUGINS_DIR: path.join(dataDir, 'plugins'),
      LIN_TAVERN_PLUGIN_PACKAGE_DIR: packageDir,
      LIN_TAVERN_STAGE_MAINTENANCE: '0',
      LIN_TAVERN_TLS_CERT: '',
      LIN_TAVERN_TLS_KEY: '',
    };
    backend = spawn(PYTHON, ['-u', launcherPath, '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist'), '--package-dir', packageDir, '--fixture-root', official.root, '--owner', OWNER, '--repo', REPO, '--commit', COMMIT, '--call-log', callLog], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const capture = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) backendLog.push(line);
        if (backendLog.length > 500) backendLog.shift();
      }
    };
    backend.stdout?.on('data', capture);
    backend.stderr?.on('data', capture);
    backend.on('exit', (code, signal) => { backendExit = { code, signal }; });

    await waitUntil(async () => {
      if (backendExit) throw new Error(`fixture backend exited early: ${JSON.stringify(backendExit)} | ${backendLog.slice(-8).join(' | ')}`);
      const res = await fetch(`${base}api/health`).catch(() => null);
      if (!res || !res.ok) return false;
      const health = await res.json();
      if (health.ok) trace.health = health;
      return health.ok === true;
    }, 20000, 120, 'fixture backend health');
    assert.equal(trace.health.auth, 'required', 'temp backend AuthGate is enabled');
    assert.equal(trace.health.db, undefined, 'unauthenticated health response exposes no temp database path or stats');
    await waitUntil(() => backendLog.some((line) => line.includes('"fixture": "st-compat-real"') && line.includes('"client": "RealFixtureGitHubClient"')), 5000, 50, 'existing fixture server startup marker');
    trace.fixtureBackend = { script: 'tools/st-compat-real-fixture-server.py', forcedAuthEnabled: true, tempDataDir: dataDir, tempAuthFile: true };
    console.log(`    existing fixture server started with auth_enabled=True · health.auth=${trace.health.auth} · fresh PBKDF2 credential + auth file only in temp`);
  });
  if (failures.length) return;

  await step('2. Real Edge logs in through /login with the temp credential; HttpOnly session cookie and authenticated /api/health prove login succeeded', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    context = await browser.newContext({ viewport: { width: 1600, height: 1040 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('response', (response) => {
      const req = response.request();
      const task = (async () => {
        try {
          const url = new URL(response.url());
          let requestHeaders = {};
          let responseHeaders = {};
          try { requestHeaders = lowerHeaders(await req.allHeaders()); } catch { /* response still recorded */ }
          try { responseHeaders = lowerHeaders(await response.allHeaders()); } catch { /* response still recorded */ }
          network.push({ url: response.url(), path: url.pathname, search: url.search, method: req.method(), resourceType: req.resourceType(), status: response.status(), requestHeaders, responseHeaders });
        } catch { /* ignore non-URL responses */ }
      })();
      networkTasks.push(task);
    });
    trace.browserVersion = await browser.version();
    await page.goto(`${base}login`, { waitUntil: 'domcontentloaded' });
    assert.equal(new URL(page.url()).pathname, '/login', 'browser starts at the real login page');
    const form = await page.locator('#login-form').evaluate((el) => ({
      action: el.getAttribute('action'), method: el.getAttribute('method'),
      username: { name: el.querySelector('#login-username')?.getAttribute('name'), type: el.querySelector('#login-username')?.getAttribute('type') },
      password: { name: el.querySelector('#login-password')?.getAttribute('name'), type: el.querySelector('#login-password')?.getAttribute('type') },
      hidden: Array.from(el.querySelectorAll('input[type="hidden"]')).map((input) => ({ name: input.name, value: input.value })),
    }));
    trace.loginForm = form;
    assert.deepEqual(form, { action: '/login', method: 'post', username: { name: 'username', type: 'text' }, password: { name: 'password', type: 'password' }, hidden: [{ name: 'next', value: '/' }] }, 'login form fields are username/password plus next; no CSRF token is required by this AuthGate');
    trace.cookiesBeforeLogin = (await context.cookies(base)).map((cookie) => cookie.name);
    assert.deepEqual(trace.cookiesBeforeLogin, [], 'fresh browser context has no cookies before login');
    await page.locator('#login-username').fill(credentials.username);
    await page.locator('#login-password').fill(credentials.password);
    const navigated = page.waitForURL((url) => url.origin === new URL(base).origin && url.pathname === '/', { timeout: 15000 });
    await page.locator('#login-form button[type="submit"]').click();
    await navigated;
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    const cookies = await context.cookies(base);
    const session = cookies.find((cookie) => cookie.name === 'lin_session');
    assert.ok(session && session.value.length >= 32, 'lin_session cookie was issued by the temp backend');
    assert.equal(session.httpOnly, true, 'lin_session is HttpOnly');
    assert.equal(session.sameSite, 'Lax', 'lin_session is SameSite=Lax');
    assert.equal(await page.evaluate(() => document.cookie.includes('lin_session')), false, 'HttpOnly session is not readable by page scripts');
    assert.equal(await page.evaluate(() => window.__itavern.app.authRequired), true, 'loaded app reports authRequired=true');
    const health = await browserFetch('/api/health');
    assert.equal(health.status, 200, 'authenticated /api/health is 200');
    assert.equal(health.data.auth, 'required', 'authenticated health still reports auth required');
    assert.ok(path.resolve(health.data.db).toLowerCase().startsWith(path.resolve(dataDir).toLowerCase()), 'authenticated health DB path is inside this test temp dir');
    const initial = await browserFetch('/api/st-compat/extensions');
    assert.equal(initial.status, 200, 'authenticated ST compat API is 200');
    assert.deepEqual(initial.data.items, [], 'fresh temp app has no ST extensions before install');
    trace.login = { path: '/login', submitted: ['username', 'password', 'next'], landedOn: new URL(page.url()).pathname, cookie: { name: session.name, httpOnly: session.httpOnly, sameSite: session.sameSite, length: session.value.length }, authRequired: true, authenticatedHealthStatus: health.status, dbInTemp: true };
    trace.appVersion = await page.evaluate(() => window.__itavern.app.version);
    console.log(`    browser=${trace.browserVersion} · POST /login -> 303 -> / · lin_session HttpOnly/SameSite=Lax (${session.value.length} chars) · authRequired=true · /api/health 200 with temp DB`);
  });
  if (failures.length) return;

  await step('3. Install official pinned extension and explicitly enable it through the browser\'s authenticated API; backend record is ready', async () => {
    const installed = await browserFetch('/api/st-compat/install-link', { method: 'POST', body: { url: SOURCE_URL, ref: COMMIT } });
    assert.equal(installed.status, 200, `authenticated install-link -> 200: ${installed.text.slice(0, 300)}`);
    assert.equal(installed.data.id, EXT_ID, 'installed normalized official extension id');
    assert.equal(installed.data.name, DISPLAY_NAME, 'official name normalized');
    assert.equal(installed.data.version, '1.0.0', 'official version normalized');
    assert.equal(installed.data.source.owner, OWNER, 'source owner recorded');
    assert.equal(installed.data.source.repo, REPO, 'source repo recorded');
    assert.equal(installed.data.source.commit, COMMIT, 'source commit recorded');
    assert.equal(installed.data.manifest.js, 'dist/index.js', 'official JS entry normalized');
    assert.equal(installed.data.fileCount, official.fileCount, 'all extracted official files installed');
    assert.equal(installed.data.compatibility.level, 'ready', 'official extension passes static preflight');
    assert.deepEqual(installed.data.compatibility.warnings.map((warning) => warning.code).sort(), EXPECTED_WARNINGS, 'only the expected non-blocking warnings are present');
    const enabled = await browserFetch(`/api/st-compat/extensions/${EXT_ID}/enable`, { method: 'POST', body: {} });
    assert.equal(enabled.status, 200, `authenticated enable -> 200: ${enabled.text.slice(0, 300)}`);
    assert.equal(enabled.data.id, EXT_ID, 'enable returned official extension');
    assert.equal(enabled.data.enabled, true, 'official extension is enabled');
    const state = await browserFetch('/api/st-compat/extensions');
    assert.equal(state.status, 200, 'authenticated state read -> 200');
    const record = state.data.items.find((item) => item.id === EXT_ID);
    assert.ok(record && record.enabled === true, 'authenticated backend state lists official extension as enabled');
    assert.match(state.data.runtime.note, /bounded, frame-local in-memory Storage fallbacks/i, 'runtime note still documents ephemeral Storage fallback');
    trace.installed = { via: 'authenticated browser fetch /api/st-compat/install-link', enabledVia: 'authenticated browser fetch POST /api/st-compat/extensions/<id>/enable', id: record.id, name: record.name, version: record.version, author: record.author, files: record.fileCount, commit: record.source.commit, enabled: record.enabled, level: record.compatibility.level, warnings: record.compatibility.warnings.map((warning) => warning.code).sort() };
    console.log(`    authenticated API install -> ${record.name} v${record.version} by ${record.author}, ${record.fileCount} verified temp files · explicit enable -> enabled=${record.enabled}`);
  });
  if (failures.length) return;

  await step('4. Reload into real app: official iframe mounts with sandbox="allow-scripts"; frame is opaque-origin; button and em-emoji-picker are ready inside it', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    await waitUntil(() => page.evaluate((id) => window.__itavern.plugins?.stLoaded === true && window.__itavern.plugins?.stItems?.some((item) => item.id === id && item.enabled), EXT_ID), 12000, 70, 'host store rehydrates enabled official extension after reload');
    const compatTab = page.locator('.ws-tab[data-id="compat"]');
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    if (await page.locator('[data-action="plugin-drawer-close"]').isVisible().catch(() => false)) await page.locator('[data-action="plugin-drawer-close"]').click();
    await compatTab.waitFor({ state: 'visible', timeout: 8000 });
    await compatTab.click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    await page.locator('[data-st-workspace]').waitFor({ state: 'visible' });
    const iframe = page.locator(`iframe[data-st-frame="${EXT_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'iframe sandbox is exactly allow-scripts (no allow-same-origin)');
    const frameUrl = new URL(await iframe.getAttribute('src'), base);
    assert.equal(frameUrl.origin, new URL(base).origin, 'frame is served by the local temp host');
    assert.equal(frameUrl.pathname, FRAME_PATH, 'frame path is the compat frame.html for the official extension');
    firstNonce = frameUrl.searchParams.get('nonce') || '';
    assert.match(firstNonce, /^[0-9a-f]{48}$/, 'per-mount frame nonce present');
    frame = await waitUntil(() => page.frames().find((candidate) => {
      try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'compat iframe execution context');
    await frame.locator('#rightSendForm > #addEmojiButton').waitFor({ state: 'visible', timeout: 20000 });
    await frame.waitForFunction(() => {
      const picker = document.querySelector('em-emoji-picker');
      return !!picker && !!picker.shadowRoot && picker.shadowRoot.querySelectorAll('button[aria-label]').length > 0;
    }, undefined, { timeout: 15000 });
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error banner for official extension');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'official button exists only inside the sandbox frame');
    assert.equal(await page.locator('em-emoji-picker').count(), 0, 'official picker exists only inside the sandbox frame');
    const state = await frame.evaluate(() => {
      const button = document.querySelector('#rightSendForm > #addEmojiButton');
      const picker = document.querySelector('em-emoji-picker');
      const textarea = document.getElementById('send_textarea');
      const rect = button.getBoundingClientRect();
      let parentError = '';
      try { void window.parent.document; } catch (error) { parentError = error.name; }
      let cookieError = '';
      let cookieVisible = null;
      try { cookieVisible = document.cookie.includes('lin_session'); } catch (error) { cookieError = error.name; }
      return { origin: window.origin, parentError, cookieError, cookieVisible, button: { title: button.title, parentId: button.parentElement.id, width: rect.width, height: rect.height }, picker: { tag: picker.tagName, shadow: !!picker.shadowRoot, hidden: picker.classList.contains('displayNone'), display: getComputedStyle(picker).display }, textarea: { isTextarea: textarea instanceof HTMLTextAreaElement, value: textarea.value } };
    });
    trace.frame = { sandbox: 'allow-scripts', path: FRAME_PATH, nonceLength: firstNonce.length, ...state };
    assert.equal(state.origin, 'null', 'official extension runs in an opaque-origin frame');
    assert.equal(state.parentError, 'SecurityError', 'official extension cannot read parent.document');
    assert.notEqual(state.cookieVisible, true, 'frame cannot see host lin_session cookie');
    assert.equal(state.button.title, 'Insert emoji', 'official button title preserved');
    assert.equal(state.button.parentId, 'rightSendForm', 'official button attached inside #rightSendForm');
    assert.ok(state.button.width >= 32 && state.button.height >= 32, `official button rendered ${state.button.width}x${state.button.height}`);
    assert.equal(state.picker.tag, 'EM-EMOJI-PICKER', 'official picker is em-emoji-picker custom element');
    assert.equal(state.picker.shadow, true, 'official picker has open shadow root');
    assert.equal(state.picker.hidden, true, 'official picker initially hidden via .displayNone');
    assert.equal(state.picker.display, 'none', 'official picker computed display:none initially');
    assert.equal(state.textarea.isTextarea, true, 'official code accepted real sandbox textarea');
    assert.equal(state.textarea.value, '', 'sandbox textarea starts empty');
    console.log(`    authenticated app view=compat · iframe sandbox=${trace.frame.sandbox} path=${FRAME_PATH} origin=${state.origin} parent=${state.parentError} · official button ${state.button.width}x${state.button.height} · picker shadowRoot ready`);
  });
  if (failures.length) return;

  await step('5. Real interaction in the authenticated app: official button opens emoji-mart; clicking Grinning Face inserts 😀 into the sandbox textarea', async () => {
    await frame.evaluate(() => {
      const textarea = document.getElementById('send_textarea');
      textarea.value = 'Hi ';
      textarea.focus();
      textarea.setSelectionRange(3, 3);
      window.__officialInputEvents = 0;
      textarea.addEventListener('input', () => { window.__officialInputEvents += 1; });
    });
    await frame.locator('#rightSendForm > #addEmojiButton').click();
    await frame.waitForFunction(() => {
      const picker = document.querySelector('em-emoji-picker');
      return !!picker && !picker.classList.contains('displayNone') && getComputedStyle(picker).display !== 'none';
    }, undefined, { timeout: 8000 });
    const opened = await frame.evaluate(() => {
      const picker = document.querySelector('em-emoji-picker');
      const shadow = picker.shadowRoot;
      const search = shadow.querySelector('input[type="search"]');
      const rect = picker.getBoundingClientRect();
      return { display: getComputedStyle(picker).display, width: rect.width, height: rect.height, searchPresent: !!search, searchFocused: !!search && shadow.activeElement === search, searchValue: search ? search.value : null, emojiButtons: shadow.querySelectorAll('button[title][aria-label]').length, grinningButtons: shadow.querySelectorAll('button[title="Grinning Face"]').length };
    });
    trace.opened = opened;
    assert.notEqual(opened.display, 'none', 'emoji-mart picker visible after clicking official button');
    assert.ok(opened.width >= 250 && opened.height >= 300, `official picker rendered ${opened.width}x${opened.height}`);
    assert.equal(opened.searchPresent, true, 'emoji-mart search input exists in shadow root');
    assert.equal(opened.searchFocused, true, 'official open handler focused and cleared search input');
    assert.equal(opened.searchValue, '', 'search input is empty');
    assert.ok(opened.emojiButtons >= 20, `emoji-mart rendered ${opened.emojiButtons} emoji buttons from locale chunk`);
    assert.ok(opened.grinningButtons >= 1, 'Grinning Face emoji button rendered');
    await frame.locator('em-emoji-picker button[title="Grinning Face"]').first().click();
    await waitUntil(async () => (await frame.locator('#send_textarea').inputValue()) === 'Hi 😀', 5000, 50, 'official picker inserts grinning emoji into sandbox textarea');
    const after = await frame.evaluate(() => {
      const textarea = document.getElementById('send_textarea');
      const picker = document.querySelector('em-emoji-picker');
      return { value: textarea.value, insertedCodePoints: Array.from(textarea.value.slice(3)).map((character) => 'U+' + character.codePointAt(0).toString(16).toUpperCase()), inputEvents: window.__officialInputEvents, selectionStart: textarea.selectionStart, activeIsTextarea: document.activeElement === textarea, pickerHidden: picker.classList.contains('displayNone'), pickerDisplay: getComputedStyle(picker).display };
    });
    trace.afterInsert = after;
    assert.equal(after.value, 'Hi 😀', 'official insertEmoji inserted the selected emoji at the caret');
    assert.deepEqual(after.insertedCodePoints, ['U+1F600'], 'inserted code point is U+1F600 (Grinning Face)');
    assert.equal(after.inputEvents, 1, 'official extension dispatched exactly one bubbling input event');
    assert.equal(after.selectionStart, 5, 'caret advanced past the inserted emoji');
    assert.equal(after.activeIsTextarea, true, 'official handler returned focus to the sandbox textarea');
    assert.equal(after.pickerHidden, true, 'official handler hid picker using ST .displayNone class');
    assert.equal(after.pickerDisplay, 'none', 'hidden official picker computes to display:none');
    assert.equal(await page.locator('#send_textarea').count(), 0, 'inserted text stayed in sandbox textarea, not host DOM');
    assert.equal(await page.locator('em-emoji-picker').count(), 0, 'official picker stayed inside sandbox');
    console.log(`    clicked official #addEmojiButton -> em-emoji-picker ${opened.width}x${opened.height} (${opened.emojiButtons} buttons, search focused) -> clicked Grinning Face -> "Hi " became "Hi 😀" · input events=${after.inputEvents} · picker hidden`);
  });
  if (failures.length) return;

  let assetSummary = [];
  await step('6. Auth boundary evidence: frame, bridge/bootstrap, official entry module and lazy chunk all returned 200; the opaque frame\'s bootstrap/module/chunk requests carried NO Cookie server-side while login/API requests did', async () => {
    // Wait until the observed responses and server log lines are present.
    await waitUntil(() => network.some((entry) => entry.path === CHUNK_PATH && entry.status === 200), 10000, 80, 'browser received official lazy chunk 200');
    await Promise.allSettled(networkTasks);
    const observations = readObservations();
    const isCompatAsset = (pathname) => pathname.startsWith('/st-extensions/') || pathname.startsWith(THIRD_PARTY_PREFIX);
    const assetResponses = network.filter((entry) => isCompatAsset(entry.path));
    assert.ok(assetResponses.length >= 4, `browser requested frame, bridge, entry and chunk (${assetResponses.length} compat asset responses)`);
    const expected = [
      // The frame document is a browser navigation initiated by the authenticated host page, so Edge may attach the
      // host cookie to that navigation. The opaque document itself cannot read it, and every request it initiates
      // (bridge bootstrap, official entry module, lazy chunk) must reach the server without a Cookie header.
      { role: 'iframe document (host navigation)', path: FRAME_PATH, type: 'text/html', requiresNoCookie: false },
      { role: 'compat bridge bootstrap module', path: BRIDGE_PATH, type: 'text/javascript', requiresNoCookie: true },
      { role: 'official entry module', path: ENTRY_PATH, type: 'text/javascript', requiresNoCookie: true },
      { role: 'official lazy emoji chunk', path: CHUNK_PATH, type: 'text/javascript', requiresNoCookie: true },
    ];
    assetSummary = assetResponses.map((entry) => {
      const server = observations.filter((obs) => obs.method === entry.method && obs.path === entry.path && obs.status === entry.status);
      return { role: expected.find((item) => item.path === entry.path)?.role || 'other compat asset', method: entry.method, path: entry.path, query: entry.search, resourceType: entry.resourceType, status: entry.status, browserSentCookie: Boolean(entry.requestHeaders.cookie), serverRecords: server.length, serverHasCookie: server.length ? server.some((obs) => obs.hasCookie) : null, contentType: entry.responseHeaders['content-type'] || '', cacheControl: entry.responseHeaders['cache-control'] || '', csp: entry.responseHeaders['content-security-policy'] || '' };
    });
    trace.assets = assetSummary;
    for (const item of expected) {
      const hits = assetResponses.filter((entry) => entry.path === item.path);
      assert.ok(hits.length >= 1, `${item.role} requested: ${item.path}`);
      for (const hit of hits) {
        assert.equal(hit.status, 200, `${item.role} returned 200`);
        assert.ok((hit.responseHeaders['content-type'] || '').startsWith(item.type), `${item.role} served as ${item.type}`);
        const seen = observations.filter((obs) => obs.method === hit.method && obs.path === hit.path && obs.status === hit.status);
        assert.ok(seen.length >= 1, `server observed ${item.role} ${hit.method} ${hit.path} -> ${hit.status}`);
        if (item.requiresNoCookie) {
          assert.equal(Boolean(hit.requestHeaders.cookie), false, `${item.role} browser request carried no Cookie header`);
          assert.ok(seen.every((obs) => obs.hasCookie === false && obs.cookieNames.length === 0), `${item.role} was unauthenticated from the server's perspective (no Cookie header received)`);
        }
        assert.ok((hit.responseHeaders['cache-control'] || '').includes('no-store'), `${item.role} is not cached`);
        assert.equal(hit.responseHeaders['x-content-type-options'], 'nosniff', `${item.role} is nosniff`);
      }
    }
    const others = assetSummary.filter((item) => item.role === 'other compat asset');
    assert.ok(others.every((item) => item.status === 200 && !item.browserSentCookie && item.serverHasCookie === false), 'any other compatibility static asset also returned 200 without a Cookie');
    assert.ok(assetSummary.some((item) => item.path === CHUNK_PATH && item.contentType.startsWith('text/javascript')), 'lazy chunk served as JavaScript');
    const opaqueRequests = assetSummary.filter((item) => item.role !== 'iframe document (host navigation)');
    assert.ok(opaqueRequests.length >= 3 && opaqueRequests.every((item) => !item.browserSentCookie && item.serverHasCookie === false), 'server received no Cookie from any bridge/module/chunk request initiated by the opaque frame');
    assert.ok(assetSummary.every((item) => item.csp === "sandbox allow-scripts; frame-ancestors 'self'"), 'all compat assets carry the restricted sandbox CSP');
    assert.ok(assetSummary.some((item) => item.path === CHUNK_PATH && item.status === 200), 'official lazy chunk is present in the server-observed unauthenticated asset set');
    trace.assetAuth = { frameNavigationCarriesHostCookie: assetSummary.find((item) => item.role === 'iframe document (host navigation)')?.serverHasCookie ?? null, opaqueFrameRequestsWithoutCookie: opaqueRequests.map((item) => ({ path: item.path, status: item.status })) };

    const obsInstall = observations.find((obs) => obs.method === 'POST' && obs.path === '/api/st-compat/install-link');
    assert.ok(obsInstall, 'server observed authenticated install-link POST');
    assert.equal(obsInstall.status, 200, 'server recorded install-link POST -> 200');
    assert.equal(obsInstall.hasCookie, true, 'install-link POST carried a Cookie');
    assert.deepEqual(obsInstall.cookieNames, ['lin_session'], 'install-link POST used the temporary lin_session');
    const obsEnable = observations.find((obs) => obs.method === 'POST' && obs.path === `/api/st-compat/extensions/${EXT_ID}/enable`);
    assert.ok(obsEnable, 'server observed authenticated enable POST');
    assert.equal(obsEnable.status, 200, 'server recorded enable POST -> 200');
    assert.equal(obsEnable.hasCookie, true, 'enable POST carried a Cookie');
    assert.deepEqual(obsEnable.cookieNames, ['lin_session'], 'enable POST used the temporary lin_session');
    const obsLogin = observations.find((obs) => obs.method === 'POST' && obs.path === '/login');
    assert.ok(obsLogin, 'server observed browser login POST');
    assert.equal(obsLogin.status, 303, 'server recorded login POST -> 303 redirect');
    assert.equal(obsLogin.hasCookie, false, 'login POST was made before a session cookie existed');
    const authedList = observations.filter((obs) => obs.method === 'GET' && obs.path === '/api/st-compat/extensions' && obs.status === 200);
    assert.ok(authedList.length >= 1 && authedList.every((obs) => obs.hasCookie && obs.cookieNames.includes('lin_session')), 'authenticated ST compat API GETs carried lin_session server-side');
    trace.serverAuth = { loginPost: obsLogin, installLinkPost: obsInstall, enablePost: obsEnable, authenticatedListGets: authedList.length };
    for (const item of assetSummary) console.log(`    ${item.method} ${item.path}${item.query} -> ${item.status} · browserCookie=${item.browserSentCookie} · serverHasCookie=${item.serverHasCookie} · ${item.role}`);
    console.log(`    server-side: login POST ${obsLogin.status} no-cookie -> install-link POST ${obsInstall.status} cookie=[${obsInstall.cookieNames}] -> enable POST ${obsEnable.status} cookie=[${obsEnable.cookieNames}]`);
  });
  if (failures.length) return;

  await step('7. Without any session: /api/st-compat/extensions -> 401 JSON; /st-extensions/nonexistent -> 404 JSON (not a login redirect/HTML); direct no-cookie frame + pinned chunk -> 200 with official chunk hash', async () => {
    const api = await request('/api/st-compat/extensions');
    assert.equal(api.status, 401, 'unauthenticated ST compat API is 401');
    assert.ok((api.headers.get('content-type') || '').startsWith('application/json'), '401 is JSON');
    assert.equal(api.data.items, undefined, '401 leaks no ST extension items');
    assert.equal(typeof api.data.error, 'string', '401 has an error message');
    const missing = await request('/st-extensions/nonexistent');
    assert.equal(missing.status, 404, 'unauthenticated nonexistent ST asset is 404, not a 302 to /login or 200 login HTML');
    assert.ok((missing.headers.get('content-type') || '').startsWith('application/json'), 'nonexistent ST asset returns JSON error');
    assert.ok(!/<html|login-form|<form/i.test(missing.text), 'nonexistent ST asset body is not login/app HTML');
    assert.equal(typeof missing.data.error, 'string', 'nonexistent ST asset has an error');
    assert.equal(missing.headers.get('location'), null, 'nonexistent ST asset has no login redirect Location');
    const observations = readObservations();
    const obs401 = observations.filter((obs) => obs.method === 'GET' && obs.path === '/api/st-compat/extensions' && obs.status === 401);
    assert.ok(obs401.length >= 1 && obs401.every((obs) => obs.hasCookie === false), 'server logged no-cookie 401 for ST compat API');
    trace.serverAuth.unauthenticatedListGets401 = obs401.length;
    const obs404 = observations.filter((obs) => obs.method === 'GET' && obs.path === '/st-extensions/nonexistent' && obs.status === 404);
    assert.ok(obs404.length >= 1 && obs404.every((obs) => obs.hasCookie === false), 'server logged no-cookie 404 for nonexistent ST asset');
    const frameNoSession = await request(`${FRAME_PATH}?nonce=${firstNonce}`);
    assert.equal(frameNoSession.status, 200, 'installed enabled frame.html is public static and returns 200 without a session');
    assert.ok((frameNoSession.headers.get('content-type') || '').startsWith('text/html'), 'no-cookie frame response is the compat HTML document');
    assert.ok(frameNoSession.text.includes('id="st-compat-st-dom"') && frameNoSession.text.includes('type="module"'), 'no-cookie frame response is the real official compat scaffold, not login HTML');
    assert.equal(frameNoSession.headers.get('content-security-policy'), "sandbox allow-scripts; frame-ancestors 'self'", 'direct no-cookie frame response carries compat CSP');
    assert.equal(frameNoSession.headers.get('cache-control'), 'no-store', 'direct no-cookie frame response is not cached');
    const obsFrameNoCookie = readObservations().filter((obs) => obs.method === 'GET' && obs.path === FRAME_PATH && obs.status === 200 && obs.hasCookie === false);
    assert.ok(obsFrameNoCookie.length >= 1, 'server observed frame.html -> 200 with no Cookie from a direct unauthenticated client');
    const served = await fetch(base + CHUNK_PATH.slice(1));
    const servedBytes = Buffer.from(await served.arrayBuffer());
    const servedHash = sha256(servedBytes);
    assert.equal(served.status, 200, 'pinned lazy chunk still responds 200 to a direct no-cookie request');
    assert.equal(servedHash, OFFICIAL_FILE_SHA256['dist/714.index.js'], 'served chunk bytes match the pinned official file hash');
    assert.equal(served.headers.get('access-control-allow-origin'), '*', 'direct no-cookie chunk response carries compat CORS');
    assert.equal(served.headers.get('content-security-policy'), "sandbox allow-scripts; frame-ancestors 'self'", 'direct no-cookie chunk response carries compat CSP');
    const obsChunkNoCookie = readObservations().filter((obs) => obs.method === 'GET' && obs.path === CHUNK_PATH && obs.status === 200 && obs.hasCookie === false);
    assert.ok(obsChunkNoCookie.length >= 1, 'server observed the official chunk -> 200 with no Cookie');
    const calls = readGitHubCalls();
    assert.equal(calls.length, 2, 'exactly two fixture GitHub calls: resolve + download');
    assert.deepEqual(calls.map((call) => call.op), ['resolve', 'download'], 'fixture client call order');
    assert.equal(calls[1].commit, COMMIT, 'fixture download pinned to official commit');
    trace.noSession = { apiList: { status: api.status, contentType: api.headers.get('content-type'), error: api.data.error }, nonexistentAsset: { status: missing.status, contentType: missing.headers.get('content-type'), location: missing.headers.get('location'), error: missing.data.error }, directFrame: { status: frameNoSession.status, contentType: frameNoSession.headers.get('content-type'), csp: frameNoSession.headers.get('content-security-policy'), error: frameNoSession.data.error }, directChunk: { status: served.status, sha256: servedHash, cors: served.headers.get('access-control-allow-origin'), csp: served.headers.get('content-security-policy') }, serverLogged401NoCookie: obs401.length, serverLogged404NoCookie: obs404.length };
    console.log(`    no-session GET /api/st-compat/extensions -> ${api.status} ${api.headers.get('content-type')} error="${api.data.error}"`);
    console.log(`    no-session GET /st-extensions/nonexistent -> ${missing.status} ${missing.headers.get('content-type')} Location=${missing.headers.get('location')} error="${missing.data.error}" (no login HTML)`);
    console.log(`    no-session GET ${FRAME_PATH} -> ${frameNoSession.status} ${frameNoSession.headers.get('content-type')} real compat frame · server observed no Cookie`);
    console.log(`    no-session GET ${CHUNK_PATH} -> ${served.status} · served sha256=${servedHash.slice(0, 16)}… matches pinned official dist/714.index.js · server observed no Cookie`);
  });
  if (failures.length) return;

  await step('8. Hygiene before cleanup: zero page errors, zero console errors, exactly two fixture GitHub calls, and credential/auth/registry/results confined to the isolated temp dir', async () => {
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length };
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    const calls = readGitHubCalls();
    assert.equal(calls.length, 2, 'exactly two fixture GitHub calls: resolve + download');
    assert.deepEqual(calls.map((call) => call.op), ['resolve', 'download'], 'fixture client call order');
    assert.ok(fs.existsSync(path.join(tempDir, 'data', 'st-compat.json')), 'temp ST compat registry exists before cleanup');
    assert.ok(fs.existsSync(observationFile), 'temp server observation log exists');
    // Cleanup assertions are verified in finally after the browser and backend are stopped.
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · official=${OWNER}/${REPO}@${COMMIT.slice(0, 10)} · pageErrors=0 · consoleErrors=0 · temp credential/auth/registry paths confined to ${tempDir}`);
  });
}

let setupError = null;
try {
  await run();
} catch (err) {
  setupError = err;
  failures.push(`harness: ${err?.stack || err}`);
  console.error(`[FAIL] harness setup: ${err?.stack || err}`);
} finally {
  await cleanup();
}

if (failures.length && backendLog.length) {
  console.error('\n--- last fixture backend log lines ---');
  for (const line of backendLog.slice(-22)) console.error(`  ${line}`);
  console.error('--- end backend log ---');
}
if (trace.assets?.length) {
  console.log('\nAuth-enabled official EmojiPicker evidence:');
  console.log(`  login=${JSON.stringify(trace.login)}`);
  console.log(`  serverAuth=${JSON.stringify(trace.serverAuth)}`);
  console.log(`  noSession=${JSON.stringify(trace.noSession)}`);
}
const passed = results.filter((item) => item.ok).length;
console.log(`\nST compat AUTH-ENABLED official EmojiPicker Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s)`);
if (failures.length) {
  for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`);
  process.exitCode = 1;
} else if (passed > 0) {
  console.log(`  official upstream pinned at ${OWNER}/${REPO}@${COMMIT}; downloaded to temp only, no mocks in browser, temp-only random credential/auth file, no production credentials or data used`);
}
