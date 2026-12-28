# ITavern native clients — feasibility report

Research date: 2026-12-28. Scope: feasibility only; no native app was built, installed, signed, or run on Android. The only executable check was an isolated Windows backend smoke test. Existing application sources were not changed.

## Verdict

**Feasible, with a clear split between native core and browser-dependent extensions.** Compose Multiplatform can share models, API client, and most UI. Keep the existing Python backend as the canonical business/data layer, embedding it with Chaquopy on Android and running it as a bundled PyInstaller sidecar on Windows. A Kotlin/Room rewrite duplicates a large, fast-moving backend and is not a short-term path.

Android is **medium confidence until a real APK runs on a device**; Windows is higher confidence because the backend already starts locally. Missing SDKs are setup work, not architectural blockers. SillyTavern JavaScript extensions are a real parity blocker for a pure Compose UI.

## Local evidence and missing tools

| Check | Observed on this host |
|---|---|
| Java | `java`, `javac`, `jpackage`, `keytool` present; OpenJDK 17.0.12 LTS |
| Other runtimes | Node 24.17.0; Python 3.10.6; .NET SDK 9.0.101 (not needed for the recommended path); Cargo absent |
| Python packages | cryptography 51.0.1 and aiohttp 3.14.5 installed; **PyInstaller not installed** |
| Mobile tools | No `gradle`, `adb`, or `sdkmanager`; `ANDROID_HOME`/`ANDROID_SDK_ROOT` empty; no Android SDK or `~/.gradle` |
| Windows packagers | No WiX `candle`/`light`, `iscc`, `makensis`, or common install directories |
| Backend size | Non-test `backend/**/*.py` = 1,240,460 bytes; `server/*.py` ≈ 234 KB; `requirements.txt` declares only cryptography and aiohttp |
| Isolated smoke test | Imported `backend.main`; `create_server("127.0.0.1", 0, …, auth_enabled=False)` bound an ephemeral loopback port and served `GET /api/providers` → HTTP 200 (13 bytes); SQLite database created in a temporary directory, then removed |

The smoke test proves the core can initialize on this Windows/Python 3.10 host. It does not prove PyInstaller packaging, SSE, TLS, plugins, or anything on Android.

A concurrent `native/` scaffold was being created during inspection (not edited or evaluated). Its version catalog was observed pinning Kotlin 2.0.21, Compose 1.7.3, AGP 8.7.3, and Ktor 2.3.12; wrapper/desktop files appeared later. No complete native build was verified. Those pins are older than the versions recommended below; whoever owns that scaffold should reconcile them before calling it build-ready.

## Recommended shared toolchain

All are stable releases according to official sources checked on the research date. This is a conservative JDK 17 stack that stays on AGP 8.x and Chaquopy's supported AGP window.

| Component | Pin | Why |
|---|---|---|
| JDK | 17 (installed) | Compose Desktop requires JDK 17+ to package via jpackage |
| Kotlin / Compose compiler plugin | **2.3.21** | Published; KMP matrix for 2.3.20–2.3.21: Gradle 7.6.3–9.3.0, AGP 8.2.2–9.0.0. Compose compiler plugin must equal Kotlin version |
| Compose Multiplatform | **1.13.0** | Current stable; supports Android API 21+ and Windows x64. Changelog requires Kotlin 2.3 for native/web targets; 2.3.21 is also published |
| Android Gradle Plugin | **8.13.2** | Published; official notes: max API 36.1, minimum/default Gradle 8.13, R8 supports Kotlin 2.3. Avoids AGP 9 built-in-Kotlin/KMP module migration for the first build |
| Gradle wrapper | **8.13** (alternative 8.14.3) | Matches AGP 8.13's default and lies inside Kotlin 2.3.21's range; service lists 8.14.3 as available. Commit the wrapper; a global Gradle is unnecessary |
| Chaquopy | **17.2.0** | Published on Maven Central; supports AGP 7.3–9.5, Python 3.10–3.15, minimum API 24 |
| PyInstaller | **6.22.3** | Current documentation version; build on Windows with the target x64 Python |

Kotlin 2.5.0 and newer AGP 9.x are also stable, but add built-in-Kotlin and KMP-library migration variables without helping this slice. Ktor can share request/response code in `commonMain` (the scaffold's Ktor 2.3.12 was not resolved or tested here); pick the engine per platform. Pin transitive versions only after a smoke build.

## Android: embed the existing backend

### Recommendation: Chaquopy, not a Kotlin rewrite

Chaquopy runs CPython **inside the app process**, not as a separate OS process. Its Gradle plugin must be applied in exactly one module, so put it in the Android application module and keep shared KMP code elsewhere. `Python.start(new AndroidPlatform(context))` runs once per process; start the HTTP server on a Python thread and retain that singleton across Activity recreation.

Official Chaquopy 17.2 documentation supports the entire Python standard library except listed modules; `sqlite3`, `ssl`, `threading`, `http.server`, `urllib`, `hashlib`, and `zipfile` are not excluded. `ssl` uses a bundled certifi CA set, not Android's system store. `multiprocessing` is unsupported; the current core uses threads, not process pools. This is compatibility evidence, **not an Android runtime result**.

Dependencies are the main risk:

- `cryptography` is imported at startup. Chaquopy's Android wheel index lists **cryptography 42.0.8** for CPython 3.13 (`cp313`, arm64-v8a/x86_64, Android 24), satisfying `>=42,<52`. The desktop host currently uses newer 51.0.1, so Android must be tested against 42.0.8; do not assume desktop feature parity from the version number alone.
- `aiohttp` belongs to the optional Stage plugin. The index lists 3.10.10 for `cp313` on arm64/x86_64, satisfying `>=3.9,<4`. Exclude it from the first core slice; native Stage loading is unverified.

**Prefer embedded Python 3.13, not the host's 3.10.** Chaquopy 17.2 defaults to 3.10, but its changelog says 16 KB page devices need Python 3.13+ for best wheel compatibility. Android's current page-size guidance requires 16 KB support for target API 35+ apps on 64-bit Play devices, with enforcement stated for updates from 2027-02-01. Build-machine Python major.minor must equal the app's Python; installing Python 3.13 is an additional setup step. A Python 3.10 debug APK is only an early legacy-device experiment.

**Size/ABIs:** Compose supports only 64-bit targets. Start with an `arm64-v8a` device APK and optionally an `x86_64` emulator flavor. Chaquopy says each ABI adds several MB for the interpreter plus each native requirement; APK splits/App Bundle do not help much, so use product flavors. **No APK was produced or measured**; a tens-of-MB first APK is an expectation, not a measurement.

### Lifecycle, loopback, and storage

- **Lifecycle:** first slice is foreground-only. Process death kills Python threads and in-flight HTTP. Persisted SQLite survives; in-flight generation does not. To continue while backgrounded, a started foreground Service needs a notification and, on Android 14+, a declared type. `dataSync` is time-limited on Android 15+ (6 hours per 24 hours for target 35+); `specialUse` requires manifest documentation and may attract store review. Do not promise unlimited background generation. WorkManager/retry from durable state is the later recovery path.
- **Loopback:** bind `127.0.0.1` with port 0; read the actual port from `server.server_address[1]`. The existing CLI log prints the requested port, not necessarily the bound one, so a thin launcher/handshake is required. Android apps share a network namespace: another app can connect to loopback ports, so “loopback only” is not authentication.
- **Auth gap:** current auth is a browser password/cookie gate; with auth disabled, loopback `Host` is the only check. Native mode needs a per-launch, cryptographically random token checked on every request, delivered to Kotlin in-process on Android or over a private parent/child pipe on Windows, never argv/logs. Prefer a native-mode header adapter while retaining existing cookie/CSRF checks for the web UI. This backend change is required and was not implemented here.
- **Cleartext:** modern Android blocks cleartext by default. Permit plain HTTP only for the loopback endpoint in debug/test, or define explicit network-security policy; do not open arbitrary cleartext. Verify the chosen IP-literal configuration on device. Upstream provider requests remain Python-side HTTPS. `INTERNET` permission is needed even when the server is local.
- **Data/seeds:** bundle code, schema, static assets, and blank/default seeds only; never a developer database, master key, or auth file. Put DB/uploads under app-private files, not the APK extraction area. `LIN_TAVERN_DATA_DIR` and `LIN_TAVERN_MASTER_KEY_FILE` must be set consistently before imports. Exclude DB, uploads, plugins, and `.secrets` from Android Auto Backup, or disable backup for the first slice: ciphertext without its separately stored key is not a restorable backup. App-level export is later work.
- **Plugins:** Stage activation appends an extracted writable directory to `backend.__path__` and calls `importlib.import_module("backend.stage.service")`. Whether Chaquopy's importer allows that runtime load is unverified; keep plugins out of the first slice.

## Windows: Compose Desktop plus Python sidecar

Use Compose's `createDistributable` (jpackage/jlink application image, bundled runtime) and package that image with the Python sidecar using **Inno Setup 7.1.1**, the vendor's current recommended release. This avoids jpackage's installer backends: JDK 17 requires WiX 3.x for `jpackage --type exe/msi`; WiX is absent, and .NET SDK 9 does not supply the old `candle`/`light` executables. Alternatively install WiX locally and use Compose's EXE target, but Inno gives more control over sidecar payload and process checks.

Build a **PyInstaller onedir** sidecar on Windows x64 with Python 3.10.6 in a dedicated build environment. PyInstaller cannot cross-compile and bundles its running interpreter. Official docs recommend onedir over onefile for faster startup and diagnosis; onefile extracts to `%TEMP%` each run. Dynamic `importlib` plugin loads need explicit hidden-import/data collection; omit Stage initially. The app image contains read-only code; writable DB, uploads, logs, and backups belong under `%LOCALAPPDATA%\ITavern`, with the master key separate from the DB directory.

Required launcher behavior:

1. Acquire a per-user single-instance lock before starting Python; a second launch should surface the existing window or exit with a message. This also prevents two sidecars racing plugin maintenance and media workers.
2. Spawn the bundled `itavern-backend.exe` with captured stdout/stderr and an explicit data directory. A small Python entry shim should call `create_server("127.0.0.1", 0, …)`, then emit one ready record containing the actual port and one-time bootstrap secret over a private pipe. Never listen on `0.0.0.0`.
3. Keep the child handle and pipe. On window close request graceful shutdown and wait; on timeout terminate the child/tree and release the lock. Prefer a Windows Job Object with kill-on-close so a Compose/JVM crash cannot leave an orphan server. Capture bounded, redacted logs under LocalAppData.
4. Binding only IPv4 loopback should not require a Windows Firewall inbound rule; do not add a broad allow rule. Verify on a clean machine that no prompt appears and no non-loopback listener exists. Python's outbound model calls still need normal network access; local model inference is not part of this bundle.

Signing status: a debug-key APK is test-signed. A self-signed Windows certificate is trusted only where explicitly installed, and no certificate or production signing credentials were found. First artifacts are development/test packages, not trusted public releases. Installer/APK sizes were not measured.

## Native UI parity boundary

Compose renders native Skia widgets; it is not a DOM and cannot directly host SillyTavern's `allow-scripts` iframes, `postMessage` bridge, injected page JavaScript, or arbitrary DOM/jQuery code. The existing ST layer is already a deliberately limited compatibility subset, not full SillyTavern. Native Stage has the same boundary: its Vue web frontend (~11.5 MB built assets) would need a native port, while some backend code may be reusable.

Options: (1) native core first, explicitly excluding arbitrary JS extensions from native UI; (2) a separate hybrid window embedding Android WebView or Windows WebView2 that loads the existing bundled web UI and keeps the browser compatibility surface; Android WebView is built in, while Windows WebView2 needs an additional third-party/Compose integration and runtime provisioning; (3) reimplement selected official extensions behind a versioned native plugin API. Option 2 is the only realistic route to preserve existing browser extensions without rewriting them, but it is not pure Compose and still inherits current ST limits. “All web features eventually” is feasible for core product behavior through native UI work; it is not a promise that unchanged third-party JS runs inside Compose.

## Proposed layout and phased delivery

```text
native/
  gradle/libs.versions.toml, gradlew, gradlew.bat, gradle/wrapper/
  shared/       KMP commonMain: Compose UI, DTOs, Ktor API client; platform host bridges
  androidApp/   Android entrypoint + Chaquopy bootstrap; no forked backend
  desktopApp/   Compose Desktop entrypoint + PyInstaller spec/launcher
  packaging/windows/  Inno Setup script, test-signing hooks, notices
```

Keep `backend/`, `server/`, and plugin code canonical. Packaging stages a curated read-only copy into build outputs; it should not create a second backend fork.

- **M0 — toolchain smoke:** install Android cmdline-tools/platform/build-tools into a local SDK, accept licenses, add Gradle wrapper, add build Python 3.13, PyInstaller host environment, and Inno Setup. Prove empty Compose projects compile for Android/JVM and a hello Chaquopy APK installs. Missing downloads/device access are the current gate.
- **M1 — first vertical slice:** provider settings (encrypted at rest) + character CRUD + classic streaming chat using one existing backend path. Shared Compose screens/client; Android in-process host and Windows sidecar host behind interfaces. Exclude Stage, ST extensions, media jobs, and background work.
- **M2 — first test packages:** one-arm64 debug APK and an unsigned/self-signed Inno EXE. **Acceptance:** fresh install launches offline without Python/JRE/Node installed; create/edit data persists across normal restart; provider secret is ciphertext in SQLite and decrypts after relaunch; SSE streams and cancel works; closing Windows UI leaves no sidecar; second launch is blocked/focused; only `127.0.0.1` listens; no unauthorised request succeeds. Repeat persistence after Android force-stop and test on a 16 KB device/emulator; test backup exclusion. None of these Android checks has been run yet.
- **M3 — native core parity:** port remaining core screens and media UX, add background-service policy/recovery, migration and app-level backup/restore, all offline first-run assets. Harden key storage (Keystore/DPAPI) if the app-private-file baseline is insufficient.
- **M4 — extensions:** choose native plugin API or hybrid WebView per feature; verify signed plugin activation, CSP/origin isolation, and sidecar shutdown before enabling any dynamic loading.

## Sources checked

- Compose versions/JDK: https://kotlinlang.org/docs/multiplatform/compose-compatibility-and-versioning.html ; https://kotlinlang.org/docs/multiplatform/multiplatform-compatibility-guide.html ; https://kotlinlang.org/docs/multiplatform/compose-native-distribution.html
- Chaquopy: https://chaquo.com/chaquopy/doc/current/versions.html ; https://chaquo.com/chaquopy/doc/current/android.html ; https://chaquo.com/chaquopy/doc/current/changelog.html ; https://chaquo.com/chaquopy/doc/current/faq.html ; wheel index https://chaquo.com/pypi-13.1/cryptography/ and `/aiohttp/`
- Published artifacts checked via Google Maven metadata, Maven Central `maven-metadata.xml`, Gradle `versions/all`, and HTTP 200 for Chaquopy/compose plugin coordinates.
- AGP 8.13 release notes: https://developer.android.com/build/releases/agp-8-13-0-release-notes ; Android 16 KB guidance: https://developer.android.com/guide/practices/page-sizes ; foreground-service types: https://developer.android.com/develop/background-work/services/fgs/service-types
- PyInstaller: https://pyinstaller.org/en/stable/operating-mode.html ; jpackage: https://docs.oracle.com/en/java/javase/17/docs/specs/man/jpackage.html ; Inno Setup downloads: https://jrsoftware.org/isdl.php
- Local inspection: backend/main.py:1304–1413, backend/database/connection.py:25–33, server/auth.py:193–227, backend/security.py:1–10/49–55, backend/plugins.py:720–754; tool/package checks and temporary-directory smoke test described above.
