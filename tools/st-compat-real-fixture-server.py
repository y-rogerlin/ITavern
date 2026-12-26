#!/usr/bin/env python3
"""Temp-only backend for the ST compatibility real-extension-shaped Edge E2E.

Runs backend.main.create_server against a temporary data directory. GitHub is replaced
in-process by a deterministic client that serves tools/st_compat_fixtures/emoji-dock as a
pinned repository archive. No real network host is contacted; only the local test server
listens. The fixture is authored first-party code, not the official EmojiPicker bundle.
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
DEFAULT_FIXTURE_ROOT = ROOT / "tools" / "st_compat_fixtures" / "emoji-dock"


def _arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ST compatibility real-shaped fixture backend")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--site-dir", required=True)
    parser.add_argument("--package-dir", required=True)
    parser.add_argument("--fixture-root", default=str(DEFAULT_FIXTURE_ROOT))
    parser.add_argument("--owner", default="itavern-demo", help="fixture repository owner (default: itavern-demo)")
    parser.add_argument("--repo", default="emoji-dock", help="fixture repository name (default: emoji-dock)")
    parser.add_argument("--commit", default="7e3a9c1" + "b" * 33, help="40-hex commit the fixture client pins")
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

OWNER, REPO = ARGS.owner, ARGS.repo
COMMIT = ARGS.commit.lower()
if len(COMMIT) != 40 or any(ch not in "0123456789abcdef" for ch in COMMIT):
    raise SystemExit("--commit must be a full 40-hex commit")
FIXTURE_ROOT = Path(ARGS.fixture_root).resolve()

_calls_lock = threading.Lock()


def _record_call(entry: dict) -> None:
    if not ARGS.call_log:
        return
    with _calls_lock:
        with open(ARGS.call_log, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
            handle.flush()


def load_fixture_files(root: Path) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    for path in sorted(root.rglob("*")):
        if path.is_file() and not path.is_symlink():
            files[path.relative_to(root).as_posix()] = path.read_bytes()
    if "manifest.json" not in files:
        raise SystemExit(f"fixture root is incomplete (missing manifest.json): {root}")
    try:
        entry = json.loads(files["manifest.json"].decode("utf-8-sig")).get("js")
    except (UnicodeDecodeError, ValueError, AttributeError):
        entry = None
    if not isinstance(entry, str) or entry not in files:
        raise SystemExit(f"fixture root is incomplete (manifest js entry {entry!r} missing): {root}")
    return files


def build_archive(repo: str, commit: str, files: dict[str, bytes]) -> bytes:
    """Deterministic GitHub-style tar.gz with a single <repo>-<shortsha>/ top directory."""
    top = f"{repo}-{commit[:7]}"
    raw = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tar:
            for rel in sorted(files):
                payload = files[rel]
                info = tarfile.TarInfo(f"{top}/{rel}")
                info.size = len(payload)
                info.mtime = 0
                info.mode = 0o644
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                tar.addfile(info, io.BytesIO(payload))
    return raw.getvalue()


FILES = load_fixture_files(FIXTURE_ROOT)


class RealFixtureGitHubClient:
    """Drop-in replacement for backend.st_compat.GitHubArchiveClient with zero network I/O."""

    def __init__(self, *args, **kwargs):
        pass

    @staticmethod
    def _entry(url: str, ref: str | None):
        owner, repo, requested = st_compat.parse_github_source(url, ref)
        if (owner.lower(), repo.lower()) != (OWNER.lower(), REPO.lower()):
            raise st_compat.STCompatError("GitHub repository or commit was not found", 404, "github_not_found")
        return owner, repo, requested

    def resolve(self, url: str, ref: str | None = None) -> dict:
        owner, repo, requested = self._entry(url, ref)
        if requested not in (None, "main", COMMIT):
            raise st_compat.STCompatError("GitHub ref was not found", 404, "github_not_found")
        meta = {
            "sourceUrl": f"https://github.com/{owner}/{repo}",
            "owner": owner,
            "repo": repo,
            "requestedRef": requested or "HEAD",
            "commit": COMMIT,
        }
        _record_call({"op": "resolve", "url": url, "ref": ref, "meta": meta})
        return meta

    def download(self, meta: dict) -> bytes:
        if meta.get("commit") != COMMIT:
            raise st_compat.STCompatError("GitHub download failed", 502, "github_download_failed")
        archive = build_archive(REPO, COMMIT, FILES)
        _record_call({"op": "download", "owner": OWNER, "repo": REPO, "commit": COMMIT, "bytes": len(archive)})
        return archive


def main() -> int:
    # STCompatManager resolves the module-global GitHubArchiveClient at construction time.
    st_compat.GitHubArchiveClient = RealFixtureGitHubClient
    server = backend_main.create_server(
        host=ARGS.host,
        port=ARGS.port,
        site_dir=ARGS.site_dir,
        data_dir=ARGS.data_dir,
        auth_enabled=False,
        package_dir=ARGS.package_dir,
    )
    manager = backend_main.ST_COMPAT_MANAGER
    print(json.dumps({"fixture": "st-compat-real", "client": type(manager._client).__name__, "port": server.server_address[1]}), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
