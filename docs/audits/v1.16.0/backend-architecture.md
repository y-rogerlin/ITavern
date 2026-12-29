# ITavern v1.16.0 后端架构只读审计

审计对象：`V:\deepseek\lin-tavern`，HEAD `7cc8453ff2cbfb21942249a8c8284607685beb76ab3b09902d357bd977f4d19`（`package.json`＝1.16.0，`backend/main.py:55` 同版本）。本文只写本文件；未启动服务、未导入 `backend.main`、未访问生产数据、未运行全量测试、未修改源码、未提交。证据来自源码/AST、已构建静态产物检索、签名验证以及纯内存/桩探针。

**口径。** “默认入口已接线”指从 `python -m backend.main`（`tools/launch.mjs:84-85`、`deploy/itavern.service:19`）或其启动期必执行路径可达，并不代表已在某台生产主机部署。“仅代码”指默认入口与当前构建均无消费者。`backend.stage.*` 是 `plugins/stage/backend/stage/*.py` 安装后的运行时名字；它仅在签名插件已安装且启用时动态存在，与核心新加的 “Card Stage” 是两套不同系统。

## 1. 结论

**未发现已证实的 P0（数据丢失、凭据失守或可直接利用的越权）。** 核心持久化、加密、插件包校验和新的配额账本总体保守。最需要带进 RFC phase2 的是两个 P1 级边界问题：

1. **Card Stage 生成协议已经出现真实漂移，而且“原型未挂载”只对前端交付层成立。** 前端 facade 允许单消息 65,536／合计 131,072 字符，后端网关仍是单消息 16,000／合计 64,000；状态文档还宣称网关已同步放宽。当前构建没有加载该 facade，所以今天是潜在故障；一旦接线，真实卡请求会在宿主侧以 `message_too_long`/`input_too_long` 失败。与此同时，后端的 generation HTTP、配额建表与服务初始化**已经由默认服务端启动并挂载**，不是未运行的原型。
2. **可选原生 Stage 仍是与核心双向耦合的特权代码，`StageHost` 只是名义门面。** Stage 有 17 条指向核心的静态模块边，六个子模块直接用核心 `connect()` 打开同一数据库；核心默认值、迁移和删除流程又内建 Stage 字段/路由语义。官方包有有效签名，因此这不是第三方提权漏洞，而是未兑现的 ABI 边界，会阻碍独立演进。

其余为 P2：两类租约记录无生产清理、模式分散且无版本账本、线程工作不可协作取消与 SSE 缺关闭协议、API 状态语义不统一、审计/恢复错误被静默吞掉，以及一个真实的底层导入环。当前大规模本身不应触发机械拆文件；应沿已存在的账本、提交和权限边界治理。

## 2. 交付面：哪些已运行，哪些只是原型

| 能力 | HEAD 的真实状态 | 证据 |
|---|---|---|
| Card 脚本同意、变量动作、正则/宏运行时、只读快照代理与生成模型绑定 UI | **默认入口接线，当前构建包含 UI。** 为只读预览签发/撤销短期租约、抓快照、显示/保存显式模型绑定、读取每日配额是正常设置流程。 | `backend/main.py:26,516-544,824-922,1724-1736`；`src/components/settings/SettingsDrawer.vue:13,109 → ScriptTrustSettings.vue:10-12,392-394`；审计时 `dist/assets/index-CVeOYU9V.js` 含 `/api/card-stage/leases`、`/snapshot`、`/generation-binding`、`/generation-usage`，并有动态 `CardStageProbe` 分块。 |
| `/api/card-stage/generate`、`/api/card-stage/runtime-bundle` 及后端生成/配额/账本链路 | **服务端已挂载并初始化，但当前构建无消费者。** `create_server` 每次都构造 `CardStageGenerationService`，其构造器执行 `card_stage_budget.ensure_schema`（会建表），路由受正常 host 鉴权/CSRF 与有效租约保护。配额环境变量可设 0，但没有卸载这些路由的开关。 | `backend/main.py:535-544,862-876,919-922,1736`；`card_stage_generation_http.py:329-338`；`src/services/api.ts:501-631` 仅封装租约/快照/绑定/用量。审计时全部 `dist/assets/*.js` 中 `/api/card-stage/generate`、`/api/card-stage/runtime-bundle` 命中 0 次。 |
| `generateRaw` 的父窗口 RPC、frame facade、`cardStageExecutionDocument`、`cardStageFacadeDocument`、popup 运行时 | **仅源码/诊断原型。** `cardStageFacadeDocument.ts` 只被自身及工具/测试引用，没有被应用入口或已挂载 Vue 组件导入；当前构建无 `generateRaw`/`cardStageFacade` 标记。真实卡探针回复是合成字符串，不是模型输出。 | `src/utils/cardStageFacadeDocument.ts:1-16`（仅类型导入 execution/popup），全 `src` 检索无组件导入；`docs/card-compat/STATUS.md:221-242` 明示 prototype/synthetic host replies；审计时 `dist` 检索。 |
| 可选原生舞台 `plugins/stage` | **仅安装并启用签名插件后启用。** 仓库目录是构建源；`plugin-packages/stage-2.0.1.itavern-plugin.zip` 的 manifest 签名用固定信任束验证成功，zip 中 18 个 Stage 后端源文件与仓库逐字节相同。未读取真实数据目录来判断某台机器是否启用。 | `backend/plugins.py:716-755,940-1021`；`backend/plugin-trust.json`；只读 `verify_manifest_signature` 与 zip/源码比对。 |
| `server/http_server.py`、`server/store.py` | **旧版备用实现，默认入口不加载。** `server.auth`、`server.upstream`、`server.importers` 仍被正式后端使用；旧 `Store` 的 JSON 状态服务不应与规范化 SQLite 后端混为一谈。 | AST 可达性；`tools/launch.mjs:84-85`、`deploy/itavern.service:19`；`backend/main.py:24-29`、`backend/services/importer.py:7`。 |

## 3. 架构问题与优先级

级别口径：P0 数据丢失/权限失守；P1 已证实的契约断裂或基础边界缺失；P2 恢复、一致性、资源或维护性风险。未把静态竞态写成已观测事故。

| ID | 级别 | 发现 |
|---|---|---|
| F1 | **P1（接线后）；今天的已构建 UI 为 P2** | 生成输入上限前后端不一致，状态文档与 HEAD 代码相反。 |
| F2 | **P1（结构性）** | 原生 Stage 的 `StageHost` 不构成实际边界；核心与插件双向耦合，插件直接打开核心数据库。 |
| F3 | P2（发布事实） | 后端生成/配额面已经常驻启动，前端 facade 才未挂载；原型与已启用能力缺明确分隔。 |
| F4 | P2 | 短期租约在 SQLite 和网关内存中无界累积；只读 UI 会写租约行，清理函数生产无调用者。 |
| F5 | P2 | 32 张核心逻辑表中仅 21 张在静态 schema；Stage 另有运行时建表；无 `user_version`/迁移账本；reset/备份清单与实际模式不完全一致。 |
| F6 | P2 | 同步网络调用置于守护线程/`to_thread`，取消仅协作提示；超时/停机会返回但工作线程可能继续付费调用，停机异常被吞。 |
| F7 | P2 | Stage SSE 无关闭哨兵／插件禁用后在 `finally` 可能访问已清空的全局；`HEAD` 可绕过流分支保护。 |
| F8 | P2 | API 的缺失资源、冲突状态码与错误包不完全一致；新版结构化错误码是改进，但旧路径仍混用 200/400/404。 |
| F9 | P2 | 若干“尽力而为”层把账本、诊断和清理失败静默吞掉，能保持主流程可用，但会让审计行缺失或恢复只部分完成而无可观测告警。 |
| F10 | P2（维护性） | 唯一的模块环 `chat_blocks ↔ chat_media` 来自错误类型复用；共享事务模板、默认配置及旧/新 Stage actor 重复，存在漂移面。 |

### F1 — 生成输入上限已发生真实漂移（优先修复）

- 后端常量：`backend/card_stage_generation.py:26-30` 为 `MAX_MESSAGES=32`、`MAX_PROMPT_CHARS=32_000`、`MAX_MESSAGE_CHARS=16_000`、`MAX_TOTAL_INPUT_CHARS=64_000`，校验在 `:364-404`。
- 前端 facade：`src/utils/cardStageFacadeDocument.ts:47-51` 为 `maxMessages: 64`、`maxOrderedPrompts: 32`、`maxOrderedPromptChars: 65536`、`maxOrderedPromptTotalChars: 131072`，注释还声称匹配后端现有上限。
- `docs/card-compat/STATUS.md:241` 声称 “frame/gateway per-message16000->65536 chars; total64000->131072 … Gateway/HTTP/durable85 tests passed”，`:242` 用合计 71,152 字符的真实卡形状描述成功合成回复。`git show --stat HEAD` 显示该提交只改 STATUS、facade、两个工具脚本，**没有改后端网关**。
- 纯函数探针（不建库、不联网）：单消息 16,001 → `GenerationRejected(message_too_long, 400)`；5×12,801＝64,005 → `input_too_long`；按真实探针形状合计 71,152 → `input_too_long`。facade 上限内的合法请求因此不等价于后端合法请求。
- 影响：今日默认构建不执行 facade，手动直调后端只受后端自身较严限制，不会触发这一特定不一致。它阻塞的是下一步 RPC→HTTP 接线，且说明当前“85 tests pass”的文档陈述不能作为 HEAD 后端已更新的证据；应按源码重跑/补测试后统一为单一协议来源。

### F2 — 原生 Stage 门面没有收敛依赖

- `backend/plugins.py:742-745` 将安装根插入 `backend.__path__`，动态导入 `backend.stage.service/contracts`，把 `StageHost(self.repo)` 传给服务。`backend/stage_host.py:12-52` 的确是窄方法列表，但 Stage 从不以受控接口使用它：AST 检索 `host.` 调用为 0，`service.py:672-674` 直接把它记为 `self.repo` 并继续传遍 `cast/show/media/memory`。
- Stage 仍有 **17 条静态跨层导入**（8 个模块 → 核心）：`archive`→connection/repo/security；`cast`→connection/entity_kind；`gateway`→server.upstream；`media`→connection/repo/model_runtime；`memory`→connection/repo/model_runtime；`service`→connection/repo；`show`→connection；`store`→connection/repo。六个子模块共 72 处 `connect(` 直接打开 `store.db_path`，如 `cast.py:136-150,298,344,448`、`memory.py:182-188`、`store.py:53-78`。`StageHost` 反而暴露 `reset_all` 等宽操作。
- 反向泄漏也在：核心 `connection.py:57` 为 `characters.stage_actor` 迁移，`models/defaults.py:9-61,84-85` 携带完整 Stage 默认配置，`repo.py:707-740,912-917,1815-1820,3562-3567` 知道 Stage 角色路由。AST 确认两份 `DEFAULT_STAGE_CONFIG` 当前完全相等（51 个叶键），`normalize_stage_config` 也保持相等；这只是暂时同步，不是单一来源。
- 边界性质：manifest 只允许 id=`stage` 的官方 Ed25519 签名包（`plugins.py:118-138,201-210,406-479`）；`capabilities` 只校验字符串形状、不做授权。故应继续把它当受信任官方扩展；问题是文档/接口宣称的隔离并未实现，升级核心表结构须同步插件源码，不能安全承载第三方后端。

### F3 — “未挂载”的准确范围

见第 2 节。正常 HEAD 启动即导入 `card_stage_budget/gateway/generation/generation_http` 并挂路由；构造 generation service 会立即执行 budget DDL。若发布口径认为整个 Card Stage 生成后端仍是实验原型，应显式门控挂载/初始化或改名区分；若认为 RPC facade 未挂载即“未启用”，则低估了已存在、可被任何已认证本地客户端调用的处理器与配额表。当前 facade 不在构建中，真实卡内脚本**不能**到达 `/generate`，这是今天的主要缓解因素。不要把只读设置页或合成主机回包的 E2E 当成真实模型调用证据。

### F4 — 短期租约只撤销、不回收

- 数据库：每次 `issue_snapshot` 都 INSERT 一行并仅把旧租约标为 `revoked_at`（`card_stage_gateway.py:313-332`）；`purge_expired_leases` 在 `:448-464` 定义，但全仓非测试调用为 0（仅 `test_card_stage_gateway.py:568-572`）。`Repo.reset_all`（`repo.py:3714-3721`）也不清 `card_stage_leases`。只读预览每次打开/重载都签发新租约，因此这是**已构建 UI 可产生的正常增长**，虽然失效行不再授权。
- 内存：`GenerationGateway.revoke` 只置 `lease.revoked=True`，不删除 `_leases[hash]`（`card_stage_generation.py:577-590`）；只有 `close` 才清空，且通常进程结束才调用（`:608-620`）。HTTP 服务丢弃自己的映射时调用 revoke（`card_stage_generation_http.py:359-364`），再次 `_ensure_generation_lease` 会新建网关租约。桩探针：连续 open+revoke 5 次后 `gateway._leases` 仍为 5。当前调用量小，属 P2；接入真实生成后应按 TTL 清理，而不是等重启。

### F5 — SQLite 演进分散，缺少统一版本与清点

- 内存载入静态脚本统计：`backend/database/schema.sql` **21 张表、18 个显式索引**；Stage `schema.sql` **20 个声明表（含一个 FTS5 虚拟表）、15 个显式索引**，SQLite 实际列出 25 个 `table` 项（含 5 个 FTS 影子表）。Stage 的 `stage_memory_embedding_control` 既不在 `schema.sql` 也不在 `STAGE_TABLES`，由 `memory.py:187-191,217-218` 临时建，靠外键级联随会话清掉。
- 核心另有 **11 张不在静态 schema 的逻辑表**：`chat_media_blocks`（`chat_blocks.py:25-67,89-94`，含 1 trigger）、`session_variables/global_variables`（`card_macro_state.py:82-101`）、`character_regex_scripts/character_regex_trust/message_text_versions`（`card_regex_store.py` 的 `_SCHEMA/ensure_schema`）、`card_script_global/card_script_grants`（`card_script_grants.py:36-50,332-336`）、`card_stage_leases`（`card_stage_gateway.py:102-116,237-240`）、`card_stage_usage/card_stage_budget_reservations`（`card_stage_budget.py:89-112,273-282`）。核心逻辑模式实际为 21+11＝32 张表，且彼此有外键/trigger 关系。
- 启动与迁移多入口：`connection.py:36-46` 执行静态 SQL 再手补列/重建 sessions；`Repo.init`（`repo.py:615-634`）加 secrets 加密、模型目录、标题回填、世界运行时，并只调 regex/macro/grants 三套 ensure；blocks 由 `ChatMediaManager.__init__`（`chat_media.py:64-65`）建；budget 由 generation service 建；leases 首次签发才建。Stage `store.py:53-78` 另手补二十余列。整个非测试后端检索不到 `PRAGMA user_version` 或迁移表。
- 后果：不是当前丢数，而是升级/恢复缺少单一事实源。新列/表容易漏 reset、备份或旧库兼容测试；DDL 甚至发生在 GET 路径，如 `GET /api/card-state → load_variables → ensure_schema`（`backend/main.py:679-686`、`card_macro_state.py:261-272`）和 `generation-usage → get_usage → ensure_schema`（`card_stage_generation_http.py:559-578`、`card_stage_budget.py:303-314`）。`reset_all` 只删除 17 张显式核心表（`repo.py:3717-3720`）；会话外键可级联一部分，但无 FK 的 leases、全局变量/同意/配额及部分新运行时状态不在该清单中，需明确“清业务”与“留审计/防滥用”的产品语义并测试。

### F6 — 取消、超时和停机并不能终止阻塞调用

- Card Stage 生成：每次调用创建 daemon 线程跑 `_runtime_invoker`（`card_stage_generation.py:759-787`），后者同步调用 `mr.invoke_chat`（`card_stage_generation_http.py:263-287`），只在调用前后检查 `cancel_event`。`_finish_call` 到 deadline 会向 HTTP 返回 timeout/cancelled 并结清额度（`card_stage_generation.py:864-895`），但线程仍会阻塞至底层 urllib 超时或完成；没有传输级取消。`close(wait_timeout)` 只 join 很短时间（main 只给 0.2 秒，`main.py:1764-1766`；gateway `:620-628`）。因此进程退出/插件关闭后，守护线程可能被截断，预留保持全额扣费（失败关闭；宁可多计，不漏计），但上游可能已产生真实用量而客户端只看到失败。
- Stage：`_index_loop` 用 `asyncio.to_thread(self.memory.process_pending, …)`（`show.py:248-278`），`_media_loop` 同理（`:373-386`）。取消外层 Task 不会停同步 urllib 请求；`shutdown_all` 先 cancel index 而不等待底层线程结束，媒体先 shield 5 秒再 cancel（`:688-716`），`WorldShowRuntime.shutdown`/`service.shutdown` 又吞掉超时/异常（`show.py:717-722`、`service.py:1162-1177`）。新内存租约已阻止旧 worker 覆盖结果（正面），但不能收回已付费调用。
- 核心聊天媒体 worker 同样是守护线程，claim/finish 的 token/attempt fencing 正确防止旧结果覆盖新结果（`chat_media.py:255-277`），`shutdown(timeout=3)` 超时也只是返回（`:77-81`）；`cancel()` 只改状态（`:334-340`），正在进行的上游请求继续。消费方应按“可能付费但结果被丢弃，重试可能重复计费”设计告警/额度。

### F7 — SSE 生命周期缺关闭协议，HEAD 可绕过保护

- `_handle_stage_stream` 在 `main.py:1462-1519`：订阅后发 hello、从库重放并循环 12 秒 ping；只有 `overflow` 可跳出，无 `plugin_shutdown` 哨兵。插件 `disable/uninstall/shutdown` 调 `_deactivate_stage_locked`（`plugins.py:696-714`），先 `STAGE=None` 并 drop presence，但环上的队列仍存在；每个订阅一直 ping。若期间发生异常进入 `finally`，`STAGE` 已为 None，`STAGE.hub.unsubscribe` 自身抛 `AttributeError`（`:1519`）。
- `StageService.reset_all` 直接换全新 `StageHub`（`service.py:1148-1160`）；旧订阅仍挂在旧 hub 的队列上，新事件永不到达，连接也不会被通知重连。保留“先订阅再回库重放、缺口回库补”本身是对的，应补明确关闭/重置事件与 finally 捕获本地 hub 引用。
- `do_HEAD` 无条件调用 `do_GET`（`main.py:454-455`）；普通 JSON `_send` 有 HEAD 主体保护（`:159-160`），但阶段 SSE 自定义 `send_response`/`write` 没有。HEAD 命中 `/api/stage/sessions/<id>/stream` 会写事件并长驻；健康检查不应触发流。

### F8 — API 一致性

- 删除不存在资源：characters/books/presets/messages/sessions/providers 等仍返回 `200 {"removed": false/null}`（`main.py:1280-1317` 与对应 Repo delete），config 返回 404（`:1297-1303`），原生 stage session 也 404（`:1280-1284`）。同一“删除不存在”语义不同，客户端不能只看 HTTP 状态。
- 冲突用 400：例如对已失败以外状态调用媒体 `retry/cancel` 抛 `ChatMediaError` 默认 400（`chat_media.py:326-339`、`:46-51`），不是 409；不存在的 session 调 `POST /card-action` 在 `card_widget_runtime.py:300-303` 抛 ValueError，经 `main.py:1359-1360` 变 400，而读 card-state 明确 404。新版配额/租约路由则使用 400/403/409/429/503/504 且有稳定 `code`，方向正确，但整个 API 未统一。
- 错误信封有收益也有分叉：租约/绑定错误 `{error,code[,reason]}`；生成失败另包 `{error,code,result}`（`card_stage_generation_http.py:543-557`）；通用 `do_GET` 对未预期异常返回 `500 server error: <异常文本>`（`main.py:807-809`），可能把存储/内部细节送到客户端且无稳定错误码。`_handle_card_stage_generate` 对 GenerationRejected 有专门映射（`:862-876`），其他路由遗漏的 sqlite/模型异常仍落到通用层。

### F9 — 错误吞没与可观测性

- 新的 generation ledger 是非权威旁路：`GenerationGateway._emit` 对所有回调异常 `pass`（`card_stage_generation.py:630-637`），`CardStageGenerationService._on_ledger` 整段再包 `except Exception: pass`（`card_stage_generation_http.py:642-681`），`_record_unavailable` 也是（`:627-640`）。账本写入失败不会改变成功/计费结果，也不会留下日志；`_runtime_invoker` 把任意异常压成无类型的 `invoker_error`（`:263-287`），网关也只记录 quota 异常的类型名。其隐私动机合理，但运维无法区分上游 401、超时、编码错误还是本地 bug，且审计行可能缺失而无人知。
- Stage 同类点：`_index_loop`/`_media_loop` 最外层 `except Exception: pass`（`show.py:277-278,382-383`），`_kick_memory_index` 吞掉（`service.py:696-704`），shutdown 吞超时；`StageStore.clear_all` 对每张表的 `sqlite3.OperationalError` 静默跳过（`store.py:594-601`）。保留降级回退是强项；应至少计数/记录类型并让 reset 能报告“部分成功”。
- `Repo._scrub_after_migration` 只捕 `OperationalError` 后 `pass`（`repo.py:597-605`），迁移后 WAL/VACUUM 失败可能留下明文旧页（设计注释本意避免）但无结果标志。此项未做取证，只指出安全清理不可验证。

### F10 — 环、重复与热点

- 唯一强连通分量是 `{backend.chat_blocks, backend.chat_media}`：`chat_media.py:21` 顶层导入 `blocks`，`chat_blocks.py:83-86` 在 `_error()` 内延迟 `from .chat_media import ChatMediaError`。仅为共用异常类型形成包级环；把共享错误类型移到无依赖模块即可断开，无须拆业务文件。
- 五个 card 模块各复制一套 `_write_tx` SAVEPOINT/BEGIN IMMEDIATE 模板（`card_macro_state.py:104-125`、`card_script_grants.py:73-94`、`card_stage_gateway.py:213-234`、`card_stage_budget.py:249-270`、`card_widget_runtime.py:234-255`），`connection.transaction` 是第六份。当前实现近似，但后续修锁/回滚语义要改六处；建议核心提供统一可嵌套事务工具，先补跨线程/跨进程测试再替换。
- 新 card 代码为只读策略或设置写入跨模块取私有符号：`card_stage_gateway.py:262-280` 取 `card_script_grants` 的 `_character_row/_extract_inventory/_fingerprint/_grant_row/_evaluate/_global_enabled`；`card_stage_bundle.py:42-75` 取 `_extract_inventory/_script_enabled/_script_metadata`；`card_stage_generation_http.py:463,473` 直接调用 `Repo._read_settings/_write_settings`。这是比文件长度更实质的耦合：任何“不改读写语义的只读快照优化”都可能悄破同意状态。应提供公开只读策略 API 与设置节事务 API。
- 可选 Stage 同时保留 `SessionActor`（`service.py:87-669`）与 `ShowActor`（`show.py:763-1118`）两套完整 actor/runner/取消/提交逻辑，并由 `StageService`/`WorldShowRuntime` 分派；这是后续修取消/恢复易漏改处。仅插件范围，不应拖累核心重构优先级。

## 4. 实际依赖图与 AST 度量

### 4.1 方法与结果

`python -B -` AST 遍历所有 `Import/ImportFrom`（含函数/类内延迟导入），把 `plugins/stage/backend/stage/x.py` 映射为 `backend.stage.x`，仅保留仓库内生产模块；排除测试。另计包装成字符串的 `importlib.import_module` 动态边。不按属性访问或运行时 monkeypatch 推断模块边。

- **52 个模块；128 条静态内部边＋2 条动态边（`backend.plugins ⇢ backend.stage.service/contracts`）。** Tarjan SCC 只有上述一个大小 2 的环。
- 仅沿静态边，`backend.main` 可达 33 个模块；加动态插件边可达 49/52。真正不可达的是旧 `server.http_server`、`server.store` 和离线 `backend.migrate_legacy`。16 个 Stage 模块经动态激活可达，不代表启动时已导入；未安装/未启用时不会加载。
- 核心入口 `backend.main` 静态直接依赖 20 个仓库内模块（出度 20：18 个 `backend.*` 加 `server.auth/server.upstream`，见下表），`backend.database.connection` 入度 17、`backend.database.repo` 入度 10、`backend.services.model_runtime` 入度 9。核心仍依赖旧的 `server.auth/upstream/importers`；`server.upstream` 被 7 个模块导入，既有正式聊天/多模型也有 Stage 网关。反向只有 `plugins` 的两条动态边进入 Stage。
- 依赖方向的分层不干净：`database.repo → services.model_runtime`（持久层调用运行时解析配置并加密）、`repo → card_regex_store/card_script_grants/card_macro_state`（Repo 同时是持久层和卡运行时协调器）；`chat_media/chat_options/chat_orchestrator/summaryception_adapter/stage.gateway` 绕过统一运行时直接依赖 `server.upstream`。这些是 RFC 可讨论的边界，不是立即功能缺陷。

**完整内部邻接表（箭头右为被导入模块；`⇒` 动态；未列叶节点出度为 0；名称均省略共同前缀 `backend.`，`server.*` 保留）。**

```text
main -> card_regex_store, card_script_grants, card_stage_bundle, card_stage_gateway,
        card_stage_generation, card_stage_generation_http, card_widget_runtime, chat_media,
        chat_options, chat_orchestrator, database.repo, native_auth, plugins, security,
        services.importer, services.model_runtime, st_compat, summaryception_adapter,
        server.auth, server.upstream

database.repo -> card_macro_state, card_regex_engine, card_regex_store, card_script_grants,
                 database.connection, entity_kind, models.defaults, security,
                 services.model_runtime, st_macro_engine, st_worldbook_engine
database.connection -> ∅
models.defaults -> ∅
server.auth -> ∅; server.upstream -> ∅

# Card Stage 核心新增层（默认入口可达）
card_macro_state -> database.connection
card_regex_store -> database.connection
card_script_grants -> database.connection
card_widget_runtime -> card_macro_state
card_regex_engine -> ∅; card_stage_generation -> ∅; card_stage_budget -> ∅
card_stage_bundle -> card_script_grants, card_stage_gateway
card_stage_gateway -> card_macro_state, card_script_grants
card_stage_generation_http -> card_stage_budget, card_stage_gateway, card_stage_generation,
                              database.connection, database.repo, services.model_runtime

# 聊天/媒体/模型
chat_media -> chat_blocks, database.connection, security, services.model_runtime
chat_blocks -> chat_media, database.connection, security
chat_tools -> chat_blocks
chat_options -> database.connection, services.model_runtime, server.upstream
chat_orchestrator -> chat_media, chat_tools, services.model_runtime, server.upstream
services.model_runtime -> server.upstream
services.importer -> card_regex_store, database.connection, database.repo, server.importers
summaryception_adapter -> services.model_runtime, st_compat, server.upstream
st_compat -> ∅; st_macro_engine -> ∅; st_worldbook_engine -> ∅; security -> ∅; entity_kind -> ∅

# 插件管理器与可选原生 Stage
plugins -> database.repo, stage_host, ⇒ stage.service, ⇒ stage.contracts
stage_host -> ∅
stage.service -> database.connection, database.repo, stage.archive, stage.background,
                stage.cast, stage.contracts, stage.gateway, stage.show, stage.store, stage.world
stage.show -> database.connection, stage.arbiter, stage.cast, stage.contracts, stage.engine,
              stage.gateway, stage.media, stage.memory, stage.proposals, stage.rules,
              stage.scheduler, stage.store, stage.world
stage.archive -> database.connection, database.repo, security, stage.background, stage.memory
stage.cast -> database.connection, entity_kind, stage.contracts
stage.engine -> stage.arbiter, stage.scheduler, stage.store, stage.world
stage.media -> database.connection, database.repo, services.model_runtime
stage.memory -> database.connection, database.repo, services.model_runtime, stage.world
stage.store -> database.connection, database.repo, stage.memory, stage.world
stage.arbiter -> stage.rules, stage.world
stage.proposals -> stage.rules
stage.rules -> stage.world
stage.gateway -> server.upstream
stage.contracts -> ∅; stage.world -> ∅; stage.background -> ∅; stage.scheduler -> ∅

# 旧入口/离线工具（静态可从自身出发，但不在 backend.main 可达集）
server.http_server -> server.auth, server.importers, server.store, server.upstream
backend.migrate_legacy -> database.connection, database.repo, models.defaults
```

### 4.2 规模与热点（AST）

口径：58 个源文件（含包标记）；100 个类；1,388 个模块/类级 `def`（不含闭包）。行数为物理文件行数；函数跨度含 `async def`，参数不含 `self/cls`，分支权重对 If/循环/Except/IfExp/推导/匹配各计决策点，BoolOp 按分量计。只是定位改动热点，不把行数当缺陷。

| 大模块 | 行数 | 主要职责 |
|---|---:|---|
| `backend/database/repo.py` | 3,721 | 所有核心资源 + 上下文拼装 + 导入导出 + ledger |
| `plugins/stage/backend/stage/show.py` | 1,828 | 可选原生 Stage world-show actor/runtime |
| `backend/main.py` | 1,804 | HTTP 路由、静态/流、鉴权接线、插件/ST/新 card 管理、启动 |
| `backend/st_compat.py` | 1,528 | ST 扩展安装/扫描/沙箱资源 |
| `backend/st_macro_engine.py` | 1,370 | ST 宏引擎 |
| `backend/st_worldbook_engine.py` | 1,325 | 世界书激活 |
| `backend/plugins.py` | 1,193 | 包校验、签名、生命周期、资产服务 |
| `plugins/stage/backend/stage/service.py` | 1,177 | 原生 Stage 调度/网关/actor 桥/服务 API |
| `plugins/stage/backend/stage/memory.py` | 1,064 | 原生 Stage 记忆/outbox/检索 |
| `backend/card_stage_generation.py` | 907 | 新 Card Stage 生成核心/预算/线程 |
| `server/importers.py` | 903 | 仍被正式导入器复用的旧标准化实现 |
| `backend/card_stage_gateway.py` | 837 | 只读快照、租约、投影 |

| 大函数（定义起点） | 跨度 | 分支 | 参数 |
|---|---:|---:|---:|
| `Repo.build_context` · `database/repo.py:2540-3154` | 615 | 200 | 13 |
| `Handler.do_GET` · `main.py:457-809` | 353 | 145 | 0 |
| `migrate_state` · `migrate_legacy.py:164-497` | 334 | 113 | 2 |
| `Handler._route_post` · `main.py:898-1171` | 274 | 112 | 1 |
| `activate_world_entries` · `st_worldbook_engine.py:1073-1325` | 253 | 76 | 16 |
| `ShowActor._run_tick` · `stage/show.py:1508-1757`（async） | 250 | 76 | 0 |
| `_js_module_specifiers` · `st_compat.py:443-650` | 208 | 71 | 3 |
| `validate_event` · `stage/world.py:318-520` | 203 | 77 | 2 |
| `WorldShowRuntime.create_session` · `stage/show.py:401-600` | 200 | 65 | 1 |
| `settle_actions` · `stage/arbiter.py:45-205` | 161 | 45 | 3 |
| `StageMemoryService.retrieve` · `stage/memory.py:591-747` | 157 | 67 | 8 |
| `StageService.create_session` · `stage/service.py:913-1058` | 146 | 38 | 1 |
| `Handler._handle_chat` · `main.py:1536-1674` | 139 | 37 | 0 |
| `StageMemoryService.get_memory_graph` · `stage/memory.py:799-932` | 134 | 66 | 3 |
| `_normalize_payload` · `card_stage_generation.py:338-461` | 124 | 47 | 1 |

`build_context`、`do_GET/_route_post/_handle_chat` 是真正的高分支入口；新生成核心的 `_normalize_payload`、`GenerationGateway.generate`（120 行）和 `_finish_call` 也值得按输入校验/预算/终态机拆出可独立性质测试的函数。`Repo`/`main` 的大来自职责聚合，不宜按行数机械拆；优先沿 Stage 边界、事务/模式、HTTP 路由表抽取。

## 5. 持久化与重复的细目

- **核心静态模式**：`backend/database/schema.sql` 21 表含规范化 characters/world/messages/providers/presets/configs、chat_model_calls、chat_media_jobs、chat_reply_options 等；18 个显式索引。WAL、外键 ON、`BEGIN IMMEDIATE`、消息序号/外键等仍应保留。实际核心还含上列 11 个运行时表；新表大多数据量小，但 `card_stage_usage/card_stage_budget_reservations` 每字符每日会随调用增长，settled reservation 也无清理策略，长期部署需保留窗口。
- **原生 Stage 模式**：静态 20 声明（其中 FTS5 `stage_memories_fts` 及其 SQLite 影子对象合计占 6 个 `sqlite_master` 表项）/15 显式索引，加运行时 `stage_memory_embedding_control`。`STAGE_TABLES`（`store.py:24-33`）列 20 个逻辑名，缺 control，靠级联；备份/清空按清单遍历的实现需注意。Stage `store.py` 还手补 `stage_events/state_version/origin_*`、`stage_memories` 二十余列、job lease、media source、model call provenance 等，说明旧库兼容成本真实。
- **幂等与原子性**：核心 `init_db`/`Repo.init`、各 ensure 都能重复执行；预算 `reserve/settle` 用 `BEGIN IMMEDIATE`+条件 UPDATE 保原子；Stage tick 的事件/快照/投影同事务、启动恢复未完成 tick；这些是资产。问题是**谁拥有模式和版本**，不是幂等写得差。
- **重复语义**：Stage 默认配置两份完全相同；`Repo` 使用 `st_macro_engine`/`st_worldbook_engine` 为正式聊天渲染，同时又用同一引擎服务卡宏；`model_runtime` 是六类模型参数解析权威，但 Stage `gateway.py:37-97` 保留另一套路由/参数兜底（`_preset_effective` 非测试无调用），后续路由行为容易分叉。`_runtime_invoker` 已经复用 `mr.resolve_config_by_id/invoke_chat`，应继续收敛而非再加第二套。
- **迁移脚本**：`backend/migrate_legacy.py` 334 行 `migrate_state` 仅离线/旧库工具；未在启动路径。未执行它或任何真实迁移。

## 6. `ARCHITECTURE.md` 与代码对照

- `ARCHITECTURE.md` 标题仍是 “ITavern 1.0 架构”，正文主要是早期核心+可选舞台+ST 三系统描述。未写 Card 脚本同意、正则/宏/变量运行时、只读 Card Stage 协议、生成网关/预算/ledger，也未写 native loopback token 模式。作为概念介绍仍成立，但不能作为 v1.16.0 的完整模块/数据清单。
- §1 “核心新装不包含剧情界面或 backend/stage”：对可选原生 Stage 正确（源码目录不自动挂载）；但默认核心现已自带并在设置页挂载 **Card Stage 只读原型**，两者名字容易混淆。文档没有划清新旧 Stage。
- §2 数据流只画 `Main→Repo/Runtime/ChatMedia/Plugins/ST`，未体现 `main→20 个仓库内模块`、`repo→runtime/card运行时`、新账本/generation 链路及 `chat_blocks↔chat_media` 环。§2 “model_runtime 统一解析六类配置并适配非聊天调用”与代码一致；但聊天流仍由 `main._handle_chat→server.upstream` 直连，多处以 `model_runtime.invoke_chat` 做非流式统一，不能理解为所有调用都经单一网关。
- §3 表/状态描述大体仍对，但只列旧核心；实际新增的 11 个核心运行时表、模板/配额/租约生命周期未列。§3 “启动时幂等建表/加列迁移”只描述了部分：静态核心之外还有多模块懒建与 Stage 表。
- §4 “自动媒体预算/去重高并发未完全原子化”与代码吻合：`chat_media.py:216-249` 在事务外读重、预算、冷却，再另开事务插入；并发 HTTP 线程（`ThreadingHTTPServer`）可能同时通过检查、重复建任务或越过预算。文档已标 P2；修复应把自动去重/预算检查与插入放入同一个 `BEGIN IMMEDIATE`，并覆盖跨进程/多线程测试。§4 “晚到结果在 token/attempt/状态匹配时允许提交，即使租约已过”亦与 `_finish` 条件一致，是有意的付费结果保留机制。
- §5 插件签名、校验、启停释放总体与代码一致，Ed25519 校验在写盘前完成（`plugins.py:406-479`），原子暂存/替换/回滚齐全（`:940-1021`）。但是“原生舞台经 StageHost 只暴露…操作”只对传给构造器的对象成立，未限制插件真正依赖；见 F2。`capabilities` 不是权限边界。
- §7 安全/备份/平台说明未复核真实部署。`backend/main.py:170` 注释承认借用 `legacy server.auth.AuthGate` 的回调形状；新生成路由走同一 guard，未发现绕过。静态构建/版本标识 `Handler.server_version` 仍写 `ITavernNormalized/0.7`（`:130`），只是装饰性陈旧。
- `docs/card-compat/STATUS.md` 是时间序实验日志，保留历史“未接线/内存预算/未部署”等陈述；后文已推翻部分前文（预算后已接 SQLite、HTTP 已接），阅读时必须取最新段。最新 `:241-242` 又错误声称网关上限已放大，见 F1。其中真实卡结果均注明合成 host 回复、无真实模型/网络；不应拿作生产启用或真实生成成功证据。

## 7. 值得保留的设计

- **失败关闭的持久配额与 fencing。** `card_stage_budget.py:317-435` 在 `BEGIN IMMEDIATE` 内一次性检查 calls/input/committed+reserved+hold，并以 reservation id 恰好一次结算；异常/超时/取消保留全额 hold（可能多计但不漏计），实际用量高于预留时 fail-closed 记录真实值并阻止后续。`card_stage_generation.py:668-895` 把 reserve 放在启动前、用条件锁/`Event` 处理并发、超时、撤销、结算失败并抑制文本；HostBinding 由 host 解析，卡片只能传白名单采样参数/消息，禁 model/key/URL 等覆盖，输出限长限 token。它已是可用的高保证核心，后续接线不要改为宽松回退。
- **只读能力与同意分层。** `card_stage_gateway.py:285-348,364-403,796-825` 用随机 bearer、库中仅存 digest、短 TTL、绑定 character/session、每次 resolve 重算脚本 fingerprint/全局开关，读取无写副作用（专门避免 `effective_for_character` 懒撤销写），投影限制消息/字节/书条目且排除 secrets/prompts/extensions。`card_script_grants.py` 默认全局关闭+显式 fingerprint 同意+卡变动使同意过期；`card_stage_bundle.py` 仅返回启用脚本且 `executionEnabled:false`。这些值得保留，且当前构建中真正生效的只是这条保守只读面。
- **内容/版本/写权限的既有防线。** 插件 Ed25519 签名覆盖规范化 manifest（含所有文件哈希）、ZIP 预扫描/大小/路径/符号链接/重复项、内存校验后才写盘、失败回滚并保留旧版；本次验证官方包与源码一致。核心 `security.py` 分字段 AES-GCM/AAD、导出脱敏与字段级敏感键识别保留；新卡代码未见把密钥发进沙箱，`HostBinding` 无凭据。
- **SQLite 事务与恢复。** 核心 WAL/FK、短事务、媒体 job token/attempt fencing、Stage tick 幂等及事件/快照/投影同事务、未完成 tick 启动作废、记忆 outbox 的租约+attempt+token 条件完成与迟到失败不覆盖（`memory.py:390-541`）都是可靠资产；旧审计担心的向量双写在当前 HEAD 已见原子认领/续约校验，不应回退成无租约后台写。
- **辅助能力失败不拖垮聊天。** 摘要、自动媒体、记忆、ledger 均被放在旁路并降级纯文本/关键词；方向正确，只需把静默失败变成低敏计数/告警和可显式重试/补偿，不要因噎废食改成强耦合主路径。

## 8. 给 RFC phase2 的建议顺序

1. **先定发布面与协议单一事实源。** 把 Card Stage generation 后端定义成“默认启用但 UI 未接”“默认关闭需显式实验开关”之一；同步 facade/gateway 的消息数与字符数并做真实 HTTP 合约测试，清除 STATUS 中已被 HEAD 否定的结论。
2. **给原生 Stage 真正边界或诚实降级文档。** 若要继续独立发布插件，给只读投影/事务/settings/ledger 明确公开接口和版本，收回直接 `connect` 与私有符号依赖；短期做不到就明确它是同仓特权模块，不再以 `StageHost` 宣称窄 ABI，更不要引入第三方后端。
3. **用一个归属清晰的迁移/生命周期层。** 统一运行时表登记、schema 版本与升级/恢复测试，明确 reset/backup 对卡脚本同意、宏变量、配额和租约的保留；为 lease 表与内存租约增加 TTL 清理，为 settled reservation 定保留窗口，防只增不删。
4. **随后修运行时收尾。** SSE 增加关闭/重置哨兵并捕获本地 hub；HEAD 不进入流；把可取消传输或进程隔离用于付费调用，join/超时返回可观测状态而非吞掉。媒体创建的去重/预算检查纳入同一事务。
5. **最后做结构与体验清理。** 统一错误包和缺失/冲突状态码，移除 `chat_blocks` 反向依赖，收敛事务模板与配置默认；拆 `build_context/do_GET` 等热点时保留原子账本/提交语义，不做无行为收益的机械分文件。

## 9. 验证范围与复核命令

| 复核（均只读源码/内存/桩，不连接生产、不启动服务） | 结果 |
|---|---|
| AST 导入解析、Tarjan、含 2 动态边可达性 | 52 模块、128 静态边、2 动态边、1 个非平凡 SCC（chat_blocks/chat_media）；默认入口静态可达33、加动态49；仅 migrate/http_server/store 不达 |
| AST 规模/分支/参数、同类事务与默认值比较 | 上列模块与热点；两份 `DEFAULT_STAGE_CONFIG` 51 叶键全等；Stage 17 条跨层边、72 处直接 connect（6 文件）；main AST 对全局 `STAGE` 属性访问56处 |
| `sqlite3.connect(':memory:')` 载入两个静态 schema 并查 `sqlite_master` | 核心21表/18显式索引；Stage SQLite报告25个表项（19普通+FTS虚拟+5影子）/15显式索引，另运行时 control 未计入 |
| `card_stage_generation` 纯函数/内存探针 | 16,001 字符单消息 `message_too_long`；总计64,005/71,152 `input_too_long`；open+revoke 5 个网关租约仍留 `_leases` 5 项（未调用任何数据库/网络） |
| `backend.plugins.verify_manifest_signature` 只读验签＋zip逐文件比对；当前 `dist/assets` 检索；`git show --stat HEAD` | 官方 stage zip 签名对固定公钥有效，18个后端源文件字节一致；构建含租约/快照/绑定/用量字符串，无 `/generate`、`/runtime-bundle`、`generateRaw`；HEAD 仅改 facade/文档/工具，未改后端常量 |
| **未做** | 未运行 unittest/E2E/性能或故障注入；未读真实数据库、auth.json、主密钥、真实上游；未测某台主机实际部署/启用状态。F1 为纯函数已复现的契约差异；F4 为静态+桩已证实的保留行为；取消/超时、SSE 与并发后果为代码路径已证实、触发频率未压测的风险。 |
