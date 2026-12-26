# ITavern Architecture（v2.2.0 · 安全凭据/脱敏导出 + 外部可选插件 + 规范化 SQLite）

本文描述当前本地默认架构。旧的单行状态/`assets/app.js` 架构已归档为回退参考（见 `legacy/README.md`）。v0.7 新增独立实时演出模式（阶段 0+1，详见 §7）；v0.8 新增六类模型（chat/embedding/image/rerank/stt/tts）、预设优先合并与「配置」工作区（模型+预设引用），详见 §8，经典/演出旧语义向后兼容。

## 0.1 v2.1.0 ST 兼容扩展（实验层）

- `backend/st_compat.py::STCompatManager` 独立于原生 `PluginManager`：维护 `data/st-compat.json` 与 `data/st-extensions/<id>/`，不注入原生插件执行链。GitHub 归档先校验再解包；`compatibility` 仅静态分类 `ready/blocked`。
- `backend/st_compat_assets/bridge.js` 运行在宿主创建的 `sandbox="allow-scripts"` iframe；postMessage nonce + source 校验；仅暴露文档化 getContext/事件/设置/只读快照子集，不暴露宿主函数、API cookie 或模型/文件能力。
- 支持矩阵、生态抽样及后续适配优先级见 [docs/SILLYTAVERN-COMPAT.md](docs/SILLYTAVERN-COMPAT.md)；下一阶段需增加经实际浏览器验证的适配层（DOM/虚拟模块/jQuery/Popper 等），不得把 blocked 项直接当兼容。

## 0. v1.6.0 单窗口多模型剧情推进层（现行）

- **导演选角（每刻）**：`WorldShowRuntime._director_plan` 每刻先调用现有 `director` 配置输出 `actors`；人数由模型按剧情需要决定，不受旧 `maxCharactersPerTick` 限，仅受全局安全预算。返回ID去重并限制在可行/非冷却角色内；无导演配置/失败/输出非法时轮转一名兜底。只有入选角色执行 `_propose_character`，其余不调用模型。`state.pacing.lastSelection`与`narrative.committed.payload.directorSelection`记录来源、名单、摘要、时间；账本既有 `role=director/character/narrator` 反映实际调用。导演v3同时保留低频环境/剧情干预。
- **逐刻调度**：`state.pacing` 持久化 `{auto,tickIntervalSeconds,tickMinutes,nextTickAt,phase,lastTickAt,lastSelection}`，SSE presence同步。每刻实际更新世界时钟 `tickMinutes`。自动运行在每刻提交完成后等待现实间隔再走下一格；手动/玩家输入即时一刻后回到 waiting_player；自动中玩家输入仍立即触发当前刻并在提交后恢复间隔。`auto.stop`取消runner与在途模型、abort tick、丢弃草稿、不提交部分正典，状态paused/auto=false；恢复服务时清理自动标记，不静默重启。
- **API/默认值**：`GET/PATCH /api/stage/sessions/{id}/pacing` 读写当前篇并保存全局新篇默认 `stage.runtime.tickIntervalSeconds`(30s默认,0.2..86400) / `tickMinutes`(10,1..1440)。独立会话配置，互不影响；fork/archive旧策略自动标记清零。`auto.start`,`auto.stop`,`tick.manual` 为新命令，旧名作别名。
- **前端**：`StageCardView`底栏自动/停止/手动与倒计时；向导「主卡」文案、关闭按钮flex对齐、目录顺序不随选择重排；`StageBackstage`第一「推进调度」页可改间隔单位秒/分钟与剧情分钟并即时保存/执行，其他页只读。


- **定位/入口**：默认 `engine='card'` 是单窗口多模型剧情推进器，不是舞台剧模拟。内部 `stage` 命名/事件协议保留兼容，可见顶栏是「剧情」。`StageCardView` 仍是唯一默认推进界面；`StageView/WorldStageView` 仅显式 legacy/world 调试。`SettingsDrawer/StageSettingsPanel` 文案为剧情推进/推进引擎，实际设置结构不变。
- **无默认内容/原始刻度（v1.5.0）**：前端向导所有起始设定为空字符串；`show.py` 与 legacy `service.py` 对缺失玩家名、场景标题/地点/时间/描述保存空值，默认会话标题仅用主卡名（自定义非空名称仍原样保留）。`world.py` 的初始位置、场景标题与角色名不生成默认文学文案；`start_label` 保存在 `world.clock.startLabel`，空白时 `world_clock_label` 只返回整数刻度 `第N刻`，环境标签同理；有原始文本时按原文加刻度推进。`storyTitle.ts::displayStoryTitle` 移除自动生成的「· 第几幕/序幕/开场/当前剧情」后缀并隐藏纯占位标题，侧栏显示清理后的标题与 `刻度 N · M 条记录`，后台标题复用；后台概览只读 `config.scene` 的原始字段，不采用 `scene.open` 注入的生成时间或内部 location id。
- **信息/控制分层（v1.4.0）**：活动剧情头部只保留一行 `.v-card-topbar`：推进状态、参与角色数，以及「后台」「全屏」按钮；标题及背景插画、情景描述、地点时间、主卡标签、角色表情均不显示在顶部。向导的章节名默认为空（可手动填写自定义名称），前后端空值内部回退为「当前剧情」；`StageBackstage.sceneOverview` 过滤「第一幕/后续幕次/序幕/开场/当前剧情」等通用占位标题，只展示用户自定义标题，其他概览信息照常保留。所有推进控制位于底部 composer 下方 `.v-card-composer-tools`：pause/skip/resume/advance/replay/delete 与回放 prev/play/next/exit；删除确认也在底栏。故事卡仍只有一张 `.v-story-card`，复用开场/流式草稿/最新正典/历史回放；世界运行时事件和账本不变。
- **只读后台观测层（v1.3.0）**：`StageBackstage.vue` 由头部「后台」按钮打开，浮于 `.v-card-main` 右侧，直接读取现有 `worldStage` store，不新增后端表/写接口。四个只读页签：角色状态（本章概览：标题/描述/地点/时间/主卡来源/人数；世界环境；角色位置、神情、状态、目标、忙碌状态、近期相关事件变化、定向关系；`world` 未同步时回退到会话 cast）、时间线（最新优先，有限条）、记忆（只读条目与统计）、模型用量（账本聚合、调用明细、模型/tokens/延迟/配置版本来源）。打开或切换剧情时 `refreshAllExtras` 尽力刷新；只展示公开事件字段，不展示推理内容；无修改控件。Esc 或关闭按钮收起。
- **沉浸全屏（v1.3.0）**：`toggleImmersive` 进入时关闭后台、设置根节点 `html.v-plot-immersive` 并尝试 `requestFullscreen()`；浏览器拒绝/不支持时保留纯 CSS 占满视口模式。未加 scoped 的全局样式会隐藏应用 `.topbar`、背景层、`.v-card-aside`，将 `.v-card-stage` 切为单列，仅保留紧凑头部（无后台入口，只留退出全屏）、居中的同一张故事卡与底部控制栏；故事卡与输入区最宽 1040px。退出按钮、Esc/浏览器 fullscreenchange 与组件卸载均清理状态和监听。
- **向导与富文本安全**：向导双列，`worldQuery` 客户端搜索，主卡紧凑选项最多默认8/搜索18；`primaryOpeningPreview` 先替换 `{{user}}/{{char}}` 等宏再 `src/utils/plainText.ts::plainStoryText`（惰性 DOMParser 取文本节点，script/style/head等丢弃，不执行/不加载资源）输出≤420纯文本，由 Vue 文本节点渲染。后端 `cast.py::plain_story_text`（HTMLParser）与 `show.py::_render_opening` 在会话创建前净化，`worldTree.openingText`/`scene.open.payload.openingText` 无 HTML/CSS/脚本；前端 `openingText` computed 对旧会话原始开场再做防御净化。旧事件不重写。
- **卡检索的新语义**：`StageCastService.card_detail` 返回纯文本卡摘要+`linkedBooks`（由 `character_books`/`books.linked_char_id` 关联，`characterCount/activeCount` 摘要，不嵌入候选正文），`StageCastView` 卡 tab 为只读卡检索；详情自动取首个关联书的人物第一页，按书切换/请求序号防串写。候选人勾选走 `updateActor(wb-entry,{enabled})`；卡本身不能在此 tab 启用。已有角色库显式勾选的卡演员只读显示「由角色库管理」；角色卡主要作为向导主卡/设定来源。整库世界书抽屉、角色模型绑定及 actorRoutes 快照沿用 v1.1。无 schema 改动。

## 0B. v1.1.0（历史）角色交互层

- **入口与视图**：全局顶栏仅在开启演出时多出 `stage`，`cast` 不是独立 `ViewId` 标签。`StageCardView.vue` 的左侧栏在角色管理模式下保持常驻，左下「角色」只切换其内部 `panel`；角色管理为 `.v-card-main` 内嵌的 `StageCastView`，不透明深色背景与全局插画隔离；`@back` 返回同卡故事界面。旧的 `WorldStageView`/`StageView` 仍仅在显式 engine 下可选。
- **激活模型**：`StageCastService._all_actors` 只返回显式登台：角色卡 `stage_actor=1`；世界书条目需已有 `stage_cast_profiles(source_kind='worldbook', enabled=1)`；手动角色需 enabled。识别世界书人物只是懒发现，不再自动登台。`_active_card_rows` 用 SQL 只取活跃卡并 `substr` 限长；snapshot 只有活跃阵容与计数，卡的 `firstMesPreview` 纯文本≤80，无原始 HTML/`cards` 数组。`characters.stage_actor`、`world_entries.entity_kind`、`stage_cast_profiles` 沿用 v1.0 schema，无新迁移。
- **轻量发现**：`sources()` 只回统计，不含内容；`list_worldbook_characters` 仅查一个 book，12/页游标、书内关键词筛选、返回紧凑候选（无 content/完整 summary），其他设定/禁用不计；切书时前端删除旧书缓存，DOM 仅挂当前抽屉。`_candidate_actor` 允许抽屉对未激活的世界书人物 PATCH `enabled/configId`，`_upsert_profile` 才落库为活跃。手动/卡仍可取消/删除。
- **单卡查询**：`search_cards` 要求非空查询，SQL `LIKE ... ESCAPE` 转义通配符，限量默认5，只回短元数据；`card_detail` 只读一张并经 `plain_text` 去除 script/style/标签/实体转纯文本（≤260字×2）。前端结果命中才请求详情，同一时刻仅一个 `card-detail`，换查询即卸载，永不 `v-html`。大库首屏/检索/详情/抽屉均为常数或有界负载，实测见 HANDOFF §0.3。
- **模型与生成**：已登台角色在演出左侧全选/子集批量绑定/单人覆盖/跟随默认，规则同 v1.0；开场时 `actorRoutes/actorProvenance` 快照、`ModelGateway.resolve_route` 按 actorId 解析、调用账本逐角色溯源。主卡世界树、副卡裁剪、`show.character.v2`/`show.narrator.v2` 与 `_is_idle_question` 重试保持不变。

## 0A. v1.0.0（历史）卡片剧场层（默认演出入口）

- **前端视图层**：`StageCardView.vue` 与既有 `WorldStageView.vue` 共用 `worldStage` Pinia store/SSE；前者只渲染一张故事卡（开场/流式草稿/最近正典之一，历史按回放游标复用同卡），头部展示场景与演员文字信息，无头像图片或多楼层 DOM。后者保留为显式 `engine='world'` 的高级时间线/记忆/账本/媒体工作台；`legacy` 仅旧场次兼容。`StageCastView.vue` + `cast.ts` 为独立演员管理界面。
- **演员层**：`backend/stage/cast.py::StageCastService` 将三类来源归一化为演员 ID：角色卡 `<characterId>`（必须 `stage_actor=1`）、世界书人物 `wb-<entryId>`（启用条目经人物字段自动识别或显式标记，`other` 排除）、手动 `cast-<id>`（`stage_cast_profiles.manual_json`）。`stage_cast_profiles` 保存启用/模型覆盖。默认模型继承 `stage.roleRoutes.character.configId`，独立绑定必须为有效 chat 配置。
- **场次快照层**：显式 `{primaryCardId, actorIds}` 创建时，`WorldShowRuntime.create_session` 将主卡身份/开场/风格写 `worldTree`，主卡的关联/内嵌书与全局书进入 `lore`；副卡演员裁剪为简单扩展。`cast` 快照包含每个演员的来源、配置 id 与 `extensionOnly`；`actorRoutes`/`actorProvenance` 快照每个演员的有效模型与版本指纹（不含凭据）。`actorRoutes` 只路由角色决策调用，`narrator` 等继续使用 `roleRoutes`。旧 `characterIds` 会话结构保持可回放/归档/Fork。
- **生成行为层**：`show.character.v2` 提示词含自主目标/歧义处理/不把推进责任交还玩家等规则；`_is_idle_question` 对纯归还选择的空动作问句作有限次校验重试，最终仍保留合法模型回应。`show.narrator.v2` 以主卡世界树为文风与开场气质参考，仍严格只写已裁定事实，单卡续写不负责替玩家决定。提示词/引擎版本写入账本与事件 provenance。
- **数据迁移**：`characters.stage_actor`、`world_entries.entity_kind` 由 `backend/database/connection.py::_ensure_columns` 幂等添加；`stage_cast_profiles` 在 `backend/stage/schema.sql`，随 `StageStore.init` 创建。无破坏性搬迁；旧角色默认非演员，旧世界书人物按自动识别规则进入角色页默认队列。

## 1. 总览

```text
Browser (Edge/Chrome)
  Vue 3 + Vite + TS + Pinia
  ├─ ChatView: TanStack Virtual 消息窗口 / 纯文本流式 / Markdown+Shiki 缓存 / JSON / 安全 HTML
  ├─ 其它 6 个工作区 + SettingsDrawer + CommandPalette + Toast 撤销
  ├─ IndexedDB (itavern-cache): 会话列表 + 每会话最近 ≤600 条已加载消息（最佳努力缓存）
  └─ fetch /api/*  (Vite dev proxy 或后端同源静态服务)
            │
Python ThreadingHTTPServer (backend/main.py, HTTP/1.0, stdlib)
  ├─ REST 资源 + 游标消息分页 + 上下文组装 + 导入预览/提交 + 恢复接口
  ├─ SSE 代理 /api/chat/completions  → 旧 server.upstream 调 OpenAI 兼容上游
  ├─ backend/database/repo.py  → SQLite WAL（规范化表）
  ├─ backend.services.importer → 复用旧 server.importers 解析 → 写入规范化表
  └─ StageService（仅设置开启/调用 /api/stage/* 时启动 asyncio 守护线程）
       ├─ SessionActor 邮箱/单写者 + 角色决策 → 规则裁定 → 旁白流式渲染
       ├─ ModelGateway(aiohttp)：按会话路由快照异步调用、可取消、usage 账本
       ├─ StageStore：stage_* 增量表、事件日志、快照、命令幂等
       └─ StageHub：向 HTTP SSE 线程扇出正典事件与临时 beat.* 草稿信号
```

- 源码入口：`index.html` → `/src/main.ts` → `App.vue`。
- 产物：`vite build` → `dist/`；`backend.main --site-dir dist` 提供静态文件与 API 同源。
- 运行时后端仅用 Python 标准库；`server/upstream.py`、`server/importers.py`、`server/auth.py` 被新后端只读复用，旧模块未改行为。

## 2. 目录与职责

### 2.1 前端 `src/`

| 路径 | 职责 |
| --- | --- |
| `main.ts` | 挂载 Vue/Pinia，引入旧 `assets/app.css`（基础 token/控件）与新 `styles.css`；暴露只读用途的 `window.__itavern` 调试/回归句柄 |
| `App.vue` | 顶栏七工作区、连接状态、命令板/设置挂载、全局快捷键（Ctrl+K、Ctrl+1..7、F2、Esc）、离线横幅、Toast |
| `types.ts` | Character/Book/Preset/Memory/Session/Message/ContextData/Bootstrap 等契约 |
| `services/api.ts` | `get/post/patch/del`、`uploadFiles`、`streamChat` SSE 解析（支持 AbortSignal、error/delta/done/usage） |
| `stores/app.ts` | bootstrap 加载、`hydrateBoot`、刷新、重置、离线时读 IndexedDB 会话与消息 |
| `stores/settings.ts` | prefs/主题/界面背景/记忆范围配置、250ms 防抖 PATCH、provider 增删改测试激活与撤销恢复 |
| `stores/catalog.ts` | 角色/世界书/词条/预设/记忆 CRUD；删除返回快照；角色恢复走 `/api/characters/restore`；更新绑定后同步角色 bookIds |
| `stores/session.ts` | 会话列表/active/消息；`loadLatest` 最新 120、`loadOlder` before 游标；`cacheCurrent` 写 IndexedDB；删除会话与服务端快照恢复 |
| `stores/chat.ts` | composer、发送/继续/重新生成/停止/swipe/编辑/包含/删除/分支/新会话/复用角色会话、开场白写入、上下文刷新、usage |
| `stores/import.ts` | 上传队列、类型/状态筛选、全选、commit 状态迁移 |
| `stores/toast.ts` | 单条提示与可执行撤销动作（超时自动清理） |
| `composables/useVirtualList.ts` | TanStack `useVirtualizer` 包装：动态估算 150px、overscan 6、稳定 `getItemKey` |
| `composables/useChatPersistence.ts` | `idb` 打开 `itavern-cache` v1；`messages`/`sessions` 对象仓库读写、`clearChatCache` |
| `utils/markdown.ts` | markdown-it 渲染 + fence 占位 → Shiki 异步高亮 + JSON 格式化 + 富 HTML 分支 + LRU `renderCache` + `renderStats` |
| `utils/safeHtml.ts` | 从旧 `safe-html.js` 移植的白名单 DOM 净化器（两次序列化净化；标签/属性/CSS/URL 白名单） |
| `utils/renderCache.ts` | 1500 条 LRU；键为 `md:<flags>:<text>` |
| `utils/appearance.ts` / `themes.ts` / `palette.ts` | 应用 CSS 变量与 UI 背景；三套主题；自定义色盘派生、图片取色、图片缩放为 JPEG DataURL |
| `utils/...`、`constants/providers.ts` | 颜色/对比度工具、16 家 provider 模板与默认采样参数 |

### 2.2 组件

- `chat/MessageList.vue`：虚拟滚动核心。
  - `onMounted`/切换会话/追加消息时 `settleBottom` 多帧贴底，等待新行真实高度测量。
  - 顶部 `scrollTop<=180` 触发 `loadOlder`；prepend 后用 `added` 作为旧首条的新索引 `scrollToIndex(align:start)`，再按「行 0 虚拟偏移恒为 0」计算期望视口偏移 `paddingTop - scrollTop`，逐帧测量锚点并修正 `scrollTop`，消除动态行高估计误差。
  - prepend 期间 `loadingOlderInProgress` 阻止自动贴底 watcher；虚拟行 `data-index` 供 TanStack ResizeObserver 测量，key 为 `message.id`。
- `chat/MessageItem.vue`：角色/序号/时间/生成/停止/排除标签；编辑、复制、分支、包含切换、重新生成、继续、删除确认、Swipe；对会话 store 只读所需 Prop。
- `chat/MessageContent.vue`：`streaming` → 纯文本 `.v-streaming-text` + 光标；否则 Markdown/富 HTML 输出（`v-html` 仅接收受信渲染结果：markdown-it `html:false` 或白名单净化输出）；监听文本与两个渲染偏好变化；异步渲染带请求序号防竞态；未命中缓存时渲染，命中计入 `cacheHits`。
- `chat/ChatView.vue`：会话侧栏（移动端抽屉 + 关闭按钮）、线程头/预设选择/全屏/上下文检查器、会话设置抽屉（标题/置顶/单会话背景）。
- `chat/ChatComposer.vue`：输入、作者注、上下文 token 计数、停止/发送。
- `inspector/ContextInspector.vue`：后端预算、真实 usage（最近一条有 usage 的 assistant 回复）、块明细、记忆命中、最终发送文本。
- `library/LibraryView.vue`：搜索/收藏/概览/编辑/绑定书/删除撤销；开始对话复用该角色最近会话，否则新建并写入开场白。
- `import/ImportView.vue`：上传/拖拽、筛选搜索、表格选择、概览/字段映射/权限/报告详情抽屉、移出队列撤销、提交后 `app.refresh()`。
- `world/WorldView.vue`：书列表/改名/作用域与角色绑定、条目表格/启停/规则抽屉/触发测试、条目与整本书删除撤销。
- `presets/PresetsView.vue`：预设列表、提示词行（启停/上下移/编辑抽屉/新增/删除撤销）、采样参数脏状态保存、设默认、复制、删除撤销。
- `memory/MemoryView.vue`：资料侧栏/详情 chunk、新建笔记、范围/阈值/TopK 检索、删除撤销、重建索引。
- `appearance/AppearanceView.vue`：全局/单会话作用域；主题卡、自定义色盘、图片取色、界面背景与滑块即时生效持久化；渲染开关；单会话背景即时 PATCH。
- `settings/SettingsDrawer.vue`：字体滑块与预览、provider 列表/模板选择器/新增表单/当前连接编辑与测试/断开/删除撤销、数据导出与带确认重置。
- `CommandPalette.vue`：命令/角色/世界书/预设搜索；Ctrl+K，↑↓、Enter、Esc；键盘与鼠标执行。

### 2.3 后端 `backend/`

| 文件 | 说明 |
| --- | --- |
| `main.py` | `Handler`（GET/POST/PATCH/DELETE/HEAD）、`create_server`、`main` CLI；`AUTH` 复用旧 `server.auth.AuthGate`；SSE 代理 `_handle_chat` 将上游增量映射为 `{delta,reasoning?,usage?}` 与 `{done:true}`，对客户端中止（含 Windows `ConnectionAbortedError`）静默 |
| `database/connection.py` | `connect`：WAL + `foreign_keys=ON` + `synchronous=NORMAL`；`transaction` 为 `BEGIN IMMEDIATE`；`init_db` 仅创建目标目录/执行 schema |
| `database/schema.sql` | 规范化表（见 §3） |
| `database/repo.py` | 所有实体的 SQL 访问、分页、上下文、导入日志/待导入、provider、恢复快照、`_chunk_text`、搜索评分 |
| `services/importer.py` | 旧 `parse_file` 适配到 `pending_imports`；`commit_payloads` 事务写角色/书/预设/记忆/归档；唯一名称 `（导入 N）`；同事务写日志避免 SQLite 写锁自锁 |
| `migrate_legacy.py` | 旧 SQLite `app_state` 或 JSON → 规范化表；兼容 dict/list 形状、`usageByCandidate`、内部 usage 字段映射、旧 files 路径 basename、日志表、重复 ID 重命名、幂等 upsert |
| `models/defaults.py` | 全局 settings 默认值（展示偏好与选中项；业务数据不入 JSON） |
| `test_backend.py` | 24 个集成测试（真实 HTTP 线程 + SQLite 临时目录 + mock 上游 + 旧 Store 迁移夹具） |

#### 数据表（`schema.sql`）

`settings`（仅全局配置 JSON）、`characters`、`books`、`character_books`（多对多绑定）、`world_entries`、`presets`、`prompts`、`sessions`、`messages`（复合主键 `(session_id, sequence)`，`UNIQUE(session_id,id)`，会话+序号/包含索引）、`session_summaries`、`memory_sources`、`memory_chunks`、`providers`、`files`、`import_logs`、`pending_imports`、`archive_items`（regex/extension 原文）。

#### 消息与撤销语义

- 省略 `sequence` → `MAX(sequence)+1`；同 `id` 同/省略序号且无冲突 → 原地更新（保留缺失字段）；同 `id` 不同序号或新 `id` 占用已有序号 → `400`；显式空闲序号允许（删除后恢复/测试空洞）。`POST /api/sessions/{id}/messages/restore` 与普通写入同样冲突安全。
- `DELETE /api/sessions/{id}` 返回完整快照（会话字段 + `messages[]` + `memorySources[{chunks}]` + `summaries[]`）；`POST /api/sessions/restore` 幂等恢复（依赖角色仍存在，否则 404）。
- `DELETE /api/characters/{id}` 返回角色 + `bookIds` + `_linkedBookIds` + `deletedSessionIds` + `sessions[]`（每个含消息/会话级记忆/摘要）+ `memorySources[]`（角色级含 chunks）；`POST /api/characters/restore` 原子恢复角色、书归属/绑定、会话/消息、记忆。
- 删除角色时若书仅属于该角色则转为全局；若仍绑定其他角色则转给其他角色。`PATCH /api/books` 变更 `linkedCharId/scopeKey` 会同步 `character_books`，前端随后刷新角色 `bookIds`。
- `reset_all` 清业务表并恢复默认 settings；磁盘原始上传有意保留。

#### 上下文组装（`Repo.build_context`）

输入 `(sid, author_note="", exclude_message_id=None, continue_generation=False)`；GET 也支持查询参数。返回 `ContextData`：`messages`（上游可直接发送）、`blocks`（检查器：kind/label/tokens/preview）、`total/window/usedHistory/includedMessages/omittedMessages/memoryHits/presetId/presetParams`。

- 历史仅取 `included=1` 且非 `excludeMessageId` 的消息；世界书触发扫描与 `{{lastMessage}}` 同样遵循排除；预览/展示消息行不参与组装。
- 结构化预设（旧 Chat Completion 提示词栈）按顺序处理：启用标记/普通提示词；宏渲染（`{{char}}`、`{{user}}`、`{{lastMessage}}`、`{{charPrompt}}`、`{{if}}/{{else}}/{{/if}}` 等旧 `renderStMacros` 语义）；`charDescription/charPersonality/scenario/personaDescription/worldInfoBefore/worldInfoAfter/mesExamples/dialogueExamples/enhanceDefinitions` 标记；角色系统提示与 `{{charPrompt}}` 去重；`chatHistory` 处注入 `【长期记忆】`（最多前 3 命中）再插入历史；`chatHistory` 之后的提示词在历史后输出；作者注与角色 Post-History 指令收尾（PHI 最后）；`continueGeneration` 追加旧版续写 user 提示。
- 纯文本/无标记预设走旧 `buildUpstreamMessages` 兼容路径（系统汇总 + 合并相邻同角色历史；继续提示并入 system）。
- 预算：窗口取会话预设 `params.context`；按新→旧流式遍历 SQL 行估算 token，超过窗口且已有历史时停止；`omittedMessages` 记录裁剪量。
- 记忆：默认会话级范围；按当前最后一条合格 user 内容 2-gram 关键词覆盖/密度评分 + 占位向量字段；命中用于注入与检查器列表。
- 世界书：会话角色的书 + 全局书；启用条目按 `常驻/关键词/禁用` 与最近用户消息大小写不敏感匹配；`worldInfoBefore` 收集前位（角色定义前等），`worldInfoAfter` 收集其余；无对应标记时按旧规则不注入。

#### 导入与迁移要点

- `POST /api/import/preview` multipart 多文件（≤40，200MB 配额）：保存原始上传 → 旧 `parse_file` 解析 → `rows` 给 UI + `pending_imports` 保存 payload + `import_logs`；解析失败行也返回。
- `POST /api/import/commit {ids}`：每个 pending 只消费一次，事务内映射规范化行；角色卡内嵌 `character_book` 落为角色专属书并绑定；`regex_scripts`/`js_extensions` 只归档不执行；预设/世界书/记忆字段由旧 payload 实际字段映射（首条问候、`mesExample`、`system_prompt`、`post_history_instructions`、`raw`、`source.rawFileId`、preset `saved` 等）。
- 迁移器把旧单行 JSON 中 `characters.items`、`worldbooks.items`、`presets.items`、`conversations`（列表或字典）、`memory.sources/chunks`、`connection.profiles`、`regexScripts`、`extensionsArchive`、外观/记忆/选中项映射到新表；`--copy-files` 复制 uploads 并修正 files 记录路径。

### 2.4 静态资源与入口

- `index.html`：Vite 模块入口，保留 `#ui-bg` 与 `#app`，favicon `/favicon-yln.png`。
- `vite.config.ts`：`@vitejs/plugin-vue`；dev host 127.0.0.1:5173，代理 `/api`、`/login`、`/logout` 到 8765；build outDir `dist`、target es2022。
- `assets/app.css`（旧视觉基础：设计 token、`.btn/.input/.textarea/.select/.tag/.form-row/.overlay-*/.settings-*` 等）由 `main.ts` 直接导入，Vite 打包字体/图片；`src/styles.css` 提供全部 `v-*` 布局、消息/Markdown/检查器/工作区/响应式样式，圆角规范：控件直角、面板 12px、消息 14px、对话框 16px。
- `public/` 品牌图与 `backgrounds/harbor.svg`、`letter.svg` 由 Vite 拷贝到 `dist` 根路径。

## 3. 关键数据流

### 3.1 首屏

1. `GET /api/bootstrap` → `settings`（含 prefs/appearanceScope/memory/provider 激活状态）、characters/books/presets/memory/sessions/providers/importLog/stats。
2. `app.hydrateBoot`：settings.hydrate 应用主题变量；catalog.hydrate；session.hydrate 排序会话并选 active → `loadLatest`。
3. `loadLatest`：先读 IndexedDB 缓存立即渲染（若有），再 `GET /api/sessions/{id}/messages?limit=120` 以服务端为准并写缓存；请求失败但有缓存时回退缓存；无缓存向 UI 抛错。
4. `MessageList` mounted 后贴底；虚拟器只挂载可视+overscan 行；`MessageContent` 对已完成消息异步渲染并缓存。

### 3.2 发送/流式

1. `sendMessage`：校验连接与输入 → `POST .../messages` 保存用户消息 → 加入列表/更新会话预览 → `POST .../context`（作者注、排除、续写标志）→ 本地构造临时 assistant（`sequence=user.sequence+1`）加入列表 → `runStream`。
2. `streamChat` 逐 SSE 事件：`onDelta` → `session.appendDelta(targetId, delta)` 仅修改目标消息当前候选字符串；`onUsage` → 记在 live.usage；`onReasoning` 可扩展展示但不落库。
3. 中止/异常：`AbortController`；abort → 保留部分文本并 `stopped=true`；网络错误显示 Toast/警告；重新生成空候选回滚。
4. `persistFinished`：临时 assistant 用自身 id/序号 `POST .../messages`（`send`）或 `PATCH .../messages/{id}`（regenerate/continue）写候选、activeSwipe、usage、stopped；空回复的 send 移除本地临时消息；随后刷新会话摘要（messageCount/预览/total）、写 IndexedDB、刷新上下文检查器。
5. `continue`：`refreshContext(null, true)` 带续写标志；同一消息/候选取回追加。`regenerate`：push 空候选、`activeSwipe` 指向新候选、`refreshContext(targetId)` 排除目标，完成后保留旧候选。

### 3.3 删除与撤销

- 消息：DELETE 返回删除行快照 → 本地移除 → Toast 撤销 `POST .../messages/restore` 同 id/序号重插 → `loadLatest` + `replaceMessage` 恢复视图与缓存。
- 角色/会话：见 §2.3 快照/恢复接口；撤销后 `app.refresh()`/`selectSession` 重新水合。
- 书/条目/预设/记忆/provider：对应 store 保留删除快照，撤销时调用创建接口或恢复接口（provider 撤销重新创建并入活动链，保留 connected 状态）。

### 3.4 缓存与离线

- 写：loadLatest、loadOlder、`persistFinished`、删除/撤销消息、开场白后 `cacheMessages(sid, messages.slice(-600), hasMore, total, ts)`；`upsertSession`/refresh 列表写 `sessions/list`。
- 读：`loadLatest` 总是先读缓存；`app.load` bootstrap 失败时读会话列表，设置 active 并 `loadLatest`（网络失败有缓存则保留只读视图）；`App.vue` 显示离线横幅。缓存为最佳努力，失败不阻断在线流程。
- 重置：`clearChatCache()` 清空两个对象仓库。

## 4. API 摘要

| 方法 & 路径 | 说明 |
| --- | --- |
| GET `/api/health` | 版本/架构/认证/统计/db 路径（未认证时仅基础信息） |
| GET `/api/bootstrap` | 启动聚合数据（含 `authRequired`、`version`） |
| GET/PATCH `/api/settings` | 全局配置根；PATCH 合并对象字段并返回完整根 |
| GET/POST `/api/characters`；GET/PATCH/DELETE `/api/characters/{id}` | 角色 CRUD；DELETE 返回撤销快照 |
| POST `/api/characters/restore` | 幂等恢复角色+绑定+会话消息+记忆 |
| GET/POST `/api/books`；GET/PATCH/DELETE `/api/books/{id}` | 书与条目（PATCH 可整体替换 entries）；绑定同步 |
| POST `/api/books/{id}/entries`；PATCH/DELETE `/api/entries/{id}` | 单条目 CRUD |
| GET/POST `/api/presets`；PATCH/DELETE `/api/presets/{id}`；GET `/api/presets/{id}` | 预设与提示词整体更新；默认唯一性维护 |
| POST `/api/presets/{id}/default`、`/duplicate` | 设默认/复制 |
| GET/POST `/api/memory`；GET/DELETE `/api/memory/{id}` | 记忆来源（详情含 chunks）与删除快照 |
| POST `/api/memory/search`、`/api/memory/reindex` | 范围/阈值/TopK 检索；重建索引 |
| GET/POST `/api/sessions`；GET/PATCH/DELETE `/api/sessions/{id}` | 会话；DELETE 返回完整撤销快照 |
| POST `/api/sessions/restore` | 恢复会话+消息+会话记忆+摘要 |
| GET `/api/sessions/{id}/messages?before=&limit=` | 新→旧取 limit+1 判断 hasMore，再反转为升序返回；含 total/oldestSequence/newestSequence |
| POST `/api/sessions/{id}/messages`、`/messages/restore` | 追加/显式写入（冲突安全） |
| PATCH/DELETE `/api/sessions/{id}/messages/{mid}` | 候选/swipe/包含/usage/stopped/meta/role 或删除快照 |
| POST `/api/sessions/{id}/branch` | 复制到 `upToSequence` 为新会话并复制会话记忆 |
| GET/POST `/api/sessions/{id}/context` | 组装上下文；GET 查询参数/ POST JSON（authorNote、excludeMessageId、continueGeneration） |
| GET/POST `/api/providers`；PATCH/DELETE `/api/providers/{id}`；POST `/api/providers/{id}/activate`、`/api/providers/test` | 提供商管理与上游连通测试（/models） |
| POST `/api/import/preview`、`/api/import/commit`；GET `/api/import/recent` | 导入队列、提交、日志 |
| GET `/api/files/{fileId}` | 只服务上传的白名单图片后缀（PNG/JPEG/WebP/GIF），防目录穿越 |
| POST `/api/chat/completions` | 校验 payload → 上游流/非流 → 文本事件流 `{delta, reasoning?, usage?}` + `{done:true}`；错误作为 SSE `{error}` 或 HTTP 错误 |
| POST `/api/state/reset` | 必须 `{confirm:true}`；经 `StageService.reset_all()` 取消演员、清经典业务表与全部 stage 表、恢复默认设置（演出模式重新关闭） |
| GET `/login`、POST `/login`、GET/POST `/logout` | 可选旧认证门（默认关闭） |

## 5. 测试与性能验证架构

- `backend/test_backend.py`（unittest）：真实 `ThreadingHTTPServer` + 临时数据目录；mock OpenAI 上游、代理桩；覆盖健康/设置/CRUD/分页边界/冲突/分支/上下文宏与裁剪/导入真实 PNG+预设+记忆+重复名/恢复接口/迁移（DB+JSON）/provider 测试激活/SSE/错误/超时/代理/路径安全等 24 例。
- `tools/bench_seed.py`：用 `Repo` 初始化临时 DB，批量 `executemany` 写 5 万条混合 Markdown/代码/表格消息与 usage；**仅接受临时目录**（存在 DB 时需 `--force`）。
- `tools/vue-perf-test.mjs`：种子临时 DB → 启动 `backend.main --site-dir dist` → 配 mock provider → Edge headless；断言首屏/分页锚点/SSE 局部更新/继续/重建候选/停止/缓存/IndexedDB 离线/三档视口/无页面异常；输出 `METRICS`。
- `tools/vue-e2e-test.mjs`：空白临时 DB；生成真实 ST V2 PNG、预设 JSON、Markdown、损坏文件；覆盖导入预览提交、角色库、命令板、世界书、预设、记忆、外观、安全渲染开关、会话/角色删除撤销、设置连接生命周期、导出与重置。
- 两个浏览器套件都通过 `window.__itavern` 调试句柄核对 Pinia 状态，并用 API 轮询核对 SQLite 持久化结果；mock 上游在测试进程内。全部使用系统临时目录并清理。
- 旧 `server/test_backend.py`/`tools/smoke-test.mjs` 等保留参考；新默认流程不依赖旧前端文件。

## 6. 已知边界

见 README「已知边界与安全提醒」。架构层面需后续演进的点：世界书高级递归/分组/概率执行与 schema 扩展、向量嵌入替代占位评分、扩展沙箱、原始上传管理 UI、Shiki 细粒度 bundle、认证门开启的浏览器端到端验证。公网已于 2026-12-24 经用户确认部署 v0.7（见 README 部署记录）；后续架构演进仍先在本地/临时副本验证，不在线上做实验。Stage 引擎的边界另见 §7.8。

## 7. 实时演出模式（Stage Engine · v0.7 阶段 0+1）

### 7.1 双引擎与隔离边界

- **经典聊天**：`sessions/messages/chat store/ChatView/Repo.build_context`，架构与运行行为保持 §1–§5 原样。
- **演出模式**：`stage_*` 表、`useStageStore`、`StageView`、`StageService`；会话 ID 前缀 `stage-`；不调用 `Repo.build_context`，不写经典 `messages`，`/api/sessions` 与 `/api/stage/sessions` 两个列表互不出现对方数据；`bootstrap.stats` 结构不变。
- **共享素材**：角色、世界书、Provider、预设记录只读复用；创建演出时在 `stage_sessions.config_json` 快照角色字段（含备选开场白/创作者备注等 10 字段）、内置/关联/全局书中启用条目及来源/触发策略、玩家设定、场景、`performance` 抓取规则、`roleRoutes`（仅 providerId+presetId）、`resolvedRoutes`（解析后的有效模型/采样参数/超时）与 `runtime`/预算；不复制/不保存 API Key/Base URL，调用时按 `providerId` 解析当前 Provider；Provider 被删/失效后下一拍以路由错误暂停。
- **开关**：`settings.stage.enabled` 默认 `false`（`backend/models/defaults.py` 从 `DEFAULT_STAGE_CONFIG` 注入）。后端 `create_session` 在关闭时拒绝创建；`PATCH /api/settings` 检测 `true→false` 调 `StageService.pause_active("settings")`，把 `running` 演员取消到原子边界并写暂停事件，`waiting_player/paused/error/exhausted` 会话保持原状；不删除任何记录。前端 `App.vue` 隐藏/切回经典工作区，`StageSettingsPanel` 是唯一开关入口。
- **全局重置**：`POST /api/state/reset` → `StageService.reset_all()`：取消演员 → `StageStore.clear_all()` 清所有 `stage_*` 表（含 FTS）→ `Repo.reset_all()` 清经典业务表与设置（含 `stage.enabled=false`）；上传原件保留策略不变。

### 7.2 增量 schema（`backend/stage/schema.sql`）

只新增 `stage_*` 表与索引，不改经典表。`StageStore.init()` 用 `CREATE TABLE IF NOT EXISTS`，每次服务启动幂等执行。

| 表 | 关键列/约束 | 阶段 1 用途 |
| --- | --- | --- |
| `stage_sessions` | id PK, title, status, head_seq, world_tick, scene_id, config_json, state_json, error, timestamps | 会话头与最新状态缓存；状态机 `waiting_player/running/paused/exhausted/error/ended` |
| `stage_scenes` | id PK, session_id FK CASCADE, title/location/time_label/description, opened_seq | 舞台场景；阶段 1 每场单场景 |
| `stage_events` | `(session_id,seq)` PK, event_id UNIQUE, type, actor_id, scene_id, world_tick, visibility, payload_json, causation_id, correlation_id, created_at | **正典事件日志**；仅追加、`seq` 每会话无缺口递增；`json_extract` 表达式索引按 beatId 查询 |
| `stage_snapshots` | `(session_id,seq)` PK, world_tick, state_json | 每次原子提交同时保存当前状态投影（阶段 1 `snapshotEvery=1` 等效）；`GET /state?at_seq=` 取 ≤ 指定序号最新快照 |
| `stage_character_states` | `(session_id,character_id)` PK, name, location, emotion, expression, goal, last_action, active, updated_seq | 同事务 upsert 的角色运行态投影 |
| `stage_relationships` / `stage_plot_threads` / `stage_schedules` | 会话 FK、迁移就绪 | 阶段 2 世界模拟/剧情/日程预留，阶段 1 不写入行为 |
| `stage_memories` / `stage_memories_fts` | 会话/归属角色/event_seq/tick/content/importance/visibility/embedding 列；FTS5 trigram 虚拟表 | 阶段 1 每完成拍确定性归档一条，供阶段 3 检索；**尚未注入上下文** |
| `stage_model_calls` | id PK, session_id, beat_id, role, actor_id, provider_id, model, status(`ok/error/cancelled`), attempt, prompt/completion/total/cached tokens, latency_ms, error, response_excerpt, created_at | 调用账本、成本审计、预算辅助；取消的调用也记账 |
| `stage_commands` | `(session_id,command_id)` PK, type, payload_json, status(`queued/running/done/error`), accepted_seq, error, timestamps | 命令幂等去重、崩溃后重放未完成命令、后台观察 |

### 7.3 运行时线程模型（`backend/stage/service.py`）

- `StageService` 延迟创建 `asyncio` 事件循环线程（daemon，`itavern-stage-runtime`）；HTTP 线程通过 `run_coroutine_threadsafe(...).result()` 只提交短任务（建演员/入邮箱/删除），不等待模型。
- 每会话一个 `SessionActor`：`asyncio.Queue` 邮箱由单协程 `_loop` 串行消费命令；自动演出由独立 `runner` task 顺序逐拍执行。同一会话只有 runner 在提交模型结果，避免事件序号竞态与 SQLite 写冲突；不同会话 actor 独立可并行。
- `submit_command` 在事件循环内：查重 → `ensure_actor`（首次加载快照、恢复中断、重放 pending 命令）→ 原子插入 `stage_commands` → 入邮箱 → 立即返回 `accepted/queued`。重复 `commandId` 返回 `duplicate:true` 与原状态，不再执行。
- `pause`/`interject`/`skip`/`advance`/关闭模式/删除：`_cancel_runner(reason)` 递增 `epoch` 并 `task.cancel()` 当前 runner；在途 `aiohttp` 请求被取消关闭，`_call_model` 捕获 `CancelledError` 记 `cancelled` 账本；`_run_beat` 仅在 `_is_current(epoch) && status=='running'` 时允许继续，提交是同步 SQLite 事务且位于最后一个 await 之后，因此已进入提交的拍要么完整提交、要么完全未提交，不会半写。
- 删除会话/重置：`actor.shutdown()` 取消 runner、结束邮箱、移除 hub presence，再级联删除行。
- 启动恢复 `StageService.recover_on_startup()`（`create_server` 调用）：扫描 `stage_sessions.status='running'`，加载最新快照，把状态改为 `paused` 并追加 `runtime.interrupted{reason:'server_restart',message}`；已消费 usage 由 `save_state` 持久化，草稿因从未写正典直接消失。`actor.start()` 亦有同语义兜底且保证幂等。
- 事件循环不阻塞 HTTP：全部存储调用是毫秒级同步短事务；模型调用全程异步。取消/异常不会让状态卡在 `running`（runner 最外层兜底写 `runtime.error`）。

### 7.4 单拍状态机

```text
player.act / player.interject / resume / advance
        │  (状态→running，autoBeats=0；advance 仅保留 1 拍配额)
        ▼
runner 循环：检查 maxBeatsPerSession / maxTokensPerSession
        │
        ├─ 1. character 决策（stream=false，JSON）
        │     解析失败 → 追加纠错提示重试（decisionRetries）→ 仍失败 runtime.error/error
        │     校验 intent∈{speak,act,move,observe,retreat,end}, emotion∈固定集合,
        │          action/dialogue 清洗限长；speak/act/move 至少一项非空
        ├─ 2. 规则裁定（纯确定性，无 LLM）
        │     emotion→中文表情；move 且 target 命中场景地点才改变位置；
        │     newTick=oldTick+1；生成 rule_summary 供旁白参考
        ├─ 3. 发布临时 beat.start（含 intent/action/dialogue/emotion/tick，无 text）
        │     narrator（stream=true）逐分片回调 _on_delta：
        │          draft.text 累积 → SSE beat.delta{delta,text} + hub presence
        ├─ 4. 校验完整正文非空 → 在同一 SQLite 事务：
        │     INSERT stage_events: beat.narration[+beat.expression 若表情变化]+time.advanced
        │     UPDATE stage_sessions head_seq/tick/status/state_json, world_tick
        │     UPSERT stage_character_states, INSERT snapshot, stage_memories(+FTS)
        ├─ 5. 发布正典事件 → SSE beat.end{committedSeq} → runtime.status
        │     will_wait = intent∈{observe,retreat,end} 或 autoBeats≥maxAutoBeats 或 !autoPlay
        │     true→waiting_player 结束 runner；false→继续下一拍（await sleep(0) 给暂停/插话让路）
        └─ 异常：取消→beat.end{cancelled,reason}；模型错误→runtime.error/error；
                预算/调用/拍数上限→runtime.error/budget_*/exhausted（已提交状态保留）
```

- **角色选择**：`state.turn.rotation` 在每次成功提交后模 `len(cast)` 递增，阶段 1 固定轮换而非优先级/主动性竞价。
- **上下文构建**（每次调用现场从 SQLite 读）：角色卡快照中按 `performance.characterFields` 勾选的字段（默认 描述/性格/处境/系统提示/历史后指令/对话示例/开场白/标签，备选开场白与创作者备注默认关闭）+ 场景/玩家 + 按 `performance.lore` 过滤的 lore（默认常驻+关键词触发、最多 48 条、总 3600 / 单条 1200 字、扫描最近 8 事件；旁白预算 2000 字）+ 最近 N 个正典事件渲染为文本（默认 24，约 8000 字预算，只 SELECT 尾部行）。角色决策提示带 `[ITAVERN_STAGE_ROLE=character]` 标记与严格 JSON 规则；旁白提示带 `[ITAVERN_STAGE_ROLE=narrator]`、当前主演角色卡抓取字段、已裁定 decision JSON 与规则摘要，要求只输出演出正文。角色决策与旁白可绑定不同 Provider 与不同预设；阶段 1 不向模型注入长期记忆/摘要。旧 v0.7.0 会话无 `performance` 时按默认字段抓取；旧路由无预设时保留其快照参数。
- **usage 与硬预算**：每次成功响应把 `prompt/completion/total/cached tokens` 累加到 `state.usage` 并立刻 `save_state`（即使随后草稿被取消仍计入已消耗预算）；`maxCallsPerBeat` 在调用前检查（含重试/旁白）；`maxTokensPerSession` 在每次调用前检查“已消耗>0 且≥上限”即 `BudgetExhausted`，已开始的单次响应允许按 `max_tokens` 有界超出后下一拍停；`maxBeatsPerSession` 在 runner 每轮检查。`exhausted` 后 `resume` 被拒绝且不再派发模型调用。
- **控制命令语义**：`pause` 取消草稿、写 `runtime.paused`，待玩家动作/继续；`resume` 清零本轮 autoBeats 并写 `runtime.resumed`；`advance` 清零后把 autoBeats 预置为 `maxAutoBeats-1`，恰好推进一拍后回到等待；`skip` 取消 runner、写 `runtime.interrupted{reason:'skip'}` 并直接 `waiting_player`（不推进 tick/不提交拍），若当时无 running/paused 则 noop；`player.interject` 取消草稿后以 `interject:true` 追加 `player.action` 并开启新一轮；`player.act` 同路径（若正在 running 亦先取消未提交拍，前端按钮标签「行动并打断」）。

### 7.5 SSE 协议与前端恢复

- HTTP 传输仍为 `ThreadingHTTPServer`；`_handle_stage_stream` 占一个 HTTP 线程，订阅 `StageHub` 队列（有界 2048），每 12 秒发 `: ping` 注释。连接顺序：注册订阅 → 发 `{kind:'hello',protocol,sessionId,presence}` → 从 `after_seq` 分页读取 SQLite 正典并直接写出（绕过队列）→ 消费队列。正典写库先于发布，因此任何时刻重连都能从 DB 补齐。
- 实时消息形态：`kind:'event'` 为完整正典信封；`kind:'transient'` 分 `beat.start/beat.delta/beat.end/runtime.status/runtime.notice`；`kind:'overflow'` 表示订阅者过慢已丢弃队列（客户端应立即带 `lastSeq` 重连）；`kind:'hello'`/`: ping` 控制帧。`payload.text` 在 delta 中为累计全文，前端以全文覆盖草稿避免乱序/漏片。
- `useStageStore.selectSession`：GET 会话详情 → `fetchEvents(0)` 分页取全部正典（500/页，上限 200 页保护）→ `lastSeq=max(headSeq,最后事件)` → 建 SSE 从该游标开始。事件按 seq 幂等：`seq<=lastSeq` 丢弃；`seq>lastSeq+1` 先 `syncGap()` 从 `/events` 补齐再处理，保证不丢；`hello.presence.draft` 让重连恢复当前流式文本。演示/测试模式回放完全本地，无任何服务端写。
- 连接失败/溢出：`connectStream` 指数退避（350ms×attempt，上限 2.5s），每次重连前 `syncGap()` 与服务器恢复游标；`leaveView()`/`resetLocal()` 通过 `AbortController` 与 `streamToken` 使旧读取循环失效；404 停止重连。
- 前端状态归约：`applyRuntimeStatus` 同步 `runtime`、`detail.state` 与侧栏摘要；`reduceEvent` 处理拍/刻/暂停/恢复/错误/服务中断并推进 headSeq；展示层由 `visibleEvents`（实时=全部；回放=seq≤cursor）纯函数推导场景、角色表情（从 `beat.expression`/`beat.narration` 重建）与 tick；`liveDraft` 只在实时模式显示。服务端始终为权威，重载即重建一致视图。

### 7.6 HTTP API（阶段 1）

| 方法 & 路径 | 说明 |
| --- | --- |
| GET `/api/stage/sessions` | 场次摘要列表（状态、tick、cast 名、聚合 tokens/calls）；空库返回 `items:[]` |
| POST `/api/stage/sessions` | 创建：`{characterIds[1..8], title?, player?{name,description}, scene?{title,location,timeLabel,description}, configOverrides?{runtime?,roleRoutes?{role:{providerId,presetId}},performance?{characterFields?,lore?}}} `；要求 `settings.stage.enabled`；解析预设与提供商为 `resolvedRoutes` 快照；写入 `scene.open` 首事件 seq=1；返回完整详情 |
| GET `/api/stage/sessions/{id}` | 详情含 `config`（快照，无 Key）、`state`、status/headSeq/worldTick/error |
| DELETE `/api/stage/sessions/{id}` | 取消演员并级联删除演出会话（不影响经典数据） |
| GET `/api/stage/sessions/{id}/events?after_seq=&limit=` | 正典游标分页 `{events,headSeq,hasMore,total,afterSeq}`；limit≤1000 |
| GET `/api/stage/sessions/{id}/state?at_seq=` | 最新快照或 ≤at_seq 的最新快照 + 会话头状态 |
| GET `/api/stage/sessions/{id}/stream?after_seq=` | SSE；亦支持 `Last-Event-ID` 头；404 未知会话 |
| GET `/api/stage/sessions/{id}/commands` | 最近命令（后台观察/测试幂等） |
| GET `/api/stage/sessions/{id}/calls` | 最近模型调用账本（新→旧，最多 500） |
| POST `/api/stage/sessions/{id}/commands` | `{commandId?,type,payload}` 或简写 `{content}`→`player.act`；type∈`player.act/player.interject/pause/resume/skip/advance`；返回 `{accepted,duplicate,commandId,status,sessionStatus}`；异步命令错误经 `runtime.notice` 与命令状态 `error` 暴露 |
| PATCH `/api/settings` | 在经典字段之外合并 `stage`；`enabled true→false` 触发服务端语义暂停；嵌套 `roleRoutes/runtime/performance` 由客户端整对象提交并由运行时 `normalize_stage_config` 夹紧范围；`roleRoutes[role]` 归一化后只保留 `{providerId,presetId}`，旧 `model/temperature/maxTokens/timeout` 覆写会被丢弃 |

认证沿用 `AUTH.guard`；所有 `/api/stage/*` 走相同的可选登录门。错误沿用 `{error}` JSON、`_safe` 映射 KeyError→404/ValueError→400。

### 7.7 前端模块与测试

- `src/types.ts` 新增 `StageSettings/StageSessionDetail/StageEvent/StageDraft/StageModelCall/StageCommand` 等；`ViewId` 加 `stage`。
- `src/stores/settings.ts`：`FALLBACK_STAGE`、`mergeStage`、`stage` ref 纳入 `payload()/hydrate()`、`setStageEnabled()`（首次开启自动绑定未设置路由到经典当前连接）、`saveStageNow()`、`stageReady`。
- `src/stores/stage.ts`：上文 SSE/命令/回放；`replay` 计时器 720ms/事件、可播放/暂停/步进/定位，退出清定时器；`leaveView()` 在 `pauseOnLeave` 且模式仍开启时对 running 发 player pause，模式关闭时不与 settings 暂停竞争。
- `src/components/stage/StageView.vue` + `src/styles.css` §Stage workspace：侧栏场次/新建向导/舞台氛围（CSS 渐变与角色卡头像）/剧本时间线/草稿气泡/横幅/输入区/后台观察；移动端 ≤760px 水平场次条 + 单列布局，≤900px 后台固定抽屉，顶栏仅在开启模式时启用横向滚动/隐藏次要控件。
- `StageSettingsPanel.vue`（v0.7.1）：开关；四张原生 `<details>` 可折叠角色路由卡（默认折叠，摘要显示提供商 · 预设），展开后只有「模型提供商」「预设」两个选择框，无模型 ID 覆写/超时/采样参数输入；「角色卡抓取与世界书」字段勾选、三类来源开关、触发方式与预算；自动推进/硬预算；自动保存与立即保存；缺提供商/缺预设警示。`SettingsDrawer` 的模型连接界面删除「默认采样参数」区块，Provider 仅保留名称、Base URL、API Key、模型 ID、超时、代理。
- `backend/test_stage.py`（19 例）：契约/归一化/决策解析/账本归一/schema 幂等 5 例；`StageBackendTests` 12 例经真实 HTTP+asyncio+mock 上游覆盖 gate 与经典隔离、创建校验与素材/预设快照、自主两拍+流式/账本/投影/记忆/纯读重放、配额与 observe 让位/advance、无效 JSON 重试与错误恢复、旁白失败与调用上限、拍数/token 硬上限、暂停/继续/插话/跳过/回放、设置关闭暂停与重开恢复、缺路由、缺预设、角色卡字段抓取/内置世界书/关键词触发/逐场覆盖/来源过滤/预设有参直达上游；`StageRecoveryAndResetTests` 2 例覆盖运行中终止后的恢复幂等与继续、全局重置清两套表恢复默认。断言包含 SSE 仅临时草稿、取消调用账本、`runtime.paused{by:'settings'}`、seq 无缺口、投影=快照、配置无 Key/Base URL。
- `tools/vue-stage-test.mjs`（14 步）：Edge headless + 真实后端 + 角色感知 mock 上游；覆盖顶部菜单无 stage、设置开关/自动绑定/模型覆盖保存、空态、创建双角色、变频分片草稿增长与 MutationObserver「完成事件不被改动」、两拍轮换/表情/用量/路由提示词、后台账本、暂停取消与继续、插话取消→正典插话→新拍、跳过、回放播放/暂停/步进/纯读、关闭模式语义暂停/重开恢复、刷新后 DOM 拍序列与后端一致且无新调用、1600/1366/390 无溢出、全过程经典 sessions/messages 统计为 0。测试日志与截图由套件生成到 `screenshots/vue-stage-*.png`。

### 7.8 阶段 1 边界与后续接入点

- 阶段 2：`director/world` 接调度与规则引擎；`stage_schedules/stage_plot_threads/stage_relationships` 驱动；多角色同拍并行决策→确定性排序/合并→串行演出提交；离场后台预算与“离场继续”显式选择。
- 阶段 3：`stage_memories` + FTS5/可选向量混合召回、知识可见性过滤、Embedding outbox、上下文注入与续演/Fork 素材迁移。
- 阶段 4：事件分支/时间旅行、会话撤销与归档导出、成本看板/定价、回放进度条跳转、真实 Provider 质量评估、ASGI/多进程租约与更强认证。
- 性能/安全注意：SSE 每个连接占一个 HTTP 线程；单会话剧情长度线性增长且前端当前渲染全部已加载正典拍（未虚拟化），阶段 4 若出现万级事件需窗口化；调用账本 `response_excerpt` 保存模型返回正文前 500 字，不含隐藏推理；API Key 仍仅存 Provider 表明文、配置快照不含 Key。

### 7.9 v0.7.1 细节修订（外观取色 / 字体位置 / 预设路由 / 角色卡抓取）

**会话背景自动取色**
- `src/utils/palette.ts`：把采样算法拆为 `samplePalette(pixels)`，新增 `extractPaletteFromImageSource(src)`，可从上传图片 data URL 或同源内置 SVG 提取 `{accent,canvas,panel,text,dark}`；透明区域先合成到深色底再采样。
- `src/utils/sessionPalette.ts`：`imageRefKey` 对 data URL 做低成本指纹；`resolveSessionPalette(appearance)` 只在背景与 `appearance.palette.source/key` 匹配时采用缓存色盘（防止更换图片后沿用旧色），内置港雾/信笺有预计算回退，自定义/内置缺失时由 `paletteNeedsExtraction` 触发异步取色。`sessionPaletteStyle` 用 `deriveCustomTheme` 生成完整 CSS 变量：`--accent/--panel/--assistant/--text/...`，其中 `--surface-panel/--surface-assistant/--surface-raised/--surface-deep` 为带透明度的 RGBA，使对话框/输入区/标题栏随背景色调联动且仍可透出背景。
- 写入入口：`AppearanceView` 单会话背景上传调用 `paletteFromUploadedBackground(file)`（同时压缩为 1600px JPEG + 取色）后 `patchConv(...,palette)`；`ChatView` 会话设置抽屉上传同样处理，旧的仅有 `customBg/custom` 而无 palette 的会话由 `ensureAutoPalette()` watcher 异步补取色并写回；清除或切回内置背景会清空旧 palette（内置在进入聊天时也会异步采样并落库，未完成前使用静态回退）。
- 应用位置：`ChatView` 根 `.v-thread` 绑定 `:style="paletteStyle"` 与 `data-session-palette`，变量级联到 `.v-message.role-assistant/role-user`、`.v-composer`、`.v-thread-head`；不污染全局 topbar/其他会话。`AppearanceView` 单会话面板展示自动取色色块与来源说明。

**全局背景层次控件与毛玻璃**
- `applyAppearance` 现在在 UI 背景启用时同时设置：`--ui-dim=压暗`（默认 .58）、`--surface-canvas` 透明帆布、`--surface-panel` 按「面板不透明度」（默认 .80，范围 .55–1）、`--surface-raised/--surface-hover` 递增透明度、`--surface-assistant/--surface-deep` RGBA、`--glass-blur=面板毛玻璃 px`，并在 `glass>0` 时给 `body` 加 `glass-on`。`--ui-bg` 的 `blur(px)` 对应「背景模糊」（默认 0px）并带轻微 scale 防边缘。
- `src/styles.css` 追加新 Vue 面板类（`.v-conv-sidebar/.v-thread/.v-thread-head/.v-composer/.v-inspector/.v-panel/.v-panel-foot/.v-library-detail/.v-detail-cover/.v-import-main/.v-appearance-*/.v-stage-*/.v-settings-drawer/.v-session-drawer/.v-command-palette/.v-provider-picker`）的 `backdrop-filter: blur(var(--glass-blur)) saturate(1.08)` 与 `-webkit-` 前缀，修补旧 CSS 只匹配老 class 导致 Vue 面板不生效的问题。
- 外观界面新增带标题的 `data-appearance="bg-controls"` 区块，四个滑块旁显示当前百分比/px 与默认值说明；会话背景自动配色预览在 `data-session-palette` 区块。

**字体栏目位置**
- `SettingsDrawer` 移除「字体」标签、排印模板与 `resetTypography`；`app.settingsTab` 联合类型不再含 `typography`，顶栏齿轮默认打开 `model`，命令板「打开设置」同样打开 `model`。
- `AppearanceView` 左栏新增首个 `data-appearance-section="typography"` 栏目「字体」，位于「全局外观」上方；`section` 状态切换时显示 `.v-typography-panel`（同款 `#setting-msg-size`/`#setting-msg-leading` 滑块、预览、恢复默认 17px/1.75），其余回归全局/单会话配色。字号/行高继续通过 `settings.updatePref` 自动保存并作用于 `--msg-size/--msg-leading`。

**演出路由直连预设**
- `contracts.py`：`DEFAULT_STAGE_CONFIG.roleRoutes[role]` 仅 `{providerId:null,presetId:null}`；`normalize_stage_config` 丢弃旧 `model/temperature/maxTokens/timeout` 覆写。新增 `DEFAULT_CHARACTER_FIELDS`（10 字段）与 `DEFAULT_LORE_SETTINGS`。
- `StageService.create_session`：读取 provider 当前 `model/timeout` 与所选预设（缺省用默认预设）的 `params`（temperature/top_p/max_tokens/frequency_penalty/presence_penalty/stop），解析到 `config.resolvedRoutes[role]` 快照；API Key/Base URL 不入快照。`gateway.resolve_route` 优先使用快照，旧会话无快照时保留 v0.7.0 路由覆写兼容分支，否则实时从预设解析；上游 payload 现真正携带 `top_p/frequency_penalty/presence_penalty/stop`。缺少预设时报「尚未绑定可用预设」并记入调用账本。
- 前端 `StageRoleRoute` 仅 `{providerId,presetId}`；`mergeStage` 剥离旧字段；`setStageEnabled` 首次开启同时自动绑定 active provider 与 `catalog.defaultPreset`；`hydrateBoot` 调 `ensureStagePresetBindings()` 将旧版已启用但缺 `presetId` 的路由补成默认预设并异步保存。`StageSettingsPanel` 折叠卡片只提供两个下拉，预设参数/提示词在预设工作区维护；`StageView` 新建摘要显示「提供商 · 预设」。`SettingsDrawer` 模型连接新增/当前连接都删除采样参数网格与 `defaults` 提交；后端仍兼容 Provider 上遗留 `defaults` 字段但不再展示。

**角色卡字段抓取与内置世界书**
- 导入器已将 ST 卡 `character_book` 归一为 `角色名 · 内嵌世界书` 的 `books` 行并写入 `character_books`；`StageService.create_session` 以 `character.bookIds`/`linkedCharId` 识别关联：书名为内嵌世界书归 `source:'embedded'`，其余关联书 `linked`，全局书 `global`；快照含 `strategy/keywords/position/probability/order/source/ownerCharacterId`，仅抓启用且概率>0 的条目，受 `maxEntries/maxEntryChars` 与来源开关约束。
- 角色快照新增 `alternateGreetings/creatorNotes/linkedBookIds`；角色决策与旁白提示词均通过 `_card_field_lines` 注入按会话配置启用的字段（各字段有独立截断上限），旁白另带已裁定决策与规则摘要。旧会话缺 `performance` 时按默认 8 字段抓取。
- 运行时 `_lore_text(budget, extra_query)`：`performance.lore.enabled=false` 返回关闭提示；来源开关分别过滤；`triggerMode='triggered'` 时 `常驻/constant` 条目每拍注入，其余条目用场景标题/地点/描述 + 玩家名/设定 + 主演名 + 最近 `scanRecentEvents` 条正典事件（含玩家刚提交的行动/插话、角色行动/对白/目标）做大小写不敏感关键词包含匹配；`triggerMode='all'` 跳过关键词过滤。总字符预算取调用预算与 `maxChars` 较小值，顺序输出带来源标签 `【内置世界书 · 书名 · 条目标题】`。
- 设置页与新建向导共用 `constants/stage.ts` 的字段/来源选项与默认值。全局默认存 `settings.stage.performance`；新建向导 `configOverrides.performance` 逐场覆盖并随会话快照；已有会话不受全局后续修改影响。向导实时显示选角命中的世界书数量/启用条目/触发方式摘要。

**测试与验证增量**
- `backend/test_stage.py` 增至 19：新增 `test_11_card_fields_embedded_worldbook_and_extraction_overrides`（默认字段抓取、默认关闭项、嵌入/关联/全局来源、常驻/关键词/未命中/概率0、旁白同享字段、逐场覆盖与来源过滤、两套预设参数直达上游）与 `test_12_missing_preset_route_errors_cleanly`。
- `tools/vue-stage-test.mjs` 仍 14 步但扩展现有步骤：路由卡片全部默认折叠且无旧覆写控件、首开自动绑定默认预设、展开旁白卡改绑备用提供商+预设、逐场勾选备选开场白、抓取字段与内置世界书进入提示词、关键词条目未命中不注入、预设采样参数到达 mock 上游。
- `tools/vue-e2e-test.mjs` 仍 16 步但外观/设置步骤扩展：外观左栏字体在全局外观之上、排印修改持久化后恢复默认；四滑块变量/`backdrop-filter` 实际作用于 Vue 面板；内置/自定义会话背景自动取色并持久化、在聊天线程以 CSS 变量覆盖对话框/标题栏颜色、清除后失效；设置抽屉无字体页且模型界面无默认采样参数网格；经典链路其余全部保持通过。


## 8. 六类模型与配置层（v0.8.0）

### 8.1 数据模型增量

- `providers` 新列：`kind TEXT NOT NULL DEFAULT 'chat'`、`extra_params_json`、`extra_headers_json`（原 `defaults_json` 保存用户显式类型化高级默认值，`model/timeout/proxy/base_url/api_key` 原义不变）。`presets` 新列：`kind`、`extra_params_json`、`extra_headers_json`（`params_json` 仅保存显式类型化覆盖）。`sessions` 新列 `config_id TEXT`。
- 新表 `configs(id PK, name, model_id REFERENCES providers ON DELETE CASCADE, preset_id REFERENCES presets ON DELETE CASCADE, is_default, note, created_at, updated_at, UNIQUE(model_id,preset_id))` + 索引。配置仅引用两层，不保存任何参数/快照；`_config_enriched` 实时联合 provider+preset 计算 `resolved`（`public_resolved` 移除 apiKey）。
- `settings` 新增 `activeConfigId` 与 `configs:{selectedId,defaultId}`；保留 `activeProviderId/connectionEnabled` 镜像兼容旧代码与旧测试。`bootstrap` 新增 `configs:[...]`，`stats` 键保持原样。

### 8.2 模型运行时（`backend/services/model_runtime.py`）

- `MODEL_KINDS`、`DEFAULT_TYPED_PARAMS` 六类默认值、`normalize_kind`、`normalize_provider_defaults`、`normalize_preset_params`（仅显式键）、`normalize_custom_params`、`normalize_headers`、`merge_headers`（大小写不敏感后者胜）、`merge_effective_params`（typed: 模型默认→预设显式覆盖；custom: 模型 extra→预设 extra；旧未知键自动转 custom；预设 custom 同名可压过模型 typed）、`resolve_model_config(provider,preset,config)` 返回 `{configId,configName,kind,providerId,presetId,presetName,model,baseUrl,apiKey,timeout,proxy,params,extraParams,extraHeaders,presetParams,modelDefaults}`、`public_resolved` 去 apiKey、`resolve_config_by_id(repo,id)` 现查 DB 校验配置/模型/预设/类型/BaseURL/模型 ID。
- 同步 HTTP 适配器用标准库 urllib（不阻塞 asyncio loop，因为仅在 HTTP 线程调用）：`test_model_config`、`invoke_embedding/image/rerank/stt/tts`、`invoke_model` 返回标准化结果。`_endpoint` 自动处理 Base URL 以 /v1 或完整端点结尾；`_request` 走 provider proxy、timeout、32MB 上限，HTTP 错误复用 `server.upstream._friendly_http_error`。STT multipart 手工编码；TTS 二进制转 Base64 Data URL；image 支持 b64_json 或 url；embedding base64 向量解码 float32。Chat 仍由 aiohttp（演出）或旧 stdlib `server.upstream`（经典代理）发请求，仅扩展 `extraParams` 顶层合并和 `extraHeaders` 大小写不敏感头部合并，未改旧无扩展行为。
- `POST /api/chat/completions` 带 `configId` 时由 `mr.resolve_config_by_id` 现场解析成旧 upstream payload；经典前端只发 `{configId,messages}`。无 configId 的旧 `{connection,params,messages}` 路径保持供历史测试/兼容。`Repo.build_context` 对配置解析使用 `effectiveParams` 预算并返回 `resolvedConfig`（公开版）；旧 `presetParams` 保留原预设参数供旧断言。
- 舞台 `StageService.create_session`：每角色 route `{configId}`→`repo.get_config` 验证 valid+chat→把公开 resolved 的模型/超时/类型化 params/extraParams/extraHeaders 快照到 session config `resolvedRoutes[role]`（新增 `configId/configName/params/extraParams/extraHeaders`）；`ModelGateway.resolve_route` 用快照 params+providerId 实时读 provider baseUrl/apiKey/proxy；支持旧 v0.7.1 无 configId 快照降级播放。Stage 契约默认 roleRoutes 改为 configId；旧输入 `providerId+presetId` 由 `normalize_stage_config` 暂存 legacy 字段，`create_session` ensure_config_for 自动生成/复用配置。生产迁移将存量 roleRoutes 直接改写为 configId。

### 8.3 升级迁移与 CRUD 语义

- `connection.init_db` 在 schema 后 `_ensure_columns` 用 `PRAGMA table_info` 幂等 `ALTER TABLE ADD COLUMN`；`Repo.init` 在事务内 `_ensure_model_catalog`：为当前模型×存量预设、旧会话 preset 对、旧舞台角色对 ensure config；为未绑定旧会话回填 config_id；更新 settings configs/activeConfigId；幂等重复 init 不新增配置。`reset_all` 清表顺序包含 `configs` 在 providers/presets 前。
- Provider CRUD：`create_provider` 校验 kind/defaults/extraParams/extraHeaders，非 chat 不再改变 legacy activeProviderId；`update_provider` 存显式 defaults、禁止已保存配置的模型改 kind；删除返回 snapshot 含 `removedConfigs`，级联清关联配置、清理 config/defaults/active 与舞台悬空路由；撤销 `restoreProvider` 保原 id、重放 removedConfigs、重新激活。
- Preset CRUD：kind/extra 校验；默认对话预设仅 chat；`params` 只保存显式类型化字段；stage default/duplicate/restore 保留扩展字段；删除级联配置并清舞台对应路由、撤销恢复后关联配置需重新保存（提示说明）。
- Config CRUD：唯一 pair、类型匹配、恢复同 id/name/note/isDefault；第一份保存自动 default+active，后续只更新 selected；`activate_config` 更新 activeConfigId/activeProviderId/connectionEnabled+provider.connected；删除清理 sessions.config_id、舞台路由、active 切默认；模型/预设删除的级联快照可撤销恢复。
- 前端 store `settings.ts` 负责 configs CRUD/activate/default/delete/restore/test 并并发 reload providers/configs；`hydrate` 顺序先 catalog 再 settings；`connected` 依据当前配置 valid（或旧 legacy 回退）；`activeChatConfig` 供新会话绑定；删除当前配置后端自动切默认。Chat store `runStream` 只传 configId；session `createSession` 支持 configId。`ConfigView` 三栏 + ConfigsPanel 试调用结果仅本地响应式内存，无持久化副作用。

### 8.4 测试矩阵（v0.8 最终）

- `backend/test_models.py` 7：`ModelRuntimeUnitTests` 2（优先级/校验/typed 继承）；`ModelConfigBackendTests` 5（配置 CRUD/唯一/类型/撤销、经典实时解析与舞台快照隔离、六类 invoke + 上游请求体/头断言、模型预设校验、升级迁移）。
- `backend/test_backend.py` 24（版本断言更新 0.8.0）；`backend/test_stage.py` 19（路由断言更新为 configId + 预设覆盖参数仍生效）；合计 50 OK。
- `tools/vue-stage-test.mjs` 14/14（自动绑定当前对话配置，narrator 切换为另一已保存配置）；`tools/vue-e2e-test.mjs` 19/19（模型六类 UI、配置、试调用全部真实 mock 上游）；`tools/vue-perf-test.mjs` 13/13（seed 后创建并激活对话配置，5 万条链路不变）。`npm run test:all` 退出码 0。
- 生产快照副本演练：读生产库 SQLite backup 到本地副本，新 `Repo.init` 两次后 raw counts 与迁移前一致，生成 configs=1 `DeepSeek · Eva_DeepSeek_v1`，activeConfigId 设置，旧 stage 四路由均指向该 configId，旧会话/预设/模型/文件/归档完整。

## 9. 世界模拟基础（v0.9.0 · 阶段 2 后端引擎）

> 设计定位：ITavern 不是多模型聊天室，而是**事件驱动、多 AI 角色参与的世界模拟与互动叙事系统**。模型只提议；确定性 Arbiter 统一结算；Reducer 是唯一改状态者；正典日志可完整重建状态；非正典内容（模型草稿/推理/临时旁白）永不污染世界状态。旧演出运行时保留为阶段 1/2.5 之间的兼容路径，经典聊天与线上库零改动。

### 9.1 模块与不变量

| 模块 | 职责 | 关键不变量 |
| --- | --- | --- |
| `backend/stage/world.py` | WorldState v1、`initial_world`、确定性 splitmix64、`validate_event`（Canonical Event Validator）、`_apply_inplace`/`apply_event`/`apply_batch`、`rebuild_world`、`world_clock_label` | 事件类型封闭；payload 严格类型/范围/引用校验；Reducer 不访问外部世界、不掷无种子随机；版本只按整批 +1；状态只由事件改变 |
| `backend/stage/rules.py` | Proposal schema 归一化、`normalize_proposal`、有限关系规则表、`director_events` | 模型只能从封闭 intent/tag/范围取值；关系/阵营数值来自规则表；导演审计事件无写权限，效果须是独立可校验事件 |
| `backend/stage/scheduler.py` | `WorldTickScheduler`：eligible/busy actors、next_tick、日程到期的 `schedule.fired` + 环境/剧情效果 | tick 严格递增；角色按 `busyUntilTick` 下次可行动；日程按 dueTick/id 确定性触发 |
| `backend/stage/arbiter.py` | `settle_actions`：一致基础快照 + 冲突/依赖图 + 排序结算 | 规划输入不因结算变化；顺序 `priority→initiative→speed→种子平局→proposalId`；输入列表顺序无偏 |
| `backend/stage/proposals.py` | `gather_proposals`：异步并发提议、Semaphore、超时、取消、版本围栏、记录回调 | envelope actor/kind/baseVersion/tickId 由管理器盖章；返回时版本变化拒收；不碰世界状态 |
| `backend/stage/engine.py` | `SimulationEngine.settle_tick` 纯单拍、`commit` 持久化编排、`input_digest` | 单拍 = 世界刻一个结算周期；结算前再次版本围栏；重复 tickId + 相同输入幂等；异输入冲突拒绝 |
| `backend/stage/store.py`（扩展） | `create_world_session`、`begin_tick`、`record_proposal`、`commit_world_tick`、`abort_tick`、`recover_incomplete_ticks`、`get_world`、`get_world_snapshot_at`、`_project_world` | 单会话同一时刻至多一个开放拍；事务内校验+归约+事件日志+快照+投影原子提交；坏事件整批回滚 |

### 9.2 WorldState 与领域事件

- 顶层：`schemaVersion="world.v1"`, `version`（乐观锁/状态版本）, `seed`, `rngState`（16 位 hex，随快照与 `time.advanced.rngStateAfter` 持久化）, `tick`, `clock{tickMinutes,startTick,startLabel}`, `scene`, `locations`, `characters`, `relationships`, `factions`, `plots`, `schedules`, `environment`, `flags`, `metrics`。
- 地点图：邻接边带 `cost` 刻；默认首地点全连，显式 `adjacent` 仅按给定有向图；移动事件必须来自当前地点、到达相邻地点且 `duration==cost`。角色运行态含 `location/emotion/expression/goal/lastAction/active/isPlayer/initiative/speed/busyUntilTick/factions`。
- 关系 `from->to`：`affinity/trust/tension/respect`，初值全 0，每事件单维增量 ±25、状态夹紧 [-100,100]；`stage_relationships` 同步 `affinity/trust/flags_json{tension,respect}`。阵营 `reputation` ±20/事件夹紧 [-100,100]，成员 join/leave 同步角色 `factions`。剧情状态机仅 `open/active→active/resolved/failed`，终态不可重开，`progressDelta` ±40 夹紧 0..100。环境仅允许 `weather/lighting/ambient/label` 有限长度。
- 正典事件（`eventVersion=1`）：`time.advanced`、`character.moved`、`character.acted`、`character.action_failed`、`character.emotion_changed`、`relationship.changed`、`faction.reputation_changed`、`faction.membership_changed`、`plot.changed`、`schedule.fired`、`schedule.created`、`world.environment_changed`、`director.intervention`（仅审计）、`narrative.committed`、`player.action`、`scene.open`。旁白 `narrative.committed` 与玩家转述事件不写世界字段。所有事件必须通过 `validate_event`；未知类型/版本/越界/悬空引用导致整批事务回滚。
- 兼容：旧 v0.7/v0.8 `stage_events` 行 `state_version` 默认 0，旧流程完全绕过世界校验与 reducer；世界引擎会话暂不通过旧 `StageService.create_session/commands` 创建（阶段 2.5 接入），所以二者事件命名空间不混用。

### 9.3 单拍事务与调度

1. `begin_tick(sid, tick_id, base_version)`：事务检查无其他开放拍、base_version 等于当前世界 `version`，写 `stage_ticks(status='open')`；同 tickId 幂等返回既有行。
2. ProposalManager 并发收集（仅内存+可选 `stage_proposals` 审计；`accepted/rejected/stale/expired/cancelled`），模型超时/异常/坏 schema 仅拒该提议。
3. `SimulationEngine.settle_tick(world, proposals, tick_id)`：全量版本/ tickId/tick 围栏 → 在深拷贝上触发当前刻到期日程 → `arbiter.settle_actions`（一致快照、阻挡图、排序、结算、领域事件与规则关系）→ 计算下一事件刻并追加 `time.advanced{delta,rngStateAfter}`；纯函数返回 Settlement。
4. `commit_world_tick`：事务读头部；已 committed 且 digest 相同返回原事件（幂等），digest 不同拒绝；校验 base_version 与 tick 基线，否则整拍 stale 作废；逐条 `validate_event` + reducer 到工作副本，每批 `stateVersion=base+1`，`seq` 无缺口追加 `stage_events`；更新 `stage_sessions.state_json.sim/head_seq/world_tick`、`stage_snapshots`、`stage_world_snapshots`、`stage_ticks(committed,commit_seq,result_hash)`、提议状态、重建关系型投影。
5. 失败路径：校验异常回滚事务，拍保持 open，调用方/引擎 `abort_tick` 标 aborted 并取消提议；stale 由公开包装在回滚后持久写 aborted；服务启动 `StageService.recover_on_startup → store.recover_incomplete_ticks()` 清理崩溃遗留 open 拍，不改任何已提交快照。

**一拍含义**：一个世界刻（默认 10 游戏分钟/刻）的结算周期；同刻所有就绪角色基于同一快照规划；行动可耗时多刻（`character.acted.duration` / 移动路程），`busyUntilTick=tick+duration`，在恢复前不参与 eligible；未提议的已就绪角色视作旁观/等待，下一空刻仍可行动；`next_tick=min(max(now+1,busyUntil), pending schedule dueTick)`，允许一次跨越多个空刻；玩家可在任意刻提交 `player.action`（转为 `character.moved/acted` 正典事实 + 展示 transcript）。

### 9.4 提议结算语义

- 排序：优先级（提议 0..100，默认按 intent：act60/move55/retreat55/speak50/observe25/end10）降序 → 角色 initiative → speed → 种子平局（按 proposalId 顺序抽签，输入数组顺序无偏）→ proposalId。
- 一致规划：所有提议在结算前与同一基础 WorldState 对照；`block_move` 阻挡关系与移动者集合在基础快照上预先计算，不因先前结算重新推理。结算按确定顺序生成事件并在私有工作副本上归约仅为判断后续事实性前提（目标是否仍同地点、移动者是否被已成功阻挡）。
- 冲突示例：C 的 `act{target:a,tags:[block_move]}` 若先于 A 的 `move` 且同地点：C `character.acted` + 规则 `c->a tension+1`；A `character.action_failed{reasonCode:'blocked_by:c'}`；B 对 A 的 `speak/comfort` 仍见 A 在场而成功并 `b->a affinity+1,trust+1`。若 A 优先级更高先离开，则 B/C 的在场依赖失败 `target_absent`；被移动改变的工作副本只用于结算事实，不回流到其他角色的模型规划输入。
- 诊断与正典：结构性坏提议（未知 intent、非角色、超范围）只在 `rejected`；语义失败（缺目标/不相邻/目标不在场/忙碌）成为 `character.action_failed` 正典事件以可叙事。重复 actor 仅保留最高优先级提议，其余诊断 `duplicate_actor`。
- 导演：`director.intervention` 提议仅 `environment{changes}` 或 `plot{plotId,...}`，由规则校验后生成审计事件+独立 `world.environment_changed/plot.changed`；非法值拒绝且不产生任何事件；审计事件本身不改变世界（仅 metrics 计数）。阶段 2.5 才加冷却/频率/预算。

### 9.5 投影一致性与验收

- `apply_event` 纯（深拷贝）；`apply_batch` 校验+归约一整批并把 version 从 v 升到 v+1；`rebuild_world(snapshot, events, partial_last)` 从快照+后续 `stateVersion` 分组重放；批次中段只读投影应用已有事件但不提前宣告版本，只有整批齐全才推进。实测实时封存世界摘要 == v0 快照+全量事件重放摘要；关系/角色/剧情/日程关系表与 reducer 状态一致。
- 测试矩阵 `backend/test_stage_world.py` 22：初始态/时钟/PRNG/校验/纯 reducer/边界夹紧/快照重放 6；时长与移动路程强制、种子平局与输入顺序、三方阻挡、优先级反转、坏提议/过期、导演审计、玩家行动、日程环境+剧情 8；并发上限/盖章/超时/模型异常/坏输出/版本围栏/外层取消 3；单事务提交/投影/幂等/异输入冲突/过期整拍作废、到期日程与中段投影、崩溃恢复重试、坏事件整批回滚、服务启动清理 5。
- 尚未完成（后续阶段）：多模型角色并行接入网关与上下文/记忆、导演调度策略、旁白只描述已提交事件、世界引擎会话 REST/SSE 与 StageView 接管、阶段 3 记忆生命周期/混合检索/Embedding outbox、阶段 4 万级事件回放/分支/媒体/成本/故障注入。公网在阶段 2 后端完成时未部署未改动数据。

## 10. 多模型自主演出运行时（v0.9.0 · 阶段 2.5 后端完成）

### 10.1 接线与双轨

- `backend/stage/show.py`：`WorldShowRuntime`（创建/命令路由/启动恢复/跨会话并发门 `AsyncCallGate`）、`ShowActor`（邮箱+runner+控制命令+模型规划+旁白发布）、模块级上下文/提示词/事实/回退函数。
- `StageService`：`create_session` 对 `data.engine=="world"` 委派 `world_show.create_session`；`submit_command/delete_session/pause_active/recover_on_startup/reset_all/shutdown` 自动识别 `state_json["sim"]` 会话并委派。`StageStore.list_sessions` 为 world 会话用 reducer 世界与配置快照生成旧前端兼容的 cast/scene 摘要并标 `engine:"world"`。旧会话不传 engine 时仍走 `SessionActor` 阶段1流程，双轨事件名不混用。
- API 复用既有 `/api/stage/sessions*`：创建 world 后 GET 列表/详情/events/state/calls/commands/SSE 与 `/world` `/world/debug` 全部可用；SSE hub 统一承载 canonical 事件和 transient `beat.start/beat.delta/beat.end/runtime.status/runtime.notice`（草稿带 `draftType:"narrative.draft",engine:"world"`）。旧前端对 world 会话的渲染适配尚未完成（下一轮）。

### 10.2 单拍多模型流程（`ShowActor._run_tick`）

1. 取最新 WorldState 与包装状态（usage/autoBeats/beatCount/show meta/showCooldowns）；若所有世界就绪角色仍在墙钟冷却且无待提交玩家/非到期导演，则 sleep 后重试（不 begin tick、不空转提交）。
2. `begin_tick` 乐观锁占位（崩溃后由启动恢复 abandons；异常/取消 always abort）。
3. 选择角色：`eligible = Scheduler.eligible - cooldown`；`proposer_budget = maxCallsPerBeat - 1`（保留旁白）；`char_limit=min(len(eligible), maxCharactersPerTick, proposer_budget)`；若导演到期再预留1个槽位；按 `show.rotation` 轮转保证公平；每角色请求独立 `_propose_character`（同角色配置/预设，独立上下文；格式错误按 `decisionRetries` 纠错重试并逐次记账）；导演请求 `_propose_director`（可选，noop 返回 `__skip` 由 ProposalManager 标 skipped）。
4. `gather_proposals(world,tick_id,requests,timeout=proposalTimeout,is_current=epoch/session)`：管理器盖章 baseVersion/tickId/tick/tickActor，并发受候选槽限制；每记录写 `stage_proposals` 审计；外层取消传递取消所有在途角色 HTTP。部分失败仅提示 `runtime.notice`。
5. 待提交玩家输入 `pending_players` 归一为 `player.action{interject}` 提议加入同一批；`SimulationEngine.settle_tick` 统一结算（策略/冲突/时长/关系规则/导演效果/日程/时间推进）。
6. 若无证据事件：所有角色均忙或导演 noop → 空提议时钟推进（不计拍、不调用旁白）继续；若选择了角色却没有任何有效提议 → abort tick + `StageModelError`（runner 写 runtime.error/status error）；无活跃角色则回 waiting_player。
7. 有证据：从**已结算事件**生成事实表 → `beat.start` 草稿临时推送 → 旁白仅收到事实表/场景/角色卡（只作语气）/世界书，流式 delta 仅更新临时草稿并写 presence → 完成后 `narrative.committed{text,facts,beats,provenance,fallback}` 插入 `time.advanced` 之前，同一 `commit_world_tick` 事务写入领域事件、叙事、时钟、快照与包装计数（autoBeats/beatCount/rotation/show meta/usage/cooldowns/status）。
8. 旁白模型失败/超预算（且 narratorFallback=true）→ 确定性回退文本仍作为 narrative.committed 提交并标 fallback；取消则整拍作废。拍后配额：`autoBeats+1 >= maxAutoBeats` 或 `autoPlay=false` → waiting_player，否则继续；runout 在 runner 每轮顶部检查 maxBeatsPerSession/总 token。

### 10.3 上下文、边界与溯源

- 角色提示词（`show.character.v1`）：自身卡字段按 performance.characterFields 抓取（含内置世界书等 lore 快照，triggerMode 关键词以场景/自身目标/最近正典为查询），明确「你只代表自己；不知道其他角色本刻在做什么；提议可能被阻挡」；输出仅 intent/action/dialogue/emotion/target/duration/priority/tags/reason，经 `normalize_proposal` 结构校验后再由 arbiter 语义裁定。用户输入/旁白/其他角色非法输出都不会直接改 WorldState。
- 旁白（`show.narrator.v1`）：系统明确唯一依据为已裁定事实；不得改变位置/关系/剧情/时间/环境，失败/被阻挡不能写成成功，不替玩家决定；事实表来自将同事务提交的领域事件；用户消息只列事实。世界卡字段仅前4位涉及角色（提升提示预算效率）。
- 导演（`show.director.v1`）：仅低频环境/剧情提议，无直接写权限；`provenance`/ledger 记录即使 noop/错误/取消也保留调用成本与版本。
- 版本溯源：`_provenance(repo, configInfo, role, promptVersion)` 计算 configVersion(sha256 结构化 resolved 参数/extra/presetVersion)、presetVersion(sha256 预设内容与提示词/updatedAt)；会话创建写入 `config.provenance`（不含 Key）；每次模型调用写入 `stage_model_calls` 新列（schema+init 自动 ALTER 旧库）；narrative.committed payload.provenance 记录旁白版本。后续修改预设/连接不会改旧场次快照或历史指纹；Key 仍按 providerId 调用时读取，绝不入配置/事件/账本。

### 10.4 资源、控制、恢复与验证

- 新 runtime 字段：`engine`(legacy默认|world), `maxCharactersPerTick`(4), `maxTokensPerBeat`(6000), `globalMaxConcurrentCalls`(4), `characterCooldownSeconds`(0), `directorEveryTicks`(4), `directorMaxInterventions`(20), `proposalTimeout`(45s), `narratorFallback`(true)；旧字段语义沿用。`_call_model` 在每次尝试前检查会话/拍 token 与非旁白调用保留槽，记录尝试 ledger（ok/error/cancelled）并立即 save_state usage；`AsyncCallGate` 进程共享，防止多会话同时放大并发。
- 控制：pause/pause_from_system/resume/advance/skip/player.* 由 `ShowActor._handle_command` 写 runtime.* canonical 控制事件（`_commit_control` 经 world 事务版本+1），取消 runner 会 abort open tick 并发布 beat.end cancelled；玩家输入 pending 直到同拍提交才标 command done，若被新输入覆盖旧命令标 superseded。advance 设 autoBeats=maxAutoBeats-1 导致仅一拍后等待；skip 保留待提交输入且不推进时钟；settings 关闭仍暂停 world 会话。启动 `recover_on_startup`：先 `recover_incomplete_ticks`，`world_show.recover_on_startup` 将 running world 会话置 paused，旧 SessionActor 恢复不变。
- 测试：`backend/test_stage_show.py` 10/10 与 `backend.test_stage_world` 22/22、旧 `backend.test_stage` 19/19、`backend.test_models` 7、`backend.test_backend` 24，合计 82 后端 OK；真实 create_server HTTP 冒烟通过。尚未完成：StageView/useStageStore 新事件与世界状态适配、多角色草稿/时间线、世界调试面板前端；阶段3/4 后续。

## 11. 长期记忆子系统（v0.9.0 · 阶段 3 后端完成并接入世界演出）

### 11.1 模块与数据模型

| 模块/表 | 职责 |
| --- | --- |
| `backend/stage/memory.py` → `derive_memories` | 纯函数：从一批已提交正典事件 + 提交前 WorldState 推导记忆草稿；逐事件推进临时 probe 获取在场/位置，只读事件不改真实世界 |
| `StageMemoryService` | 归档、手工/模型写入、生命周期、ACL、Embedding outbox、混合检索、rerank、trace、分支复制 |
| `stage_memories` 增量列 | `memory_type(fact/character_belief/speculation/rumor)`, `owner_id`, `visibility(public/observed/private/director)`, `known_by_json[]`, `confidence`, `confirmed`, `importance`, `status(active/superseded/retracted)`, `superseded_by`, `event_seq/source_event_start/source_event_end/source_tick`, `location_id`, `embedding BLOB/model/config_id/dimensions/status/error/attempts/updated_at`, `recall_count/last_recalled_tick`, `origin_session_id/origin_memory_id`, `content_hash`；旧列 `kind/event_seq/world_tick` 兼容保留 |
| `stage_memories_fts(memory_id UNINDEXED, content, tokenize='trigram')` | 关键词候选（保留既有虚拟表），写入新 ID 内容、删除/替换同步 |
| `stage_memory_jobs` | 持久化 outbox：`memory_id PK, session_id, status(pending/retry/done/failed/skipped), attempts, max_attempts=3,last_error, timestamps`；FK→stage_memories ON DELETE CASCADE |
| `stage_rag_traces` | 每次检索的 debug trace：`session_id,actor_id,query,mode,trace_json,created_at`；清库包含两新表 |

### 11.2 归档/真相与知识边界

- `commit_world_tick` 在应用完整批、写 `stateVersion` 后、更新 SELECT 会话前，调用 `StageMemoryService(self,None).archive_events(conn, sid, base_world, out)`；与事件日志/快照/投影同一 SQLite 事务；校验失败或回滚时记忆同回滚。
- 自动映射：`character.acted/moved/action_failed/emotion_changed`→fact observed（动作/移动在场集合：acted/failed/emotion 取事件前同地点角色含行动者；moved 取来源或到达地点角色并集含本人；secret/private/system 信封只 owner/knownBy）；`relationship.changed`→character_belief 私密归 from（“（X的内心认知）我对Y的态度发生变化：信任+…”，只 from 可检索）；`world.environment_changed`→fact public（所有角色，氛围世界公共事件）；`faction.reputation_changed/membership_changed`→fact observed known_by 阵营成员/涉事角色；`plot.changed/director.intervention/schedule.fired`→fact owner director/world visibility director（角色检索不可见）；`scene.open` genesis→fact observed 全员；`narrative.committed/draft/player.action transcript/runtime.*`不生成记忆。自动记忆 confidence=1、confirmed=true、importance 0.3–0.7。
- 手工/后续模型可写入 speculative/rumor：`add_memory` 校验类型/内容/visibility/置信默认（fact1.0 / belief0.9 / speculation0.5 / rumor0.4），owner 自动加入 known_by，未指定 visibility 时 owner→private、known_by→observed、否则 public；`supersedes` 同事务旧记录 `superseded`+`superseded_by`（保留证据，不删除）。`update_memory` 支持 status/confirmed/confidence/importance/supersededBy/content；content 变更同步 FTS、清向量、重置 job pending；`retract` 只是 status retracted。`_can_know`：director/world/debug/system 全见；public 全见；owner 或 knownBy 成员可见；其余不可见（在 SQL 取会话 active 行后强制 Python ACL，keyword/vector 均在 ACL 后计算）。

### 11.3 Outbox、混合检索与调试

- 入队：自动归档与手动新增/内容变更都写 pending job；`WorldShowRuntime.kick_indexer(sid)` 在 ShowActor 提交后创建单会话 asyncio task，循环 `process_pending(sid,32)`；无 embedding 绑定仅做纯 SQL 标记 `skipped`（不切线程）；有绑定用 `asyncio.to_thread`，网络失败只使 attempted job `retry`（<3）或 `failed`（≥3）并写 error，不阻塞或取消划。`process_pending` 分批调用 `model_runtime.invoke_model(...,"embedding")`，验证向量数量/维度/有限，pack float32 小端 BLOB，记录 `<configId>:<out.model||resolved.model>`、配额 attempts；仅 active 记忆处理，否则 skipped。`retry_failed` 将 failed/retry/skipped 重置 pending attempts0；`reindex` 清向量重置全部或指定 active IDs。重启后 outbox 持久存在，等下次 kick/手动 process/retry；尚未做独立定时 worker。
- `retrieve`：ACL 后取 active 记忆；tokens 由拉丁词+中文 run(≤12保留)+bigram 组成；FTS5 trigram 对 ≥3 字符 term 做 OR MATCH 限500仅作候选与小额 bonus，短词用子串回退；关键词归一分数。向量：配置 embedding 有效，查询调用失败→`embeddingOk=false, embeddingError, degradedReason='embedding_failed_fallback_keyword'`，仍返回关键词命中；未配置→`embedding_not_configured_fallback_keyword`，`mode='keyword'`；只有同 configId+model tag+维度向量参与余弦；阈值过滤语义低分无关键词候选；融合权重与未确认折减见 §10/README；hybrid 要求至少一条 query 向量可用且至少一条向量候选，否则 keyword。rerank：绑定有效且开启则对融合候选调用，`0.7*normalizedRR+0.3*fused` 重排并保留 `scoreBeforeRerank/rerankScore`；失败保留原顺序 `rerankUsed=false, rerankError`。返回 traces 含候选计数、权重、任一模式退化原因、每个候选各分量、hits 完整内容/来源/可见性；`record_trace` 默认写 `stage_rag_traces` 并累加召回计数。
- 提示注入：`ShowActor._character_messages` 经 `_memory_lines` 检索并注入，每个命中带类型/确认/置信/相关度标签，明确“只检索你可见的/推测传闻未确认勿当已发生事实”；不绕过 ACL。嵌入失败/检索异常只写提示文本并继续提议，不会使模型调用失败。角色消息构造经 `asyncio.to_thread` 不阻塞共享事件循环。

### 11.4 分支复制与测试矩阵

- `fork_memories(source,target,at_seq)`：目标必须存在（后续阶段4 world fork API 将创建目标会话并调用本方法）；事件截止用 `source_event_end/event_seq <= at_seq`（无事件来源的手工记忆用 source_tick≤目标快照tick判断）；为每条复制生成新 memoryId、`origin_session_id=source`、`origin_memory_id=src id`；`status` 保留 active/superseded 且重映射 superseded_by 到目标副本；已有 embedding 直接复用 BLOB/model/config/dim/status=done 不入新 job，否则 pending 入目标 queue；FTS 目标 ID 新写；源行完全只读；重复 fork 幂等跳过已复制 origin id。
- `backend/test_stage_memory.py` 7 例：① typed 归档/可见性/导演与关系私密/坏批原子回滚；② 秘密移动世界真值更新但他人无记忆；③ 传闻置信/supersede/retract/推测私密/统计；④ Outbox 成功→hybrid→rerank→trace/向量 roundtrip；⑤ embedding 失败 3 次转 failed→关键词退化→retry/reindex 恢复→rerank 失败保留顺序→无绑定 skipped；⑥ 两会话零串扰→fork 复制/向量复用/互不影响/cutoff 排除；⑦ 真实 ShowActor 提示注入 A/B 可见性与传闻/推测未确认标签、narrator 草稿不入自动记忆。全套后端 24+7+19+22+10+7=89 OK；旧经典/演出回归仍全绿。前端记忆面板、自动 LLM 抽取、独立周期索引 worker、阶段4 仍待做。

## 12. 演出归档/Fork/成本基础（v0.9.0 · 阶段 4 后端开始）

- `backend/stage/archive.py`：`resolve_commit_boundary(conn,sid,at_seq)` 返回最近已提交 snapshot 的 `(seq,stateVersion)`；`fork_world_session(store,source_sid,at_seq?,title?)` 事务创建新世界会话，复制前缀事件（新 `event_id`、`origin_event_id/origin_session_id`）、前缀全部 `stage_world_snapshots`、最新 wrapper/snapshot、`_project_world`；随后 `memory.fork_memories` 复制边界前记忆。`stage_events` 新增 `origin_event_id/origin_session_id`（自动 ALTER；store 事件输出保留字段）。
- `export_archive(store,sid)`：白名单化 wrapper/state/config，`_sanitize` 递归剔除凭据键和敏感请求头，`_contains_secret` 兜底拒绝；输出 world/events/memories(embeddingBase64)/calls/ticks/state/config + schema/checksum。`import_archive(store,bundle,title?,sid?)`：校验 schema/checksum/结构/seq 连续/stateVersion 上限/配置无密钥；新 ID 导入独立会话、ticks/calls 历史、memories 向量复用或 pending job、FTS、投影；导入状态 running→paused；不覆盖源。归档不保证跨安装可直接调用模型（凭据不入包、Provider 需本地重建/重绑），同安装或一致 configId 环境可直接继续。
- `StageStore.cost_summary(sid?)` 聚合 `stage_model_calls`：totals/ok/error/cancelled/tokens/latency 与 byRole/byModel/byActor/byStatus/byConfigVersion/bySession；无内置价格。API：`POST /fork`、`GET /archive`、`POST /api/stage/archive/import`、`GET /costs`、`GET /api/stage/costs`；Service 同步方法。
- `backend/test_stage_archive.py` 4 例全过，后端 93 例 OK；详见 README §12/HANDOFF §11。仍未做：前端世界模式/记忆/分支/成本/归档 UI，媒体异步（image/tts/stt 资产化+SSE 通知）、大规模前端回放压测、定时 embedding worker、最终部署验收。

## 13–16. 阶段 4 最终实现（本地验收完成）

- **前端**：`src/stores/worldStage.ts`（SSE hello/event/transient/overflow补缺、世界/记忆/媒体/账本/成本、命令、回放、Fork、归档、媒体动作）；`WorldStageView.vue` 单窗口世界工作台与 `@tanstack/vue-virtual` 虚拟时间线（动态测量/overscan6/回放滚动定位，draft 作为虚拟末行）；设置新增引擎、预算/冷却/导演/回退、Embedding/Rerank、Image/TTS/STT 配置与自动开关；`types.ts`/`settings.ts` fallback+merge。
- **媒体**：`backend/stage/media.py` `StageMediaService` + `stage_media_assets`（BLOB结果/输入音频、状态 pending/generating/ready/failed/cancelled、cache_key、attempts/max2、config_version、source_asset_id）；Image b64缓存（URL fallback不下载）、TTS→bytes、STT由同会话TTS或Base64；WorldShowRuntime `media_tasks/kick_media/_media_loop/submit_media/_media_once`，SSE `transient media.asset`；`auto_jobs` 仅提交后 narrative.committed；ledger role/callKind类型；archive media BLOB base64；content端点认证+CSP sandbox。
- **周期维护**：`WorldShowRuntime.maintenance_task/_maintenance_loop/_maintenance_scan/run_maintenance_once/start_maintenance/maintenance_status`；main 默认15秒启动；扫描 pending/retry记忆与pending/陈旧>600s generating媒体，kick既有outbox；shutdown先取消；GET `/api/stage/maintenance`。
- **压力/验收**：`tools/bench_world_seed.py` + `tools/vue-world-perf-test.mjs`：10k真实commit事件（500ticks×20）→9500叙事行，挂载13–18，DOM≤376，堆≤33MB，首载~1.2s，seek到v250/v500历史投影正确，只读且重载持久。`tools/vue-world-test.mjs` 10/10含真实媒体UI（PNG decode、缓存无调用、WAV readyState/duration、TTS→STT、直接上传、503自动重试失败→手动重试恢复、成本按image/tts/stt聚合）。后端 `test_stage_media.py` 5例含周期恢复。所有测试临时数据/mock上游，公网 v0.8.0 未部署。


## 审计附注（v2.2.0）

实际依赖图和边界评估以 `docs/audits/v2.2.0/README.md` 为准：原生 stage 是经哈希完整性校验的可信可选运行时，与核心同权限且存在双向耦合；ST 兼容扩展是独立 opaque-origin sandbox，二者不能等同。
