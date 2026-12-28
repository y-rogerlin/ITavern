# ITavern 1.0

**本地优先的 AI 角色对话与写作工作台。**
ITavern 把角色卡、世界书、提示词预设、长期记忆与六类模型配置放在同一个可控工作区里；经典聊天专注稳定写作，剧情推进与 SillyTavern 兼容通过可选扩展提供。

> 当前正式版本：**1.0.0**。版本号、`/api/health`、前端与文档统一为 1.0 系列；此前 0.x–3.x 是同一代码库的迭代历史。

## 核心能力

| 领域 | 能力 |
| --- | --- |
| 角色与资料 | 角色卡导入、角色库、Markdown/图片等资料导入、世界书关键词触发、内嵌世界书、角色/全局作用域 |
| 对话与写作 | 单会话候选回复、编辑/复制/分支/重新生成/继续、上下文预算检查、预设提示词栈、聊天搜索、角色名命名与最新消息预览 |
| 模型体系 | `chat / embedding / image / rerank / stt / tts` 六类连接与预设；具名配置＝同类型模型＋预设；支持兼容 OpenAI 风格接口的流式回复、试聊与试调用 |
| 对话工作台 | 默认满屏沉浸界面、只读调用后台、真实 token/延迟/账本、角色关系网、记忆图谱、混合检索与向量缺失降级、可选原生 TLS |
| 消息内嵌媒体 | 输入框内置 `/画` 与麦克风/音频转写；显式生图、TTS 朗读及自动任务直接显示在对应消息内；STT 转写进入可编辑输入框，默认不自动发送 |
| 自动化 | 默认纯手动；显式开启受限生图规划、自动配图、自动朗读、语音自动发送；预算、冷却、去重、可取消与任务重试上限 |
| 可选剧情插件 | 独立签名安装的「剧情」工作台：单窗口多模型、导演选角、逐刻度调度、记忆/媒体、后台与内嵌故事背景；停用或卸载保留业务数据 |
| 插件系统 | 原生插件 ZIP 上传/官方目录安装/启停/两步卸载；Ed25519 发布者签名、文件哈希、归档安全校验；核心不内置剧情界面 |
| SillyTavern 兼容 | 实验性：GitHub 链接固定提交安装、静态分析、不透明源 iframe 沙箱与最小兼容桥；已实测官方 EmojiPicker、TypingIndicator |

## 设计原则

- **数据在本地**：业务数据保存在规范化 SQLite；上传和媒体附件由本机服务管理，不依赖云端账户或遥测。
- **模型调用可解释**：每次模型调用、媒体任务、取消、失败和用量均可在后台查看；不把不可见的多模型调用伪装成免费操作。
- **插件按需安装**：剧情是可选原生插件，不是运行核心所需；原生后端与用户同级信任，只安装可信签名包。
- **ST 兼容安全优先**：第三方扩展只在 `sandbox="allow-scripts"` 不透明源 iframe 运行，不能访问宿主 DOM、Cookie、密钥或同源 API；不执行 npm/git hooks。
- **先审计再重构**：1.0 发布前完成全量架构/安全/移动端/清理审计，见 [v1.0.0 审计报告](docs/audits/v1.0.0/README.md)。

## 支持平台

- **Windows 10/11**：Python 3.10+ 运行服务，Node.js `^20.19 || >=22.12` 构建前端（发布包已附 `dist` 时运行期无需 Node.js）。
- **Linux x64**：同一 Python 后端，提供 systemd 模板与跨平台启动器；详见 [部署指南](docs/DEPLOYMENT.md)。
- **安卓手机/平板**：支持 Chrome 等现代移动浏览器访问已部署的 HTTPS 服务，不是独立 APK；手机端提供满屏对话、设置抽屉、底部插件抽屉与剧情移动导航。语音输入需要安全上下文（HTTPS 或 localhost）。
- 桌面浏览器：推荐最新 Microsoft Edge / Chrome；其他 Chromium 系浏览器原则上可用，未逐一认证。

## 快速开始

要求 Python 3.10+、Node.js 20.19+（或 22.12+）。前端构建后，服务运行只依赖 Python。

```powershell
# Windows PowerShell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm ci
npm run build
npm run serve
# 可选剧情插件前端：npm run build:plugin-stage
```

```bash
# Linux
python3 -m venv .venv
.venv/bin/python3 -m pip install -r requirements.txt
npm ci
npm run build
npm run start:linux
```

打开 `http://127.0.0.1:8765/`。`npm run serve/start/start:linux` 通过 `tools/launch.mjs` 自动选择显式 `ITAVERN_PYTHON/PYTHON`、项目 `.venv` 或系统 Python。也可直接运行：

```text
python -m backend.main --host 127.0.0.1 --port 8765 --data-dir data --site-dir dist
```

- `cryptography>=42,<52` 是核心运行依赖（凭据 AES-256-GCM 加密）；`aiohttp>=3.9,<4` 供可选剧情插件异步上游调用。
- 开发模式：先启动后端，再运行 `npm run dev` 并访问 Vite 输出地址。
- Windows、Linux systemd、反向代理、原生 TLS、安卓访问与备份说明见 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**。

## 安全与数据

- **凭据静态加密**：Provider API Key、非空自定义头/敏感参数使用 AES-256-GCM 与分字段 AAD 加密；主密钥默认位于数据目录外 `.secrets/master.key` 或由 `LIN_TAVERN_MASTER_KEY` 提供。丢失主密钥将无法恢复已加密凭据，请离线单独备份。
- **导出不是整库备份**：设置页「导出配置 JSON」只导出模型、预设与可移植配置，不含对话、上传、插件或主密钥；默认脱敏 API Key 与敏感值，仅显式勾选才导出明文。完整备份见部署指南。
- **访问控制**：公网/局域网共享前必须设置 `LIN_TAVERN_AUTH_REQUIRED=1` 与认证文件 `LIN_TAVERN_AUTH_FILE`，并置于 TLS 或受信反向代理后。设置页「账号安全」可验证当前密码后修改为新 PBKDF2 哈希，并使所有现有登录会话失效。
- **默认仅回环监听**：`127.0.0.1`。无认证模式拒绝非回环 Host；不要将未认证实例暴露到公网。
- **凭据工具**：`python tools/secrets_cli.py status|init-key|backup-key|rotate|reencrypt`。发布签名私钥独立于仓库保存，校验说明见 [插件签名](docs/PLUGIN-SIGNING.md)。

## 插件与 SillyTavern 兼容

- 顶栏「插件」打开底部抽屉。「已安装」管理原生插件和已安装 ST 兼容扩展；「安装插件」包含 ST GitHub 链接安装、官方原生包安装/下载与本地 ZIP 导入。
- 核心新装默认不含演出后端；官方 `stage` 原生插件随仓库提供签名安装包，安装后出现「剧情」。原生插件以本机应用权限运行，只安装可信官方包。
- ST 兼容当前是**隔离轻量 UI 兼容子集**。真实运行验证仅两个官方扩展：
  - **EmojiPicker**：无认证与启用登录门环境的真实浏览器回归通过。
  - **TypingIndicator**：设置持久化、真实生成事件驱动官方输入提示显示/关闭，10/10。
- 依赖任意 ST 内部模块、slash commands、生成拦截器、静默生成、广泛 jQuery/Popover/DOM、Extras 内部服务的扩展会标记「需要适配」，不会被描述为自动兼容。完整矩阵与下一步见 [SillyTavern 兼容说明](docs/SILLYTAVERN-COMPAT.md)。

## 项目结构

```text
backend/             核心 Python HTTP API、SQLite Repo、模型运行时、安全、插件与 ST 兼容、聊天媒体/账本
server/              经审计可复用的核心上游/认证/导入模块及兼容迁移夹具
src/                 Vue 3 + TypeScript + Pinia 工作台（对话、角色库、世界书、配置、记忆、导入、外观、插件）
plugins/stage/       可选剧情原生插件源码（backend、frontend-src、独立前端构建、测试）
tools/               打包/签名/密钥 CLI、跨平台启动器、浏览器/多进程/回归验收
deploy/              登录页、systemd 模板、密码重置工具
docs/                部署、安全、ST 兼容、架构与版本审计报告
plugin-packages/     官方签名 stage 安装包（随正式仓库提供）
```

更详细的分层、请求链、数据模型、插件边界和异步租约见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 测试与质量

主要入口（完整说明见 `package.json` 与 [v1.0.0 测试基线](docs/audits/v1.0.0/README.md)）：

```text
npm run typecheck               # 宿主 TypeScript/Vue 检查
npm run typecheck:plugin-stage  # 可选剧情前端检查
npm run build && npm run build:plugin-stage
python -m unittest backend.test_backend backend.test_models backend.test_security backend.test_plugins -v
python -m unittest backend.test_auth_password backend.test_release_hardening backend.test_chat_tools backend.test_chat_media backend.test_chat_blocks -v
node tools/vue-e2e-test.mjs            # 经典工作区真实 Edge 回归
node tools/chat-workspace-e2e.mjs      # 满屏对话、媒体内嵌、自动化
node tools/plugin-drawer-e2e.mjs       # 启动进度、插件底部抽屉
node tools/st-compat-test.mjs          # ST 链接安装/沙箱/持久化夹具
node tools/mobile-layout-e2e.mjs       # 360px 安卓视口 + 760px 平板响应式与触控
```

- 针对 Windows 的 Edge E2E 使用本机 Edge/Chromium，可用 `BROWSER_PATH` 覆盖；Linux 可用 Playwright Chromium 路径。
- 后端测试使用临时 SQLite/本地 mock 上游；测试不读取生产数据。多个全套后端测试应串行运行，避免 Windows mock 端口争用。
- 1.0.0 修复了审计确认的以下问题：非对话模型测试/调用的跨源重定向凭据泄漏、聊天媒体慢任务租约过期丢结果、登录与改密竞态、登录 POST 同源检查、同源麦克风被 Permissions-Policy 禁止、手机剧情导航丢失、设置窄屏导航与触控尺寸、Linux 启动示例错误。
- 仍保留并明确记录的边界：自动化去重/预算在高并发请求下尚非完全原子；规划预算为单次请求作用域；Android 仅真实响应式 Edge 视口验证，未跑实体设备/Chromium Android 专有回归；ST 运行时只覆盖受控子集，不是通用 ST 兼容层。

## 文档

- [v1.0.0 完整审计与质量报告](docs/audits/v1.0.0/README.md)
- [部署指南（Windows / Linux / Android 客户端）](docs/DEPLOYMENT.md)
- [架构说明](ARCHITECTURE.md)
- [SillyTavern 兼容矩阵与证据](docs/SILLYTAVERN-COMPAT.md)
- [原生插件发布者签名](docs/PLUGIN-SIGNING.md)
- [v2.2.0 历史架构审计](docs/audits/v2.2.0/README.md)

## 许可证

本仓库当前未附开源许可证文件；正式对外分发或再发布前请由权利人确认授权范围。


## v1.1.0 — Summaryception 主机摘要实验

- 热门扩展定向适配第一项：固定 `Lodactio/Extension-Summaryception@db24fd70847cde07e1feb11317a14eacd7d697d3`（v6.7.0）。
- **ITavern 原生摘要面板**：在 ST 兼容工作区打开 Summaryception 后，可绑定独立、有效的文字模型，设置摘要/输入/token/超时上限，显式启用、立即摘要当前会话、查看和清除摘要。默认关闭。
- 新的助手回复提交后，后台单轮摘要以 `mode=summaryception` 记入既有账本；摘要独立存储于 data 内适配器文件、按 ITavern 会话隔离；后续上下文只插入一份以不可信历史数据框定的记忆，可随时停用/清除。摘要失败保留旧记忆且不阻断聊天。
- 官方 iframe 仍为 `experimental-ui-only`：真实设置页能打开但全部功能控件禁用，不执行官方递归摘要、向量/正则记忆、Ollama/Profile 管线或 slash commands。不要把此版本称为官方 Summaryception 全功能兼容。
- 验证：原生面板+真实聊天+摘要上游 E2E **8/8**；新增后端测试 **8/8**；ST 兼容后端 **38/38**。


## v1.1.1 — 摘要适配生命周期联动

- Summaryception 主机摘要现在还要求固定上游扩展实际处于已安装且启用状态；扩展被停用或卸载时，即使摘要配置仍保存为启用也不会注入或自动调用模型。
- 中途已开始的摘要若在扩展停用后完成，只保存自有摘要而不注入；重新启用扩展后恢复保留贡献。重新启用摘要开关可再次自动生成。
- 原生摘要面板 `effective.attached` 区分挂载与实际贡献；真实 Edge 回归仍含扩展停用撤销/重新启用恢复。


## v1.2.0 — TopInfoBar 官方快捷栏实验适配

- 固定 `SillyTavern/Extension-TopInfoBar@5e7a723a46cb0cf9bc8c7cf24e63c6f707821025` v1.0.0；官方原版入口/高亮/样式在隔离工作区运行。
- 可用：官方侧栏列出当前角色真实 ITavern 会话、切换会话、新建会话（遵循角色名标题）、搜索仅在只读镜像内高亮。
- 未支持且明确禁用：Rename、Delete、Close、chat-file manager、Connection Profiles；UI-only兼容不提供密钥/文件/任意代理/宿主 DOM。
- 真实 Edge 官方扩展 E2E 8/8，ST 后端 41/41，夹具9/9。


## v1.2.1 — 经典聊天默认窗口，空会话保留宿主界面

- 经典聊天首次打开与刷新后默认保持正常工作台：宿主顶栏、会话侧栏和导航可见；只有用户点击「全屏」才进入沉浸模式。
- 无活动会话或全屏时删除最后一个会话会自动退出沉浸，恢复宿主顶栏、会话栏、空状态引导「去角色库／导入角色卡」。
- 回归：聊天工作台14/14（含刷新不自动全屏、删除最后会话恢复）、UI/账号设置6/6、经典综合20/20。


## v1.3.0 — 空白对话、直接对话模型与连接测试

- 「+ 新会话」默认创建真正无角色、无开场白的「空白对话」；角色卡「开始对话」仍创建该角色会话并写入开场白。空白对话采用通用助手系统提示，不伪装成角色。
- 会话顶部模型选择分两类：「使用配置」沿用保存的模型+预设组合；「直接使用对话模型」直接选择已保存对话模型，默认使用模型默认参数，并可另行选择某个对话预设或随时移除。选择、预设均随会话独立保存，不修改全局配置。
- 后端解析/账本/发送统一支持直接模型；不再要求存在完整配置才能聊天，也不把配置中的预设偷偷带入直接模型。密钥仍只在服务端解析。
- 模型添加与编辑界面提供「测试连接」：直接测试当前基础表单，包括未保存地址/密钥；显示成功/失败原因，不保存草稿、不切换当前配置。
- SQLite 可加性迁移保留既有会话/消息：`sessions.character_id` 允许 NULL，新增 `direct_provider_id`；导出/Fork 快照保留来源。
- 验证：后端主套件25/25；专用真实 Edge 空白/直接模型/连接测试7/7、经典综合20/20、媒体/自动化工作台14/14。


## v1.3.1 — 插件改为普通主工作区

- 顶栏「插件」不再弹出底部抽屉、遮罩或模态框；与原对话/配置/世界书一致，直接在 `#main` 普通文档流内展示，宿主顶栏持续可见。
- 保留「已安装／安装插件」双页签、列表同步加载条、启动进度条、启停/卸载/安装行为；移除关闭按钮与 Esc 返回旧工作区逻辑，通过顶栏切换页签离开。
- 回归：真实桌面插件/载入 E2E 5/5、安卓与平板响应式 5/5、ST 兼容夹具 9/9；类型检查与构建通过。


## v1.3.2 — 更换背景图片自动同步全局配色

- 统一「从图片自动取色」与「更换图片并配色」：普通更换界面背景也会在解码成功后同时提取主色与明暗，切换为自定义主题并立即应用新色盘，不再保留旧色盘或仅替换图片。
- 背景与配色只有在两项处理都成功后才一起写入；失败不产生半更新。滑块继续只调整压暗/透明度/模糊。
- 真实 Edge 回归验证：先选夜蓝琥珀，再通过换图入口上传，主题切为 custom、CSS `--accent/--canvas` 与提取值一致、背景为压缩 JPEG、保存到 SQLite；经典综合 20/20。


## v1.3.3 — 旧背景配色自动补同步

- 修复升级前已保存的错配色状态：旧版只保存了自定义背景、没有 `uiBg.paletteSynced` 标记时，进入外观页会从已保存图片重新取色，写入 customTheme/theme 并持久化。
- 上传新背景会写入 paletteSynced=true；之后用户手动选择主题属于明确覆盖，不因再次进入页面而被自动改回。
- 真实 Edge 验证新增旧状态自愈：模拟 theme=indigo-amber 且无标记，进入外观后主题转 custom、CSS accent 等于提取值、SQLite 写入 paletteSynced=true；经典综合 20/20。


## v1.3.4 — 插件工作区同步全局背景与配色

- 插件主工作区去掉不透明固定深色底，背景图重新可见；头部、页签、卡片、空态、上传区、哈希/输入区改为统一的半透明主题表面，继续受全局面板不透明度/压暗/模糊控制。
- 激活页签下划线与边框、启用描边、图标、开关、提示链接、焦点轮廓从全局 `--accent` / `--accent-hover` 派生，不再固定暖橙；成功/警告/危险语义色保留。
- 真实 Edge 设置自定义强调色 #33CCAA 与主题表面后进入插件：验证根背景透明、背景层启用、卡片使用主题色、激活页签边框/下划线与强调色一致；桌面插件/加载 E2E 5/5。


## v1.3.5 — 经典聊天矩形外框与无图标品牌

- 会话侧栏与聊天主面板取消圆角，普通窗口与全屏外框均为直角矩形；消息气泡、输入框和内部控件圆角保留。
- 左上角移除方形 IT 图标（不再输出 brand-mark/brand-glyph，也无图片/SVG），仅保留 ITavern 文字。
- 真实 Edge UI/账号安全回归 6/6；类型检查与生产构建通过。


## v1.4.0 — 会话回复选项

- 在外观「消息显示与回复」中与 JSON/HTML 渲染开关并排新增「回复选项」，默认关闭；开启持久化到 settings.prefs.replyOptions。
- 每条最终落库且未被停止的最新助手回复完成后，ITavern 使用当前会话实际生效的对话模型/配置与预设，额外非流式调用一次，生成 2–4 条（默认目标 4 条）用户口吻的简短建议。主聊天文本先保存，建议失败不阻断正文。
- 输入框正上方显示紧凑胶囊条：生成中占位、失败重试、换一批、收起；点击一条只替换并聚焦输入框草稿，不自动发送、不写消息；发送或切会话时隐藏。
- 建议缓存于 chat_reply_options，键为会话、助手消息、实际回复文本及模型路由；刷新/切回不重复付费，编辑/swipe 改变文本后重新生成；只对最新助手消息生效。
- 选项仅作为不可信纯文本按钮渲染；模型调用走账簿 mode=options，脱敏错误；选项提示词请求不含主聊天系统提示、世界书、密钥或完整无限历史，历史限定最近 12 条且每条截断。
- 验证：真实 SQLite+mock 上游后端 5/5；真实 Edge 经典综合 21/21（含默认关闭、同区三开关、真实生成、尺寸位置、换一批、点击仅填入、持久化关闭）。


## v1.5.0 — 信息减负与界面文案收敛

- 新增全局 `HelpTip` 小问号：点击、悬停与键盘可打开，Esc 或点击外部关闭；Teleport 到视口并按可用空间夹紧，360px 手机不溢出；Esc 只关说明，不误关所在抽屉或后台。
- 外观：副标题缩为「字体 · 配色 · 背景」；自动取色按钮短句；滑块与参数说明收进问号；删除重复渲染说明与整段注记；成功 toast 精简；单会话背景保留一句提示与问号。
- 聊天：输入占位仅保留输入与换行提示；作者注短提示；语音/转写/倒计时 toast 精简；后台概览、媒体、自动化说明缩为短句并把技术细节放问号。
- 插件与兼容：原生权限/保留数据、实验性兼容/可信来源结论直接可见；隔离机制、固定提交、不运行 hooks 等细节收进问号；去掉安装页长段介绍。
- 设置：标题只留版本；导出「仅配置不是整库备份」、登录保护、改密全部设备重登等关键结论直接可见；加密算法、备份范围、HTTP 与重置细节收进问号；删除迁移教程与页脚套话。
- 配置、预设、模型、角色、导入、世界书、记忆：移除重复的小字教程/常驻副标题，字段级解释收进问号；保留状态、数量、模型类型、危险确认、请求验证和错误提示，不改变后端与功能默认值。
- 验收：新增真实 Edge `npm run test:copy-restraint` 10/10，覆盖短文案、问号开关与 Esc 边界、手机位置夹紧；相关 UI 6/6、经典 21/21、移动 5/5、插件抽屉 5/5、空白对话 7/7。

## v1.5.1 — 删除指定冗余文案

- 聊天输入框去掉占位文字（保留无障碍说明，Shift+Enter 换行与发送按钮行为不变）。
- 插件页去掉顶部副标题、安装页介绍标题/分类副标题、ST 兼容提示横幅、本地 ZIP 安装的 Base64 长注释；保留各分区标题、实验性/锁定提交短提示、选择文件控件、校验错误与真实功能状态。
- 版本更新，不涉及数据库、模型、认证或业务行为。

