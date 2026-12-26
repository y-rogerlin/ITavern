#!/usr/bin/env python3
"""Temp-only backend fixture for the ST compatibility Edge E2E.

Runs the real backend.main.create_server against a temporary data directory, with the
GitHub archive client replaced in-process by deterministic in-memory repositories.
Nothing here contacts GitHub or any real network host; only the local test server listens.
"""
from __future__ import annotations

import argparse
import gzip
import io
import json
import os
import sys
import tarfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ST compatibility E2E fixture backend")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--site-dir", required=True)
    parser.add_argument("--package-dir", required=True)
    parser.add_argument("--call-log", default="")
    return parser.parse_args()


ARGS = _arguments()

# backend.main reads these at import time; pin every writable location inside the temp dir.
os.environ["LIN_TAVERN_DATA_DIR"] = ARGS.data_dir
os.environ["LIN_TAVERN_SITE"] = ARGS.site_dir
os.environ["LIN_TAVERN_AUTH_REQUIRED"] = "0"
os.environ["LIN_TAVERN_AUTH_FILE"] = os.path.join(ARGS.data_dir, "auth.fixture.json")
os.environ["LIN_TAVERN_PLUGINS_DIR"] = os.path.join(ARGS.data_dir, "plugins")
os.environ["LIN_TAVERN_PLUGIN_PACKAGE_DIR"] = ARGS.package_dir
os.environ["LIN_TAVERN_STAGE_MAINTENANCE"] = "0"

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import backend.st_compat as st_compat  # noqa: E402
import backend.main as backend_main  # noqa: E402

READY_OWNER, READY_REPO = "itavern-demo", "ready-extension"
BLOCKED_OWNER, BLOCKED_REPO = "itavern-demo", "blocked-extension"
READY_COMMIT = "1a2b3c4" + "d" * 33
BLOCKED_COMMIT = "9f8e7d6" + "c" * 33

READY_MANIFEST = {
    "display_name": "灯塔便签",
    "version": "1.2.0",
    "author": "ITavern Test",
    "description": "ST 兼容层 Edge 验收用示例扩展：一枚会记住数量的灯塔便签。",
    "js": "index.js",
    "css": "style.css",
    "loading_order": 100,
}

READY_JS = r"""// Lighthouse Notes: a plain SillyTavern extension module. It uses only the
// compat bridge surface (SillyTavern.getContext) and its own sandboxed DOM.
const ctx = SillyTavern.getContext();
const { eventSource, event_types, extensionSettings, saveSettingsDebounced } = ctx;
const KEY = 'compat-demo';
const DEFAULTS = { count: 0, nick: '旅人' };

function settings() {
  const current = SillyTavern.getContext().extensionSettings;
  if (!current[KEY] || typeof current[KEY] !== 'object') current[KEY] = { ...DEFAULTS };
  if (typeof current[KEY].count !== 'number') current[KEY].count = 0;
  if (!current[KEY].nick) current[KEY].nick = DEFAULTS.nick;
  return current[KEY];
}
settings();

const mount = document.querySelector('#st-compat-mount') || document.body;
const panel = document.createElement('section');
panel.id = 'demo-panel';
panel.setAttribute('data-demo-owned', 'itavern-fixture');
panel.innerHTML = [
  '<header class="demo-head">',
  '  <span class="demo-mark" aria-hidden="true">灯</span>',
  '  <div class="demo-heading"><h1 id="demo-title">灯塔便签</h1><p class="demo-sub">SillyTavern 兼容层 · 真实扩展沙箱验收</p></div>',
  '  <span class="demo-pill">v1.2.0</span>',
  '</header>',
  '<div class="demo-grid">',
  '  <div class="demo-tile is-primary"><span class="demo-label">便签计数</span><strong id="demo-count" class="demo-count">0</strong><div class="demo-actions"><button id="demo-inc" type="button">贴一张便签 +1</button><span id="demo-nick" class="demo-nick"></span></div></div>',
  '  <div class="demo-tile"><span class="demo-label">宿主上下文</span><strong id="demo-context" class="demo-value">…</strong><p class="demo-hint">来自 SillyTavern.getContext() 的白名单快照</p></div>',
  '  <div class="demo-tile"><span class="demo-label">事件总线</span><strong id="demo-event" class="demo-value">…</strong><p class="demo-hint">eventSource.on(event_types.APP_READY)</p></div>',
  '  <div class="demo-tile"><span class="demo-label">沙箱隔离探针</span><ul class="demo-probes"><li>localStorage <code id="demo-storage">…</code></li><li>parent.document <code id="demo-parent">…</code></li><li>origin <code id="demo-origin">…</code></li></ul></div>',
  '</div>',
  '<footer class="demo-foot"><span class="demo-dot"></span><span id="demo-footer">设置经兼容桥保存到宿主后端</span></footer>',
].join('');
mount.appendChild(panel);

// The manifest declares style.css. Probe whether the host already applied it;
// if not, the extension loads its own declared stylesheet inside its frame.
const readCssProbe = () => getComputedStyle(panel).getPropertyValue('--demo-css').trim();
const hostLinkedCss = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
  .some((link) => (link.getAttribute('href') || '').includes('style.css'));
panel.dataset.cssHostLinked = hostLinkedCss ? 'yes' : 'no';
panel.dataset.cssHostApplied = readCssProbe() === 'loaded' ? 'yes' : 'no';
if (!hostLinkedCss && readCssProbe() !== 'loaded') {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./style.css', import.meta.url).href;
  link.dataset.demoSelfCss = 'true';
  link.addEventListener('load', () => { panel.dataset.cssSelfLoaded = 'yes'; });
  link.addEventListener('error', () => { panel.dataset.cssSelfLoaded = 'error'; });
  document.head.appendChild(link);
  panel.dataset.cssSelfLoaded = 'pending';
} else {
  panel.dataset.cssSelfLoaded = 'not-needed';
}

function probeStorage() {
  try {
    const storage = window.localStorage;
    storage.setItem('__itavern_demo_probe__', '1');
    storage.removeItem('__itavern_demo_probe__');
    return 'localStorage-accessible';
  } catch (error) {
    return error && error.name === 'SecurityError' ? 'opaque-origin-no-storage' : 'storage-error:' + (error && error.name || 'unknown');
  }
}

function probeParent() {
  try {
    const parentDocument = window.parent && window.parent.document;
    if (!parentDocument) return 'parent-unreadable';
    void parentDocument.documentElement;
    return 'parent-accessible';
  } catch (error) {
    return error && error.name === 'SecurityError' ? 'parent-blocked' : 'parent-error:' + (error && error.name || 'unknown');
  }
}

const storageProbe = probeStorage();
const parentProbe = probeParent();
panel.dataset.storageProbe = storageProbe;
panel.dataset.parentProbe = parentProbe;
if (parentProbe === 'parent-blocked') panel.setAttribute('data-parent-blocked', 'SecurityError');
const originProbe = String(window.origin || location.origin || 'null');
panel.dataset.originProbe = originProbe;

function render() {
  const context = SillyTavern.getContext();
  const current = context.extensionSettings[KEY];
  panel.querySelector('#demo-count').textContent = String(current.count);
  panel.querySelector('#demo-nick').textContent = '记录人：' + current.nick;
  const name1 = context.name1 || '你';
  const chat = Array.isArray(context.chat) ? context.chat : [];
  const characters = Array.isArray(context.characters) ? context.characters : [];
  panel.querySelector('#demo-context').textContent = name1 + ' / ' + chat.length + ' 条 / ' + characters.length + ' 个角色';
  panel.querySelector('#demo-event').textContent = window.__demoEvent || 'waited';
  panel.querySelector('#demo-storage').textContent = storageProbe;
  panel.querySelector('#demo-parent').textContent = parentProbe;
  panel.querySelector('#demo-origin').textContent = originProbe;
}

eventSource.on(event_types.APP_READY, () => {
  window.__demoEvent = 'app_ready';
  render();
});

panel.querySelector('#demo-inc').addEventListener('click', () => {
  const current = SillyTavern.getContext().extensionSettings[KEY];
  current.count = Number(current.count || 0) + 1;
  saveSettingsDebounced();
  render();
});

render();
window.__demoReady = true;
"""

READY_CSS = """#demo-panel {
  --demo-css: loaded;
  display: flex;
  flex-direction: column;
  gap: 18px;
  max-width: 940px;
  margin: 8px auto 14px;
  padding: 24px 26px 20px;
  color: #f6ecd8;
  background-color: #111827;
  background-image: radial-gradient(circle at 88% 8%, rgba(245, 196, 102, .22), transparent 42%), linear-gradient(135deg, #1b2a3c 0%, #111827 58%, #1e1830 100%);
  border: 1px solid rgba(245, 196, 102, .34);
  border-radius: 20px;
  box-shadow: 0 20px 46px rgba(0, 0, 0, .42), inset 0 1px 0 rgba(255, 255, 255, .06);
  font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
}
#demo-panel * { box-sizing: border-box; }
.demo-head { display: flex; align-items: center; gap: 14px; }
.demo-mark { display: grid; place-items: center; width: 46px; height: 46px; flex: none; border-radius: 14px; color: #2a1d08; background: linear-gradient(145deg, #ffe6a3, #e7a94f); font: 700 22px/1 "Microsoft YaHei", serif; box-shadow: 0 6px 18px rgba(231, 169, 79, .28); }
.demo-heading { flex: 1; min-width: 0; }
#demo-title { margin: 0; color: #fff8e9; font: 600 22px/1.25 "Microsoft YaHei", "Segoe UI", sans-serif; letter-spacing: .04em; }
.demo-sub { margin: 4px 0 0; color: #a8b3c4; font-size: 12px; letter-spacing: .02em; }
.demo-pill { flex: none; padding: 4px 10px; border: 1px solid rgba(245, 196, 102, .45); border-radius: 999px; color: #ffe0a1; background: rgba(245, 196, 102, .1); font-size: 11px; font-weight: 600; letter-spacing: .05em; }
.demo-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.demo-tile { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 16px 18px; border: 1px solid rgba(148, 163, 184, .17); border-radius: 14px; background: rgba(8, 13, 24, .48); }
.demo-tile.is-primary { border-color: rgba(245, 196, 102, .36); background: linear-gradient(150deg, rgba(245, 196, 102, .13), rgba(8, 13, 24, .55)); }
.demo-label { color: #9fb0c6; font-size: 11px; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; }
.demo-count { color: #ffe6a3; font: 700 54px/1 "Segoe UI", sans-serif; letter-spacing: -.02em; text-shadow: 0 0 26px rgba(245, 196, 102, .28); }
.demo-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 2px; }
#demo-inc { padding: 11px 18px; border: 0; border-radius: 10px; color: #241807; background: linear-gradient(180deg, #ffdc8f, #eeb452); box-shadow: 0 6px 16px rgba(231, 169, 79, .24); font: 700 13px/1 "Microsoft YaHei", "Segoe UI", sans-serif; cursor: pointer; transition: transform .12s ease, box-shadow .12s ease, filter .12s ease; }
#demo-inc:hover { filter: brightness(1.06); box-shadow: 0 8px 22px rgba(231, 169, 79, .34); transform: translateY(-1px); }
#demo-inc:active { transform: translateY(1px); box-shadow: 0 3px 10px rgba(231, 169, 79, .22); }
#demo-inc:focus-visible { outline: 2px solid #fff3d1; outline-offset: 2px; }
.demo-nick { color: #b7c3d3; font-size: 12px; }
.demo-value { color: #f1f5fb; font-size: 19px; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
.demo-hint { margin: 0; color: #8e9cb0; font-size: 11px; line-height: 1.6; }
.demo-probes { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; color: #b7c3d3; font-size: 12px; line-height: 1.5; }
.demo-probes code { display: inline-block; margin-left: 4px; padding: 1px 7px; border: 1px solid rgba(240, 138, 124, .34); border-radius: 6px; color: #ffc7bd; background: rgba(240, 138, 124, .09); font: 600 11px/1.6 "Cascadia Code", Consolas, monospace; }
.demo-foot { display: flex; align-items: center; gap: 8px; padding-top: 13px; border-top: 1px dashed rgba(148, 163, 184, .22); color: #94a3b8; font-size: 11.5px; letter-spacing: .02em; }
.demo-dot { width: 7px; height: 7px; border-radius: 50%; background: #86c9a3; box-shadow: 0 0 8px rgba(134, 201, 163, .7); }
@media (max-width: 680px) {
  .demo-grid { grid-template-columns: 1fr; }
  #demo-panel { padding: 18px; margin: 4px auto; }
}
"""

BLOCKED_MANIFEST = {
    "display_name": "阻断示例",
    "version": "0.1.0",
    "author": "ITavern Test",
    "description": "导入 SillyTavern 内部 script.js，静态检查应阻断。",
    "js": "index.js",
    "css": "style.css",
}

BLOCKED_JS = """import { x } from '../../../../script.js';

export const blocked = x;
"""

BLOCKED_CSS = """body { color: #ff8a8a; }
"""

REPOSITORIES = {
    (READY_OWNER, READY_REPO): {
        "commit": READY_COMMIT,
        "files": {
            "manifest.json": json.dumps(READY_MANIFEST, ensure_ascii=False, indent=2) + "\n",
            "index.js": READY_JS,
            "style.css": READY_CSS,
        },
    },
    (BLOCKED_OWNER, BLOCKED_REPO): {
        "commit": BLOCKED_COMMIT,
        "files": {
            "manifest.json": json.dumps(BLOCKED_MANIFEST, ensure_ascii=False, indent=2) + "\n",
            "index.js": BLOCKED_JS,
            "style.css": BLOCKED_CSS,
        },
    },
}

_calls_lock = threading.Lock()


def _record_call(entry: dict) -> None:
    if not ARGS.call_log:
        return
    with _calls_lock:
        with open(ARGS.call_log, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
            handle.flush()


def build_archive(repo: str, commit: str, files: dict[str, str]) -> bytes:
    """Deterministic GitHub-style tar.gz with a single <repo>-<shortsha>/ top directory."""
    root = f"{repo}-{commit[:7]}"
    raw = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tar:
            for rel in sorted(files):
                payload = files[rel].encode("utf-8")
                info = tarfile.TarInfo(f"{root}/{rel}")
                info.size = len(payload)
                info.mtime = 0
                info.mode = 0o644
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                tar.addfile(info, io.BytesIO(payload))
    return raw.getvalue()


class FixtureGitHubClient:
    """Drop-in replacement for backend.st_compat.GitHubArchiveClient with zero network I/O."""

    def __init__(self, *args, **kwargs):
        pass

    @staticmethod
    def _repo(url: str, ref: str | None):
        owner, repo, requested = st_compat.parse_github_source(url, ref)
        fixture = REPOSITORIES.get((owner.lower(), repo.lower()))
        if fixture is None:
            raise st_compat.STCompatError("GitHub repository or commit was not found", 404, "github_not_found")
        return owner, repo, requested, fixture

    def resolve(self, url: str, ref: str | None = None) -> dict:
        owner, repo, requested, fixture = self._repo(url, ref)
        meta = {
            "sourceUrl": f"https://github.com/{owner}/{repo}",
            "owner": owner,
            "repo": repo,
            "requestedRef": requested or "HEAD",
            "commit": fixture["commit"],
        }
        _record_call({"op": "resolve", "url": url, "ref": ref, "meta": meta})
        return meta

    def download(self, meta: dict) -> bytes:
        owner, repo = meta.get("owner"), meta.get("repo")
        fixture = REPOSITORIES.get((str(owner).lower(), str(repo).lower()))
        if fixture is None or meta.get("commit") != fixture["commit"]:
            raise st_compat.STCompatError("GitHub download failed", 502, "github_download_failed")
        archive = build_archive(repo, fixture["commit"], fixture["files"])
        _record_call({"op": "download", "owner": owner, "repo": repo, "commit": fixture["commit"], "bytes": len(archive)})
        return archive


def main() -> int:
    # STCompatManager resolves the module-global GitHubArchiveClient at construction time.
    st_compat.GitHubArchiveClient = FixtureGitHubClient
    server = backend_main.create_server(
        host=ARGS.host,
        port=ARGS.port,
        site_dir=ARGS.site_dir,
        data_dir=ARGS.data_dir,
        auth_enabled=False,
        package_dir=ARGS.package_dir,
    )
    manager = backend_main.ST_COMPAT_MANAGER
    print(json.dumps({"fixture": "st-compat", "client": type(manager._client).__name__, "port": server.server_address[1]}), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
