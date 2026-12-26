# v2.1.0 后端架构与代码质量审计

2026-12-26；只读审计 `V:\deepseek\lin-tavern`，版本 `package.json`＝2.1.0。范围：backend 核心、Stage 后端、tools。未启动服务、未导入 `backend.main`、未改应用/测试、未跑测试。仅用 Python AST、源码检索、`:memory:` SQLite 和纯函数桩探针。级别：P0 数据丢失/权限失守；P1 已证实的正确性、恢复或基本边界缺陷；P2 一致性、维护性及未量测风险。

## 结论

未发现可证实的 P0。当前最该处理的是三个 P1：Stage 并非受约束的插件边界；记忆向量队列可能双写；媒体僵尸任务回收谓词因混用时间格式而失效。其后是已发生的参数适配偏差、无版本的 DDL 治理、停机/SSE 清理，以及路由和死代码。规模大本身不是缺陷；下面把“代码已证实的路径”和“需压力测试/线上观测的后果”分开。

## 优先级发现

| ID | 级别、判定 | 发现与证据 |
|---|---|---|
| F1 | P1；结构已证实，越权后果未演练 | **Stage“插件”实为与核心双向耦合的特权运行时。** `backend/plugins.py:115-123,581-594`只允许 stage 后端，并把安装目录挂到 `backend.__path__` 后导入 `backend.stage.service`；`plugins.py:525-535,556`和 `main.py:29-31,1068-1105`靠模块全局 `STAGE` 发布服务，`main.py` 对 `STAGE` 有 51 处属性访问（AST，含中间属性）。反向边并非仅公开接口：`stage/service.py:13-14`、`store.py:11-13`、`memory.py:18-19`、`archive.py:13-14`直接取核心连接、事务、`jdumps`和 `model_runtime`；`cast.py:12-13`甚至取 `entity_kind` 私有符号及私有 SQL 命名，`cast.py:186,299,343`直接查核心 `characters`，`cast.py:387,412`经 repo 改核心列。核心也漏出 stage：`database/schema.sql:29`有 `characters.stage_actor`，`database/connection.py:52-58`为它迁移，`models/defaults.py:9-60`完整携带 stage 默认配置。`capabilities` 只在 `plugins.py:176-184`做正则校验，不授权任何能力；校验只用包内自带的文件哈希，无签名信任根（`tools/package_stage_plugin.py:76-103,146`），只能防损坏，不能证明发布者。故任何通过校验的 stage 包都拥有核心全部权限；换实现必须改核心。 |
| F2 | P1；竞态由代码证明，未压测复现 | **向量 outbox 没有原子认领。** `stage/memory.py:365-427`先读 pending/retry，随后无锁地在线程里调用 embedding；成功后按 memory_id 无条件写 done，`memory.py:429-443` `_fail_jobs` 也按原始 attempts 无条件写 retry/failed。后台路径 `show.py:246-272`经 `asyncio.to_thread` 调用；手动 `main.py:602-604 → service.py:843-844`却直接调用同一方法，`service.py:818-820`又可随时 kick。两个请求可同时读到同一 job：都成功＝重复计费、尝试次数重复累加；一个成功一个失败＝队列被旧失败覆盖，而成功向量仍留在行内，形成“有向量但失败/重试”的不一致。应把认领/租约/完成写成带状态守卫的条件更新。 |
| F3 | P1；谓词错误已用内存库复现，未碰生产库 | **崩溃后的 generating 媒体可能长期无法回收。** `database/connection.py:17-18`生成带本地偏移、`T` 分隔的 ISO 时间，`stage/media.py:228`却用 `updated_at < datetime('now','-10 minutes')`；SQLite 后者是 UTC、空格分隔。ASCII 中同日 `T` 大于空格，偏移也不参与比较。本机 +08 实测：应用时间 `2026-12-26T10:23:07+08:00`（两小时前）不满足 `< 2026-12-26 04:13:07`，选出 0 行。`show.py:305-312`的维护扫描会判定过期并 kick，但执行 `media.py:228`的 worker 仍不回收，`retry` 也只接 failed/cancelled（`media.py:187-196`）。这是确定的恢复路径缺陷；改存 UTC 规范值或用 `julianday()` 等解析比较。 |
| F4 | P2；纯函数探针已证实 | **双模型运行时已产生真实漂移。** `stage/gateway.py:50-97`自行合并/限幅 chat 路由，而 `services/model_runtime.py:231-286`另有一套；gateway 的 `_preset_effective`（`gateway.py:37-48`）全仓仅声明处出现。媒体适配同样自建白名单：`media.py:68`把请求参数存成 `negative_prompt`，`:244`原样交给 `invoke_image`，但 `model_runtime.py:534`只读 `negativePrompt` 或已保存默认值。桩探针：传 `negative_prompt=blurry` 后上游 body 为 `None`；传 `negativePrompt=blurry` 才得到 `blurry`。另 `models/defaults.py:9-60`与 `stage/contracts.py:17-73`整段复制，实测三份默认字典目前完全相等（含 51 个叶键），但已需双改。 |
| F5 | P2；事实已证实，容量/备份后果未量测 | **模式演进靠脚本顺序，无版本账本，备份不统一。** `connection.py:44-45,50-64`和 `stage/store.py:52-73`都是先跑全量 schema 再手写补列，全范围没有 `user_version`/迁移表。`stage/memory.py:169-173,200`在业务代码里再次建 `stage_memory_embedding_control`，它既不在 `stage/schema.sql` 也不在 `store.py:24-32` 的 `STAGE_TABLES`；当前靠 FK 级联和 JSON 回退工作，但按清单建库/清库已不完整。内存库统计：核心 18 表、13 个显式索引；Stage 声明 19 表（含 FTS5，另有 5 个 SQLite 影子表）、15 个索引。`store.py:456-458`每拍同时写 `stage_sessions.state_json`、`stage_snapshots.state_json`、`stage_world_snapshots.state_json`，每份都含世界全量；磁盘放大和快照增长是待测量的架构风险，不是已证实故障。正常运行时 `BACKUPS_DIR` 只被 mkdir（`connection.py:41`、`repo.py:320`）；在线 SQLite backup 只在 `tools/secrets_cli.py:93-103,293`轮换密钥前执行。核心 `export_state` 只导出 providers/presets/configs（`repo.py:2362-2385`），Stage 导出只接 world 引擎（`archive.py:143-183`），缺一个统一恢复点。 |
| F6 | P2；取消机制确定，时序后果属风险 | **线程任务不能被协程取消，停机超时被吞。** `show.py:262,374,395`把同步模型调用交给 `asyncio.to_thread`；取消外层 Task 不会停正在执行的 urllib 请求。删除只 cancel Task 随即删 session（`show.py:723-732`）；停机取消 index 任务后不等待，media 最多等待 5+1 秒（`show.py:686-709`），`service.py:1139-1154`再吞超时并停 loop。结果可能是取消/删除后仍完成付费调用，只是 DB 更新落空；若与 `reset_all`（`service.py:1125-1137`）重叠，还会增加锁竞争。`store.py:559-566` `clear_all` 吞所有 `OperationalError`，也使部分清空不可见。需要可取消传输或进程隔离及明确 join 超时错误。 |
| F7 | P2；代码路径已证实，未运行连接复现 | **SSE 没有服务端关闭协议。** `main.py:920-977`在本地队列等待 12 秒发 ping；插件停用时 `plugins.py:547-565`只 `shutdown` 并 drop presence，不向订阅者投递关闭哨兵，循环不会因 STAGE 变 None 而退出。`finally` 的 `STAGE.hub.unsubscribe`（`:977`）还可能因全局已被清空而抛 `AttributeError`。另 `do_HEAD` 直接转 `do_GET`（`:281-282`），HEAD 命中 stream 也会写 hello/重放并长驻，绕过 `_send` 的 HEAD 保护（`:81-82`）。正常客户端断开可被写失败发现，订阅先于重放、缺口回库补齐是应保留的。 |
| F8 | P2；已证实 | **API 语义和模块归属不一致，存在已无调用的代码。** 删除不存在资源时，characters/books/presets/messages/sessions/providers 等返回 200 加 `removed:false/null`（`main.py:829-858`），config 却 404（`:841-845`），stage session 404（`:824-827`）。全仓（含构建产物）除定义外查不到的入口：`/api/stage/costs`、`/api/stage/maintenance`、`/media/process`、`/world/debug`，可能留给外部运维，不能据此直接删。仅声明处出现的辅助：`gateway._preset_effective`、`model_runtime._body_common`、`repo.json_loads`、`memory.retract_memory`、`plugins.installed_record`；`get_media` 仅测试用。`main.py:29-31`在导入时实例化 REPO，处理器读全局且 `create_server` 重写它们，同进程无法安全容纳两个实例。Stage 遗留 `SessionActor`（`service.py:86-667`）与新 `ShowActor`（`show.py:761-1116`）各有一整套 runner/取消/状态机，是后续修复容易漏改之处。 |

## 依赖图与 AST 度量

**口径。** 用 `python -B -` 的 AST 脚本解析 Import/ImportFrom，并按运行时包名把 `plugins/stage/backend/stage/*.py` 映射为 `backend.stage.*`，另计 `importlib.import_module` 的 2 条动态边；未把 `STAGE.方法()` 算成导入边。节点 39（含 `server.auth/upstream` 与 tools），边 85，**Tarjan 强连通分量没有 >1 的环**。但子系统并非单向：核心 main/plugins 依赖 stage，stage 又依赖核心/legacy 5 个实现模块（`connection/repo/entity_kind/model_runtime/server.upstream`；18 条句法边，含包对象中间边），所以“零模块环”不等于边界干净。

- 核心入口：`backend.main → {backend.database.repo, backend.plugins, backend.services, backend.services.importer, backend.services.model_runtime, backend.st_compat, server.auth, server.upstream}`；`backend.plugins ⇢ {backend.stage.service, backend.stage.contracts}`（动态）且导入 repo。
- Stage：`service` 出度 9、`show` 出度 13；`world` 入度 8。`service/store/memory/media/archive/cast/show` 都可达核心；`gateway` 和核心 `model_runtime` 均依赖旧 `server.upstream`，新核心仍依赖 legacy 的 auth/upstream。
- 核心全局 fan-in：`database.connection` 12、`database.repo` 11。项目层只有 6 个 tools；其中 `tools/bench_world_seed.py:11-18`手动把 Stage 源码塞进 `backend.__path__`，是耦合的旁证。

**AST 度量。** 非测试 Python 37 个模块、39 类、797 个函数/方法；分支＝定义跨度内 If/循环/Except/IfExp/BoolOp 分量/推导/匹配（含嵌套闭包）；参数不计 self/cls，含 *args/**kwargs。仅列头部：

| 文件 | 物理行 | 文件 | 物理行 |
|---|---:|---|---:|
| backend/database/repo.py | 2787 | plugins/stage/backend/stage/show.py | 1826 |
| backend/st_compat.py | 1223 | plugins/stage/backend/stage/service.py | 1154 |
| backend/main.py | 1128 | backend/plugins.py | 1041 |
| plugins/stage/backend/stage/memory.py | 958 | plugins/stage/backend/stage/world.py | 713 |
| backend/services/model_runtime.py | 707 | plugins/stage/backend/stage/store.py | 566 |

| 函数（定义起点） | 行跨度 | 分支 | 参数 |
|---|---:|---:|---:|
| `migrate_state` · backend/migrate_legacy.py:164 | 334 | 199 | 2 |
| `Repo.build_context` · backend/database/repo.py:1942 | 327 | 175 | 4 |
| `ShowActor._run_tick` · plugins/stage/backend/stage/show.py:1506 | 250 | 159 | 0 |
| `Handler.do_GET` · backend/main.py:284 | 231 | 112 | 0 |
| `Handler._route_post` · backend/main.py:516 | 210 | 105 | 1 |
| `validate_event` · plugins/stage/backend/stage/world.py:318 | 203 | 143 | 2 |
| `WorldShowRuntime.create_session` · plugins/stage/backend/stage/show.py:399 | 200 | 156 | 1 |
| `_js_module_specifiers` · backend/st_compat.py:374 | 164 | 92 | 1 |
| `settle_actions` · plugins/stage/backend/stage/arbiter.py:45 | 161 | 71 | 3 |
| `StageMemoryService.retrieve` · plugins/stage/backend/stage/memory.py:485 | 157 | 108 | 8 |
| `initial_world` · plugins/stage/backend/stage/world.py:158 | 116 | 94 | 13 |

`Repo.build_context`/`ShowActor._run_tick`/`do_GET` 是真正的高分支热点；`main.py` 和 `repo.py` 大在职责混合，但 `show.py:1506-1755`已含预算、提议、降级、记忆、提交多个阶段，后续改动应优先按阶段提取可测函数，而非按行数拆文件。

## 复核证据与结果

| 探针/命令（均为 `python -B -`，只读源码或 `:memory:`） | 结果 |
|---|---|
| AST 导入解析、fan-in/out、Tarjan | 39 节点、85 边、2 动态边、0 个非平凡 SCC；核心/Stage 双向可达；51 个 `STAGE` 属性表达式 |
| AST 统计模块/函数规模、分支、参数；字面量比较默认值 | 37 模块、39 类、797 函数；三份 Stage 默认字典相等，`DEFAULT_STAGE_CONFIG` 51 叶键；均无迁移版本符号 |
| 两个 `schema.sql` 载入内存库后查 `sqlite_master`/`PRAGMA` | 核心 18 表/13 显式索引；Stage 19 表（另有 5 FTS 影子表）/15 索引；控制表不在声明 schema |
| 内存表按 `media.py:228` 谓词筛应用时间 | 实际 +08：两小时前 `2026-12-26T10:23:07+08:00`，截止 `2026-12-26 04:13:07`，选中 `[]` |
| 桩替换 `model_runtime._json_call` 调 `invoke_image` | stage 的 `negative_prompt` → 上游 `None`；核心式 `negativePrompt` → `"blurry"` |
| 源码/构建脚本检索候选死代码和路由，zip 成员逐一比对 | 见 F8；已发布 zip 中 16 个 Stage 后端 `.py` 与源码逐字节相同，清单仅含哈希、无签名 |

未做全量测试、真实数据库/网络调用或并发复现；F2/F6 的最终触发频率需专项压力验证，不应把静态竞态写成已观察到的事故。

## 值得保留与建议顺序

- **保留原子事件边界。** `stage/store.py:322-347,389-463`的 tick 幂等、版本冲突作废、事件/快照/投影同事务，`store.py:276-286`命令幂等及未完成 tick 的启动恢复（`:484-503`）是可靠基础。核心 `database/schema.sql:118-135`的消息主键/序号唯一/FK、`connection.py:25-33,67-78`的 WAL/FK/立即事务应保留；不要把 Stage 改成无约束 JSON 存储。
- **保留安全与资源上限。** `security.py:276-320`的 AES-256-GCM 分字段 AAD 与 `:158-194`原子私钥文件值得保留。`stage/gateway.py:99-210`用 aiohttp 可取消、原样传播 `CancelledError`，`show.py:1152-1170`记录取消/失败调用并立即持久化已用额度，`show.py:125-147`全局并发闸门有效；不要退回同步 chat。`main.py:924,952-977`先订阅再重放、缺口回库，以及插件安装的暂存/校验/回滚（`plugins.py:788-869`）和 `tools/secrets_cli.py:93-103`的 SQLite backup API 都是正资产。
- **顺序。** 先修 F2/F3 并补并发、跨日时钟回归；再给 Stage 明确定义窄接口与独立迁移版本，收回 `cast` 对核心表的 SQL，统一聊天/非聊天的路由解析与参数命名；最后才拆 `show/repo/main` 热点。当前不需要为“插件化”重写已可靠的幂等提交和 SSE 补洞逻辑。
