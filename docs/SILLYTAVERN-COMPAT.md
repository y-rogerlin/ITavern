# SillyTavern 扩展链接安装与兼容层

> 调研与设计基线：2026-12-25。官方源码以 SillyTavern `1.20.1` 标签为准；第三方扩展会持续变化，兼容性以安装时静态报告和实际运行结果为准。

## 1. 结论先行

SillyTavern 的 UI 扩展不是一套稳定的跨宿主插件 ABI，而是**直接运行在 SillyTavern 页面里的任意 ES Module JavaScript**。官方文档明确说明它们对 DOM、JavaScript API 和 `SillyTavern.getContext()` 几乎有无限制访问权。因此：

- **不能把任意 SillyTavern 扩展无差别导入 ITavern 并宣称兼容。**
- 可移植部分是：`manifest.json`、`SillyTavern.getContext()` 的稳定子集、`eventSource`、`extensionSettings/saveSettingsDebounced` 与扩展自己的界面。
- 依赖内部模块相对导入（`../../../../script.js`、`../../../utils.js` 等）、未打包 NPM 包、SillyTavern 精确 DOM、后端私有端点、Slash Commands/生成管线拦截、服务端 Node 插件的扩展，不能在通用兼容层里完整运行。
- 正确方向是**隔离的可选兼容子集**：链接安装 + 不可变提交固定 + 静态前置检查 + 明确标记实验性/需要适配，而不是把不可信第三方 JS 注入主应用同源上下文。

## 2. SillyTavern 官方机制核对

| 主题 | 官方实现事实 | 对 ITavern 的启示 |
| --- | --- | --- |
| 清单 | 每个扩展目录有 `manifest.json`；文档必填 `display_name/js/author`，`js` 为入口，`css` 可选，`loading_order` 越大越晚；`homePage`、`version`、`i18n` 等为元数据。运行时强制程度比文档弱，安装端只要求 JSON 对象。 | 接受真实世界的宽松清单，但兼容层对 `js/css` 路径与归档结构做严格安全检查。 |
| 加载 | `addExtensionScript` 动态添加 `<script type="module" async src="...">`，`addExtensionStyle` 添加 `<link rel="stylesheet">`；按 `loading_order` 依次等待。`hooks` 再动态 `import()` 调用模块导出。 | 用独立 iframe 内模块加载自己的入口，不往 ITavern 主文档注入 `<script>`。 |
| 上下文 | 官方稳定方式是 `SillyTavern.getContext()`，返回状态、事件、设置、生成/消息/角色 API 等聚合；`eventSource/event_types/extension_settings/saveSettingsDebounced` 原本是 ES 模块导出，并非官方保证的 `window` 全局。 | 兼容层优先提供 `SillyTavern.getContext()`；另对旧式全局用法提供显式兼容别名，但只覆盖文档化子集。 |
| 依赖 | `requires/optional` 指已弃用 Extras 服务模块，缺失会阻止加载；`dependencies` 指其他 ST 扩展目录名，不自动安装。 | `requires` 非空直接标记需要适配；`dependencies` 在启用前检查已安装且启用的兼容扩展。 |
| 版本门 | `minimum_client_version` 不满足会阻止加载；`hooks` 为生命周期导出名；`generate_interceptor` 是全局函数名字符串。 | 不伪造 SillyTavern 版本兼容；未桥接的钩子/拦截器明确列为警告或不支持。 |
| 安装 | 官方从 Git 仓库 URL 以 shallow clone 下载，可指定 branch；v1.20.1 不再自动执行 npm install，需要 NPM 库的扩展应自行打包。 | 参考“粘贴链接安装”的体验，但默认不执行 git/npm/任意安装脚本。 |
| 风险 | 任意 JS 与 ST 同源，可读改聊天与设置、借会话调用 API、外传数据；清单 realpath 检查并不构成沙箱。官方明确提醒第三方扩展有安全风险。 | ITavern 必须用不透明源 iframe 沙箱 + 受限消息桥，不把宿主凭据或可随意调用的宿主 API 暴露给扩展。 |

### 主要官方来源

- [UI Extensions 开发指南](https://docs.sillytavern.app/for-contributors/writing-extensions/)
- [Extensions 安装与第三方风险](https://docs.sillytavern.app/extensions/)
- [加载器 `public/scripts/extensions.js`](https://github.com/SillyTavern/SillyTavern/blob/1.20.1/public/scripts/extensions.js)
- [上下文 `public/scripts/st-context.js`](https://github.com/SillyTavern/SillyTavern/blob/1.20.1/public/scripts/st-context.js)
- [安装端点 `src/endpoints/extensions.js`](https://github.com/SillyTavern/SillyTavern/blob/1.20.1/src/endpoints/extensions.js)
- [事件表 `public/scripts/events.js`](https://github.com/SillyTavern/SillyTavern/blob/1.20.1/public/scripts/events.js)

## 3. 真实扩展示例证据

官方示例 [Extension-TopInfoBar](https://github.com/SillyTavern/Extension-TopInfoBar) 的 `manifest.json` 声明 `js:index.js`、`css:style.css`、`loading_order:100`、`i18n`。它的入口首先通过 `SillyTavern.getContext()` 取多个 API，但紧接着从相对路径导入：

- `../../../group-chats.js`
- `../../../../script.js`
- `../../../utils.js`
- `../../../constants.js`
- `../../../i18n.js`

并直接查找 `#movingDivs`、`#sheld`、`#chat`、`#generic_draggable_template`、`#rm_api_block` 并与 `#extensionsMenu` 等宿主 DOM 交互。因此即使它使用了公开上下文，也不属于“仅文档 API 的纯 UI 扩展”；通用隔离层无法原样提供这些内部模块与布局，应报告为需要专门适配，而不是安装后假装可用。

### 3.1 生态静态抽样（未在 ITavern 运行这些第三方代码）

| 扩展 | 入口主要依赖 | 初判层级 |
| --- | --- | --- |
| Official EmojiPicker | Webpack 打包 emoji-mart/Popper，无 ST 内部导入；但只用 `#send_textarea`、`#rightSendForm` 等 ST DOM | B（静态无深导入，但依赖 ST DOM，隔离页面不能原样使用） |
| Official CodeRunner | Webpack 打包 sandboxjs，使用 getContext/events、toastr、`#chat .mes_text` | B（需 DOM/全局） |
| Official Dice | 深导入 script/popup/slash-command/utils，使用 jQuery、`SillyTavern.libs.droll/Popper`、slash commands/function tool | B/C |
| Official TopInfoBar | 深导入 script/group-chats/utils 等并绑定大量 ST DOM | B/C |
| Official QuickPersona | 深导入 script/power-user/personas/lib，调用头像与用户状态函数 | B/C |
| Official PromptInspector | 深导入 script/extensions/popup，挂提示词装配事件修改生成上下文 | C |
| Official Timelines | 多 ESM，vendored Cytoscape/Tippy，深导入 script/extensions/power-user/bookmarks/tokenizers，使用 `/tl` 命令 | C（脆弱） |
| JS-Slash-Runner | Vite/Vue3/Pinia 产物仍外部导入大量 ST script/utils/i18n 内部符号，含 iframe 通信，声明 hooks | C |
| st-memory-enhancement | 原生多文件 ESM，绝对导入 `/script.js`、`/lib.js`、`/scripts/*`，jQuery/toastr/宏/生成事件 | C（脆弱） |

抽样只能说明结构差异，不能作为全生态比例或兼容保证。结论是优先做**安全链接安装 + 静态前置报告 + 隔离的最低兼容 API**；对深导入/DOM/生成管线的具体扩展应逐个移植，而非继续堆同名全局制造虚假兼容。

## 4. ITavern 落地方案

### 4.1 链接安装（比 SillyTavern 默认更严格）

1. 用户粘贴 `https://github.com/<owner>/<repo>`，可选填分支、标签或提交。
2. 服务端只接受 GitHub HTTPS 仓库链接；解析所有者/仓库后由固定 GitHub API 获取提交 SHA，并下载该不可变提交的 tarball。不调用用户提供的 shell、git hooks、submodule、LFS、npm scripts 或 postinstall。
3. 归档限制：压缩体积上限、总解压体积、条目数、单文件大小；只允许普通文件/目录，拒绝绝对路径、`..`、反斜杠、NUL、重复路径、符号链接/硬链接/设备节点。
4. 校验 `manifest.json`、入口 JS、可选 CSS 路径均位于扩展根目录内；记录提交 SHA、归档 SHA-256、文件大小与哈希。
5. 安装可能成功但扩展标记「需要适配 / blocked」：保留为禁用状态并展示原因，不执行其入口。

### 4.2 隔离兼容运行层（实验性）

- 每个已启用且前置检查通过的扩展在独立 `<iframe sandbox="allow-scripts">` 中运行。不赋予 `allow-same-origin`、top-navigation、popups 等权限；其源为不透明源，不能直接访问 ITavern DOM、Pinia、本地存储、登录 Cookie 或同源 API。
- 扩展静态资源由专用 `/st-extensions/<id>/...` 路由提供，附带受限 CORS 与 CSP `sandbox allow-scripts; frame-ancestors 'self'`，避免直接顶层打开扩展页面获得应用同源权限。
- 兼容桥只通过带随机 nonce、校验 `event.source` 的 `postMessage` 提供文档化子集：
  - `SillyTavern.getContext()`、`event_types`；
  - 内存事件总线 `eventSource.on/once/off/emit`；
  - `extension_settings` / `extensionSettings`、`saveSettingsDebounced` / `saveSettings`，持久化到后端每扩展独立的 JSON 状态；
  - 宿主主动发起的只读聊天/角色快照及有限事件（如聊天切换、新消息）。
- **不提供**：任意 `fetch` 代理、宿主凭证、Shell/文件系统、模型调用转发、生成拦截器、Slash Commands 注册、主界面 DOM 注入、World Info/向量/供应商等 SillyTavern 内部模块。扩展自己的页面可见，但不能像 ST 那样在宿主每个位置插按钮。
- 若扩展加载或运行时异常，宿主显示错误状态并记录最后错误；不影响主应用与剧情数据。

### 4.3 静态前置检查与分层

| 等级 | 判定 | 行为 |
| --- | --- | --- |
| ready / 前置检查通过 | `js/css` 存在；入口及本地相对依赖可解析；无 ST 内部导入、无 bare NPM 导入、无 `requires` Extras、扩展依赖可满足 | 可启用；仍需运行验证，界面标「实验性」 |
| blocked / 需要适配 | 导入 `script.js`/内部模块、未打包 bare 模块、缺失相对文件、要求 Extras、依赖缺失或禁用 | 可查看报告、可卸载；默认禁用 |
| 不在兼容范围 | 服务端 Node 插件、需精确 ST DOM/内部私有 API、生成管线拦截、Slash 命令/工具注册、全页面重写 | 不宣称兼容，建议使用 ITavern 原生插件接口或专门移植 |

### 4.4 已知限制

- 此兼容层不是完整 SillyTavern 运行时，也不是对第三方扩展安全性的背书；沙箱限制可访问的宿主权限，但扩展仍可在自己的 iframe 内运行任意 JS、消耗 CPU/内存或访问其自身网络可达服务。只安装可信来源。
- 依赖打包器自带运行时的自包含 UI 扩展最可能工作；纯文档 `getContext`/事件/设置扩展可逐步扩展适配。通用层不提供 jQuery/Popper 全局或完整 ST 模板引擎。
- 没有真实浏览器证据前不会将某个具体第三方仓库标记为“已验证兼容”。

## 8. v2.3.0：首个真实官方扩展实测

- 目标固定为 `SillyTavern/Extension-EmojiPicker@eee15e1598520747bd1ab382036f76910e043d1c`；官方代码仅在测试临时目录下载/解压，计算 tarball/文件哈希，结束后删除，不提交到仓库。
- 在**不注入测试 localStorage/import 替身**的真实应用 Edge 159 沙箱中实测通过 8/8：官方 bundle 挂载 `#addEmojiButton`；按钮位于帧内 `#rightSendForm`；打开官方 shadow DOM 的 `em-emoji-picker`（352×435、190 个按钮、搜索聚焦）；点击笑脸后 `Hi ` 变为 `Hi 😀` 且仅派发一次 input；刷新后重新初始化；页面错误 0、控制台错误 0。
- 为使官方 bundle 工作，兼容层增加两项受控设施：
  1. 不透明源 `localStorage`/`sessionStorage` 改用每帧有界内存实现。它不读写宿主存储、不持久化；需要持久化的扩展仍必须使用桥的 `extensionSettings`，不能依赖浏览器本地存储跨刷新保留。
  2. `/scripts/extensions/third-party/<repo>/<rel>` 仅映射至安装记录中来源仓库唯一匹配且已启用、逐文件校验通过的同一个扩展；不能映射宿主任意路径，不提供代理。
- 帧内提供的 ST 形状 DOM 仍是最小子集（`#sheld/#chat/#send_form/#send_textarea/#rightSendForm/#leftSendForm/#extensionsMenu` 与两个设置槽），不是完整 ST DOM/CSS/主题承诺；依赖深层 `script.js` 导入、未打包 NPM 模块、slash command、生成拦截器或后端私有端点的扩展仍需专门适配。
- 可复现命令：`node tools/st-compat-official-emoji-test.mjs`（离线复用可传 `ST_EMOJI_OFFICIAL_TARBALL`）。本地 authored fixture `node tools/st-compat-real-extension-test.mjs` 与原有 `node tools/st-compat-test.mjs` 同时通过。

## 9. v2.3.1：开启登录门时的官方 EmojiPicker 实测

- 可复现命令：`npm run test:st-compat-official-auth`（等价于 `node tools/st-compat-auth-official-test.mjs`；离线复用同样可传 `ST_EMOJI_OFFICIAL_TARBALL`）。本次实测 8/8 步通过。
- 测试为每次运行生成随机临时凭据，按 `AuthGate` 的 PBKDF2-HMAC-SHA256 格式只把临时 `auth.json` 写入系统临时目录，并通过现有临时 fixture 后端的临时启动包装强制 `auth_enabled=True`。凭据、数据库、认证文件、日志、解压的官方文件都在临时目录，不使用生产凭据或数据，退出时删除。
- 真实 Edge 159 从 `/login` 提交 `username`、`password`、`next`（该登录表单没有 CSRF 隐藏字段要求），收到 `303 -> /` 与 HttpOnly、SameSite=Lax 的临时 `lin_session`；应用报告 `authRequired=true`，携带该会话的 `/api/health` 指向临时数据库。随后通过已登录浏览器的 API 安装固定提交的官方扩展并显式启用：`Emoji Picker v1.0.0`，32 个校验后的官方文件，状态 `ready`。
- 刷新后官方扩展仅在 `sandbox="allow-scripts"` 的 iframe 内运行：`window.origin === "null"`，读取父页面文档抛出 `SecurityError`；帧内官方 `#addEmojiButton` 就绪，点击打开 352×435、190 个按钮并聚焦搜索框的 `em-emoji-picker`，点击 Grinning Face 将 `Hi ` 变为 `Hi 😀`（恰一次 input，U+1F600），宿主 DOM 不出现官方控件或输入框。页面错误 0、控制台错误 0。
- 认证边界实测（服务端记录是否收到 `Cookie` 请求头）：登录 POST 无 Cookie；API 安装 POST 与启用 POST 均收到临时 `lin_session` 并返回 200。iframe **文档导航**由已登录宿主页面发起，Edge 会照常附带宿主 Cookie；但该文档是不透明源，读不到会话，且该静态文件本身可无会话访问。真正由不透明帧发起的三个请求——兼容桥 `__compat__/bridge.js`、官方入口 `dist/index.js`、懒加载 `714.index.js`——浏览器与服务端均确认未携带 Cookie，仍全部 200；直连无 Cookie 的 `frame.html` 与原官方 chunk 也均 200，后者字节哈希等于固定官方 `dist/714.index.js`。
- 完全无会话时：`GET /api/st-compat/extensions` 返回 401 JSON（`需要登录后访问`），不泄露扩展列表；`GET /st-extensions/nonexistent` 返回 404 JSON（`ST compatibility extension not found`、无 `Location`），不是登录重定向或登录 HTML。

## 10. v2.3.2：第二个真实官方扩展 TypingIndicator（受控虚拟模块）

- 目标固定为 `SillyTavern/Extension-TypingIndicator@3c5ef68e2c4bc4b152078965a153f12aa5aad513`；官方 tarball 仅在测试临时目录下载，校验 tarball SHA-256 与 `manifest.json/index.js/style.css/i18n` 文件哈希，退出时删除，仓库不保存官方代码。可复现命令：`npm run test:st-compat-official-typing`（或 `node tools/st-compat-official-typing-test.mjs`；离线复用可传 `ST_TYPING_OFFICIAL_TARBALL`）。本次真实 Edge 159、无浏览器注入替身、无网络拦截实测 **10/10**，页面错误 0、控制台错误 0。
- **虚拟模块是显式白名单，不是通用 ST 模块模拟。** 仅四个精确根路径由 ITavern 自己编写的静态 shim 提供，且只导出以下具名符号：
  - `/script.js`：`name2`、`eventSource`、`event_types`、`isStreamingEnabled`、`saveSettingsDebounced`；
  - `/extensions.js`：`extension_settings`；`/group-chats.js`：`selected_group`；`/i18n.js`：`t`。
  这些路径正是 `/st-extensions/<id>/index.js` 中官方深层相对导入在浏览器里解析出的 URL。shim 只读取帧内 `SillyTavern.getContext()` 和桥事件，不访问 Cookie、宿主存储、网络或宿主 API；响应与兼容资产一样带受限 CORS/CSP、`no-store`、`nosniff`，不设 Cookie。`t` 只做模板插值，不加载 ST 语言包；`isStreamingEnabled()` 在当前宿主默认返回 `true`（ITavern 生成走流式传输），若宿主上下文显式提供布尔值则以其为准；`name2`/`selected_group` 随桥的上下文更新事件刷新。
- **静态分析器按同一白名单精确分类。** 只有上述模块的受支持具名导入（含 `as` 别名）判为 `ready` 并给出 `st-virtual-module-shim` 非阻断警告，明确标注“ITavern-authored / not general SillyTavern module emulation”。未导出符号、默认/命名空间/副作用/动态导入、再导出、其它内部模块（如 `utils.js`）及解析不到虚拟根路径的深层导入仍判 `blocked`（`unsupported-virtual-import` 或 `host-internal-import`）。
- **最小 DOM/全局补充。** 帧脚手架增加 `#typing_indicator_template`、`.inline-drawer*`/`.checkbox_label` 最小样式和仅用于主题变量回退的 `--SmartThemeBodyColor/--SmartThemeShadowColor/--shadowWidth`；桥新增极小的全局 `$`/`jQuery` 兼容函数，只支持 `$(Element).show(callback?)`/`.hide(callback?)`，**不是 jQuery**，其它选择器/动画/链式 API 不提供。宿主只上报 `generation_started` 时，桥在同一帧内以相同 `(type, params, dryRun)` 参数补发 `generation_after_commands` 给监听者。
- **实测行为。** 官方 `index.js` 直接运行：`#extensions_settings` 内渲染官方设置抽屉及 `#typingIndicatorEnabled`、`#typingIndicatorShowIfStreaming` 两个真实复选框。默认 disabled 时宿主生成事件到达也不显示；仅勾 Enabled（streaming 关闭、宿主流式开启）仍不显示；勾选 Show if streaming 后，开始流式生成时官方 `.typing_indicator` 出现在 `#chat` 内，含三个 `smoothFade` SVG 圆点与 `${name2} is typing...` 文案（实测角色名“输入提示角色”），sticky/bottom/opacity 来自官方 `style.css`。`generation_ended`、`generation_stopped`、`chat_id_changed` 均通过最小 `$().hide` 回调移除指示器；关闭 streaming 或关闭 Enabled 后生成不再显示。两个开关经 `extension_settings`/`saveSettingsDebounced` 持久化到后端，刷新宿主后恢复勾选且指示器仍可见可隐藏。设置读写、指示器显示隐藏均在沙箱帧内，宿主 DOM 不出现官方节点。
- **验证边界与限制。** 测试没有配置真实 LLM；为离线驱动，测试把与宿主 chat store 相同形状的流式消息写入 `window.__itavern.session.messages` 并调用 `chat.setBusy()`，由真实的 `StCompatWorkspace` watcher/tracker 发出 `generation_started/ended/stopped`，并非真实模型生成。虚拟模块只覆盖这四个文件及列出的导出；jQuery 兼容仅限 `$(Element).show/hide`；i18n 不做 ST 翻译目录/语言协商；主题变量只是最小回退，不承诺完整 ST CSS。其它官方扩展、其它内部符号或模块仍需逐个审计与专门适配，不能据此宣称通用 SillyTavern 兼容。

## 10. 第三候选评估：Extension-Objective 仍不进入 ready

- 官方 SillyTavern/Extension-Objective 体积小，但实际入口导入多文件：`generateQuietPrompt`、`renderExtensionTemplateAsync`、`substituteParams`、`waitUntilCondition`、`is_group_generating`、`dragElement`、`loadMovingUIState`、`Popup`、`SlashCommandParser/SlashCommand` 等；还依赖广泛 jQuery 方法、聊天 metadata 写入、注入 extensionPrompt、静默生成和 slash command。
- 这些属于生成管线/宿主状态写权限，不是当前九个只读/显示符号可安全覆盖的范围。结论：继续 blocked/需要专门适配，不为了扩大数量加入宽泛 jQuery 或生成代理。
- 目前真实官方运行证据保持为两个：EmojiPicker（普通与认证版）和 TypingIndicator；其余只做结构分级。


## 11. 兼容现状快照（v3.2.0）

- **安装链已可用**：插件抽屉「安装插件」接受 GitHub HTTPS 仓库链接及可选 ref，固定提交；拒绝私有/非 GitHub 链接、符号链接、越界、超限、缺少/篡改文件；不执行 npm/git hooks。非 ready 扩展仅可安装查看问题，不能启用。
- **运行隔离**：启用扩展仅运行于 `sandbox="allow-scripts"` 不透明源 iframe；有 nonce/source 校验的 postMessage 桥；宿主 DOM、Cookie、同源 API 不可直访。未授予 allow-same-origin。
- **兼容桥范围**：getContext 稳定子集、eventSource/event_types、extension settings 持久化、有限聊天快照/事件（含 stream/edit/swipe/generation 等已补事件）、四个自写虚拟模块 `/script.js` `/extensions.js` `/group-chats.js` `/i18n.js` 的白名单具名导出；最小 DOM 脚手架及极窄 `$().show/hide`，帧内临时 Storage 回退。并非完整 ST 运行时。
- **真实验证仅两个官方扩展**：EmojiPicker（无认证与真实登录版本均通过），TypingIndicator（10/10 设置、真实生成事件驱动显示与关闭）。EmojiPicker 本地存储仅帧内，TypingIndicator 的 t 只做插值。第三方其他扩展没有逐项保证。
- **暂不支持**：任意深层 ST 内部模块、未打包 NPM、slash commands/工具注册、生成拦截与静默生成、完整 jQuery/Popper/toastr、完整 ST DOM/CSS 主题、角色卡/世界书管理 API、后端私有端点、Extras。Objective 已静态评估因 generateQuietPrompt/SlashCommand/chat_metadata/Popup 等继续 blocked，未运行。
- **下一步优先级**：更多纯 UI 官方扩展做最小显式适配并逐个实测；为文本/媒体工具暴露受权限与用户确认的窄 host API；不将静态 ready 宣称为实际兼容，不向主页面注入第三方脚本。
