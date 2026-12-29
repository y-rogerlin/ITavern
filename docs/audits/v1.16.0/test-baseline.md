# v1.16.0 测试基线（ITavern @ 7cc8453）

## 口径与快照

- 被测提交：`7cc8453ff2cbfbf21942249a8c8284607685beb76ab3b09902d357bd977f4d19`（2026-12-29 19:48:01 +08:00，`feat: support bounded 64KiB card prompts and verify generateRaw RPC`）。起测工作区无已跟踪修改；已有未跟踪项为 `docs/audits/v1.16.0/`、`native/`、`tools/native-{build,setup,smoke}.ps1`。
- 环境：Windows、Node v24.17.0、npm 11.13.0、Python 3.10.6；时间为 UTC+8，2026-12-29 22:29–22:36。Python 命令设置 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`；起测 shell 未发现 `LIN_TAVERN_*`、`OPENAI*`、`ANTHROPIC*`、`DEEPSEEK*` 等凭据环境变量。
- 写入边界：只新增本报告及 `docs/audits/v1.16.0/logs/` 下日志；`npm run build` 按任务重建了 git 忽略的 `dist/`。无源码修改、无提交、无部署。测试使用临时目录、临时 SQLite、回环 mock 上游，未调用真实外部模型或生产凭据；测试结束 `git status` 与起测一致（仅上述未跟踪项及本审计目录）。
- 原始日志在本目录 `logs/`（被 `.gitignore` 的 `docs/audits/**/logs/` 忽略，仅本地证据）。下表“墙钟”为外层秒表，“Python 自报”为 unittest 输出。

## 已执行套件

| 实际命令 | 退出码 | 结果（通过/失败/错误/跳过） | 耗时 | 证据 |
|---|---:|---|---|---|
| `npm run typecheck` | 0 | 通过；仅脚本头，无诊断 | 墙钟 3.795s | [typecheck.log](logs/typecheck.log) |
| `npm run build` | 0 | 通过；Vite 8.4.6，585 modules，自报 built in 772ms；2 条非致命告警 | 墙钟 1.500s | [build.log](logs/build.log) |
| `python -m unittest discover -s backend -p 'test_*.py' -v`（任务指定原命令） | **1** | **536 通过 / 0 失败 / 3 错误 / 0 跳过**；`Ran 539 tests in 106.227s`，`FAILED (errors=3)`。539 含 3 个 `_FailedTest` 加载占位 | 墙钟 106.706s；Python 106.227s | [backend-unittest.log](logs/backend-unittest.log)、[summary](logs/backend-unittest.summary.txt) |
| `python -m unittest backend.test_audit_export_redaction backend.test_audit_security backend.test_audit_stage -v`（包限定补测） | 0 | **22 / 0 / 0 / 0**；`Ran 22 tests in 3.135s`，`OK` | Python 3.135s（未单记外层） | [diag-audit-qualified.log](logs/diag-audit-qualified.log) |
| `python -m unittest discover -s backend -t . -p 'test_*.py' -v`（修正顶层包后首次全量） | **1** | **557 / 0 / 1 / 0**；`Ran 558 tests in 111.607s`，`FAILED (errors=1)` | 墙钟 112.123s；Python 111.607s | [backend-unittest-qualified.log](logs/backend-unittest-qualified.log)、[summary](logs/backend-unittest-qualified.summary.txt) |
| 同上修正命令重跑（全量） | 0 | **558 / 0 / 0 / 0**；`Ran 558 tests in 109.394s`，`OK`（无 skipped 注记） | 墙钟 109.886s；Python 109.394s | [backend-unittest-qualified-rerun.log](logs/backend-unittest-qualified-rerun.log)、[summary](logs/backend-unittest-qualified-rerun.summary.txt) |
| `python -m unittest backend.test_plugins.PluginHttpTests.test_fresh_core_is_healthy_without_stage_plugin -v`（单测复跑） | 0 | **1 / 0 / 0 / 0**；`Ran 1 test in 0.633s`，`OK` | 墙钟 0.951s；Python 0.633s | [diag-plugin-fresh-core-isolated.log](logs/diag-plugin-fresh-core-isolated.log) |
| `node tools/substitute-regex-test.mjs`（`test:substitute-regex`） | 0 | **13/13** 通过，`13/13 ST substituteRegex tests passed` | 墙钟 0.253s | [substitute-regex-test.log](logs/substitute-regex-test.log) |
| `node tools/st-regex-engine-test.mjs`（`test:regex-engine`） | 0 | **27/27** 通过，`27/27 ST regex engine tests passed` | 墙钟 0.691s | [st-regex-engine-test.log](logs/st-regex-engine-test.log) |

计数对账：任务指定命令实际运行 **536** 个测试方法，另把 3 个模块导入失败记为 `_FailedTest` 错误（536+3=539）。包限定补测的 3 个模块实际共 22 个测试（3+15+4）全部通过；`-t .` 全量以这 22 个替换 3 个占位，故为 536+22=**558**。修正命令第二次全量 **558 通过、0 失败、0 错误、0 跳过**。两条 Node 脚本是自包含非浏览器回归（仅 `os.tmpdir()` 下 `mkdtemp`/写临时文件/清理，无本地服务、无浏览器、无生产访问）。

### 未通过项与告警

1. **任务指定发现命令的 3 个错误（退出码 1 的直接原因，属调用/测试布局缺陷，不是断言失败）**：
   - `test_audit_export_redaction (unittest.loader._FailedTest)`、`test_audit_security (unittest.loader._FailedTest)`、`test_audit_stage (unittest.loader._FailedTest)` 均为 `ERROR`。
   - 三者分别在 [test_audit_export_redaction.py:8](../../../backend/test_audit_export_redaction.py#L8)、[test_audit_security.py:21](../../../backend/test_audit_security.py#L21)、[test_audit_stage.py:15](../../../backend/test_audit_stage.py#L15) 执行 `import plugins.stage.tests`。`discover -s backend` 未给 `-t .` 时把 `backend/` 置前并按顶层模块导入，`plugins` 解析到 `backend/plugins.py` 而非仓库 `plugins/` 包；随后 [backend/plugins.py:37](../../../backend/plugins.py#L37) `from .stage_host import StageHost` 抛 `ImportError: attempted relative import with no known parent package`。
   - 单独用同一发现方式运行该模块可复现：[diag-audit-discovery.log](logs/diag-audit-discovery.log)（`Ran 1 test in 0.000s`, `FAILED (errors=1)`）。改用包限定或 `-t .` 后 22/22 与全量 558 均通过，说明是发现方式导致的导入冲突，而非这三个模块的产品逻辑失败。但指定原命令本身确实为红，需登记。
2. **修正全量首次唯一错误（1/558；第二次全量及单测隔离均通过，判为瞬时/顺序或环境敏感，根因未定）**：
   - `test_fresh_core_is_healthy_without_stage_plugin (backend.test_plugins.PluginHttpTests) (method='POST', path='/api/stage/sessions')`：客户端 [test_plugins.py:349](../../../backend/test_plugins.py#L349) → [test_plugins.py:136](../../../backend/test_plugins.py#L136) `conn.getresponse()` 抛 `ConnectionAbortedError: [WinError 10053] 你的主机中的软件中止了一个已建立的连接。`。
   - 原始日志显示服务端已记录 `POST /api/stage/sessions HTTP/1.1" 404`，随后同用例的 `POST /api/stage/cast/manual`、`PATCH .../pacing`、`DELETE ...` 等仍被处理（[qualified 日志约 1950–1960 行](logs/backend-unittest-qualified.log)）；之后套件继续并仅此 1 error。单测隔离 1/1 通过；第二次全量 558/558 通过。未复现为稳定缺陷，但属于 Windows 回环连接/早拒绝响应边界上的已观测脆弱点，不能只凭一次绿灯忽略。
3. **非致命告警**：`npm run build` 输出 Vite `configLoader: 'native'` 不支持当前 `vite.config.ts:1:1` 的 CommonJS 中 ESM 语法的弃用提示，以及 `[INEFFECTIVE_DYNAMIC_IMPORT] src/utils/palette.ts` 同时被 `ChatView.vue` 动态导入、被 `AppearanceView.vue`/`utils/appearance.ts`/`utils/sessionPalette.ts` 静态导入，动态导入无法单独拆包（[build.log](logs/build.log)）。Python 套件日志有 `ResourceWarning: unclosed event loop`（如插件生命周期测试附近），未使测试失败但属资源清理噪声。

## 脚本与测试登记

- `package.json` 共 51 个脚本（`typecheck`/`build`/`typecheck:plugin-stage`/`build:plugin-stage`、`test:backend`、`test:plugins`、各 `test:stage*`、`test:st-*`、`test:audit*`、`test:*-e2e` 等）。`test:all` = `typecheck && build && build:plugin-stage && test:backend && test:plugins`。
- **后端 registry**：`backend/test_*.py` 共 **39 个模块、558 个 `def test_` 方法**，与 `-t .` 实际 558 一致。`test:backend` 只登记 `backend.test_backend backend.test_models backend.test_security backend.test_plugins` 4 个模块，不等于全量；其余需靠 `test:models`、`test:st-compat-backend`、`test:summary-backend`、`test:audit`（仅 `test_audit_security`、`test_audit_stage`）、`test:reply-options-backend`、`test:worldbook-runtime` 等零散运行。旧 `server/test_*.py` 仅 `server/test_backend.py`，由 `test:legacy:backend` 单独运行，不在本次 `-s backend` 发现内（`backend/test_backend.py` 仅引用其 fixtures）。
- **Stage 插件 registry**：`tools/run_plugin_tests.py` 自动登记 `plugins/stage/tests/test_*.py` 共 **8 个模块、84 行 `def test_`**（`test_stage` 19、`test_stage_archive` 5、`test_stage_cast` 6、`test_stage_cast_lazy` 7、`test_stage_media` 5、`test_stage_memory` 10、`test_stage_show` 10、`test_stage_world` 22），由 `test:plugins`、`test:stage`、`test:world` 等调用；不被后端发现包含，**本次未运行**。`build:plugin-stage`、`typecheck:plugin-stage`、`test:perf` 等亦未运行。
- **E2E/专项工具（未运行，除上表两条纯 Node 测试）**：`tools/` 下约 50 个 `.mjs`/`.py` 测试与夹具，多数需 Edge/Playwright 并写入 `screenshots/` 或根目录报告，超出本次只写审计目录的范围，故只清点不执行：
  - 经典工作台/核心 UI：`vue-e2e-test.mjs`（`test`）、`vue-perf-test.mjs`、`vue-card-test.mjs`、`group-chat-observation.mjs`、`chat-workspace-e2e.mjs`、`mobile-layout-e2e.mjs`、`ui-polish-e2e.mjs`、`plugin-drawer-e2e.mjs`、`auth-redirect-e2e.mjs`、`blank-direct-chat-e2e.mjs`、`copy-restraint-e2e.mjs`、`card-actions-e2e.mjs`、`card-compat-e2e.mjs`、`card-generation-binding-e2e.mjs`、`card-script-consent-e2e.mjs`、`progressive-loading-e2e.mjs`。
  - Stage 卡/iframe 与真实卡探针：`card-stage-{async,chat-read,dom-skeleton,facade,genended,generation-rpc,lifecycle,lorebook-names,lorebook-read,ondemand-telemetry,popup-facade,readonly,readtrace,script-exec,structure-telemetry,th-facade,update}-e2e.mjs`、`safe-card-html-test.mjs`、`stage-ready-test.mjs`、`real-card-compat-smoke.mjs`、`real-card-facade-gap-probe.mjs`、`real-card-script-gap-probe.mjs`。
  - ST 兼容：`st-compat-test.mjs`、`st-compat-auth-official-test.mjs`、`st-compat-official-{typing,summaryception,topinfobar,emoji}-test.mjs`、`st-compat-summaryception-functional-test.mjs`、`st-compat-real-extension-test.mjs` 及 `st-compat-fixture-server.py`、`st-compat-real-fixture-server.py`。
  - 审计/专项：`audit-worldstate-test.mjs`、`audit-chat-switch-test.mjs`、`audit-vector-multiprocess-test.py`、`audit-media-multiprocess-test.py`、`audit-st-bridge-test.mjs`；本次仅运行无浏览器的 `substitute-regex-test.mjs`、`st-regex-engine-test.mjs`。
  - 上述仅登记存在与设计覆盖面，**不产出浏览器 E2E 通过/失败结论**。

## 覆盖映射（仅本次实际执行）

| 层 | 实际用例/模块 | 已取证覆盖 |
|---|---|---|
| 单元：凭据/加密/签名 | `test_security`、`test_audit_export_redaction`、`test_plugin_signing`、`test_tls_accept`、`test_audit_stage`/`test_audit_security`（包限定） | 主密钥优先级与文件权限、Token AAD/错误脱敏、静态加密与旧明文原子迁移、导出脱敏/导入占位符、备份轮换重加密、签名信任/自签拒绝/篡改重算哈希仍拒绝/多钥轮换/fail-closed、慢 TCP 不阻塞健康检查、Stage 重定向不泄凭据、导出 URL/错误脱敏、审计项 F2/F3/F4 回归。 |
| 单元：认证/浏览器边界 | `test_native_auth`、`test_auth_password`、`test_release_hardening`、`test_card_script_grants` | 32 字节 token、精确单头、弱/畸形 token 拒绝、仅回环、非回环绑定前拒绝、原生 API-only、token 不入日志/响应、密码原子轮换撤销会话/弱密码拒绝/锁定、跨站 Origin/Fetch-Metadata 拒绝、Host 重写 CSRF、麦克风仅 self。 |
| 单元：Stage 高权限卡脚本 | `test_card_script_grants`、`test_card_stage_gateway`、`test_card_stage_bundle`、`test_card_widget_runtime`、`test_card_stage_generation` | 全局开关默认关、逐卡同意需确认+指纹+范围、内容/名称/启用变化或删脚本撤销旧授权、删角色级联、全局关闭暂停不清授权、运行时 lease fail-closed；租约 token 随机哈希不落明文、TTL/撤销/替换/跨角色、快照只读/脱敏/200 条与字节上限/`query_only`；bundle 仅启用源码、数量与总量上限；widget 严格 payload、路径/SQL 形名按字面存、roll 语法与边界、并发原子、保存点回滚、25 项错误码不泄载荷；生成输入校验与敏感覆盖字段拒绝、原型类键拒绝（见缺口）。 |
| 单元：模型/数据/正则/世界书 | `test_models`、`test_st_compat`、`test_st_macro_engine`、`test_st_worldbook_engine`、`test_worldbook_runtime`、`test_macro_runtime_variables`、`test_card_regex_store`、`test_card_macro_state`、`test_card_compat_integration`、`test_card_v3_fields`、`test_import_script_warnings`、`test_substitute_regex` + 两条 Node 正则套件 | 六类模型配置校验/路由/旧迁移、ST 严格 GitHub URL/重定向白名单/归档防穿越/静态扫描 host API/虚拟模块固定版本/依赖启用/损坏 registry fail-closed、宏与世界书递归/预算/状态、卡 V3 字段与脚本警告、regex worker 超时/灾难回溯终止/上限截断、substituteRegex 13 场景、宏名 `constructor`/`__proto__`/`toString` 字面不执行。 |
| 集成：真实本地 HTTP+SQLite+mock 上游 | `test_backend`、`test_audit_bootstrap_lite`、`test_models`、`test_chat_options`、`test_chat_media`、`test_chat_blocks`、`test_chat_orchestrator`、`test_chat_tools`、`test_summaryception_adapter`、`test_card_stage_gateway` API、`test_card_stage_generation_http`、`test_card_script_grants` API、`test_st_compat` HTTP、`test_release_hardening`、`test_native_auth` | 每模块临时库/端口回环 mock，覆盖 CRUD、分页/冲突/快照恢复/分支、上下文预算/世界角色、导入与旧库/JSON 迁移、SSE 流/非流/中途错误、阶段式 bootstrap、六类模型试调用与后台账本、媒体/块状态/租约、摘要降级、插件 HTTP 生命周期/资产防穿越、原生 token 实际请求、登录表单 CSRF、Stage 生成绑定保存的配置与预算。 |
| 故障恢复/并发 | `test_card_stage_budget`、`test_card_stage_generation{,_http}`、`test_card_stage_gateway`、`test_plugins`、`test_plugin_signing`、`test_st_compat`、`test_security`、`test_summaryception_adapter`、`test_chat_media`、`test_chat_blocks`、`test_worldbook_runtime`、`test_backend` | 预算预留跨重启持久化、崩溃样遗留守住 fail-closed、20 线程仅恰好 N 准入、结算严格一次、超报不截断并阻止后续、结算失败保持 hold、拒绝/超时/取消/撤销/worker 不合作/非有限结果不退款或丢弃迟到结果、并发租约唯一赢家、上游失败脱敏后恢复；插件安装失败回滚、更新保存失败回滚、损坏 registry fail-closed、摘要 fail-open 保留上次良好；快照/撤销恢复、旧迁移幂等原子、凭据轮换失败安全。 |

## 缺口与未取证风险（不是已确认缺陷）

1. **P0｜高权限原型的浏览器侧未被本次基线验证**：后端仅见 `test_card_widget_runtime.py:344` 把 `"__proto__"`、`"constructor.prototype.polluted"`、`"../globals"` 当字面量名处理，以及 `test_substitute_regex.py:330`/Node substitute-regex 对宏名 `constructor`/`__proto__` 的字面处理。前端 `src/utils/cardStageFacadeDocument.ts`、`safeCardHtml.ts`、`stRegex.ts` 多处 `hasOwnProperty`/null-prototype 防护没有独立前端单测；真正验证 `TavernHelper.generateRaw` 拒绝继承原型/getter/污染键且不污染 `Object.prototype` 的检查在 `tools/card-stage-generation-rpc-e2e.mjs`（`inheritedPrototype`、`pollutedProtoKey`、`pollutedPrototype` 探针），**本次未运行浏览器**。Python 后端单测不能替代 JS 原型边界证据。
2. **P0｜Stage iframe 沙箱/同意与桥接 E2E 空白**：`card-script-consent-e2e`、`card-stage-script-exec/popup-facade/th-facade/facade/readonly/generation-rpc` 等虽存在但未执行。缺已取证的：同意弹窗实际 UI、撤销授权时正在运行脚本是否立即停、postMessage origin/source 验证与跨源伪造、iframe 重载/异步初始化竞态、DOM 代理逃逸/原型链污染、真实卡脚本宿主 API 越权。后端 grants/lease/bundle 绿灯不能外推浏览器隔离成立。
3. **P1｜前端单测层缺失**：`package.json` 无 vitest/jest 等组件单测脚本；前端质量门禁只有 `vue-tsc`、构建与 Playwright E2E。safe HTML、Stage facade、正则/宏 TS 逻辑、设置/对话状态机缺少快速确定性单测，回归容易落到费时易抖的 E2E 上。
4. **P1｜测试入口本身漏测**：指定 `discover -s backend` 会因 `plugins` 名称冲突把 3 个审计模块记成导入错误；`test:backend` 只跑 4/39 模块；8 个插件模块另用 `run_plugin_tests.py`；E2E 多不在 `test:all`。需固定一个包限定、包含全部后端+插件测试的 CI 入口，否则局部绿灯会漏放审计回归。
5. **P1｜Windows 回环连接脆弱性**：修正全量首跑出现一次 `ConnectionAbortedError(10053)` 而服务端已处理请求，隔离与重跑均绿；缺对早拒绝/404/大请求体关闭连接、HTTP keep-alive/Connection close 的重复压力验证。建议在 CI 多次重跑该插件用例，并检查 404 响应是否完整读取或显式关闭请求体。
6. **P1｜真实故障与恢复闭环**：已有模拟重开、崩溃样遗留守住、回滚等，但没有真实进程强杀（活动 SSE/worker/Stage 生成中）、磁盘满、SQLite 损坏、整机断电式提交边界、完整备份→恢复（库+媒体+向量+轮换密钥）演练；实际迁移中途失败的回退/前滚、并发安装/禁用/卸载也未取证。
7. **P2｜外部契约与真实语料**：按要求零真实模型/生产凭据；真实供应商网络兼容、限流、超时仍只有回环 mock。ST 兼容为合成归档/假 GitHub/FakeArchiveClient 与静态扫描，`st-compat-real-extension-test`、真实第三方卡 smoke/gap probe 未运行，不能把合成绿灯外推现实兼容面。
8. **P2｜完全未运行的范围**：Stage 插件 8 模块/84 个已登记测试、旧 `server.test_backend`、`build:plugin-stage`、`typecheck:plugin-stage` 及全部浏览器 E2E 本次无结果，不计入通过数；需在后续完整审计门禁补跑。
