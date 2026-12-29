# Production host posture — frozen 2026-12-29 22:28 CST

Read-only inspection of the live Linux host. No credentials, tokens, certificate private keys, or card text are reproduced here.

## Verified controls that work

- systemd service `lin-tavern-v07.service`: active/running, `User=ubuntu`, `Group=ubuntu`, `Restart=on-failure`.
- Only application listener is `0.0.0.0:8000` (HTTP), PID verified as service process. Native TLS/443 is not deployed on this instance; 80/443 were not occupied at freeze.
- `/opt/lin-tavern-v07/data` is `700`, SQLite DB `600`, `.secrets` `700`, master key `600`.
- Backup directory root and platform files were excluded from output; baseline backup has `600` archives and checksum file under a `700` per-backup directory.
- Recent 30-minute journal at warning-or-higher was empty.
- HTTP login response includes nosniff, no-referrer, SAMEORIGIN, restrictive Permissions-Policy (microphone self), form CSP, CSRF cookie SameSite=Lax. These headers are useful but do not replace transport encryption.

## Risks requiring phase-3 action

| Priority | Finding | Evidence | Required direction |
|---|---|---|---|
| P1 | Public cleartext HTTP login and session | production URL is HTTP :8000; `lin_csrf` cookie has no Secure attribute because site is HTTP. Admin password, session cookie, messages and decrypted provider keys can cross the network in clear. | Put TLS in front on a reachable endpoint or constrain network reachability to a trusted tunnel/VPN. If cleartext is temporarily unavoidable, label it explicitly and minimize session lifetime; do not call it secure public production. |
| P1 | Local privilege escalation from mutable application code | `/opt/lin-tavern-v07/backend` and `dist` are `drwxrwxrwx`; service runs as `ubuntu` and can write/read its data and key file. Any local account able to write these directories can inject code that executes with the service identity and read data/key. | Root-owned read-only code (`root:root 755`, files644, no group/other write), deploy as root/controlled deployment user; service may write only data/plugin-runtime paths. |
| P1 | systemd sandbox largely unused | NoNewPrivileges=no, PrivateTmp=no, ProtectSystem=no, ProtectHome=no, ProtectKernelTunables=no, RestrictSUIDSGID=no, RestrictRealtime=no, MemoryMax=infinity, TasksMax≈4323. | Add `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`, `ProtectHome=true`, restricted address families, capability bounding, `ReadWritePaths` only for data/plugin install locations, `TasksMax`/Memory high-water limits. Validate plugin installation still works before production cutover. |
| P1 | Network exposure not minimized | Host firewall reports inactive. sshd effective configuration permits root login and password authentication, MaxAuthTries 6 on configured ports 22 and 23 (cloud/NAT reachability was not independently enumerated). | Disable SSH password login and root login after a verified key-based admin session and console recovery path exist; restrict admin ports and app port by cloud firewall/security group or VPN. Do not lock out the only operator; test from second session before closing current one. |
| P2 | Growing backup exposure | 82 backup directories/1.6GiB under `/opt/lin-tavern-v07-backups`; 24 files have world-readable mode bits, though parent is `750` and ordinary other users cannot traverse. Many historical backups include pre-encryption plaintext or old app state; service user owns the backup parent. | Separate offline/encrypted archives with retention, restrict backups from service user write access after creation, remove old plaintext backups only after explicit retention decision and verification. |
| P2 | No WAF / app-layer connection quotas | Direct Python server on public interface; security report documents unbounded accept requests and missing socket timeouts. | Set bounded concurrency/timeouts in server code; reverse proxy with body, header, request-rate and connection limits once TLS endpoint exists. |

## Freeze backup

`/opt/lin-tavern-v07-backups/20261229-222851-stage1-freeze/`

- `runtime-data-code.tar.gz` + `host-config.tar.gz`, total about 52 MiB.
- Both SHA-256 checks OK; directory `700`, archives `600`.
- Contains encrypted runtime data and host config/cert material, so treat as sensitive; this is not evidence that pre-encryption historical backups are safe.
- Before backup: service active and health version 1.16.0. After clean stop/restart: active; `/api/health` returns 1.16.0/auth required; SQLite read-only `PRAGMA quick_check=ok`, `foreign_key_check` violations 0.
- Two initial backup attempts failed on missing `package-lock.json` and shell glob permission. Error recovery restarted service; no runtime/data replacement occurred. Third run with explicit actual file list and root-side chmod/checksum succeeded.

## P3-A remediation applied 2026-12-29 22:45 CST

Rollback evidence: `/opt/lin-tavern-v07-backups/20261229-224519-p3a-host-hardening-pre/pre-permissions.txt` and copied previous drop-in; full pre-change baseline remains at `...222851-stage1-freeze`.

Applied with automatic systemd rollback guard:

- `/opt/lin-tavern-v07` root-owned `0755`; `backend`, `dist`, `plugins`, docs/deploy/tools and top-level configs root-owned read-only (`u=rwX,go=rX`; files removed group/other write). Previously backend, dist, docs, deploy, server, plugins sources were `777`/`666`.
- `.secrets` `root:ubuntu 0750`; master.key `root:ubuntu 0440`, readable by service group but not writable by service account. Existing data directory/DB remained ubuntu-owned `700/600`; `/opt/lin-tavern/auth.json` remains service-writable for password change.
- Backup root tree now `root:root` with no group/other permissions; service cannot rewrite archived backups. All existing archive content retained.
- New `/etc/systemd/system/lin-tavern-v07.service.d/91-hardening.conf`: NoNewPrivileges, PrivateTmp, PrivateDevices, ProtectSystem=strict, ProtectHome, ProtectKernelTunables/Modules/Logs, ProtectControlGroups/Clock/Hostname, RestrictNamespaces/Realtime/SUIDSGID, LockPersonality, restricted address families, empty capability bounding/ambient sets, native syscall arch, MemoryHigh384M/MemoryMax768M, TasksMax128, LimitNOFILE4096, UMask0077, PYTHONDONTWRITEBYTECODE=1; `ReadWritePaths=/opt/lin-tavern-v07/data /opt/lin-tavern/auth.json` only.
- `systemctl show` confirms active and above sandbox settings. `systemd-analyze security` exposure rating improved to **3.1 OK** (no absolute guarantee implied).
- Service restarted successfully, NRestarts=0, recent warning journal empty. `/`→302 login, `/login`→200, unauth `/api/plugins`→401, bad native token→401, health `1.16.0 / auth required`. Service uid cannot write backend/main.py or master.key but can read both and write data/plugins and auth.json. Thus DB/key decryption and password change remain functional; plugin install destination under data/plugins remains writable. A destructive plugin UI operation was not performed on production in this change.

Not yet closed in P3-A: public transport is still HTTP :8000; host firewall/SSH/cloud security-group changes require an operator-safe access plan and were not modified. Backup retention/cleanup not performed. A deploy process must now use root/controlled user rather than writing as ubuntu; rollback to old deployment script requires coordinated ownership decision, do not chown production back to777.

## P3-C work-in-progress source fixes (not yet deployed during host hardening)

- Chat frontend now single-flights send/regenerate/continue across awaited preflight via turnStarting; canSend uses isBusy. Preview EOF without a done event throws incomplete_stream instead of calling onDone; backend streaming also rejects upstream EOF lacking [DONE] or finish_reason and records error rather than emitting success done.
- Automatic illustration/TTS requests explicitly carry origin sessionId; microphone capture uses request tokens and per-capture cancel closure so unmount, session switch, late getUserMedia permission, start/stop races discard stale bytes and stop tracks. Partial interrupted assistant output is persisted with stopped flag/status as incomplete (not as successful complete).
- Existing typecheck/build passed; backend.test_backend25/25 passed. Added deterministic fault injection to tools/chat-workspace-e2e.mjs: same-event-loop double send yields one user/one assistant/one upstream call; slow reply with view switched to another session still attaches automatic media only to origin session and no job to new session; upstream stream with delta then EOF lacking [DONE]/finish_reason is rejected and canonical partial row has stopped=true with UI "已停止"; controlled late getUserMedia permission after session switch stops track with zero recorder starts/uploads, while manual stop produces exactly one STT job. Real Edge final suite18/18 passes, zero page/console errors, using only temporary backend/SQLite/mock providers. Remaining P3-C scope: provider secrets still flow through Pinia/same-origin iframe; server-side generation idempotency and full baseline still to harden. Source fixes not yet deployed pending P3-B default-build isolation.
