# Launching and Deploying ITavern

ITavern runs as a local web application on **Windows or Linux**. Android is supported as a **mobile-browser client** of a server running on one of those hosts; it is not a standalone Android app. macOS is not a deployment target for this guide.

The core server is Python. Node.js is used to build frontend artifacts and to run the npm wrappers, not to serve requests.

## Requirements

| Component | Requirement | When needed |
| --- | --- | --- |
| Python | 3.10 or newer | Always |
| `cryptography>=42,<52` | AES-256-GCM encryption at rest for credentials | Always; imported during core startup |
| `aiohttp>=3.9,<4` | Async upstream model requests, streaming and cancellation | Stage plugin execution; included in `requirements.txt` for a standard install |
| Node.js | `^20.19.0 || >=22.12.0` (declared in `package.json`; Node 24 is the tested choice) | Building the UI/plugin assets and running `npm` launch scripts |
| npm | A version bundled with supported Node.js | Installing frontend build dependencies |

Install Python dependencies into the interpreter that will run the server:

```text
python -m pip install -r requirements.txt
```

`dist/` is a build artifact and is not checked in. The official signed `plugin-packages/stage-2.0.1.itavern-plugin.zip` is included for offline installation, while the separate Stage frontend build output is an intermediate artifact. A clean source checkout therefore needs Node.js once to build:

```text
npm ci
npm run build                 # main UI -> dist/
npm run build:plugin-stage    # optional plugin UI -> plugins/stage/frontend-dist/
```

Building the signed Stage package additionally requires the release signing key and `python tools/package_stage_plugin.py`; see [PLUGIN-SIGNING.md](PLUGIN-SIGNING.md). Prefer distributing a release bundle containing `dist/` and any approved signed `plugin-packages/*.zip`, so the server host does not need Node.js at runtime.

## Starting the server

The npm entry points use `tools/launch.mjs`, which launches the backend directly and works in cmd, PowerShell, and POSIX shells:

```text
npm run serve
npm start
npm run start:linux
```

All three start `python -m backend.main` with these defaults:

```text
--host 127.0.0.1 --port 8765 --data-dir data --site-dir dist
```

Additional arguments after `--` are appended and override earlier values:

```text
npm run serve -- --host 127.0.0.1 --port 8766 --data-dir D:\itavern-data --site-dir dist
npm run start:linux -- --port 8766 --data-dir /srv/itavern-data
```

The launcher runs from the project root. Relative paths such as `data` and `dist` resolve there.

Python selection without activating a shell:

1. If `ITAVERN_PYTHON` (or `PYTHON`) is set, its value is used as the Python executable path. It must name a Python 3.10+ executable, without extra arguments; an invalid override does not silently fall back.
2. Otherwise the launcher prefers the project virtualenv: `.venv\Scripts\python.exe` on Windows, `.venv/bin/python3` then `.venv/bin/python` on Linux.
3. Otherwise it searches `PATH`: `python`, then `python3` on Windows; `python3`, then `python` on Linux.

If no candidate is found, is too old, or cannot be probed, the launcher lists each checked candidate and tells you to install Python 3.10+, create a project `.venv`, or set `ITAVERN_PYTHON`. Missing Python packages are not hidden: after a successful launch, Python reports an import error and exits.

### Windows

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm ci
npm run build
npm run serve
# optional: npm run build:plugin-stage
```

Open `http://127.0.0.1:8765/`. Activation is optional because the launcher checks `.venv` first. To force an interpreter for the current PowerShell session:

```powershell
$env:ITAVERN_PYTHON = 'C:\Python310\python.exe'
npm run serve -- --port 8766
```

Stop the foreground server with Ctrl+C. The default binding is loopback-only.

### Linux foreground start

```bash
python3 -m venv .venv
.venv/bin/python3 -m pip install -r requirements.txt
npm ci
npm run build
npm run start:linux
# optional: npm run build:plugin-stage
```

Use `ITAVERN_PYTHON=/opt/python/bin/python3.10 npm run serve` to override selection. The default address is again `http://127.0.0.1:8765/`. For a persistent server use systemd.

## Linux systemd deployment

The template [deploy/itavern.service](../deploy/itavern.service) assumes:

- release and virtualenv: `/opt/itavern` and `/opt/itavern/.venv`;
- service account: `itavern` (replace both `User=` and `Group=` with `ubuntu` if you prefer that account);
- site: `/opt/itavern/dist`, data: `/opt/itavern/data`;
- bind address: `127.0.0.1:8765`;
- optional environment file: `/etc/itavern/itavern.env`.

### Install

1. Install Python 3.10+ and its venv module (on Ubuntu/Debian, package `python3-venv`). Node.js is unnecessary here when installing a release that already contains `dist/`.
2. Create the account and place the release tree in `/opt/itavern`. Include `backend/`, `server/`, `dist/`, `deploy/login.html`, and, when used, `plugins/` and the signed catalog in `plugin-packages/`. Do not copy another machine's `.venv`, `node_modules`, `data`, `.secrets`, `auth.json`, or local logs.

   ```bash
   sudo useradd --system --home-dir /opt/itavern --shell /usr/sbin/nologin itavern
   sudo install -d -m 0755 -o itavern -g itavern /opt/itavern
   # unpack/copy the release into /opt/itavern, then:
   sudo chown -R itavern:itavern /opt/itavern
   ```

   The service account must be able to write the data directory and the directory where the master key is created. With the default relative paths, the key lives at `/opt/itavern/.secrets/master.key`, so owning `/opt/itavern` is the simplest layout. For the `ubuntu` alternative, run the remaining account-specific commands as `ubuntu` and change the unit accordingly.

3. Create the virtualenv and install runtime dependencies as that account:

   ```bash
   sudo -u itavern python3 -m venv /opt/itavern/.venv
   sudo -u itavern /opt/itavern/.venv/bin/python3 -m pip install -r /opt/itavern/requirements.txt
   ```

4. Create the login credential at the same default location as the backend. Run from the release tree so relative defaults are clear:

   ```bash
   cd /opt/itavern
   sudo -u itavern /opt/itavern/.venv/bin/python3 deploy/set_password.py --username admin
   sudo chmod 600 /opt/itavern/auth.json
   ```

   This writes `/opt/itavern/auth.json`. `--file PATH` selects another location; `LIN_TAVERN_AUTH_FILE` is also honored by both the helper and the backend. A custom path used by the service must be visible to the service account.

5. Install and start the unit:

   ```bash
   sudo install -m 0644 /opt/itavern/deploy/itavern.service /etc/systemd/system/itavern.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now itavern.service
   sudo systemctl status itavern.service --no-pager
   curl http://127.0.0.1:8765/api/health
   sudo journalctl -u itavern.service -n 100 --no-pager
   ```

The service runs in `/opt/itavern`. If the signed Stage ZIP is in a different catalog directory, set `LIN_TAVERN_PLUGIN_PACKAGE_DIR` to its absolute path; otherwise the built-in catalog lookup uses `$WorkingDirectory/plugin-packages`.

### Enable the login gate and native TLS (optional)

The unit reads optional `KEY=VALUE` entries from `/etc/itavern/itavern.env`. Create it root-owned, for example mode `0600`; systemd reads it when starting the service. Typical login-gate settings:

```ini
LIN_TAVERN_AUTH_REQUIRED=1
LIN_TAVERN_AUTH_FILE=/opt/itavern/auth.json
LIN_TAVERN_LOGIN_PAGE=/opt/itavern/deploy/login.html
```

The backend defaults already match those paths. Enable the gate before exposing the service beyond loopback. When authentication is disabled, non-loopback `Host` requests are rejected. Restart after changing the file:

```bash
sudo systemctl restart itavern.service
```

Without a reverse proxy, native TLS can be enabled by adding **both** paths to the environment file:

```ini
LIN_TAVERN_TLS_CERT=/etc/itavern/tls/fullchain.pem
LIN_TAVERN_TLS_KEY=/etc/itavern/tls/privkey.pem
```

State-changing browser requests are protected by a host-independent CSRF design: canonical Origin/Host checks where available, plus an HttpOnly login session and a random double-submit token (`lin_csrf` cookie bound to a login-form field or `X-CSRF-Token` API header). The bundled UI attaches the header automatically. Reverse proxies/NATs may rewrite `Host`; no per-deployment origin list is needed in software or environment configuration. Do not strip the CSRF cookie/header. Non-browser clients must first GET `/login` and submit the rendered field, then send the rotated cookie value as `X-CSRF-Token` for unsafe API methods. Cross-site metadata is always rejected.

The certificate and key must be readable by the service account; systemd's own ability to read the environment file does not grant the Python process access to the key. For direct LAN TLS, also change `--host 127.0.0.1` in the unit's `ExecStart` to the LAN address or `0.0.0.0`. This serves HTTPS on port 8765 unless another port is chosen. Keep the login gate enabled. Do not set `LIN_TAVERN_TLS_*` when a reverse proxy terminates TLS for a loopback backend.

### Custom paths, account, or port

Edit a copy of the unit at `/etc/systemd/system/itavern.service` rather than the template in the release. Change consistently:

- `User=` and `Group=`, and ownership of the release, data, `.venv`, and key directory;
- `WorkingDirectory=` and the absolute Python path in `ExecStart=`, plus `--site-dir` and `--data-dir` (relative values resolve from `WorkingDirectory`);
- `--host`/`--port` only for direct LAN access. The preferred public/LAN listener is a reverse proxy on loopback.

Then run `sudo systemctl daemon-reload && sudo systemctl restart itavern.service`. Existing accounts in `User=`/`Group=` can be checked with `getent passwd itavern` and `getent group itavern`.

### Update and roll back

1. Plan for downtime and take a full backup first (see below). Database migrations can run at startup, so a code-only rollback is not sufficient after a schema change.
2. Stop the service: `sudo systemctl stop itavern.service`.
3. Keep the old release tree plus a separate copy of the full data directory and master key. Replace code, `dist/`, docs, `deploy/`, and signed plugin artifacts without overwriting `data/`, `.secrets/`, `auth.json`, or `.venv/`.
4. Refresh dependencies if `requirements.txt` changed: `sudo -u itavern /opt/itavern/.venv/bin/python3 -m pip install -r /opt/itavern/requirements.txt`. If the unit changed, reinstall it and run `systemctl daemon-reload`.
5. Start the service, check `/api/health`, then check `journalctl` and the UI/login flow.
6. To roll back, stop the service, restore the previous code and the matching data snapshot, and make sure the matching master key is in place before starting. Restoring an older database discards writes made after that snapshot. Never use the UI reset action as a rollback procedure.

## Android and other mobile browsers

Run ITavern on the Windows/Linux host and open its HTTPS URL on the phone. The host must be reachable on the LAN or through a VPN; the default `127.0.0.1` listener is not reachable from another device.

### HTTPS is required for microphone recording

Android browsers only expose `getUserMedia` (used by the chat audio recorder) in a **secure context**. HTTPS is also required for the Clipboard API; ordinary chat/file upload still works over an authenticated origin. `http://<LAN-IP>:8765` is not a secure context. Use either direct native TLS or a reverse proxy that terminates HTTPS.

The server must also permit microphone access for its own origin through browser permission and `Permissions-Policy`. A policy containing `microphone=()` blocks recording even after HTTPS is configured. Audio-file upload remains available when recording is unavailable.

Certificates must include a subject alternative name (SAN) for the exact hostname or IP address used by the phone. Android rejects untrusted/self-signed certificates by default. Use a certificate from a CA the device trusts; for a private LAN CA, install its root certificate through Android settings. Do not disable certificate verification. Prefer a private LAN/VPN and enable `LIN_TAVERN_AUTH_REQUIRED=1`.

### Option A: native TLS

Set `LIN_TAVERN_TLS_CERT` and `LIN_TAVERN_TLS_KEY` (both are required together) and bind a non-loopback address. From a Linux shell:

```bash
LIN_TAVERN_AUTH_REQUIRED=1 \
LIN_TAVERN_TLS_CERT=/etc/itavern/tls/fullchain.pem \
LIN_TAVERN_TLS_KEY=/etc/itavern/tls/privkey.pem \
.venv/bin/python3 -m backend.main --host 0.0.0.0 --port 8765 --site-dir dist --data-dir data
```

For systemd, put the two TLS variables in `/etc/itavern/itavern.env` and edit the unit's host to `0.0.0.0`. On Windows, set the variables for the PowerShell session and pass `--auth-required` through the launcher:

```powershell
$env:LIN_TAVERN_TLS_CERT = 'C:\itavern\tls\fullchain.pem'
$env:LIN_TAVERN_TLS_KEY = 'C:\itavern\tls\privkey.pem'
npm run serve -- --host 0.0.0.0 --auth-required
```

Open `https://<name-on-certificate>:8765/`. Native TLS uses TLS 1.2 or newer. If port 8765 is not the port in the URL, use `--port` consistently and allow it through the host firewall; do not expose the plain HTTP port.

### Option B: HTTPS reverse proxy (recommended)

Keep ITavern on `127.0.0.1:8765`, enable authentication, and let a reverse proxy own the LAN-facing HTTPS listener. The proxy must preserve the host seen by the browser, set `X-Forwarded-Proto https` so login cookies receive the `Secure` attribute, and avoid buffering streaming responses. Example nginx server:

```nginx
server {
    listen 443 ssl;
    server_name tavern.example.lan;

    ssl_certificate     /etc/itavern/tls/fullchain.pem;
    ssl_certificate_key /etc/itavern/tls/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8765;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

Adjust paths/names for your proxy and certificate authority. Only the proxy should be reachable from the phone; do not also expose the loopback backend directly. Open `https://tavern.example.lan/`, sign in, and verify SSE replies and microphone permission on the device. Existing browser sessions are in memory and are invalidated by a backend restart, so users sign in again.

Modern Android Chrome/Chromium with ES2022 module support is recommended. Automated browser checks in this repository are desktop Edge tests, not a physical Android test matrix; verify touch layout, login, streaming and microphone permission on the intended devices.

## Backup, restore, and the master key

**The Settings “data backup/export JSON” action is configuration export, not a full backup.** It covers providers, presets, and model configurations only. It does not contain characters, worldbooks, chats or messages, media, uploads, installed plugins, Stage data, or settings. Resetting the application and re-importing this JSON cannot restore a lost installation.

- Default export is redacted. Requesting secrets explicitly (the UI opt-in / `includeSecrets=1`) produces **plaintext credentials** in the downloaded file; store it offline and delete it after use. Importing a redacted export into a different installation requires entering API keys again.
- For a full backup, stop the service so SQLite and its WAL are quiescent, then copy the **entire configured data directory** (for example `/opt/itavern/data`, containing the database, `uploads/`, `plugins/`, and other state). Alternatively use SQLite's online backup API for the database together with a consistent copy of the non-database files. Copying only the live `.db` file while writes are in progress is not a reliable backup.
- Separately back up the **master encryption key** at its actual configured location. By default this is `<parent-of-data-dir>/.secrets/master.key`, normally `/opt/itavern/.secrets/master.key` on Linux or `<repo>\.secrets\master.key` on Windows. `LIN_TAVERN_MASTER_KEY_FILE` or `LIN_TAVERN_MASTER_KEY` may override it. Keep the key in restricted, separate, encrypted/offline storage, not in the same unencrypted archive or public folder as the database. Never commit it.
- Without the matching key, encrypted provider keys and preset secrets in the database are unrecoverable. Backing up only the database, or only the key, is incomplete. Back up `auth.json` separately if you want to retain the login credential; it does not decrypt application data.
- To restore, stop the service, place the data snapshot and matching key at the paths the service expects, restore ownership/permissions to the service account (do not loosen them to world-readable), then start the service and verify `/api/health`, login, and data access. Test a restore before relying on backups.

`tools/secrets_cli.py backup-key` copies the key and its `rotate`/`reencrypt` commands can write a pre-operation database snapshot, but these are key-lifecycle helpers, not a general scheduled backup or restore solution. No full one-command backup/restore script ships in this release.
