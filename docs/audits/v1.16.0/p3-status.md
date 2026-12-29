# Phase-three convergence status (v1.17.1 live baseline)

Updated after production v1.17.1. This file distinguishes deployed changes from source-only work. It does not mark the overall phase-three objective complete.

## Deployed and verified

| Item | Status | Evidence |
|---|---|---|
| Code/config root-owned read-only; service writes only data + auth.json | deployed | `backend`/`dist` root755, files644; service uid write/read probes in host-posture.md |
| Master key non-writable by service | deployed | `.secrets` root:ubuntu750, key root:ubuntu440 |
| Backups root-only archive | deployed | backup tree root:root700/600; old content retained |
| systemd sandbox/resource limits | deployed | 91-hardening.conf; systemd exposure 3.1 OK; service active with zero restarts |
| Public unauthenticated web API refused on non-loopback host | deployed v1.17.1 | `_assert_safe_web_bind`; guard tests6/6 including CLI process; production AUTH_REQUIRED=1 |
| Experimental Card Stage generation/RPC not in release | deployed v1.17.0/1 | backend main generation refs0, built frontend facade/RPC/binding marker0; experimental tests moved out of default discovery |
| Chat send/regenerate/continue single-flight | deployed v1.17.0+ | source turnStarting/isBusy; browser double-click one user/assistant/upstream; server authoritative idempotency still pending |
| Automatic media origin isolation | deployed | browser slow reply with switched view: job only on origin s2, target s1 zero new; job ready |
| Truncated SSE handling | deployed | backend rejects missing DONE/finish_reason; frontend incomplete_stream; canonical partial stopped=true + DOM 已停止; real Edge 18/18 |
| Late microphone permission/cancel/stop | deployed | deterministic fake stream: late permission after switch tracks stopped1, starts0, jobs0; manual stop exactly1 STT job |
| Stable backend baseline | green | v1.17.1 canonical suite506/506 in223.888s; v1.17.0 final500/500; typecheck/build; real Edge chat18/18, classic21/21 |
| Version consistency | deployed | `/api/health` and bootstrap use1.17.1; hardcoded stale literals corrected and version-bound tests updated |

## Not closed – must not be reported as done

1. **Transport/network boundary P1**: public endpoint is still cleartext HTTP:8000. A login gate does not encrypt passwords, session cookies or decrypted model keys. Host firewall inactive, SSH root/password login configured, cloud security rules not audited. Need a reachable TLS endpoint or trusted VPN/tunnel and a second-session safe network cutover. Do not make SSH/firewall changes without operator recovery access.
2. **Card Engine implementation**: RFC-001 is Proposed. No canonical CardDocument implementation/versioned migration ledger/shadow Renderer/WorldInfo service contracts have yet replaced legacy paths. Current state is hardened server baseline, not completed core rewrite.
3. **Secrets exposure P1**: provider keys still populate Pinia/global debug hook and same-origin iframe host paths; long-term boundary should avoid browser having decrypted reusable key except explicit edit/test. Generation endpoint/service idempotency/durable quota integration remain experimental, frozen outside release.
4. **Mobile Web P2 (confirmed by real phone screenshot on v1.17.1)**: late touch-target rules override earlier compact breakpoints. `.v-thread-actions` wraps full-width controls at min-height48, reply options become two-column grid and are enlarged to48px, causing header button wall and options taking half viewport. Topbar keeps horizontally clipped desktop workspaces without compact phone navigation. Previous tests asserted min target/no page overflow but missed vertical density, overlap and visible message area. No CSS fix has been applied yet.
   - Required: phone header one row (menu/title/more), secondary controls in bottom action menu, reply chips single horizontally-scrolling row bounded height, message actions overflow menu, phone workspace navigation drawer/bottom bar, toasts avoid composer.
   - New geometry tests must assert header line count, reply region max height, visible message area, no overlaps; touch target ≥44 is necessary not sufficient.
5. **Other P2**: multipart/PNG decompression amplification, primary app CSP, per-IP lockout behind proxy/proxy trust, server-side idempotency, provider-key minimization, cross-platform golden runner, real Linux/Android host drills, historical backup retention/encryption.

## Rollback records

- Stage-one freeze: `/opt/lin-tavern-v07-backups/20261229-222851-stage1-freeze/`.
- Host permissions/drop-in pre-change evidence: `/opt/lin-tavern-v07-backups/20261229-224519-p3a-host-hardening-pre/`.
- v1.17 code pre-backup: `/opt/lin-tavern-v07-backups/20261229-231712-v117-pre/`.
- v1.17.1 code pre-backup: `/opt/lin-tavern-v07-backups/20261229-232946-v1171-code-pre/`.
- Do not roll back code directories to ubuntu-owned777. Data is backed separately; never restore an older data snapshot over live data without explicit operator approval.
