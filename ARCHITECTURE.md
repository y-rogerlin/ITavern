# ITavern 1.0 架构

## 1. 定位与边界

ITavern 是一个**单管理员、本地优先的 AI 角色对话与写作工作台**。服务端是 Python 标准库 HTTP + 规范化 SQLite；前端是 Vue 3/Vite/TypeScript/Pinia。模型调用经 OpenAI 风格兼容适配层访问外部或本地供应商。

边界刻意分成三层：

1. **核心**：角色、世界书、预设、模型配置、经典对话、记忆、导入/导出、安全、插件目录与 ST 兼容管理器。核心新装不包含剧情界面或 `backend/stage`。
2. **官方可选原生剧情插件**：独立签名 ZIP；前后端代码同源 iframe 运行，后端以应用权限执行，属于受信任扩展而非安全沙箱。停用/卸载只移除代码与界面，不清业务表。
3. **SillyTavern 兼容扩展**：第三方任意 JS，仅在不透明源 iframe 内执行，经最小消息桥获得只读快照和有限事件/设置能力。它是实验性兼容子集，不是完整 ST 运行时。

## 2. 运行结构

```mermaid
flowchart LR
  Browser[Chromium / Android 浏览器] -->|HTTP(S), Cookie, SSE| Main[backend.main Handler]
  Main --> Auth[server.auth AuthGate]
  Main --> Repo[Repo / SQLite WAL]
  Main --> Runtime[model_runtime]
  Main --> ChatMedia[ChatMediaManager]
  Main --> Plugins[PluginManager]
  Main --> ST[STCompatManager]
  ChatMedia --> Repo
  ChatMedia --> Runtime
  Main --> Orchestrator[ChatToolOrchestrator]
  Orchestrator --> Runtime
  Orchestrator --> ChatMedia
  Plugins -->|已启用原生 stage| Host[StageHost 窄门面]
  Host --> Repo
  Plugins --> PluginFE[同源 iframe 独立前端]
  ST --> Sandbox[opaque-origin iframe allow-scripts]
  Sandbox -->|nonce + source 校验| ST
  Runtime --> Upstream[OpenAI 风格兼容上游]
```

- `backend/main.py` 处理路由、鉴权、静态文件/插件资源与 SSE；请求线程每连接一台服务线程，TLS 握手独立线程并设超时。
- `backend/database/repo.py` 是核心持久化层，启动时幂等建表/加列迁移；SQLite WAL + 短事务。媒体大字节在独立任务表，不塞消息 JSON。
- `server/upstream.py` 是受保护聊天上游（重定向拒绝、流式读取），`backend/services/model_runtime.py` 统一解析六类配置并适配非聊天调用。
- `backend/security.py` 提供 AES-256-GCM 字段加密、脱敏、白名单导出；主密钥在数据目录外/环境变量。

## 3. 核心数据与状态

- 角色卡 `characters` 是设定来源；经典会话 `sessions` 与 `messages` 规范化保存候选回复；`sessions.title_locked` 区分手动命名与角色卡默认名称，自动预览保持最新消息。
- 六类模型连接 `providers`、预设 `presets`、具名配置 `configs`；有效参数按预设 > 模型高级设置解析。对话实时解析，舞台开场快照。
- `chat_model_calls` 记录对话/规划的真实调用结果、tokens、延迟与脱敏错误。
- `chat_media_jobs` 保存显式/自动图片、TTS、STT 任务及二进制结果；`chat_media_blocks` 关联消息、角色卡或画廊，保存受限 placement。图片/音频字节只在任务，token/attempt/lease 负责认领与完成 fencing。
- 记忆源/分块/向量与图关系、世界书、归档及角色关系在核心表；可选 stage 有独立表与迁移，卸载不删除。

## 4. 模型与自动化

- **经典流式回复**：默认一次主对话模型调用。显式 `/画 prompt` 在输入框触发异步生图；麦克风/上传音频进入 STT，并把可编辑文本填入输入框，默认不发送。
- **TTS**：助手消息内动作生成音频附件原位展示；STT 是输入方式，不伪装成消息块。
- **受限规划**：可选、默认关闭。规划文本模型只允许返回 `image.generate` JSON；宿主在 `chat_tools.py` 校验工具白名单、参数、提示长度与每回合上限。失败降级纯文本；回填主模型的是最小宿主任务摘要，不含 prompt/二进制。这是宿主管理的规划器，不是任意原生 function calling 透传。
- **自动媒体**：自动配图/朗读/语音自动发送分别显式开启。自动任务在正文落库后异步触发；按来源消息去重、每会话预算、图片冷却与重试上限；语音自动发送 3 秒可取消。高并发重复 HTTP 下预算/去重尚未完全原子化，属于已记录 P2。
- **媒体终态**：认领后在 token/attempt/生成状态匹配时允许晚到结果提交，即使墙钟租约已过；若已被重领则旧 token 拒绝，避免付费结果被丢或旧结果覆盖新结果。

## 5. 插件生命周期与信任

- `PluginManager` 维护 `data/plugins/registry.json` 与每版本不可变目录；安装校验 ZIP 路径/大小/文件哈希/归档安全与 Ed25519 签名，再原子记录。启停即时调用模块加载/清理，服务器关闭时释放插件运行时。
- 官方发布私钥不在仓库；`plugin-trust.json` 固定公钥。新装/重装/升级需签名，历史已安装包按文件哈希校验运行。
- 原生舞台经 `StageHost` 只暴露其使用的配置/角色/世界/设置操作及数据库路径；它仍以应用权限运行、共库，并直接导入纯辅助模块，尚未成为第三方安全插件 ABI。

## 6. ST 兼容边界

- 仅 GitHub HTTPS 链接，固定到不可变提交；拒绝符号链接/越界/超限/未打包 bare imports/缺失相对文件/内部模块深导入（除非在显式白名单虚拟模块中）。
- 虚拟模块 `/script.js`、`/extensions.js`、`/group-chats.js`、`/i18n.js` 由 ITavern 自写，只提供白名单具名导出；EmojiPicker 与 TypingIndicator 已实跑。静态 `ready` 不等于运行保证。
- 不提供任意 fetch 代理、密钥、生成控制、slash commands、工具注册、完整 DOM/jQuery、宿主写操作。详细状态与路线见 `docs/SILLYTAVERN-COMPAT.md`。

## 7. 安全与运维

- 认证：独立登录页、服务端会话 Cookie、HttpOnly/SameSite、TLS 下 Secure；未登录 HTML/资源重定向登录，API 401；跨站写请求检查 Origin/Sec-Fetch-Site；登录 POST 同源校验；修改密码原子替换认证文件并清除全部服务端会话。
- 密钥主文件应在数据库外并单独离线备份。配置导出默认脱敏，只含模型/预设/配置，不是完整数据库备份；完整备份应停服或 SQLite 在线备份并同时带走 uploads/plugins，加密数据还必须有主密钥。
- Android/HTTP：麦克风需要安全上下文；仅 HTTPS 或 localhost 可用。原生 TLS 支持 `LIN_TAVERN_TLS_CERT/KEY`，或反向代理结束 TLS。HTTP 仅适合可信网络/临时验证。
- 跨平台：Python 路径用 pathlib/os.path；`tools/launch.mjs` 自动挑 Python，systemd 模板在 `deploy/itavern.service`，文档在 `docs/DEPLOYMENT.md`。

## 8. 1.0 后建议演进

1. 将自动任务预算/去重与规划预算持久化，闭环并发原子性。
2. 给原生插件定义版本化窄接口、权限声明与脱离核心 helper 的 SDK，而不是机械拆文件。
3. ST 兼容按真实入口扩展逐项适配，先窄 host API 与用户确认，不做主页面全局注入。
4. 增加 Linux/Android Chromium 真机自动化与完整备份恢复脚本；未完成前不宣称全平台验证。

## 1.0 架构收敛方向（阶段二 RFC）

服务器版下一阶段以 [RFC-001：统一角色卡引擎](<docs/rfc/RFC-001-unified-card-engine.md>) 为设计基线：Card Document/Renderer/Macro/World Info/State 形成纯领域核心，应用层拥有事务、Generation Gateway 与信任策略；任意第三方脚本运行时冻结，不作为服务器版默认交付。该 RFC 为 Proposed，阶段三按安全、数据一致性优先小步实施；现有运行架构仍以本文及阶段一审计为准。

