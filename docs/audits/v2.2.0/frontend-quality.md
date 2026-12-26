# v2.2.0 前端与代码质量审计

> 范围：`src/**`、`plugins/stage/frontend-src/**`、`plugins/stage/frontend/{main.ts,StagePluginShell.vue}`、Vite/TS、依赖与产物。静态只读，未 build/改码/动态复现。**无充分 P0；7 P1、8 P2**。无 `.git`，产物仅哈希/时间旁证。

## 1. 依赖与状态地图

| 边界 | 职责、来源与假设 |
|---|---|
| 宿主 Pinia A | `src/main.ts:14-23`。`app` 视图/启动；`session` 会话/消息分页；`chat` 生成/上下文；`settings` 外观/模型/配置/阶段；`catalog` 角色/世界书/预设/记忆；`plugins` 原生插件/ST；`import`/`toast` 局部 UI。`app.load`（`stores/app.ts:23-38`）从 `/api/bootstrap` 灌入；各 store 自更新，跨 store 动作内取 `useXStore()`。 |
| 舞台 iframe，Pinia B | `plugins/stage/frontend/main.ts:18-27` 自建 Pinia，从宿主源码再实例化 `app/session/chat/settings/catalog/import/toast` 及 `stage/worldStage/stageCast`；`app.load()` 再取 bootstrap。A/B 不共享、不订阅；共享面仅 SQLite、IDB `itavern-cache`、`__itavernRenderStats`。 |
| 世界/卡片舞台 | `StagePluginShell.vue:50` 只挂 `StageCardView→worldStage/stageCast`；`stage.ts` 仅供测试钩子，`StageView.vue`、`WorldStageView.vue` 无入口引用。 |
| ST 兼容 iframe | `StCompatWorkspace.vue:346-357`：`sandbox="allow-scripts"` 不透明源，无同源 Pinia/DOM；nonce、`event.source`、`postMessage` 白名单快照/事件，设置独立持久化。 |

API：`api/get/post/patch/del`（`services/api.ts:22-38`）只收发 JSON，无超时/`AbortSignal`，泛型默认 `any`，非 2xx 拼 `error/detail`。`streamChat`（`57-105`）用 SSE `delta/reasoning/usage/done/error`；`useSSE.ts` 无调用。舞台设置、试聊、导入导出直接 `fetch`，绕过共享解析。

## 2. P1

| ID | 证据 | 影响与建议 |
|---|---|---|
| P1-1 双 Pinia 回写旧设置 | `settings.ts:96-105,220` PATCH 全量含 `stage`；`StageSettingsPanel.vue:33-40,76` 在 B 保存；A 不刷新；`repo.py:634-641` 顶层替换 `stage`。 | 舞台改路由/预算后，宿主改外观的防抖保存用启动旧值覆盖 DB。应改窄 PATCH/版本 CAS，iframe 关闭时重取，未编辑字段不回传。 |
| P1-2 世界 SSE 溢出/EOF 不重连 | `worldStage.ts:163-215`：溢出 `180` 行 abort 后 return；catch `211-213` 见 aborted 返回；正常 EOF 也不重连。后端 `stage/service.py:41,59-68` 队列 2048，满则断流。 | 补洞后停旧游标，`connection` 或仍 open，须重选。外层循环区分主动断开/溢出，EOF 同退避重连。 |
| P1-3 生成中切会话丢片段 | `chat.ts:92-133,258-264`：切换先 abort 再 `selectSession`；finally `127` 行才 `persistFinished`，其 `68-71` 行查当前 `activeId/messages`，旧目标查不到即返回。 | 用户消息已存，助手草稿/片段丢失。生成/落库捕获发起 `sid` 与目标，写回原会话；仅当前会话才刷视图缓存。 |
| P1-4 世界会话乱序串场 | `worldStage.ts:217-224` await detail/events 后不验 `sid===activeId` 即写状态并开流；`109-111` calls/memory/costs 也无守卫。旧 `stage.ts:307-313` 有校验。 | 快点 A→B，慢 A 可覆盖 B 并开流。用序号/AbortController，await 后验 sid，丢弃过期结果。 |
| P1-5 乐观回滚比较失效 | `worldStage.ts:245-270` 用 `runtime.value.pacing === optimistic`；深层 ref 返回代理，不等于原始对象。Node 实测 `VUE_REF_NESTED_STRICT_EQUAL false proxied true`。 | HTTP 失败的 `auto.start/stop/tick.manual` 不回滚，残留假运行/暂停，pending 丢失。按序号/字段回滚，不比代理。 |
| P1-6 ST 桥漏流式/编辑/swipe | `StCompatWorkspace.vue:272-303` 只 watch `[activeId,messages.length]`；`chat.ts:154-155` 先 push 空助手，`104` 行仅改文本，完成 `replaceMessage` 不改长度。 | 空助手入列即发 `message_received` 空快照，随后增量、落库、编辑、swipe 均不通知，扩展呈空白/陈旧；多数声明事件未实现。监听候选正文签名并节流，或由 chat 发事件。 |
| P1-7 引擎选择无效果 | `StageSettingsPanel.vue:121-128` 提供 `card/world/legacy`；入口只挂 `StageCardView`，`166-170` 行始终建 `world`；`show.py:438-439` 也强制 `world`。 | 选 card/legacy 无效果，备用视图不可达，`stage.ts` 仅因钩子存活。只展示真实引擎或真正路由，否则删/标不可用。 |

## 3. P2

| ID | 证据 | 问题与建议 |
|---|---|---|
| P2-1 严检被 `any` 穿透 | `tsconfig.json:8,14,17-18`：`strict` 开，未使用检查关、`skipLibCheck`；插件配置重复纳入宿主。TS AST 显式 `any` **287**：宿主 **89**、舞台 **198**。`StageBackstage.vue` 80、`worldStage.ts` 63、`StageCardView.vue`/`WorldStageView.vue`/`api.ts`/`types.ts` 各 15。 | typecheck 通过不代表契约正确；世界状态几乎 `ref<any>`，字段漂移无感。先补 Stage/API 类型，逐步去 `any`，开未用检查/lint。 |
| P2-2 API/流边界偏脆 | `api.ts:14-18,93-104`：对象 `detail` 成 `[object Object]`；无 `done` 的 EOF 仍 `onDone({})`，截断误判完成。`ConfigsPanel.vue:71-98` 试调用缺序号/取消，切配置后旧响应写新面板，音频 URL 卸载不回收。`backend/main.py:1012-1051` 写失败才见断连。 | 统一错误与 SSE 终态，截断抛错标 stopped；试调用复用 helper/AbortSignal/代次校验并清 URL；代理轮询断连或可取消阻塞读，勿让沉默上游拖住 Stop。 |
| P2-3 “已连接”多源 | `ChatComposer.vue:10,31,37-40`：按钮查 `settings.connected`，Enter 无条件 `sendMessage`；`chat.ts:55-58` 只查任一有效配置。`settings.ts:118-122` 中失效 `activeConfig` 使 `connected=false`，`activeChatConfig` 却回退有效项。 | 按钮禁用并提示未连接，键盘仍可发送。统一 `usableChatConfig` 供三处共用。 |
| P2-4 切会话露旧消息/无回滚 | `session.ts:46-70` 改 `activeId` 未清空 `messages`，至 IDB/网络返回才替换；`MessageList.vue:85,103` 旧数组非空即渲染。`chat.ts:210-216` 编辑先改本地再 PATCH，失败不回滚；`43-53` 上下文只靠布尔 loading、无代次。 | 新会话暂挂旧消息，可误交旧 id；补 `messagesSessionId`/占位、失败回滚、上下文按 sid/序号丢弃过期响应。 |
| P2-5 就绪判断漏总开关 | `settings.ts:78-84` 只验 character/narrator 配置；`StageCardView.vue:120,139,166-170` 允许创建；`show.py:416-434` 要求 `stage.enabled`。 | 停用后路由仍在，前端称就绪，提交才报错。`readyForStage`/按钮同纳入 enabled。 |
| P2-6 离线非只读，错误页近死分支 | `stores/app.ts:41-51` 失败仍设 `loaded=true`；`App.vue:106` 的 `error&&!loaded` 错误页不可达，仅 `126` 行横幅；未锁写操作。 | 横幅称只读，但仅部分发送禁用，编辑等以未捕获拒绝失败。统一 `offline` 标志，或保留重试错误页。 |
| P2-7 死状态/生命周期 | 无引用：`useSSE.ts`、`StageView.vue`、`WorldStageView.vue`、`lastAssistant`（`chat.ts:28-32`）；`stage.ts:38,334-346` `inView` 非响应式；`worldStage.ts:70-75` `liveVisible` 算了 cursor 却不用。`settings.ts:57,101-105`、`toast.ts:9-17` 无 flush/卸载清理；旧 `stage.ts:279,395` 睡眠/刷新定时器不可取消。 | 删或标仅测试；钩子以 `import.meta.env.DEV`/显式 E2E 开关隔离。防抖加 `flush()`，退避用可中止 timer。正向：`App.vue:70-72`、`StCompatWorkspace.vue:307-311`、`StageCardView.vue:263-272`、`WorldStageView.vue:109`、`StageBackstage.vue:27-44` 均对称清理；列表/记忆图有请求序号。 |
| P2-8 ST 静默失败/上下文有限 | `StCompatWorkspace.vue:242-245` 吞保存异常；`144-154` 只发当前已加载消息，启动仅 120 条（`session.ts:61`），角色/图片仅白名单子集。 | 扩展误以为已保存，长对话缺早期历史且无提示。回传 ack/错误；明示上限，约定分页/全量只读 API。 |

## 4. 验证、依赖与构建证据

- **类型检查**：`npm.cmd run typecheck` → `> vue-tsc --noEmit`，退出码 **0**，无诊断；`npm.cmd run typecheck:plugin-stage` → `> vue-tsc --noEmit -p tsconfig.plugin-stage.json`，退出码 **0**，无诊断。未 build。
- **规模**：TS/Vue **61 文件、12,458 行**（宿主 47/7,041；舞台含 shell 14/5,417），另 3 个 CSS 2,149 行。最大 `.vue`：`StageBackstage.vue` 1,720（脚本 995、`summarizeEvent` 110 行、80 个 `any`）、`PluginCenter.vue` 825、`StageCastView.vue` 546、`StageCardView.vue` 528；数值转换/标签映射在 `StageBackstage`、`WorldStageView` 重复，宜抽类型化纯函数。
- **运行时/JS 依赖**：Node `v24.17.0`、npm `11.13.0`、Python `3.10.6`。`package.json:3` = `2.1.0`，13 项依赖均 `^`，缺 `engines`/lint/格式化脚本。`package-lock.json` v3、148 条（含根），147 个 resolved 全有 integrity，均指向 `registry.npmmirror.com`；`npm ls --depth=0` 的 13 项实装同 lock：vue 3.5.48、pinia 4.1.1、vite 8.4.6、typescript 6.0.3、vue-tsc 3.4.4、shiki 4.8.2、markdown-it 15.2.1、idb 8.0.4、@tanstack/vue-virtual 3.14.4、@vitejs/plugin-vue 6.1.2、@types/node 26.6.12、@types/markdown-it 14.2.0、playwright-core **1.66.1**（声明 `^1.55.0`）。锁完整为加分项；镜像集中、缺 engines/审计需发布门。Python `requirements.txt:3-4` 仅 `aiohttp>=3.9,<4`、`cryptography>=42,<52`，缺精确锁/哈希/constraints/pyproject，非可复现构建。
- **包版本与产物**：项目 2.1.0；`plugin-packages/stage-2.0.0.itavern-plugin.zip`（2,421,941 B，SHA-256 前缀 `c7233d1316bb8371`）的 `plugin.json` 却为 **2.0.0**、apiVersion 1、356 条目；无 zip 脚本，UI 报旧版。**内容不旧**：归档 `frontend/assets/index-_kedku2F.js`、`index-BqylNnuj.css`、`frontend/index.html` 与当前 `plugins/stage/frontend-dist` 同 SHA-256 前缀 `dbfaa87b8663fe32`、`4119b8bfb501c985`、`6bb9c43e873a9b64`；17 个 archive backend 与 `plugins/stage/backend` 全同哈希。版本须单一来源，构建/打包/校验入脚本。宿主入口 `dist/assets/index-DIM34Y48.js` 晚于源码（UTC 15:02:48→15:10:20，含 `v-offline-banner` 等标记）；舞台约 14:08:56Z→入口 14:10:00Z。无 Git 未 build，仅旁证，非同步证明。
- **包体**：宿主入口 JS 510,333 B（gzip 168,648）、CSS 215,627 B（gzip 36,848）；舞台 JS 403,370 B（gzip 139,318）、CSS 294,133 B（gzip 50,234）。各 337 个 asset、原始合计 10.94/10.92 MB，大量重复 Shiki 资源；`vite.config.ts:19`、`vite.plugin.config.ts:18` 把告警阈值抬到 1600/2000，应以 bundle 预算报告代替抬阈值。
- **测试钩子/密钥面**：`src/main.ts:20-23`、`plugins/stage/frontend/main.ts:23-27` 无条件挂 `window.__itavern`；两 iframe 各自 window，形状不同：宿主含 `plugins` 无 `toast`，舞台含 `stage/worldStage/stageCast` 无 `plugins`。钩子暴露整个 settings，而 `repo.py:595-605` 返回解密 `providers[].apiKey`；同源脚本可读，测试耦合实现。应只在显式 E2E 构建启用最小夹具。

## 5. 正向保留与接口清点

保留：Markdown `html:false`、富文本白名单双净化、外链 `noopener`、图片 `no-referrer`，`v-html` 只消费净化结果（`utils/markdown.ts:34,99-125`、`utils/safeHtml.ts:197-205`、`MessageContent.vue:30`）；ST iframe 非同源并校验 `event.source`/nonce/结构，不泄密钥；安装校验 SHA，媒体异步 202、统一 `{error,code?,detail?}`，`parseJson` 接受所有 2xx。

前端无引用的后端路由：`/api/health`、`/api/models/types`、`/api/import/recent`、`/api/stage/costs`、`/api/stage/maintenance`、`/world/debug`、会话 `/state`、`/media/process`。或供测试/外部用，宜标用途或加契约测试，勿直删；`/api/models/types` 最易漂移，前端 `constants/models.ts`、`constants/providers.ts` 已复制后端默认。
