# v2.1.0 测试基线（v2.2.0 审计）

## 口径与快照

- 2026-12-26 12:17:46（UTC+8）起表，封装时总耗时 1305.7 秒。Node v24.17.0、npm 11.13.0、Python 3.10.6、Edge 159.0.4402.78；`PYTHONIOENCODING=utf-8`、`PYTHONDONTWRITEBYTECODE=1`。仅回环临时库与 mock 上游；无生产访问、无构建、无源码修改。
- 为避开脚本对 `screenshots/` 及根报告的写入，在系统临时镜像顺序执行：起测复制源码、配置、工具与 `dist` 共 870 文件，逐字节 0 差异；`node_modules` 只读联接。下表命令 cwd 均为镜像根；退出码、墙钟与原始日志见 [logs](logs/) 与 [executions.jsonl](logs/executions.jsonl)。
- **仅代表起测快照。** 收尾核对原目录 114/128 文件哈希一致，14 个已被并行整改修改（如 `backend/test_models.py` 12:34:29、`tools/vue-card-test.mjs` 12:38:12），见 [integrity-check.txt](logs/integrity-check.txt)。不是测试写入，也不是整改后验证。

## 已执行套件

耗时是外层墙钟秒；Python 自报时间另注。非零退出、超时均不算通过。

| 套件／实际命令 | 结果 | 通过/失败 | 耗时 | 关键输出 |
|---|---:|---:|---:|---|
| `npm.cmd run typecheck` | 退出0 | 通过 | 8.077 | stderr 空 |
| `npm.cmd run typecheck:plugin-stage` | 退出0 | 通过 | 10.553 | stderr 空 |
| `python -m unittest backend.test_backend backend.test_models backend.test_security backend.test_plugins backend.test_st_compat` | 退出1 | 89 / 1 | 52.899 | `Ran 90 tests in 51.626s`，1 failure |
| `python tools/run_plugin_tests.py` | **超时** | 已见72通过 / 0失败，未结束 | 240.795 | 240秒终止；最后启动 `test_single_transaction_commit_projection_idempotency_and_version_fence` 无结果 |
| `python tools/run_plugin_tests.py test_stage` | 退出0 | 19 / 0 | 21.475 | `Ran 19 in 20.591s OK` |
| `python tools/run_plugin_tests.py test_stage_archive` | 退出0 | 4 / 0 | 10.388 | `Ran 4 in 9.255s OK` |
| `python tools/run_plugin_tests.py test_stage_cast` | 退出0 | 6 / 0 | 8.477 | `Ran 6 in 7.700s OK` |
| `python tools/run_plugin_tests.py test_stage_cast_lazy` | 退出0 | 7 / 0 | 8.217 | `Ran 7 in 7.415s OK` |
| `python tools/run_plugin_tests.py test_stage_media` | 退出0 | 5 / 0 | 12.808 | `Ran 5 in 11.980s OK` |
| `python tools/run_plugin_tests.py test_stage_memory` | 退出0 | 7 / 0 | 10.521 | `Ran 7 in 9.591s OK` |
| `python tools/run_plugin_tests.py test_stage_show` | 退出0 | 10 / 0 | 24.317 | `Ran 10 in 23.663s OK` |
| `python tools/run_plugin_tests.py test_stage_world` | 退出0 | 22 / 0 | 165.900 | `Ran 22 in 165.288s OK` |
| `node tools/vue-e2e-test.mjs` | 退出1 | 12 / 7 | 75.501 | `12/19 steps ok` |
| `node tools/vue-perf-test.mjs` | 退出0 | 13 / 0 | 16.303 | 默认50,000消息，库18.6MB；`13/13 steps ok` |
| `node tools/vue-world-test.mjs` | 退出1 | 0 / 10 | 88.128 | `0/10 steps passed` |
| `node tools/vue-card-test.mjs` | 退出1 | 7 / 4 | 19.284 | `7/11 steps passed` |
| `node tools/st-compat-test.mjs` | 退出0 | 9 / 0 | 8.012 | `9/9 steps passed`，fixture后端、假GitHub 4次调用、零错误 |
| `node tools/group-chat-observation.mjs` | 退出0 | 11 / 0 | 10.055 | 全部勾通过；3轮、13次后端到本地mock上游调用；离线HTML经Edge复验 |
| `node tools/vue-world-perf-test.mjs` | **超时** | 未取得结果 | 240.949 | 默认10,000事件；stdout/stderr 均空，不计通过 |

全量插件超时后按模块拆分：8 个模块共 **80 通过、0 失败**，墙钟合计约262秒。全量超时源于聚合时限，非单测失败；`test_stage_cast`、`test_stage_cast_lazy` 已含在模块结果。超时后按路径/PID复查，无残留。

### 未通过及重要 stderr

- **核心 unittest**：唯一失败 `ModelConfigBackendTests.test_live_resolution_for_chat_and_stage_snapshot`：创建 stage 会话期望200，实际404 `plugin_not_installed: stage plugin is not installed`。stderr 另有 `ResourceWarning: unclosed event loop`。
- **经典浏览器**：7红步：角色库开场白实际 `undefined`（期望“雨下大了。你来得正好。”）；撤销会话删除等 `.v-conv-select[data-id=""]` 超时；配置工作区 `'data' !== 'stage'`；类型化预设、保存配置、六类模型试调用、配置切换/撤销因 `data-config-tab`／`data-config-id="undefined"` 超时。stderr 有失败汇总及两条 `ERR_NAME_NOT_RESOLVED`，后端 stderr 为空。六类模型后端单测通过，该端到端验收未走通。
- **旧 world 浏览器**：首步等待 `.settings-tab`“剧情推进”超时，随后无 `.ws-tab[data-id="stage"]`，工作台、记忆/账本/媒体/归档/响应式全红，末尾 `/api/stage/sessions` 404。指向旧独立UI定位器及未装插件；不计产品故障，也非现行world UI门禁。
- **默认故事卡**：前7步（插件安装、选角、净化开场、手动一拍、玩家行动、模型路由）通过；第8步自动推进等iframe条件8秒超时。其后实际状态 `waiting_player`、期望 `paused`，沉浸卡缺停止后最新叙述，末步 `fetch failed`。后三步或为首错连带，未判根因；错误在 stdout，stderr 空。
- **world 性能**：到点终止无输出，10k事件挂载、滚动、回放、重载预算未验证；无证据定位阶段。harness 报一子进程未终止，复查无残留。

### 未执行与脚本登记

- `node tools/vue-stage-test.mjs`：Lead 叫停后**跳过**，不计结果。
- `tools/smoke-test.mjs` 按要求不运行；`package.json` **无 smoke 脚本**。现有 `test:legacy:backend`→`server.test_backend -v`，以及 `test`、`test:perf`、`test:backend`、`test:models`、`test:cast`、`test:stage`、`test:world`、`test:show`、`test:memory`、`test:archive`、`test:media`、`test:card-e2e`、`test:group-chat`、`test:plugins`、`test:st-compat`、`test:st-compat-backend`。`test:all` 含会改 `dist` 的构建，未运行；`test:backend` 不含 `test_st_compat`。`fullstack-test.mjs` 不在候选，未运行。

## 缺口与优先级

以下为**未覆盖/未取证风险**，不是已发现缺陷。

1. **P0｜默认卡自动推进/取消/刷新**：自动推进即红，停止取消、无正典/草稿残留、恢复、重载缺现行iframe绿灯。风险为重复调度、取消后仍提交残留内容或卡死；先区分时序脆弱、选择器漂移与真实回归。
2. **P0｜经典链路、配置与六类模型UI**：开场白、删除撤销、具名配置、六类模型UI试调用现测失败，后端绿灯不能替代端到端。风险为经典会话/恢复、设置重构回归漏放；核心unittest插件前置需对齐契约，不能靠放宽断言处理。
3. **P1｜进程故障、断网、重试去重**：已有重启恢复、崩溃清理、提交幂等、周期回收、嵌入降级、安装回滚等模拟。缺真实强杀、流中断连/半截SSE/上游超时、重复提交、浏览器重连、跨重启续跑。风险为重复消息/扣费、孤儿锁、半提交草稿。
4. **P1｜迁移回滚与备份恢复**：已有旧库/JSON迁移、凭据原子迁移、导入回滚。缺迁移中途失败后的回退/前滚、备份→恢复全量闭环（SQLite、媒体、向量、轮换密钥）、磁盘满/库损坏演练。风险为升级失败难救库、密钥错配或恢复漏项。
5. **P1｜插件竞态与现行world UI**：后端已有重启装载、损坏注册表fail-closed、失败回滚。缺活动SSE/自动播放中杀宿主或插件、并发安装/禁用/卸载、iframe重载重连，以及现行world记忆/账本/媒体/分支归档浏览器回归（旧套件0/10）。风险为半启用、孤儿任务、前端退化被后端绿灯掩盖。
6. **P2｜ST真实语料与归一化**：浏览器兼容仅fixture、假GitHub；后端仅URL、静态扫描、归档、回滚等合成用例。缺真实第三方扩展/角色卡语料、异常归档回放、样式交付及真实导入归一化基准。风险为9/9高估现实兼容面，误放行或静默丢字段。
7. **P2｜记忆权限与降级跨层验证**：后端已覆盖秘密隔离、可见性、会话隔离、嵌入降级与重排失败。缺真实HTTP/UI多角色并发检索与跨会话越权探针、嵌入/重排不可用时可见降级与积压恢复。风险为权限/降级只在集成边界失效。
8. **P2｜长时性能与套件时限**：经典50k消息13/13通过；world 10k超时无结果。保留全量插件入口但分模块记时，为world性能设分阶段超时（播种、加载、滚动、回放），否则难发现虚拟化或内存退化。
