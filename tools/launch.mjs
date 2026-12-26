#!/usr/bin/env node
// Cross-platform entry point for `npm run serve` / `npm start`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IS_WINDOWS = process.platform === 'win32';
const MIN_PYTHON = '3.10';
const DEFAULT_ARGS = ['--host', '127.0.0.1', '--port', '8765', '--data-dir', 'data', '--site-dir', 'dist'];
const PROBE = 'import sys; print(".".join(map(str, sys.version_info[:3]))); raise SystemExit(0 if sys.version_info >= (3, 10) else 3)';

function probePython(command) {
  const result = spawnSync(command, ['-c', PROBE], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (result.error) {
    return { ok: false, reason: result.error.code === 'ENOENT' ? 'not found' : result.error.message };
  }
  const version = (result.stdout || '').trim().split(/\r?\n/).pop() || '';
  if (result.status === 3) {
    return { ok: false, reason: version ? `Python ${version} is older than ${MIN_PYTHON}` : `Python is older than ${MIN_PYTHON}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/)[0];
    return { ok: false, reason: detail ? detail.slice(0, 200) : `version check exited with status ${result.status}` };
  }
  return { ok: true, version };
}

function main() {
  const explicit = (process.env.ITAVERN_PYTHON || process.env.PYTHON || '').trim();
  const candidates = [];
  const seen = new Set();
  const add = (command, label) => {
    const key = IS_WINDOWS ? command.toLowerCase() : command;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ command, label });
  };

  if (explicit) {
    add(explicit, 'ITAVERN_PYTHON/PYTHON');
  } else {
    if (IS_WINDOWS) {
      add(join(ROOT, '.venv', 'Scripts', 'python.exe'), '.venv\\Scripts\\python.exe');
      add('python', 'python');
      add('python3', 'python3');
    } else {
      add(join(ROOT, '.venv', 'bin', 'python3'), '.venv/bin/python3');
      add(join(ROOT, '.venv', 'bin', 'python'), '.venv/bin/python');
      add('python3', 'python3');
      add('python', 'python');
    }
  }

  const failures = [];
  for (const candidate of candidates) {
    if (candidate.command.startsWith(ROOT) && !existsSync(candidate.command)) {
      failures.push(`${candidate.label}: not found`);
      continue;
    }
    const check = probePython(candidate.command);
    if (check.ok) {
      launch(candidate.command, check.version);
      return;
    }
    failures.push(`${candidate.label}: ${check.reason}`);
  }

  console.error('[itavern] No usable Python interpreter was found.');
  console.error(`[itavern] Requires Python ${MIN_PYTHON} or newer.`);
  for (const failure of failures) console.error(`  - ${failure}`);
  if (explicit) {
    console.error('[itavern] ITAVERN_PYTHON/PYTHON is set; point it at a Python 3.10+ executable without extra arguments.');
  } else {
    console.error('[itavern] Install Python 3.10+, create .venv in the project root, or set ITAVERN_PYTHON to its executable path.');
  }
  process.exitCode = 1;
}

function launch(command, version) {
  const forwarded = process.argv.slice(2);
  console.log(`[itavern] Python ${version} via ${command}`);
  console.log(`[itavern] python -m backend.main ${[...DEFAULT_ARGS, ...forwarded].join(' ')}`);
  const child = spawn(command, ['-m', 'backend.main', ...DEFAULT_ARGS, ...forwarded], { cwd: ROOT, stdio: 'inherit' });
  child.once('error', (error) => {
    console.error(`[itavern] Failed to start ${command}: ${error.message}`);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    process.exitCode = signal ? 1 : (code ?? 1);
  });
}

main();
