> 当前状态（2026-12-26，v2.2.0 架构审计与质量收敛）：对 v2.1.0 冻结基线（线上备份 `20261226-121700-v210-audit-freeze`）完成架构/质量/安全/测试四线审计，报告入口 [docs/audits/v2.2.0/README.md](docs/audits/v2.2.0/README.md)。结论：无已证实 P0；核心/舞台仍是双向耦合的**可信可选模块**而非隔离插件，ST compat 才是不透明源沙箱。已修复出站跨源重定向携带凭据（核心+stage）、无认证回环 Host 缓解、原生 TLS Secure Cookie/next 跳转、ST 重装保留停用、向量 outbox 并发覆盖、媒体时区回收、生图参数别名、双 Pinia 切片回写、世界 SSE 重连/旧会话竞态/乐观回滚，以及基线暴露的显式自动推进被 legacy maxAutoBeats 提前停止。保留的结构性 P1：核心-stage 私表/全局耦合、切会话生成落库、ST桥事件不完整、部分旧 E2E 红色，均列明优先级未伪装修复。核心回归90/90、审计安全11+舞台4、状态8、stage show10、card真Edge11/11、ST compat9/9、群聊通过；经典E2E仍12/19、旧独立世界UI脚本已淘汰。插件版本2.0.1，SHA-256 `33a8cf38195d4581ae5c0f781c00644b023f92748f5a3b04f94363d5f859bf93`。
>
> 当前状态（2026-12-25，v2.1.0）：新增 **SillyTavern 兼容扩展（实验性）**。插件中心提供 GitHub 仓库链接安装与 `ref` 指定、不可变提交固定、归档安全校验、逐文件哈希及启停/卸载；按官方资料与真实生态抽样（见 [docs/SILLYTAVERN-COMPAT.md](docs/SILLYTAVERN-COMPAT.md)）只承诺隔离的最低兼容子集。通过静态检查的扩展运行在 `sandbox="allow-scripts"` 的不透明源 iframe，经带 nonce/event.source 校验的 `postMessage` 桥获得 `SillyTavern.getContext()`、事件总线、自动清单 CSS/入口模块、设置持久化及只读宿主快照；不能注入主界面或直接访问登录 API。导入 ST 内部模块/未打包 NPM/Extras 的扩展标为「需要适配」并默认禁用。兼容后端 `test_st_compat` 28/28，真实 Edge 链接安装/沙箱/持久化/阻断/卸载 9/9。生产 GitHub tarball 的 Accept 与顶层目录命名差异已通过真实官方仓库临时目录静态探测修复（未执行其代码）；`ready` 仅代表静态前置通过，不代表具体第三方扩展经运行验证。
>
# ITavern

本地优先的 AI 角色对话与写作工作台。当前默认版本是 **Vue 3 + Vite + TypeScript + Pinia + TanStack Virtual + markdown-it + Shiki + IndexedDB** 前端，配合 **Python HTTP（stdlib）+ asyncio 演出运行时 + aiohttp 上游客户端 + 规范化 SQLite** 后端。

> **公网部署（2026-12-25 22:17 CST，v2.0.0）**：ITavern 主体升级为 **安全加固 + 可选外部演出插件架构**。健康 `2.0.0 / auth required`，systemd active/enabled。停服备份 `<TAVERN_HOME>-backups/20261225-221711-v200-pre/`（含 data/旧v1.7运行包/核心包/旧unit/SHA256SUMS）。核心现役不含 `backend/stage` 与默认演出前端；插件包 `plugin-packages/stage-2.0.0.itavern-plugin.zip`（SHA-256 c7233d13…）独立分发，线上已通过 `python3 -m backend.plugins install` 安装启用，插件文件位置 `<TAVERN_HOME>/data/plugins/stage/2.0.0`，注册表 `data/plugins/registry.json`。主密钥自动生成于 `<TAVERN_HOME>/.secrets/master.key`（目录700/文件600，数据目录外）；现有 Provider API Key 与预设 params 已原地 AES-256-GCM 加密（非空隐藏测试字段全部 `enc:v1:`，空的 `{}` 容器不含秘密保持明文）。主密钥必须单独离线备份，丢失则已加密凭据不可恢复；不要将其与数据库备份一起公开存放。
>
> **v2.0.0 安全策略**：AES-256-GCM 每字段 AAD，覆盖 Provider API Key、非空自定义参数/请求头与预设参数；旧明文启动时事务迁移后 VACUUM。`GET /api/export?includeSecrets=0` 默认脱敏（Key清空、头值/敏感参数为准占位），只有设置页显式勾选才请求 `includeSecrets=1`；`POST /api/import` 同 ID 保留本机脱敏凭据，新明文入库即加密。`tools/secrets_cli.py` 支持 status/init-key/backup-key/rotate/reencrypt。默认 Cookie 仍是 HttpOnly/SameSite=Lax，HTTPS 时 Secure；状态修改校验 Origin/Sec-Fetch-Site 防跨站；响应加 nosniff、SAMEORIGIN、Referrer-Policy、Permissions-Policy，原生 TLS 配置 `LIN_TAVERN_TLS_CERT/KEY` 时追加 HSTS。**公网当前仍无受信证书，因此仍为 HTTP + 独立登录门；正式对外必须提供证书或置于 HTTPS 反向代理后。**
>
> **v2.0.0 插件化**：核心新装默认无剧情入口且 `/api/stage/*` 返回 `404 plugin_not_installed`；顶栏「插件」页提供官方包下载、上传 zip 或一键安装、启用/停用、两步卸载；停用/卸载保留SQLite业务数据。安装会校验归档路径、清单、哈希；后端代码以本机应用权限运行，只安装可信官方包。插件以同源 iframe `/plugin-assets/stage/index.html` 运行独立Vue构建；核心dist不含舞台组件。验证：security 17/17、plugins 14/14、core合计55/55、插件后端全量80/80、typecheck(host+plugin)、host/plugin build、真实浏览器插件生命周期烟测11/11、iframe卡片全流程11/11、群聊观察台10/10；插件后端全量 **80/80 OK**（同一进程串行，约211s）；已修正过时的全演员/预算/自动连拍断言。期间发现并修复真实缺陷：`maxAutoBeats` 在自动循环未生效；已重建并热部署插件包（新哈希见上），重装后线上 `show.py` SHA-256 `367a8fc6…`。并发运行两份测试会互相抢占 mock/临时资源，验收须串行。
>
> **原生插件发布者签名（2026-12-26，审计 S-01）**：所有新装、重装、升级的原生插件包现在必须带 `plugin.json.signature`，即对规范化清单（含全部文件 SHA-256/大小）的 Ed25519 分离签名，并由内置 `backend/plugin-trust.json` 的官方公钥或 `LIN_TAVERN_PLUGIN_TRUSTED_KEYS` 指定的固定公钥验证。未签名、自签、签名后改清单或文件均拒绝；缺失/损坏的信任配置对新安装失败关闭。**已安装的未签名 v2.0.1 不受影响，仍可启动、停用、启用**，但不能被新策略重装；仓库内的官方 ZIP 已用仓库外发布私钥重建为带签名包，最终源码若有变更或对外分发前须重新构建并更新校验和。发布工具默认拒绝无密钥打包，`--unsigned-dev` 仅用于明确标记的无签名开发包。密钥格式、签名字节、轮换与发布命令见 [docs/PLUGIN-SIGNING.md](docs/PLUGIN-SIGNING.md)。此为发布者来源校验，不替代认证/CSRF 或插件沙箱。
>
> 历史部署（2026-12-25 21:07 CST）：v1.7.0 已上线，健康返回 `1.7.0 / auth required`；停服备份 `<TAVERN_HOME>-backups/20261225-210701-v170-pre/` 校验通过，仅替换运行代码/构建/文档，未动数据目录。
>
> 当前状态（2026-12-25，v1.7.0）：**关系网 + 记忆向量图谱 + 真实向量优先混合检索**。后台「角色状态」默认显示可交互有向关系网：角色/玩家为节点，好感/信任/紧张/尊重为独立颜色与线宽的有向边，可按维度过滤、缩放，点击节点才展开位置、神情、状态、目标、忙碌、近期变化和关系数值。后台「记忆」默认显示向量图谱：配置真实 embedding 且有完成向量时按余弦相似度连边并投影坐标，缺失真实向量的节点单独标明且不伪造语义边；完全无可用真实向量时退回关键词共现图并明确标记「非向量图」。节点点击看记忆内容、来源、确认与向量状态。检索改为语义向量为主、关键词精确召回为辅的混合排序，可选重排保留；ACL可见性优先不变，无有效向量时降级关键词。后台嵌入队列自动补算活跃且未撤回的历史记忆（不阻塞正文、失败保留待重试），支持手动重建与暂停/继续；暂停不终止已在途调用但不消费后续任务、结果不落库。新增 `GET .../memory-graph` 与 `POST .../memories/embedding`。测试新增 `tools/group-chat-observation.mjs`：真实应用+临时SQLite+本地mock完成3轮群聊（2/2/3人部分选角），逐角色独立模型回复，生成离线可筛选回放的 `screenshots/group-chat-observation.html`。未配置真实嵌入模型的线上剧情只展示关键词辅助图，不自动产生真实模型调用费用。
>
> 历史状态（2026-12-25，v1.6.0）：**导演选角 + 逐刻定时推进**。每刻不再让全部角色模型同时行动：导演模型根据剧情、角色目标、近期行动等从可用角色中选择本刻行动者，人数完全由模型按剧情需要决定，不设固定名额；只有入选角色才调用各自决策模型，未入选者无调用、无行动、状态保持。导演不可用或选角非法时规则轮转一名角色兜底并标记 provenance。导演可选角且仍按原频率提议环境/剧情干预；选角记录进入后台和 `narrative.committed.payload.directorSelection`。现实间隔 `tickIntervalSeconds`（默认30秒）与每刻剧情内时长 `tickMinutes`（默认10分钟）独立配置：自动推进每刻完成后等待间隔再走下一格；`tick.manual` 立即只推进一刻且保持手动；`auto.start` 等待间隔后连续定时推进；`auto.stop` 立即取消在途一刻、丢弃草稿且不写正典。每篇剧情独立持久调度，后台首个「推进调度」页可改间隔（秒/分钟）、每刻剧情分钟、启动/停止/手动，前台底栏为「自动推进／停止 + 手动推进一刻 + 回放/删除」并显示下次倒计时；保存会同时成为新剧情继承的全局默认，旧篇互不影响。主卡文案统一去掉「世界树」，向导关闭按钮改为正常头部对齐，选卡不再把选中项跳到首位。后台仍只允许修改调度，其余状态/时间线/记忆/用量只读。
>
> 历史状态（2026-12-25，v1.5.0）：清除默认生成的幕次/角色名/场景文案。剧情列表与后台标题会剥离合成的「· 第一幕」等后缀，列表时间以原始刻度显示（`刻度 N · M 条记录`）；新建向导的篇章标题、章节名、地点、时间、你的名字、你的简短设定、当前情景描述全部默认空白且无预填占位。留空字段按空字符串保存，不再补写「旅人」「未命名场景」「夜」「第1日 08:00」「大厅」「开场」等虚构默认内容；`{{user}}` 在玩家名为空时显示为「你」；未填标题/章节名的默认会话名只使用主卡名。世界推进按整数刻度与原始时钟设置运行：原始时间为空显示 `第N刻`，后台概览只展示原始配置中实际填写的字段，不把生成的刻度标签当作场景时间。
>
> 历史状态（2026-12-25，v1.4.0）：顶部一行进一步去掉篇章标题与「第一幕」「当前剧情」等占位字样，只保留推进状态、参与角色数，以及「后台」「全屏」。新建向导的章节名默认留空，不再预填「第一幕」；后端在未指定章节名时使用中性的内部场景标识「当前剧情」，但普通或通用占位标题不再显示在剧情顶部或后台概览（用户自定义的非通用标题仍可在后台概览看到）。其余沿用 v1.3：只读后台（角色状态/时间线/记忆/模型用量）、沉浸全屏、单窗口多模型推进、底部控制栏、角色卡关联世界书人物懒加载。
>
> 历史状态（2026-12-24，v1.3.0）：**单窗口多模型剧情推进器**进一步精简为实用工作界面。活动剧情的头部压缩成一行：篇章标题、推进状态、参与角色数，右侧只保留「后台」「全屏」；背景插画、情景介绍、地点时间、主卡标签、角色表情等不再占据顶部。新增只读「后台」侧栏，集中查看角色当前状态与相关变化、时间线、长期记忆和模型用量/调用账本，数据随当前剧情同步刷新，不在侧栏提供修改操作。全屏为沉浸阅读模式：通过浏览器 Fullscreen API（不可用时回退为占满视口的 CSS 模式）隐藏应用顶栏、左侧剧情列表和后台侧栏，只保留简信息、同一张故事卡和底部输入/推进控制；按 Esc 或「退出全屏」恢复。控制栏与紧凑向导继续沿用。v1.2 的「角色卡检索 → 关联世界书人物」语义、逐角色模型、主卡设定来源、纯文本开场净化均保持。
>
> **公网部署（2026-12-25 20:14 CST，v1.6.0）**：[http://DEPLOYMENT_HOST_REDACTED:8000/](http://DEPLOYMENT_HOST_REDACTED:8000/) 已升级，健康 `1.6.0 / auth required`，systemd active/enabled，`/login` 200。本轮未重置或检查既有数据；升级前备份于 `<TAVERN_HOME>-backups/20261225-201413-v160-pre/`（数据、v1.5运行代码、v1.6发布包、旧unit、SHA256SUMS；备份校验通过）。本轮验证仅编译/类型/构建、后端临时库 mock 烟测 50/50、真实 Edge 临时库界面验收 10/10；按要求未跑全量后端数据回归或线上数据校验。请强制刷新。
>
> 历史公网部署（2026-12-25 19:44 CST，v1.5.0）：[http://DEPLOYMENT_HOST_REDACTED:8000/](http://DEPLOYMENT_HOST_REDACTED:8000/) 已升级，健康 `1.5.0 / auth required`，systemd active/enabled，`/login` 200。备份 `<TAVERN_HOME>-backups/20261225-194448-v150-pre/`（数据、v1.4 运行代码、v1.5 发布包、旧 unit、SHA256SUMS；校验 OK）；仅替换运行代码/构建/文档，数据目录未改。按要求本轮未做数据校验，仅 py_compile、类型检查、构建、真实浏览器界面 E2E 8/8、发布健康/登录门冒烟。请强制刷新。
>
> 历史公网部署（2026-12-25 19:09 CST，v1.4.0）：[http://DEPLOYMENT_HOST_REDACTED:8000/](http://DEPLOYMENT_HOST_REDACTED:8000/) 已从 v1.3.0 备份升级，健康返回 `1.4.0 / auth required`，systemd active/enabled，登录页 200。备份 `<TAVERN_HOME>-backups/20261225-190947-v140-pre/`（data.tar.gz、release-v130-runtime.tar.gz、release-v140.tar.gz、旧 unit、SHA256SUMS；备份完整性校验 OK）。仅替换运行代码、构建与文档，数据目录未动；本轮按要求未做数据校验。请强制刷新页面。
>
> 历史公网部署（2026-12-24 23:47 CST，v1.3.0）：[http://DEPLOYMENT_HOST_REDACTED:8000/](http://DEPLOYMENT_HOST_REDACTED:8000/) 已完成备份并发布。公网/本机健康返回 `1.3.0 / auth required`，systemd `lin-tavern-v07.service` active/enabled，登录页 200。备份 `<TAVERN_HOME>-backups/20261224-234749-v130-pre/`（停服后的完整 `data.tar.gz`、v1.2 运行代码、v1.3 发布包、旧 unit、SHA256SUMS；校验 OK）。仅替换运行代码、静态构建与文档，**数据目录未替换、未重置，也未执行本轮数据校验**。已有浏览器请强制刷新。凭据不写入仓库或文档。
>
> 历史状态（2026-12-24，v1.2.0）：默认模式定位为 **单窗口多模型剧情推进器**，不再采用舞台剧/幕布/演员隐喻。顶栏入口为「剧情」；保留一张故事卡、无多楼层、无头像卡。新建向导改为紧凑双列：主卡列表每张仅显示名称/来源/单行短摘要，支持客户端即时搜索；开场摘录由后端与前端双重去除原始 HTML/脚本/样式并替换 `{{user}}` 等宏，旧会话也安全显示。角色卡检索语义修正为「查角色卡 → 查看其关联世界书 → 勾选其中的人物」；此流程不把角色卡本身加为角色。角色卡仅保留角色库中的显式勾选入口，检索页中的已有卡角色为只读来源提示。世界书人物仍按书隔离懒加载与分页，逐角色模型绑定、主卡世界树与副卡裁剪保持不变。
>
> **公网部署（2026-12-24 23:27 CST）**：[http://DEPLOYMENT_HOST_REDACTED:8000/](http://DEPLOYMENT_HOST_REDACTED:8000/) 已停服备份并升级到 **v1.2.0**。公网/本机健康 `1.2.0 / auth required`，systemd active/enabled。备份 `<TAVERN_HOME>-backups/20261224-232751-v120-pre/`（完整数据、v1.1 运行代码、v1.2 发布包、旧 unit、SHA256SUMS；全部校验通过）。数据目录未重置、无新增表列，升级前后全部既有表计数不变（含升级前用户新增的3个已启用世界书人物、2篇剧情/46条事件/27条记忆/21次模型调用）；页面请强制刷新。
>
> 历史状态（2026-12-24，v1.1.0）：**卡片剧场**保持单张故事卡、无楼层、无头像卡；场景标题/描述/地点/时间/状态/在场角色与主卡世界树都在头部，回放复用同卡；角色模型 v2 主动推进剧情，对把选择权丢回玩家的空泛提问重试纠正。v1.1.0 按实际使用反馈修正角色管理：**取消顶栏独立「角色」入口，收进演出工作区左侧**；不再自动把整本世界书的几十个人物和全部角色卡拉进首屏。角色卡改为**手动单卡检索**：按关键词查询数据库，先返回最多 5 条短名单，点开一张才读取该卡的有界纯文本详情；**世界书人物按所属世界书抽屉隔离**，一次只展开/查询/渲染一本并分页展示，勾选才登台。未单独绑定模型的已登台角色共用默认模型，支持全选/部分/单人模型；主卡世界树、副卡简单扩展、世界书人物、手动角色及逐角色调用溯源保持。
>
> **公网部署（2026-12-24 22:50 CST）**：[http://DEPLOYMENT_HOST_REDACTED:8000/](http://DEPLOYMENT_HOST_REDACTED:8000/) 已停服备份并升级到 **v1.1.0**。公网及本机健康为 `1.1.0 / auth required`，`lin-tavern-v07.service` active/enabled；备份 `<TAVERN_HOME>-backups/20261224-225039-v110-pre/`（数据、v1.0 运行代码、v1.1 发布包、旧 unit、SHA256SUMS，全部校验通过）。数据目录未重置，既有表计数与唯一已登台世界书角色配置、四角色路由全部保留；静态 bundle 与后端关键文件哈希和本地一致。已有页面请强制刷新；登录后从左侧「角色」使用新的懒加载界面。
>
> 历史状态（v1.0.0）：默认演出升级为 **卡片剧场**，引入主卡世界树、逐角色模型与提问重试；v1.0 的独立顶栏角色页及“世界书人物自动全部入列”已被 v1.1.0 的默认交互取代（旧接口兼容保留在说明中，前端不再使用）。
>
> 历史状态（v0.8.0）：在 v0.7.1 的经典聊天 + 演出模式基础上，完成**六类模型体系与「配置」工作区**。模型分为 `chat / embedding / image / rerank / stt / tts`，每类拥有独立的连接与高级参数界面；模型/预设均可定义 JSON 自定义参数与自定义请求头。新增「配置工作区」（顶栏原「预设」位置），内含 **模型 / 预设 / 配置** 三块：模型连接管理完全从设置抽屉迁出；「配置」是具名的「模型 + 同类型预设」引用，不保存参数。优先级固定为 **预设 > 模型高级设置**（类型化参数、自定义参数按同名键覆盖、自定义请求头按名称忽略大小写覆盖），预设留空＝继承模型。经典对话按当前/会话绑定配置**实时解析**；演出路由只选配置并在开场时快照有效参数。六类模型都有真实调用适配与界面内试调用（嵌入向量、生图含输出格式/尺寸、重排序、音频转写、语音合成、对话试聊）。安全加固（Key/请求头加密与脱敏）按用户要求后置。历史 v0.7.1 细节修订（背景自动取色联动对话框、压暗/面板不透明度/模糊/毛玻璃、字体移至外观、角色卡字段与内置世界书演出抓取）全部保留。

## 快速开始

环境：Windows + Node.js 24（Vite 8 需要 Node 20.19+）、Python 3.10+；浏览器回归测试使用本机 Edge（可用 `BROWSER_PATH` 覆盖）。经典聊天只用 Python 标准库；**演出模式的异步上游调用需要 `aiohttp>=3.9,<4`**（已写入 `requirements.txt`）。

```powershell
cd V:\deepseek\lin-tavern
npm install                 # 前端依赖已安装时跳过
pip install -r requirements.txt   # 仅演出模式需要 aiohttp；已安装可跳过
npm run typecheck           # vue-tsc --noEmit
npm run build               # Vite → dist/
npm run serve               # python -m backend.main --port 8765 --data-dir data --site-dir dist
# 打开 http://127.0.0.1:8765/
```

- `npm run serve` 启动规范化后端并直接服务 `dist/`；默认数据目录为 `data/`（`data/lin-tavern.db`、`data/uploads/`）。
- 开发模式：`npm run serve` 先让 `/api` 在 8765 可用，再另开终端 `npm run dev`，访问 Vite 的 `http://127.0.0.1:5173/`（已配置 `/api`、`/login`、`/logout` 代理）。
- 认证门默认关闭；生产/公网式部署前应设置 `LIN_TAVERN_AUTH_REQUIRED=1` 等旧 `server.auth` 环境变量并置于 HTTPS 之后。**不要把未加认证门的本地实例直接暴露公网。**

### 从旧版单行状态迁移到新库

新后端使用规范化表，不直接读取旧的 `app_state` 文档。请先备份旧数据，再迁移到新目录：

```powershell
python -m backend.migrate_legacy --legacy-db <旧 data 目录>\lin-tavern.db --data-dir <新 data 目录> --copy-files
python -m backend.main --port 8765 --data-dir <新 data 目录> --site-dir dist
```

支持 `--legacy-json` 迁移导出的旧状态 JSON。迁移会转换角色、世界书、预设/提示词、会话/消息（含每候选 usage）、记忆来源/分块、提供商与归档的正则/扩展，并保留原始上传文件；可重复运行且幂等。**不要对线上数据目录运行迁移或重置。**

## v1.2.0 · 单窗口多模型剧情推进器：去舞台化、可搜索紧凑向导、角色卡关联人物

### 1. 产品定位与界面

- 默认引擎仍为 `card`（内部字段兼容不改名），但可见界面是实用型单窗口多模型剧情推进器：顶栏 `stage` 标签显示「剧情」，左下入口为「角色 / N 位已启用」与「推进设置」，设置抽屉页签为「剧情推进」。不再使用 NOW PLAYING、幕间、舞台、幕布、登台、演员、开场演出等文案；`world` 调试工作台与 `legacy` 兼容引擎仍可显式选择。
- 落地页标题为「单窗口多模型剧情推进」，说明多角色模型如何分别决策、规则引擎裁定、旁白写入同一张故事卡。故事卡仍是唯一正文 DOM，轮播/流式/提交/回放复用同一 `.v-story-card`，无头像图、无多楼层。
- 头部是纯信息区，无控制按钮：多模型推进标语、篇章标题、状态（等待你的行动 / 多模型推进中 / 已暂停…）、当前情景、地点、时间、参与角色数、主卡世界树来源、参与角色与表情。**推进/回放控制移到下方输入框下方的工具栏**：继续推进、推进下一拍、暂停、跳过这一步、回放、删除本篇；回放时切换为上一事件/播放回放/下一事件/进度/返回当前进度。删除需在底栏内二次确认。输入、插话与快捷键保持。

### 2. 紧凑可搜索向导与开场净化

- 「新建剧情」弹窗为双列：左列主卡世界树，右列参与角色 + 起始设定。主卡选项从大段简介卡改为双列紧凑行（实测高度远小于 90px），每张仅显示单选、字符徽章、名称、来源/关联书数量与单行纯文本短摘要；不再渲染整段 description。默认最多展示前 8 张，搜索时最多 18 张，并显示「显示 x / y 张（其余请搜索）」；输入 `data-wizard="world-search"` 即时按名称、作者、简介、标签过滤，无匹配时明确提示，已选主卡始终优先保留。
- 向导「主卡开场摘录」先替换 `{{user}}`/`<user>` 为玩家名、`{{char}}`/`<bot>` 为主卡名，再经纯文本提取；不再出现原始 `<div style=…>`、脚本或 `{{user}}`。新增 `src/utils/plainText.ts`：浏览器用惰性 `DOMParser` 遍历文本节点，丢弃 script/style/noscript/template/head，块级标签转段落，不执行脚本、不加载资源，输出纯文本由 Vue 文本节点渲染，绝不用 `v-html`。
- 后端 `backend/stage/cast.py::plain_story_text` 使用 `HTMLParser(convert_charrefs=True)` 提取可读段落，忽略 script/style/head/注释，解码实体、保留有限空行；`backend/stage/show.py::_render_opening` 先一次替换宏再调用它，最多 6000 字。新建会话的 `worldTree.openingText` 与 `scene.open.payload.openingText` 已是干净纯文本，旁白参考同样受益。历史会话中已保存的富文本开场由前端防御性净化后显示，无需改写旧事件。

### 3. 角色卡检索 = 卡 + 对应世界书人物

- `GET /api/stage/cast/cards/{id}` 的 `card_detail` 新增 `linkedBooks: [{id,name,scopeKey,linkedCharId,characterCount,activeCount}]`：只列出 `book.id in character.bookIds` 或 `book.linkedCharId == characterId` 的关联书，按名称大小写无关排序；`characterCount` 只数启用且可识别为人物/角色的条目，`activeCount` 数已启用档案。只返回书籍摘要，不嵌入人物正文或整本候选，单卡详情实测约 1.95KB。
- 「角色卡检索」仍是关键词手动查询、最多 5 条短名单、一次只加载一张卡详情并显示净化纯文本；但详情不再有“设为演出角色”按钮或 `cast-toggle-card`。下方显示「关联世界书人物」：多本时用 `.v-card-linked-book[data-book-id]` 小标签单选，打开一张卡自动只加载第一本的第一页（12 人），切换书会清空上一本候选并用请求序号防止迟到覆盖；候选 `.v-card-linked-character[data-actor-id]` 只显示姓名与≤56字纯文本摘要，勾选调用既有 `PATCH /api/stage/cast/{wb-entryId}` 启用世界书人物，并出现左侧启用名单中供单独绑定模型。支持「加载更多」、空状态、加载失败重试。卡本身在此流程永不加入角色；无关联书时明确说明。
- 若用户此前在「角色库」明确勾选某张卡本身为角色，该既有能力保留以兼容原始需求与旧数据；角色页只显示「由角色库管理/角色库已勾选」，不提供检索页内切换。公网升级前已有的世界书 profile 保留，原自动发现但未启用的候选不会变成角色。整库「世界书人物」页仍按书抽屉隔离并可独立启用人物。

### 4. 验证（v1.2.0，本地临时 SQLite + mock 上游）

- `npm run typecheck`、`npm run build` 通过；后端全量 **111 tests OK**。新增/扩展覆盖：`card_detail.linkedBooks` 关联/空/只读 activeCount、全局书不隐式关联；富 HTML/恶意标签/未闭合脚本/style/实体/宏 `_render_opening` 与新建会话存储均为纯文本；单卡详情保持小体积、性能样本 160 卡/8 书/291 候选。
- `tools/vue-card-test.mjs` 真实 Edge **6/6**：验证实用文案无舞台词、左侧嵌入式角色、卡搜索只读并自动带入关联世界书人物、勾选后为世界书人物而非卡、整库抽屉隔离、手动角色与逐角色模型；向导主卡选项紧凑<90px、搜索过滤/清空、富 HTML 开场净化且脚本不执行、`{{user}}`→旅人；新会话快照纯文本；头部无按钮，底栏等待态与回放态控制正确；单卡流式/提交/四角色模型账本/回放持久化。
- 回归：经典工作区 **19/19**、旧演出兼容 **14/14**、世界工作台 **10/10**、经典5万消息性能 **13/13**、世界1万事件压测 **4/4**。测试同步改到实用设置的「剧情推进」页签；世界媒体解码断言等待浏览器异步 load 完成。全部只用本机临时库与 mock，不调用真实模型、不触碰线上库。截图 `screenshots/v1.2-wizard.png`、`v1.2-cast.png`、`v1.2-cast-worldbook.png`、`v1.2-card-opening.png`、`v1.2-card-waiting.png`、`v1.2-cast-lazy.png`。

## v1.1.0（历史）· 卡片剧场角色交互修正：左侧入口、手动单卡检索、世界书抽屉隔离

### 1. 入口与布局

- 顶栏开启演出后**只增加「演出」**，不再有独立「角色」顶栏入口（也不在演出旁另排一个全局标签）。
- 角色管理嵌入 `.v-card-stage` 的 `.v-card-main` 内：左侧「幕间」栏始终保持，点击左下「角色」切换到管理面板；「← 返回演出」或点击左侧场次/新演出回到故事卡。`StageCastView.vue` 是可嵌入面板，不再作为独立页面。
- 面板使用不透明深色分层背景，完全遮住用户的全局背景插画，避免文字与背景揉在一起；只显示紧凑头部、已登台名单与按需添加区。

### 2. 不再预加载整库

- 首次导入含几十个人物的角色卡/世界书后，`GET /api/stage/cast` 只返回**已登台**演员与计数（不再返回 `cards` 或世界书人物全文）。角色卡必须由用户显式勾选，世界书人物是候选项而非自动演员；只有点选后写入 `stage_cast_profiles` 才进入阵容。
- `GET /api/stage/cast/sources` 仅返回轻量统计与按世界书分组的计数（书 ID/名称/识别人物数/已登台数），不返回人物内容或完整卡面。`GET /api/stage/cast/worldbooks/{bookId}/characters?q=&offset=&limit=` 一次只查一本书、默认 12 条、游标继续加载；每条只有 `id/name/glyph/tone/enabled/teaser`（纯文本摘要 ≤56 字），不带原始 `content` 或长篇设定。显式「其他设定」、禁用或策略禁用的条目不入选。
- 活跃卡快照只带 `firstMesPreview`（纯文本 ≤80 字），不再携带原始 `firstMes`/HTML。实测 160 张共 9.01MB 原始 HTML 长卡、7 本世界书共 289 个识别候选：首屏阵容 3,840 字节/约 14ms，来源计数 1,158 字节/约 16ms，热身后仍为常数级响应。
- `tools`/自动化只操作临时 SQLite；大数据量验收见 `backend/test_stage_cast_lazy.py`，不依赖真实模型或公网库。

### 3. 角色卡：手动单卡检索

- 「角色卡检索」初始只显示说明，不列全部卡；输入名称/作者/标签关键词后点击「检索单卡」或 Enter。`GET /api/stage/cast/cards/search?q=&limit=5` 在数据库做有界 `LIKE`（转义 `%/_/\\` 通配符），返回最多 5 条紧凑短名单（名称/作者/来源/是否已登台），不搜索或返回原始开场白。
- 点击**一条**结果才请求 `GET /api/stage/cast/cards/{id}`，只保留一个详情面板：简介/开场摘录由后端剥离 HTML 标签、脚本/样式与实体后转成有界纯文本（各 ≤260 字），不向前端返回整张卡的原始富文本。换关键词立即卸载上一张详情；无需一次加载整库。
- 详情里的「设为演出角色并加入登台阵容」/「移出」调用 `POST /api/stage/cast/cards`；只影响登台，不改变角色卡在经典角色库中的存在；「角色库」详情仍有同一勾选。

### 4. 世界书：抽屉式隔离与角色配置

- 「世界书人物」页每本包含人物条目的世界书是一张独立折叠抽屉；默认全部收起，一次只展开一本。展开时才查询该书；切到另一本会关闭并卸载上一本的候选网格，内存与 DOM 不混排不同书的人物。
- 抽屉内仅列出该书的紧凑人物（当前页最多 12 位），支持只在该书内筛选与「加载更多」；勾选才调用 `PATCH /api/stage/cast/{wb-entryId}` 加入阵容，取消则移出但仍保留在世界书。左侧已登台名单是唯一混合列表，只含用户真正加入的少量角色。
- 默认模型仍写回 `stage.roleRoutes.character.configId`；左侧名单默认全选已登台角色，可按当前勾选子集批量绑定一个有效 chat 配置，或全员/单人恢复跟随默认，单人下拉可独立指定。绑定在开场时快照到 `actorRoutes/actorProvenance`，调用账本按角色逐条溯源；已开场不回溯改绑。
- 手动添加字段与行为保持：名称（必填）、简介/行动倾向、性格、处境、补充设定、可选独立模型；创建后立即登台，可两步确认移除。

### 5. 测试与性能摘要

- `npm run typecheck`、`npm run build` 通过；`npm run test:backend` 包含新增 `backend.test_stage_cast`（4）与 `backend.test_stage_cast_lazy`（7）：**109 tests OK**。
- `npm run test:card-e2e` 真实 Edge + 真实后端 + SQLite + mock 双模型：**6/6**，覆盖无顶栏入口/左侧嵌入、首屏空阵容、单卡检索短名单与单张详情、世界书单抽屉隔离、勾选/手动添加、模型绑定、单卡演出、账本与刷新持久化。截图 `screenshots/v1.1-cast.png`、`v1.1-cast-drawers.png`、`v1.1-cast-lazy.png`。
- 已有回归：旧演出兼容 **14/14**、世界工作台 **10/10**、经典工作区 **19/19**、经典 5 万消息性能 **13/13**；全部使用本地临时库与 mock 上游。

## v1.0.0（历史）· 卡片剧场与演出角色（默认体验）

### 1. 单楼故事卡

- 开启演出后顶栏出现「演出」与「角色」两个入口。默认引擎为 `card`；`world` 仍保留为高级世界模拟工作台（时间线虚拟化/记忆/账本/媒体/分支），`legacy` 仅为旧场次兼容，可在「设置 → 演出模式 → 活动引擎」显式切换。
- 首屏保留「单窗口实时演出」说明与卖点，但移除了旧「演」字徽章、装饰背景与「新建第一场演出」大按钮；从左侧场次栏「＋ 新演出」开场。
- 进入演出后，场景标题、描述、地点、时间、在场角色、当前神情、世界树与状态都在头部。正文没有角色头像卡、立绘或连续楼层；**DOM 始终只有一张 `.v-story-card`**。开场显示主卡 `firstMes`（替换 `{{user}}`/`{{char}}` 宏）；旁白流式增量在同一张卡中更新；提交后同一张卡显示正典正文。暂停/继续/插话打断/跳过/回放沿用世界运行时，回放只读历史、不调用模型。
- 旧 `StageView.vue` 的落地页也删除徽章图与首演按钮；它只在显式选 `legacy` 时出现，不再是默认界面。

### 2. 演员从哪里来

| 来源 | 是否自动计入 | 规则 |
| --- | --- | --- |
| 角色卡 | **否，必须勾选** | 角色库详情勾选「设为演出角色」，或「角色 → 角色卡检索」勾选；只勾选即计为一名演员。未勾选的主卡仍是世界树，但不会自行登台。 |
| 世界书人物 | **是，默认启用** | 启用条目的标题以「人物｜…」「角色：…」等人物字段开头，或内容以「角色：」「人物：」开头/人物块含姓名；自动生成 `wb-<entryId>` 演员。世界书编辑器可把「人物 / 角色字段」设为自动、人物·角色或其他设定。显式「其他设定」仍可作普通世界书资料，但永不计为演员。 |
| 手动添加 | 创建后立即启用 | 名称、简介/行动倾向、性格、处境、补充设定；可单独设模型或跟随默认。 |

- 新增 `stage_cast_profiles`（演员启用/模型覆盖/手工人设）与 `characters.stage_actor`、`world_entries.entity_kind` 增量列；`Repo.init` 幂等 `ALTER TABLE`，旧库不改写数据。
- `GET /api/stage/cast` 返回启用阵容、全部角色卡候选、世界书/手动演员、计数与默认模型；`POST /api/stage/cast/cards` 勾选/取消角色卡；`POST /api/stage/cast/manual` / `PATCH|DELETE /api/stage/cast/{id}` 管理演员；`POST /api/stage/cast/bind` 给一批演员绑定同一配置（传 `null` 恢复跟随默认）。所有模型必须是已保存且有效的对话配置。

### 3. 一个模型或一人一模型

- 角色页顶部「默认模型」写回 `stage.roleRoutes.character.configId`。未填独立绑定的演员全部继承它；「模型绑定」列为每个演员提供自己的下拉，可选择「跟随默认」或另一个有效对话配置。
- 默认勾选全部启用演员；顶栏「批量绑定」只作用于当前勾选的演员，可一次改绑一个子集，或全部恢复跟随默认。角色页修改只影响之后新建的演出。
- `backend/stage/show.py` 创建场次时把每个演员的有效配置快照到 `config.actorRoutes[actorId]` 与 `config.actorProvenance[actorId]`，不包含 API Key。`ModelGateway.resolve_route(config, 'character', actorId)` 优先取该演员快照；世界运行时仍用原 `roleRoutes` 的 `narrator` 等角色。调用账本的 `configId/model/configVersion/presetVersion` 记录真实使用的演员配置，成本与溯源按调用逐条对应。

### 4. 主卡世界树与自主推进

- 开场向导第一步单选**主卡世界树**（任意角色库卡片；可同时也在演员序列中）。新 API：`POST /api/stage/sessions` 使用 `{engine:'world', primaryCardId, actorIds, ...}`；旧的 `characterIds` 调用方式继续兼容。
- 显式主卡时只有主卡关联/内嵌世界书与全局书进入本场设定；副卡的关联世界书不抢占世界树。主卡 `firstMes` 作为开场来源写入 `config.worldTree` 与 `scene.open.payload.openingText`；主卡的描述/性格/处境/系统提示作为旁白口吻参考，不增加未裁定事实。
- 副卡演员只保留姓名、描述、性格等简单扩展，裁剪它的 `firstMes`、备选开场、对话示例、处境、系统提示、历史后指令、创作者备注与关联书列表。世界书演员用条目正文作为人设；手动演员用填写内容。所有角色仍是独立世界演员，由同一规则引擎裁定并行提议，不存在副卡覆盖主卡设定的路径。
- 角色提示词升级为 `show.character.v2`：角色有自己的目标/判断，遇到歧义先在自身权限内决定并行动，不得把推进责任用「你想怎么做/你想去哪里/需要我帮忙吗」丢回玩家；仍不得替玩家做决定或改变规则事实。纯空泛的归还选择式提问占一次校验重试，重试仍无有效行动时保留安全兜底。旁白提示词升级为 `show.narrator.v2`，明确以主卡世界树为风格来源并在同卡中推动局面。

### 5. 验证（v1.0.0，2026-12-24，本地临时库 + mock 上游）

- `npm run typecheck`、`npm run build` 通过。
- `npm run test:cast`：**4/4**（自动识别/勾选/手动生命周期；批量与单人模型绑定/非法配置拒绝；主卡世界树/副卡裁剪/逐角色真实路由与账本；提问重试后主动行动）。
- `npm run test:card-e2e`（`tools/vue-card-test.mjs`）：**6/6** 真实 Edge 步骤通过——默认卡片剧场与删除元素；角色页勾选/世界书人物/手动添加/默认全选/批量改绑/单人覆盖；向导主卡单选与快照；无图无楼层单卡开场；流式→正典同卡更新与四演员/旁白账本；回放与刷新持久化、无页面异常。截图：`screenshots/v1.0-card-theater-opening.png`、`screenshots/v1.0-card-theater.png`、`screenshots/v1.0-cast.png`。
- 既有世界工作台 E2E **10/10**、旧演出兼容 E2E **14/14**、经典工作区 E2E **19/19**、经典 5 万消息性能 **13/13**、世界万级事件压测 **4/4**、后端全量 **102 tests OK**。所有测试只操作临时 SQLite 与本地 mock 上游，不调用真实模型、不触碰线上数据。

## 已实现

- **长对话核心**：5 万条消息/会话下只拉最新 120 条；向上滚动以 `before=<oldestSequence>` 游标分页，prepend 后保持视口锚点；TanStack Virtual 动态行高、稳定消息 key、只挂载可视窗口 + overscan。
- **流式对话**：后端代理上游 SSE；前端只把 delta 追加到当前生成消息的候选文本，使用纯文本节点增量，不重解析历史。支持停止、继续（带旧版续写提示）、重新生成新候选、Swipe、内联编辑、复制、分支、排除/重新包含、删除撤销。完成后一次 Markdown 渲染并持久化 usage。
- **展示与上下文分离**：页面消息行与发送给模型的上下文独立；后端 `Repo.build_context` 按旧版 `buildStructuredMessages` 语义组装宏、条件、角色标记、世界书路由、记忆、摘要、作者注、聊天历史、Post-History 指令与续写提示，并按窗口预算从新到旧取 SQL 行。
- **已完成消息渲染**：markdown-it + 按需加载 Shiki（`github-dark-default`）代码块；LRU 缓存按「文本 + 渲染开关」键控。JSON 渲染开关格式化围栏/整段 JSON；安全 HTML 渲染先经白名单净化（去脚本/事件属性/危险 URL/CSS 函数，二次序列化）。流式阶段始终纯文本。
- **IndexedDB 本地缓存**：`itavern-cache` 保存会话列表与每会话最近 ≤600 条已加载消息快照；首屏后端不可达且无缓存时上方显示错误页，有缓存时展示只读缓存与离线横幅，联网刷新后以 SQLite 为准。
- **七个工作区**：对话、角色库、导入（多文件拖放/选择、预览队列、筛选、字段映射/权限说明/报告、批量提交）、世界书（书/条目 CRUD、启停、触发测试、角色/全局作用域绑定与撤销）、预设（提示词启停/排序/编辑/新增/删除撤销、采样参数、设为默认、复制、删除撤销）、记忆（资料列表、新建笔记分块、范围/阈值/TopK 检索、详情、删除撤销、重建索引）、外观（三套主题、自定义色盘、图片取色、界面背景与压暗/不透明度/模糊/毛玻璃、消息渲染开关、单会话背景）。
- **外观与排印（v0.7.1）**：字体排印（正文字号/行高/实时预览/恢复默认）位于「外观」左栏最上方的独立栏目，排在「全局外观」之前，不再放在设置抽屉；全局界面背景支持压暗 58% / 面板不透明度 80% / 背景模糊 0px / 面板毛玻璃 0px 默认值与实时滑块，Vue 面板与消息框均响应透明度与 backdrop-filter；上传或选择单会话背景图片后自动取色，生成该会话专属对话框、输入区与强调色并随会话持久化，切换/清除背景时自动失效或重算。
- **撤销覆盖**：消息、世界书/条目、预设、记忆来源、模型提供商、角色、会话删除均可在 Toast 中撤销。角色/会话走服务端事务快照恢复（含消息、会话级记忆与绑定）。
- **实时演出模式（v0.7.1 · 阶段 1）**：在 **设置 → 演出模式** 手动开启，默认关闭。开启后出现独立「演出」工作区；使用单窗口舞台剧情、角色独立决策 → 规则裁定 → 旁白流式演出；事件日志正典、周期快照、可暂停/继续/插话/跳过/回放，硬预算与重启恢复。**演出模型路由为可折叠卡片，只选择「模型提供商 + 预设」**：连接、模型 ID、超时来自提供商；temperature/top_p/max_tokens/惩罚项与提示词来自预设，没有逐路由覆写参数。**角色卡抓取**可按 10 个字段勾选（描述/性格/处境/系统提示/历史后指令/对话示例/开场白/备选开场白/标签/创作者备注），**世界书**可分别开关角色卡内置世界书、关联世界书、全局世界书，并选择「常驻+关键词触发」或「全部启用条目」，限制条目数/总字符/单条字符/扫描最近事件数；设置页配置默认值，新建演出向导可逐场覆盖并快照。与经典对话在数据、路由、上下文、记忆与调用账本上全面隔离，详见下节。

## 演出模式（阶段 0 + 1，v0.7）

**定位**：多模型驱动、角色自主行动、世界持续演化的实时 RP 演出引擎的**第一条可玩纵向切片**。经典聊天仍是一等公民，演出是旁路新增的独立引擎。

### 使用

1. `设置 → 模型连接` 添加并测试一个 OpenAI 兼容 Provider（经典连接的 Key 可复用）。
2. `设置 → 演出模式` 打开「开启实时演出模式」。首次开启会把未绑定的角色自动指向当前经典连接与默认预设；「演出模型路由」四张角色卡默认折叠，展开后只选择**模型提供商 + 预设**（不再有模型 ID 覆写 / temperature / max_tokens / 超时输入）。保存后顶栏出现「演出」工作区。下方「角色卡抓取与世界书」可调整全局默认，并设置角色字段、内置/关联/全局世界书开关、触发方式与预算。
3. 进入「演出」→「新演出」：选择 1–8 名角色、场景与玩家设定；「角色卡字段抓取与世界书规则」面板会显示当前选角命中的世界书数量与触发方式，可逐场覆盖任一字段/来源/触发方式/字符预算。创建时对角色卡字段、内置/关联/全局世界书启用条目、解析后的提供商+预设有效参数、抓取规则与运行预算做**只读快照**；之后改角色卡/预设不会改变已开场演出。关键词触发条目只在场景、玩家输入、角色行动/对白或最近事件命中关键词时注入，常驻条目每拍注入。
4. 在底部输入行动（Enter）或点击「行动」；角色按顺序自主推进到本轮配额（默认 2 拍）后回到「等待玩家」。可随时「暂停」「继续自主演出」「推进一拍」「跳过本拍」「插话打断」「回放」。后台观察（侧栏「后」）展示会话快照、模型调用账本、命令状态与最近正典事件。
5. 关闭演出模式：运行中的会话在原子拍边界取消未提交草稿并写 `runtime.paused{by:'settings'}`；界面回到经典工作区，**会话/事件/快照全部保留**。重开后保持暂停，手动继续即可。

### 阶段 1 已落地

| 层 | 内容 |
| --- | --- |
| 设置与隔离 | `settings.stage` 默认关闭；独立 `stage_sessions/events/snapshots/...` 表与 `stage-*` 会话 ID；不迁移/不读写经典 `sessions/messages`；创建会话时素材与路由快照，不保存/返回 API Key；关闭模式暂停但不删数据；全局重置同时清理经典与演出表。 |
| 运行时 | `backend/stage/service.py`：同进程守护线程 asyncio loop；每会话单写者 `SessionActor` + 邮箱；`StageHub` 线程安全扇出 SSE。`gateway.py` 用 `aiohttp` 按角色路由异步调用模型，支持流式、取消、超时、代理与错误映射，真实 usage 记账。 |
| 单拍流水线 | 角色决策模型（`character`）输出严格 JSON `intent/action/dialogue/emotion/target/reason` → 校验重试 → 规则裁定（意图、情绪→表情、`move` 位置、世界 tick +1）→ 旁白演出模型（`narrator`）流式输出纯文本草稿 → **仅当完整结束才原子提交** `beat.narration`、`beat.expression`（变化时）、`time.advanced`，更新角色状态、快照与最小记忆归档。草稿是临时 SSE 信号，永不进入正典。 |
| 事件与控制 | 协议 `stage.event.v1`，正典信封：`eventId/sessionId/seq/type/actorId/sceneId/worldTick/visibility/payload/causationId/correlationId/createdAt`。类型含 `scene.open`、`player.action`（含 `interject`）、`beat.narration`、`beat.expression`、`time.advanced`、`runtime.paused/resumed/interrupted/error`。命令 `player.act/player.interject/pause/resume/skip/advance` 以 `(session_id,command_id)` 幂等落库；`skip` 丢弃未提交草稿回到等待玩家；`resume`/`advance` 重置本轮自主配额（`advance` 仅 1 拍）。 |
| 流式与断线 | `GET /api/stage/sessions/{id}/stream?after_seq=` 先发 `hello`（含当前状态与草稿）再按序回放 SQLite 正典事件；随后推送临时 `beat.start/delta/end`、`runtime.status/notice`。客户端以 `seq` 幂等去重，检测到缺口先从 `/events` 补齐；溢出信号触发带游标重连；`Last-Event-ID` 也受支持。 |
| 预算与错误 | `maxAutoBeats` 每轮配额；`maxBeatsPerSession`、`maxTokensPerSession` 为会话硬上限（`exhausted`）；`maxCallsPerBeat` 含校验重试；模型/校验失败写 `runtime.error` 并保持 `error` 状态，未提交草稿丢弃、已提交状态不动，可「重试本拍」。`yield intents`（`observe/retreat/end`）主动回到等待玩家。 |
| 持久化与恢复 | `stage_snapshots` 每次提交保存投影状态；`stage_character_states` 与 `stage_memories(+FTS5 trigram)` 同步归档；启动时 `recover_on_startup()` 将上次中断在 `running` 的会话标为 `paused` 并追加 `runtime.interrupted{reason:'server_restart'}`；取消的模型调用以 `cancelled` 写入账本并计入预算。 |
| 前端 | `src/stores/stage.ts` 独立于 chat/session store：REST + fetch SSE 读取、游标续传、状态归约、幂等命令、回放计时器（纯本地重演正典事件，不调用模型/不改状态）。`StageView.vue`：场次侧栏、落地页、新建向导、舞台场景与角色表情状态、连续演出剧本、草稿流式气泡（仅当前拍）、暂停/继续/推进/跳过/插话/回放/删除确认、错误/预算/暂停横幅、后台观察、响应式。`StageSettingsPanel.vue` 嵌入 `SettingsDrawer` 新增「演出模式」页。 |

### 阶段 1 明确未做（后续阶段）

- `director`、`world` 路由已预留且可配置，但尚未进入调度；阶段 1 每拍由角色决策 + 固定规则 + 旁白组成，没有 LLM 裁定模糊因果/导演干预/多角色并行意图。
- World Clock 仅是每拍 +1 的整数 tick；地点、日程、周期事件表/关系/剧情线程已进 schema 但尚未驱动行为。
- 记忆仅做确定性的拍归档与 FTS5 表，**尚未注入模型上下文**；向量召回、Embedding、可见性过滤与混合排序属阶段 3。
- 实时演出会话暂无删除撤销/导入导出归档/从任意事件分支；回放是只读重演，不支持时间旅行改状态。
- 运行时当前为单进程守护线程 + 每会话单写者，面向本机/单用户；未做多进程租约、横向扩展或公网多租户压测。
- 真实 Provider 仅以 mock OpenAI 兼容上游验证协议/流式/usage；真实模型的 JSON 稳定性、成本与延迟需后续实测调参。

## 测试与验收

所有测试使用临时数据目录与本地 mock OpenAI 兼容上游，不访问公网实例，不触碰线上数据。

| 命令 | 内容 | 最近结果 |
| --- | --- | --- |
| `npm run typecheck` | `vue-tsc --noEmit` | 通过，0 错误 |
| `npm run build` | `vite build` → `dist/` | 通过 |
| `npm run test:backend` | `backend/test_backend.py`（经典 24）+ `backend/test_stage.py`（演出 19）：新后端、导入/迁移、上下文等价、恢复、SSE、路径安全；演出契约/增量 schema、自主拍与流式取消、预算硬停、重启恢复、设置暂停、缺路由/缺预设、角色卡字段抓取、内置世界书与关键词触发、预设参数直达上游、重置、经典隔离 | **43 tests OK**（约 25–30s；其中演出 19 约 18s） |
| `npm run test:stage` | 仅 `backend/test_stage.py`：真实 HTTP + 真实 asyncio 运行时 + mock 上游 | **19 tests OK** |
| `npm run test:stage-e2e` | `tools/vue-stage-test.mjs`：Edge 浏览器：设置开关/自动绑定提供商+默认预设 → 折叠卡片/无覆写参数 → 逐场字段与世界书覆盖 → 草稿增量、正典转正 → 暂停/继续/插话/跳过/回放 → 关闭模式语义暂停 → 刷新重建 → 移动端/隔离 | **14/14 步骤通过**（约 12–15s） |
| `npm run test:perf` | `tools/vue-perf-test.mjs`：临时 SQLite 种 5 万条 → 真实后端 + mock 上游 + Edge 实测 | **13/13 步骤通过**（约 9–12s） |
| `npm test` | `tools/vue-e2e-test.mjs`：真实 PNG 角色卡/预设/Markdown 导入到各经典工作区与撤销、渲染安全、外观自动取色/毛玻璃变量/字体栏目、模型界面无默认采样参数、设置、重置 | **16/16 步骤通过**（约 15–20s） |
| `npm run test:all` | typecheck + build + 后端（含演出） + 性能 + 演出浏览器 E2E + 经典工作区 E2E | 一键全量 |
| `npm run test:legacy:backend` | 旧 `server/test_backend.py` 回归（仅旧后端） | 4/4；旧前端默认不再加载 |

可选：`python -m py_compile backend/...`、`npm run seed:bench`（生成 `.tmp-bench-data/` 真实压测库供手工打开）。

### 5 万条消息基准结果（2026-12-24，本机 Edge headless，1600×900 起）

- 种子：单会话 **50,000 条**；SQLite 文件 **18.5 MB**；基准角色/预设/世界书为临时测试数据。
- 首屏：请求仅 `GET /api/sessions/conv-bench/messages?limit=120`；加载 120 条；实际挂载 **约 11 条** `.v-message`（overscan 行数 ≤40）；位于底部，最后一条可见；步骤约 0.6s（含启动后首次 Markdown/Shiki 加载）。
- 游标分页：连续 3 轮滚到顶部，`before` 依次为 `49881 → 49761 → 49641`；已加载 `120 → 240 → 360 → 480`；序列连续、ID 无重复、`total` 恒为 50,000；DOM 行数 `16 / 17 / 16`；锚点相对滚动容器顶部偏移与期望 **误差 0px**；3 轮合计约 1.4s。
- 流式发送（mock 28 个分片）：采样期间 `MutationObserver` 只记录到当前生成消息的文本/节点增量（目标节点 3 次采样变更），历史消息与布局节点不计入消息变更；流式期间 `renderStats.parses` 不增加；完成后才一次性渲染 Markdown + JSON 高亮代码块并展示实际 usage（输入 1,234 / 输出 56 / 缓存 200）。整步约 1.7s（mock 分片延迟约 0.8s）。
- 继续：请求体带 `continueGeneration: true`，上游消息末尾出现旧版续写提示；同一消息候选追加为 `原回复 + 续写`，消息总数不变，usage 更新为 1,301 / 42 / 300；约 0.9s。
- 重新生成 / Swipe：新候选写入 `candidates[1]`，旧候选保留；`activeSwipe 0→1→0` 持久化；消息数不变；重新生成上下文排除了目标 assistant；约 1.4s。
- 停止：慢速流收到部分文本后中止；保留前缀文本，`stopped=true`，`usage=null`，不伪造 usage；消息数 +2（用户 + 被停止的助手）；约 1.0s。
- Markdown 缓存：切到角色库再回对话，可见已完成消息全部命中缓存（`cacheHits` 增加，`parses` 不增加）；本轮累计 `parses=80, cacheHits=103`（含滚动/渲染期间命中），切换重挂载步骤约 0.75s。
- IndexedDB：快照保留最近 **484** 条已加载消息（上限 600），`total=50004`，包含被停止的部分回复；中止 `/api/**` 刷新后显示离线横幅、缓存会话与消息（含部分回复及「已停止」标记）；解除拦截再刷新恢复在线最新 120 条。
- 响应式：1600（`docWidth=1600`，线程区 1008px，检查器 308px）、1366（`docWidth=1366`，线程区 774px，检查器 308px）、390（`docWidth=390`，线程区 382px）。移动端会话按钮打开侧栏后可从关闭按钮收回，无横向溢出。
- 运行时：无未捕获页面异常；忽略测试故意造成的离线/示例域名图片网络日志后控制台无错误。

> 结果来自本机自动回归；虚拟列表的具体像素/耗时随字体、消息内容与机器而变化。测试脚本会打印 `METRICS` JSON 便于后续对比。截图见 `screenshots/vue-perf-{1600,1366,390}.png` 与 `screenshots/vue-e2e-*.png`。

## 目录

```text
index.html / vite.config.ts / tsconfig*.json / package.json   新版入口与工程配置
src/                           Vue 3 前端（stores / components / composables / utils）
backend/                       规范化 SQLite 后端、迁移脚本、测试
backend/stage/                 演出引擎：schema.sql / contracts.py / store.py / gateway.py / service.py
src/stores/stage.ts            独立演出 store（SSE 游标续传、状态归约、命令、回放）
src/components/stage/StageView.vue  独立单窗口演出工作区
src/components/settings/StageSettingsPanel.vue  设置 → 演出模式
requirements.txt               Python 运行时依赖（仅 aiohttp，演出模式异步模型调用需要）
server/                        旧后端（回退参考；new backend 复用其 importers/upstream/auth）
assets/                        新前端仍复用 app.css 与字体、品牌图；旧 JS 原件保留作回退
legacy/                        旧前端 JS/index.html 归档副本与回退说明
public/                        新版静态品牌图/背景（Vite 拷贝到 dist）
tools/vue-e2e-test.mjs         Vue 经典工作区端到端回归
tools/vue-stage-test.mjs       演出模式浏览器端到端（事件流、控制、回放、设置开关、刷新、移动端）
tools/vue-perf-test.mjs        5 万条性能/流式/缓存/离线/响应式验收
tools/bench_seed.py            临时基准 SQLite 种子（--messages 50000）
tools/smoke-test.mjs 等        旧版工具，保留参考，不属于默认新流程
deploy/                       旧部署文件，本轮未使用、未部署
dist/                          npm run build 产物（由后端静态服务）
```

更详细的模块职责、数据结构、上下文与请求状态机见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 已知边界与安全提醒

- **原生插件签名不等于沙箱**：新装/升级验证固定发布公钥的 Ed25519 签名（见 [docs/PLUGIN-SIGNING.md](docs/PLUGIN-SIGNING.md)），但已安装的旧未签名包为兼容迁移仍可启动/启停，且不能追溯证明其来源。需要严格只运行签名包时，应卸载旧包（保留业务数据）后从可信源安装已签名版本。插件后端与同源 iframe 前端在启用后仍拥有应用同权限，签名只证明发布者来源，不限制代码能力，也不修复 S-01 的认证默认值/CSRF。
- **公网部署记录（2026-12-24）**：经用户确认发布，现役版本 **v0.9.0**。  
  1. 16:42 CST 从旧单行状态后端切换到 v0.7：发布 `<TAVERN_HOME>`，数据 `<TAVERN_HOME>/data`（目录 700、DB 600，WAL），systemd 单元 `lin-tavern-v07.service`（active/enabled，`<LISTEN_ADDR>`，沿用 `<DEPLOYMENT_ROOT>/auth.json` 与旧 `login.html`）。旧 `<DEPLOYMENT_ROOT>` 原样保留、`lin-tavern-preview.service` inactive/disabled；初始冻结备份 `<TAVERN_HOME>-backups/20261224-164244/lin-tavern-old.tar.gz`。迁移自旧单行状态：6 角色 / 5 世界书 / 46 条目 / 1 预设 / 27 提示词 / 4 会话 / 8 消息 / 1 提供商 / 7 上传文件 / 35 归档脚本。  
  2. 17:27 CST 原地升级到 **v0.7.1**：停服期间完整备份线上 v0.7 数据与发布代码到 `<TAVERN_HOME>-backups/20261224-172729-v071-pre/`（`data.tar.gz`、`release-v070.tar.gz`、旧 unit、`SHA256SUMS`），仅替换 `backend/`、`dist/` 与文档，**线上数据目录未重置**；升级后核对经典计数仍为 6 角色 / 5 世界书 / 1 预设 / 4 会话 / 8 消息 / 1 提供商 / 7 文件，提供商 `DeepSeek · deepseek-chat`、预设 `Eva_DeepSeek_v1` 原样保留；服务 active/enabled，公网外部健康返回 `{"ok":true,"app":"itavern","version":"0.7.1","auth":"required"}`，`/login` 200、未登录 `/api/bootstrap` 401。升级前线上已手动开启演出模式（旧路由带 model/temperature/maxTokens/timeout 覆写、无 presetId）；新前端首次加载会由 `ensureStagePresetBindings()` 绑定默认预设并保存新结构，旧会话数据兼容保留。  
  3. 2026-12-24 18:51 CST 升级到 **v0.8.0**：停服期间完整备份线上 v0.7.1 数据与运行代码到 `<TAVERN_HOME>-backups/20261224-185118-v080-pre/`（`data.tar.gz`、`release-v071-runtime.tar.gz`、旧 unit、`SHA256SUMS`）；替换 `backend/`、`dist/`、`server/`、文档与 `requirements.txt`，**数据目录未重置**；启动时 `Repo.init` 幂等迁移新增列/`configs` 表并转换旧演出路由。升级后核对：角色 6 / 世界书 5 / 条目 46 / 预设 1 / 提示词 27 / 会话 4 / 消息 8 / 提供商 1 / 上传文件 7 / 归档 35 全部保留；生成配置 1 个 `DeepSeek · Eva_DeepSeek_v1`（chat，`conn-urkr2l` + `preset-f84ed07c3854`）为默认且当前；`stage.enabled=true` 保持，四角色旧路由已转为同一 `configId`，无舞台场次/事件受影响。数据目录 `700`/`ubuntu:ubuntu`，DB `600`，WAL 正常；服务 active/enabled；公网 `/api/health` 返回 `{"ok":true,"app":"itavern","version":"0.8.0","auth":"required"}`，`/` 302、`/login` 200、未登录 `/api/configs` 401。此前两次部署演练因验证脚本自身的查询/权限问题触发自动回退且均恢复 v0.7.1 健康，未影响数据；最终备份以 `20261224-185118-v080-pre` 为准。回退 v0.8→v0.7.1：停服务，解压该目录 `release-v071-runtime.tar.gz` 与 `data.tar.gz` 到 `<TAVERN_HOME>` 并恢复 `ubuntu:ubuntu` 所有权与 `data` 700/DB 600 后启动（会丢弃升级后的写入）。
  4. 2026-12-24 21:00 CST 升级到 **v0.9.0**：停服冻结后完整备份 v0.8.0 到 `<TAVERN_HOME>-backups/20261224-205959-v090-pre/`（`data.tar.gz`、`release-v080-runtime.tar.gz`、`release-v090.tar.gz`、旧 unit、`SHA256SUMS`，校验通过、root 700）。只替换运行代码、静态资源、依赖清单与文档，**现有数据目录原样保留**；`backend.main` 幂等增加阶段 4 表与版本/来源列，媒体设置补默认。核验前后 SQLite `quick_check=ok`、WAL，数据目录 700、DB/上传目录 600/700，7 个原始上传在；角色 6 / 世界书 5 / 世界条目 46 / 预设 1 / 提示词 27 / 模型连接 1 / 配置 1 / 会话 4 / 消息 8 / 文件 7 / 导入日志 13 / 归档 35 不变；舞台场次 1（`waiting_player`，headSeq 4，worldTick 1）/ 事件 4 / 记忆 1 / 模型调用 2 不变。新增表 `stage_media_assets`、`stage_memory_jobs`、`stage_proposals`、`stage_rag_traces`、`stage_ticks`、`stage_world_snapshots`；`stage.enabled=true` 与四角色绑定保持。服务 active/enabled，公网健康 `{"ok":true,"app":"itavern","version":"0.9.0","auth":"required"}`；`/` 跟随到登录页 200，未登录 `/api/bootstrap`、`/api/configs`、`/api/sessions`、`/api/stage/maintenance` 均 401。首次发布尝试在新版健康与认证检查通过后因验收脚本自身解包错误自动回退，备份恢复 v0.8.0 active/健康；修正后重跑成功，临时失败副本已清理，无用户数据丢失。回退 v0.9→v0.8：停服务，解压上述最终备份的 `release-v080-runtime.tar.gz` 与 `data.tar.gz` 到 `<TAVERN_HOME>`，恢复 `ubuntu:ubuntu` 所有权与 `data` 700/DB 600 后启动（丢弃升级后的写入）。已有页面请强制刷新。凭据不写入仓库/文档。
  5. 2026-12-24 22:20 CST 升级到 **v1.0.0 卡片剧场**：停服冻结后完整备份 v0.9.0 到 `<TAVERN_HOME>-backups/20261224-222015-v100-pre/`（数据、旧运行代码、新发布包、旧 unit、SHA256SUMS，校验通过；root 700）。只替换运行代码/静态构建/文档，数据目录未重置；原地幂等迁移新增 `stage_cast_profiles`、`characters.stage_actor`、`world_entries.entity_kind`。升级前后 `quick_check=ok`、WAL、7 个上传保留；既有表计数全部不变：角色6 / 世界书5 / 世界条目46 / 预设1 / 提示词27 / 模型连接1 / 配置1 / 会话4 / 消息8 / 文件7 / 导入日志13 / 归档35；演出场次1 / 事件1 / 记忆0 / 调用0；`stage.enabled=true`、四角色绑定、memory/media 与 triggered 设置保持，保存的 runtime 无 engine 键时默认回退 card。公网健康 `1.0.0 / auth required`，`lin-tavern-v07.service` active/enabled，`/` 302、`/login` 200，未登录 `/api/bootstrap`、`/api/configs`、`/api/stage/cast`、`/api/stage/sessions`、`/api/stage/maintenance` 均 401；数据目录700/DB600/上传目录700，运行文件 uid ubuntu、目录755/文件644、关键文件哈希与本地发布一致。首次尝试在功能检查通过后因验收脚本最终健康响应解包错误回退，备份恢复 v0.9.0 active/健康；修正后发布成功，失败副本已清理，无数据丢失。回退 v1.0→v0.9：停服务，解压上述最终备份 `release-v090-runtime.tar.gz` 与 `data.tar.gz` 到 `<TAVERN_HOME>`，恢复所有权与权限后启动（丢弃升级后写入）。已有页面请强制刷新；旧角色卡默认未勾选为演员，公网账号如需让晴汐/芙莉莲/蕾姆等卡登台，请在角色库或「角色」页勾选后再新建演出。凭据不写入仓库/文档。
  6. 2026-12-24 22:50 CST 升级到 **v1.1.0 角色交互修正**：停服冻结后完整备份线上 v1.0.0 到 `<TAVERN_HOME>-backups/20261224-225039-v110-pre/`（`data.tar.gz`、`release-v100-runtime.tar.gz`、`release-v110.tar.gz`、旧 unit、`SHA256SUMS`，校验全部通过；root 700）。只替换运行代码、静态构建与文档，**数据目录未替换或重置**，无新表/新列；artifacts SHA-256 `f2ff2130a89476be0b1c0fd4f2584dadbabefe461ecfe4470cd45ed5df12348e`，`dist/index.html`、`dist/assets/index-b-I9SVOt.js` 与关键后端文件哈希与本地一致。升级前后 `quick_check=ok`、WAL、上传7；所有既有表计数完全不变：角色6 / 世界书5 / 世界条目46 / 预设1 / 提示词27 / 模型连接1 / 配置1 / 经典会话4 / 消息8 / 文件7 / 导入日志13 / 归档35；stage_cast_profiles 仍为1条（`worldbook/enabled=1`，在升级前就已加入的登台人物，保留）、已勾选角色卡仍0；演出场次1 / 事件1 / 记忆0 / 调用0 不变；`stage.enabled=true`、默认角色配置 `cfg-0bce9032ae46`、memory/media/triggered 设置保持，runtime 无 engine 键默认即 card。公网健康 `1.1.0 / auth required`，systemd active/enabled，`/` 未登录302、`/login` 200，未登录 `/api/bootstrap`、`/api/configs`、`/api/stage/cast`、`/api/stage/cast/sources`、`/api/stage/cast/cards/search`、`/api/stage/cast/worldbooks/.../characters`、`/api/stage/maintenance` 均401；数据目录700/DB600/上传目录700，运行目录755/文件644、模块 ubuntu:ubuntu，journal 无 Traceback/ERROR。回退 v1.1→v1.0：停服务，解压该备份 `release-v100-runtime.tar.gz` 与 `data.tar.gz` 到 `<TAVERN_HOME>`，恢复 ubuntu 所有权与 data700/DB600 后启动（丢弃升级后写入）。**已登台词条继续存在，其余被识别的世界书人物只在对应世界书抽屉按需出现，不再自动登台。**已有页面请强制刷新。凭据不写入仓库/文档。
  7. 2026-12-24 23:27 CST 升级到 **v1.2.0 单窗口多模型剧情推进器**：停服冻结后完整备份线上 v1.1.0 到 `<TAVERN_HOME>-backups/20261224-232751-v120-pre/`（`data.tar.gz`、`release-v110-runtime.tar.gz` 3,089,637B、`release-v120.tar.gz` 2,764,942B、旧 unit、`SHA256SUMS`，校验全部 OK；root 700）。仅替换运行代码/静态构建/文档，**数据目录未改**，无新表/新列。发布包 SHA-256 `5213fdaacdc30836a426a146723baa48f9efeaf07e89132fd997335eeab0a79f`；`dist/index.html`、`dist/assets/index-DELJMvV_.js`、`backend/stage/cast.py`、`backend/stage/show.py`、`backend/main.py`、contracts 与 requirements 哈希均与本地发布一致。升级前后 `quick_check=ok`、WAL、上传7、全部既有表计数完全不变：角色6 / 世界书5 / 世界条目46 / 预设1 / 提示词27 / 模型连接1 / 配置1 / 经典会话4 / 消息8 / 文件7 / 导入日志13 / 归档35；`stage_cast_profiles` 3条全部为 `worldbook/enabled=1`，已勾选角色卡仍0；演出会话2（`stage-f87e394db7fb` waiting_player head1、`stage-1575d196bf67` waiting_player head45）/ 事件46 / 角色状态5 / 记忆27 / 模型调用21 / 快照13 / 提案22 / RAG trace19 / 关系12 / ticks12 全部保留；`stage.enabled=true`、默认角色配置 `cfg-0bce9032ae46`、runtime 无 engine 键默认 card、memory/media/triggered 配置不变。公网健康 `1.2.0 / auth required`，systemd active/enabled，`/` 未登录302、`/login` 200，未登录 `/api/bootstrap`、`/api/configs`、`/api/stage/cast`、`/api/stage/cast/sources`、`/api/stage/cast/cards/search`、`/api/stage/cast/cards/main-card`、`/api/stage/cast/worldbooks/.../characters`、`/api/stage/maintenance` 均401；数据目录700/DB600/上传700，运行目录755/文件644、ubuntu:ubuntu；journal 无 Traceback/ERROR。回退 v1.2→v1.1：停服务，解压该备份 `release-v110-runtime.tar.gz` 与 `data.tar.gz` 到 `<TAVERN_HOME>`，恢复 ubuntu 所有权与 data700/DB600 后启动（丢弃升级后写入）。已有页面强制刷新；旧会话中已保存的富文本开场会在新版前端净化显示，新创建会话后端直接存纯文本。凭据不写入仓库/文档。
  回退旧单行栈：`sudo systemctl disable --now lin-tavern-v07.service && sudo systemctl enable --now lin-tavern-preview.service`（旧目录与旧库未被修改）。回退到 v0.7.0：停 `lin-tavern-v07`，解压上述 `release-v070.tar.gz` 覆盖 `<TAVERN_HOME>` 的 backend/dist 后启动；若需回退数据再解压 `data.tar.gz` 到临时目录恢复（会丢失升级后写入）。**后续测试仍只用临时目录/mock，不要对线上库做重置/迁移演练。**
- 模型连接以**明文**保存在本机 SQLite；导出的 JSON 也包含 Key。当前登录门默认关闭且为 HTTP，仅供本机/可信内网。
- 重置为空状态会清空规范化业务表并恢复默认设置；`data/uploads/` 的原始上传文件**有意保留**（取证/回滚），没有暴露原始文件管理 UI。
- 导入的 JS 扩展与正则脚本只归档原文，不会执行；扩展沙箱/逐项授权未实现。旧版设置里的「扩展权限」标签页未迁移。
- 世界书执行常驻/关键词启用、策略、顺序、位置与基础概率存储；`secondaryKeywords`、递归/分组元数据高级规则未落库执行，概率不参与随机触发（与旧前端原型行为一致）。
- 记忆检索为关键词/2-gram + 占位向量评分，非语义嵌入检索。
- Shiki 采用完整按需 bundle，Vite 产物含较多语言分块（`dist/` 约 12MB），仅在页面出现代码块时加载高亮器；如需更小首包可改为细粒度 Shiki 语言导入。
- 认证门开启路径未做浏览器端到端验证（默认关闭）；后端鉴权复用旧 `server.auth`。
- 演出模式当前是阶段 0+1：导演/世界裁定仅预留配置；世界时间只是每拍 +1、尚无日程/位置驱动；记忆只归档不召回；回放只读、不能从历史事件分支改写；会话删除暂无撤销；多进程/多用户预算与租约未实现。详见上文「阶段 1 明确未做」与 [ARCHITECTURE.md](ARCHITECTURE.md)。
- 演出模式需要 `aiohttp`；未安装时经典聊天仍可用，但演出首拍会以明确的路由/依赖错误暂停，不会破坏数据。

## 旧版回退

- 旧后端 `server/`、旧静态部署 `deploy/`、旧视觉 `assets/app.css` 等仍保留；旧前端脚本原件仍在 `assets/`，并在 `legacy/` 有归档副本。
- 旧版运行方式与恢复步骤见 [legacy/README.md](legacy/README.md)。默认根 `index.html` 已切为 Vite 入口，不再加载旧 `assets/app.js`。


## 8. v0.8.0 模型体系与配置工作区

### 8.1 六类模型与类型专属参数

| 类型 `kind` | 调用端点（OpenAI 兼容，Base URL 自动拼接） | 模型高级参数（默认层，可被预设同名覆盖） |
| --- | --- | --- |
| `chat` 对话 | `POST /chat/completions` | temperature / top_p / max_tokens / context / frequency_penalty / presence_penalty / stream / stop |
| `embedding` 嵌入 | `POST /embeddings` | encoding_format（float/base64）/ dimensions（null=模型默认）/ user |
| `image` 图像生成 | `POST /images/generations` | n / size / quality / style / response_format（b64_json/url）/ output_format（png/jpeg/webp，决定返回图片 MIME）/ background / moderation / seed / negative_prompt |
| `rerank` 重排序 | `POST /rerank` | top_n / return_documents |
| `stt` 语音转文字 | `POST /audio/transcriptions`（multipart 文件） | language / prompt / response_format（json/text/srt/verbose_json/vtt）/ temperature |
| `tts` 文字转语音 | `POST /audio/speech` | voice / response_format（mp3/opus/aac/flac/wav/pcm）/ speed / instructions |

- 模型表单顶部**横向切换模型类型**（六类）；高级设置二级抽屉内横向切换「基础连接 / 高级参数（类型专属）/ 自定义参数 / 自定义请求头」。切换类型后高级字段整体变化（例如生图有输出格式、尺寸、质量、返回格式；嵌入有编码格式/维度）。
- 模型记录：`provider.name/template/baseUrl/apiKey/model/timeout/proxy` + `kind` + `defaults`（类型化默认值）+ `extraParams`（JSON 对象）+ `extraHeaders`（JSON 对象）。`defaults` 只保存用户显式值，缺省在解析时按类型补全。
- 预设记录新增 `kind`、`extraParams`、`extraHeaders`；`params` 只保存预设显式填写的类型化覆盖（留空字段不写入＝继承模型）。对话预设有提示词栈，其他类型预设有各自类型化覆盖而无提示词栈；非对话预设不会抢默认对话预设。

### 8.2 「配置」工作区与设置迁移

- 顶栏「预设」→「配置」（`ViewId='config'`），内部 tabs：**模型 / 预设 / 配置**。`ModelsPanel.vue`、`PresetsPanel.vue`、`ConfigsPanel.vue` 与通用 `ModelParamsEditor.vue`。
- 设置抽屉不再包含任何模型管理界面，只保留「演出模式 / 数据备份」；「前往配置工作区」按钮与 `openModel` 事件跳转到配置模型页。顶栏当前配置按钮直接进入「配置」工作区；字体排印仍在外观页。
- `configs` 表：`id, name, model_id(FK providers ON DELETE CASCADE), preset_id(FK presets ON DELETE CASCADE), is_default, note, timestamps, UNIQUE(model_id,preset_id)`。**配置本身不存参数**，仅引用模型与同类型预设；修改模型高级设置或预设后已保存配置实时生效（`resolved` 为读取时推导，不落库）。保存重复组合被拒绝（400）；模型与预设类型不匹配被拒绝（400）；新增模型/预设不会自动生成新配置，必须显式保存；仅升级迁移为存量已使用组合生成默认配置。
- 配置管理：`GET/POST /api/configs`、`POST /api/configs/restore`、`PATCH/DELETE /api/configs/{id}`、`POST /api/configs/{id}/activate|default|test`；`GET /api/models/types` 暴露六类默认值。列表每项带 `valid/error/modelName/modelModel/presetName/resolved/removedConfigs`。
- 设当前（`activateConfig`）更新 `settings.activeConfigId`，并把 `activeProviderId` 镜像为配置所用模型；`connected` 在有效当前配置存在时为真。对话创建时绑定 `activeChatConfig`（当前配置为对话类型，否则取默认/首个有效对话配置）；已有会话顶栏下拉只列对话配置并更新 `sessions.config_id`。删除当前配置自动切到剩余默认配置；删除非当前配置可在提示中撤销恢复同 id。删除模型会级联移除其配置并在快照带 `removedConfigs`，撤销恢复原模型 id 与配置快照；删除预设同理清理关联配置与演出路由引用。
- 经典对话实时解析：`POST /api/chat/completions` 接收 `{configId, messages}`，后端每次从 SQLite 现取模型+预设，按优先级合并；前端不再经手 API Key/模型名/采样参数。`build_context` 对绑定 `configId` 的会话使用其配置，未绑定的旧会话在选择当前对话配置且无冲突 legacy `preset_id` 时跟随；返回 `configId/configName/resolvedConfig/effectiveParams`，`presetParams` 保留原始预设参数兼容旧消费者。顶栏试聊与配置页「试聊」同走该接口。
- 演出路由：`settings.stage.roleRoutes[role] = {configId}`（旧 `providerId+presetId` 由迁移/`StageService.create_session` 自动转成配置）。创建演出时只接受有效 `chat` 类型配置，把合并后的有效 `params/extraParams/extraHeaders/model/timeout` 快照到 `config.resolvedRoutes`（无 apiKey/baseUrl），开场后修改模型/预设/配置不影响该场次；新建场次用新值。Gateway 调用时按快照 providerId 读取实时密钥/Base URL，流式请求参数来自快照；旧 v0.7.1 演出快照（无 configId 但含 providerId/presetId/model/参数）仍可继续播放，不被迫升级。
- 升级迁移 `Repo._ensure_model_catalog(conn)`（`init()` 幂等执行）：schema 新增列 `providers.kind/extra_params_json/extra_headers_json`、`presets.kind/extra_params_json/extra_headers_json`、`sessions.config_id`、`configs` 表；为当前模型与存量预设/会话 preset/演出旧路由创建配置；绑定旧会话 `config_id`；把旧 `stage.roleRoutes` 改写为 `{configId}`；保留全部原业务行与默认值，不触碰公网以外的数据。生产快照副本已本地演练：6 角色/5 书/46 条目/1 预设/27 提示词/4 会话/8 消息/1 模型/7 文件/35 归档均保持，生成 1 个有效对话配置 `DeepSeek · Eva_DeepSeek_v1`，演出路由全部转为该 configId。

### 8.3 预设优先合并规则（`backend/services/model_runtime.py`）

1. 类型化参数：`typed = normalize_provider_defaults(kind, provider.defaults)` → 用预设显式 `params` 覆盖同名键。预设未写的键保留模型值。
2. 自定义参数：模型 `extraParams` → 预设 `extraParams` 按同名键浅覆盖（后者胜）；模型独有键保留。旧数据中 `params/defaults` 内不属于类型化字段的键自动视作自定义参数。预设自定义键若与模型类型化字段同名（忽略大小写），也移除后者，确保预设最终值生效。
3. 自定义请求头：模型 `extraHeaders` → 预设 `extraHeaders`，名称忽略大小写后者替换前者，模型独有请求头保留；`Authorization` 可由自定义头覆盖。
4. 实际请求体：类型化参数与协议字段先构造，再叠加已合并的自定义参数（chat 例外：保留字段 model/messages/stream/stream_options 禁止自定义覆盖；TTS 的 response_format 等也受保护；各类禁止 `model/messages/input/prompt/query/documents/file` 等协议必需字段由类型化接口控制）。因此预设自定义键（如 TTS `speed`）即使与类型化同名也作为最终 overlay 获胜。
5. 验证：自定义参数名仅 `[A-Za-z0-9_.-]`、值必须合法有限 JSON、单项≤16KB，请求头名合法且值无换行；拒绝 Host/Content-Length 等协议控制头。非法负载 400，不落库。
6. `test_model_config`：优先 GET `/models` 检查连通；chat 404 回退最小对话请求，embedding 404 回退一次真实嵌入；其余类型可在配置面板「试调用」验证真实功能接口。连接测试与试调用都会带上合并后的自定义头与参数。

### 8.4 非对话调用接口与前端试调用

- `POST /api/models/{kind}/invoke`，kind ∈ `embedding|image|rerank|stt|tts`，body `{configId, ...}`：
  - embedding `{input: string|string[]}` → `{vectors:[{index,embedding}],dimensions,usage,latencyMs}`（base64 编码向量保留 `embeddingBase64`）。
  - image `{prompt, negativePrompt?, 可选一次性 size/output_format/...}` → `{images:[{b64_json,dataUrl,format,mime,revisedPrompt}|{url}],size,responseFormat,usage,latencyMs}`；MIME 按 `output_format`（png/jpeg/webp）识别。上游响应可为 b64_json 或 url。
  - rerank `{query,documents:string[]}` → `{results:[{index,relevanceScore,document}],usage,latencyMs}` 按分数降序并按 top_n 截断；响应兼容 `results` 或 `data`。
  - stt `{audioBase64,filename,mimeType,language?,prompt?}`（≤24MB）→ 后端构造 multipart 转发文件与字段 → `{text,segments,responseFormat}`。
  - tts `{input,voice?,response_format?}` → `{audioBase64,dataUrl,mime,format,bytes,latencyMs}`；MIME 优先上游 audio/* Content-Type，否则按请求格式。
  - 成功 HTTP 200 `{ok:true, kind,...}`；协议/类型错误 400；上游失败在适配器内返回 200 `{ok:false,error,status,detail}`（与 `/api/configs/{id}/test` 一致返回 `{ok:false,...}`，不抛未处理异常）。
- 前端 `ConfigsPanel` 配置卡「试聊/试调用」打开类型专属试调用面板：chat 消息 → 流式读取回复；嵌入文本→向量预览；生图提示词/负向词→图片预览与改写提示；重排查询+每行文档→排序列表；STT 文件选择+语言→转写文本/分段并本地播放；TTS 文本→音频播放、格式/字节/延迟。请求仅使用配置实时解析出的参数/覆盖，不修改已保存设置。
- 前端测试 `tools/vue-e2e-test.mjs` 扩展为 19 步：除原有导入/角色/世界书/提示词栈/记忆/外观/安全渲染/撤销外，覆盖配置工作区三栏、设置无模型界面、六类模型 UI 添加与各自字段、图像模型高级参数、预设类型化/自定义参数/请求头覆盖、保存 6 个配置、唯一组合校验、当前配置切换/重命名/删除撤销、模型删除级联配置与撤销恢复、导出/重置，以及六类模型真实 mock 上游试调用（检查最终请求体/请求头/图片格式/音频响应）。`tools/vue-stage-test.mjs` 同步为配置路由并保持 14/14。`backend/test_models.py` 7 例（合并优先级单测 + 配置 CRUD + 实时/快照隔离 + 六类真实调用 + 校验 + 升级迁移回归）。经典后端 24 与演出后端 19 保持通过，合计 50。
- 本轮安全策略按要求后置：API Key、自定义请求头值与配置/预设自定义参数仍以明文保存本机 SQLite 与导出 JSON；试调用图片/音频/转写结果仅在内存与响应中展示，不写入上传目录或数据库；请求头/参数有范围与协议保留键校验但非完整密钥管理。

### 8.5 v0.8 已知边界与后续

- 非对话适配器按 OpenAI 兼容常见端点实现；不同供应商的重排序路径/字段（如 Cohere v2、Jina 差异）、生图专有参数（steps/guidance_scale 等）需用「自定义参数/请求头」或后续专用模板适配，真实线上未逐一验证。
- Embedding/重排序/生图/STT/TTS 已可配置、管理、试调用并有 HTTP 能力；尚未作为自动检索或聊天/演出模态管道接入记忆检索、角色头像/场景生图、语音输入输出（对应后续多模态接入）。
- 向量/音频结果大小受响应 32MB / 请求音频 24MB 上限；多图最多 10 张预览。
- 配置切换当前后，旧会话未绑定 config_id 且带不同 legacy 预设时仍以会话自身预设为兼容优先；新会话均绑定配置；如遇历史失效配置，删除后新建配置即可。

## 9. v0.9.0 世界模拟基础（阶段 2，后端引擎已落地，UI 接管在阶段 2.5）

> 状态：按「模型只提议 / Arbiter 统一结算 / Reducer 唯一改状态 / 事件日志可重建」实现并经 22 个专项测试验证。**现有演出 UI 仍由 v0.7 兼容流程驱动**；阶段 2.5 才会把多角色并行规划、导演调度与单窗口渲染接到本引擎，因此本轮没有可见 UI 变化，也未改动线上数据。

- 新增模块：`backend/stage/world.py`（WorldState、正典事件校验器、纯 Reducer、重建投影、时间标签、确定性 splitmix64 PRNG）；`rules.py`（提议结构校验 + 有限规则表）；`scheduler.py`（World Tick 就绪角色、下一事件刻、日程触发）；`arbiter.py`（一致快照冲突图与结算）；`proposals.py`（并发提议收集、超时、取消、版本围栏）；`engine.py`（单拍编排与幂等提交）；`store.py` 扩展 `stage_ticks` / `stage_proposals` / `stage_world_snapshots` / `stage_events.state_version`。
- WorldState：`version`（乐观锁状态版本）、`seed/rngState`、`tick/clock`（默认 10 分钟/刻，可显示第 N 日 HH:MM）、地点图（相邻与路程耗时）、角色运行态（位置/情绪/目标/主动性/速度/`busyUntilTick`）、双向关系（affinity/trust/tension/respect，-100..100）、阵营成员与声望、剧情线程（open→active→resolved/failed）、日程、环境、指标。
- 一拍定义：一个世界刻的结算周期；同刻所有可行动角色（`busyUntilTick<=tick`）并行规划，结算按 `priority→initiative→speed→种子平局→proposalId` 确定顺序；**行动耗时决定下次可行动刻**（移动耗时强制取地点图路程，模型不能缩短），下一事件刻为最早角色就绪/日程到期的较小者，可一次跳过多个空刻。角色可在同一刻提出但不会被迫每刻都被提问。
- Arbiter：先基于同一基础快照归一化全部提议并计算 `block_move` 阻挡关系与目标在场依赖，再按确定顺序结算生成领域事件；初版规则包括移动/行动/失败、目标不在场、被阻挡、同角色多提议仅保留优先级最高、规则表关系变化（comfort/help/praise/apologize/threaten/insult/assist/block_move）；只处理结构化提议，不调用模型。`character.action_failed` 是正典事实（例如 `blocked_by:c`、`target_absent`），结构性坏 JSON/越界字段只进诊断不入正典。
- 旁白边界：本层只定义并校验 `narrative.committed`（正文、引用事实 beat IDs、因果元数据），不改变世界状态；`narrative.draft` 仍为临时 SSE 概念，永不进入正典；阶段 2.5 的旁白提示将只允许描述已结算事件。
- 提案与提交：ProposalManager 为每个模型提议设置 `baseVersion`、`tickId`、`tick`、`proposalId` 并强制 actor/kind（防伪造）；并发上限、每提议超时、外层取消全部支持，结果按 actor/ID 排序；返回时世界版本变化 → `stale_world`，规划失效 → `cancelled`。SimulationEngine 在任何结算前再次全量版本围栏；Store 以 `stage_ticks` 记录 open/committed/aborted，乐观锁不符整拍作废且不追加事件；`tickId` 重试幂等返回原提交事件与状态，同 tickId 不同输入拒绝；`state_version` 每批原子 +1，事件 seq 全会话无缺口。
- 事务与恢复：`StageService.create_session` 旧流程零改动；世界引擎会话通过 `StageStore.create_world_session` / `StageStore.begin_tick` / `SimulationEngine.commit` 驱动（`state_json["sim"]`）。`recover_incomplete_ticks()` 在 `StageService.recover_on_startup` 自动调用：未提交拍标 aborted、其 accepted/pending 提议取消、世界快照与正典不变，重试须用新 tickId。提交失败（校验/约束）整个 SQLite 事务回滚，半批事件永不落库。
- 投影：同一事务重建 `stage_character_states / stage_relationships / stage_plot_threads / stage_schedules` 检查表；每批写 `stage_world_snapshots`。`rebuild_world(snapshot, events)` 纯重放与实时快照摘要一致；`get_world(at_seq)` 从 ≤seq 最近快照+后续事件推导，批次中段只读投影不提前宣告版本。HTTP 只读端点 `GET /api/stage/sessions/{id}/world?at_seq=` 与 `/world/debug?tick_id=`。
- 测试：`backend/test_stage_world.py` 22 例（契约/Reducer/校验 6 + Scheduler/Arbiter 8 + ProposalManager 异步 3 + Store 集成 5），覆盖示例 A 离开/B 对 A 说话/C 阻止的三方冲突、优先级反转、种子与输入顺序无偏、时长与日程、导演受限环境/剧情干预、玩家行动、幂等/过期/重复提交、坏事件整批回滚、挂起拍崩溃恢复。`npm run test:world` 单独运行；`npm run test:backend` 现包含 世界22 + 模型7 + 演出旧19 + 经典24 = 72 例。
- 阶段 2.5 接续：ModelGateway 接入 ProposalManager → 多角色 chat 配置并行生成意图；导演低频调度（冷却/预算/上下文）；旁白只把已提交领域事件作为事实生成流式 `narrative.draft` → `narrative.committed`；新世界引擎会话 API 与 StageView 时间线/角色状态/世界调试接线。阶段 3/4 仍按用户确认的路线实施（长期记忆、向量/嵌入队列、万级回放/分支/媒体/成本/故障注入）。

## 10. v0.9.0 · 阶段 2.5 多模型自主演出后端运行时（已完成；StageView 界面接管待下一轮）

> 本轮新增 `backend/stage/show.py`（WorldShowRuntime / ShowActor / AsyncCallGate）并接入既有 `/api/stage/sessions*` API：`POST /api/stage/sessions` 传 `engine:"world"` 即创建世界引擎场次，其余列表/详情/events/state/calls/commands/SSE/world/debug 路由自动按会话类型工作。旧阶段 1 会话（不传 engine）保持原行为与回归。

- **多角色并行提议**：每刻从 WorldTickScheduler 取就绪角色，按配置 `maxCharactersPerTick`、每拍调用预算、上次轮换位置选择；每个角色独立构造视角（自己的卡字段/内置世界书抓取、位置、同地点角色、目标、最近已提交正典，不包含其他角色本刻的提议），通过 `gather_proposals` 并发调用各自相同的 character 配置。A/B 两角色 mock 实测最大并发 2；单拍所有结果返回后统一 `SimulationEngine.settle_tick`。每角色可指定 duration/priority/tags；移动耗时仍强制取地点图。
- **玩家行动原子化**：`player.act/interject` 不再先写孤立事件；玩家输入作为 `player.action` 提议与角色提议同拍提交（取消则玩家输入也不入正典，暂停/跳过后保留待提交输入，resume 重新生成）。`player.action.interject` 正确标记。控制命令仍即时写 runtime.* 审计事件并递增版本，使在途提议立即过期。
- **导演低频调度**：仅当绑定 director 配置、距上次调用 ≥ `directorEveryTicks`（默认4刻）、干预次数 < `directorMaxInterventions`（默认20）、且调用预算留出空位时才调用；输出 `{"intervene":false}` 记为 skipped 不产生事件；环境/剧情提议经规则校验生成 `director.intervention` 审计 + 独立 effects；导演错误/跳过不阻塞角色与旁白。
- **旁白只描述已裁定事实**：单拍在内存完成结算后，先生成事实清单（`_fact_line`，只来自将提交的领域事件），旁白提示明确「本刻已裁定事实（唯一依据）」，不得改变位置/关系/剧情/时间、不得把失败写成成功。SSE 只发临时 `beat.start/beat.delta/beat.end`（`draftType:"narrative.draft"`）；正文完整后才在**同一个 SQLite 事务**里写领域事件 + `narrative.committed{text,facts,beats,provenance,fallback}` + `time.advanced` + 包装计数，取消草稿整拍作废不留半拍。旁白失败/超预算/空响应在 `narratorFallback=true` 时用确定性事件回退文案提交，`fallback:true` 且继续可恢复；重试后续拍正常模型。
- **配置版本快照与溯源**：创建场次时快照角色卡/内置世界书/启用配置 `resolvedRoutes`（不含 Key）与 `provenance`：`configId, configVersion(sha256 resolved+params+extras+presetVersion 前20位), presetId, presetVersion(sha256 预设内容/提示词/updatedAt 前16位), model, providerId, promptVersion(show.character/narrator/director.v1), schemaVersion(proposal.v1), engineVersion`。`stage_model_calls` 增量列 `config_id/config_version/preset_id/preset_version/prompt_version/schema_version/call_kind` 记录每次成功/错误/取消调用；`narrative.committed.payload.provenance` 记录旁白调用版本。修改底层预设/连接后，旧场次请求仍用开场快照模型/采样参数与旧版本指纹，API Key 按 providerId 实时读取（测试验证改名改参后来源不变、密文不入 session/events）。`presetVersion` 保留快照值，不与当前 DB 重新计算比对。
- **资源硬限制**：`maxCallsPerBeat`（默认4，其中为非旁白保留1次：角色+导演最多3次；重试也占次数；角色被预算拒绝只记拒绝不中止其他已接受角色）；`characterCooldownSeconds`（角色墙钟冷却，全部就绪角色冷却中时 runner 等待而不空转/不提交空刻）；`maxTokensPerSession`（超限后下一拍前 `exhausted`，已发出单次响应允许有界超出；`resume` 被拒且不再调用）；`maxTokensPerBeat`（超限后禁止本拍后续模型调用，旁白降级确定性回退；并发响应可有界超出）；`globalMaxConcurrentCalls`（进程内 `AsyncCallGate` 信号量跨会话共用）；`proposalTimeout`（每提议超时取消，gather 记录 expired）；`directorEveryTicks/directorMaxInterventions`；`narratorFallback`；既有 `maxAutoBeats/maxBeatsPerSession/decisionRetries/autoPlay`。新字段在 `contracts.normalize_stage_config` 夹紧，默认 engine=legacy 保证旧会话行为不变。
- **失败降级**：单角色 JSON 坏 → 纠错重试 `decisionRetries` 次，失败只拒该角色；部分角色 5xx/timeout → 其余提议照常结算并由旁白描述；全部角色失败且没有玩家/日程/导演事实 → 整拍 abort 不提交任何事件，`runtime.error` 审计置 error，`resume` 后新拍恢复；旁白 5xx → 确定性回退；会话 token 耗尽 → exhausted 粘性不再派发调用。所有模型调用取消/错误/成功均记账，usage 成功后立刻落库以计入硬预算。
- **控制语义**：pause 取消草稿与整拍，写 `runtime.paused`，保留待提交玩家输入；resume 清零 autoBeats 重开；advance 仅保留1拍配额且即使 maxAutoBeats 很大也只推进一拍后 waiting；skip 取消草稿/整拍、写 `runtime.interrupted{reason:'skip'}` 回 waiting、tick 不推进；player.interject 取消旧拍替换待提交输入并新开一拍。所有控制事件走 world 事务版本+1，使旧 baseVersion 提议过期。close/server restart：`StageService.recover_on_startup` 先 expire open ticks，再只把 running 的 world 会话置 paused 并保留错误提示，不重放中途草稿。
- **测试**：`backend/test_stage_show.py` 10 例（真实 ThreadingHTTPServer mock + 真实 asyncio + 临时 SQLite）：创建/快照/溯源/无 Key、并行两角色原子拍/事实旁白/SSE/账本、时长与独立行动节奏、导演低频审计效果与 noop、坏 JSON 重试+单角色失败+旁白回退恢复、全员失败后 resume 恢复、每拍调用/token/会话 token 硬限与 exhausted 粘性、角色冷却、暂停/继续/插话/跳过/精确一拍、配置热改后版本溯源不可变。另做真实 HTTP `create_server` 冒烟：POST engine world → list engine world → command → events/ world projection /calls 正常。
- **当前范围（下一轮继续）**：前端 `useStageStore/StageView/StageSettingsPanel` 仍按旧阶段 1 的 `beat.narration/cast/state.turn` 形状渲染，创建演出尚未传 `engine:"world"`；本轮未改 UI，因此没有用户可见切换，也未部署公网。下一轮适配 `narrative.committed`/`character.acted/moved/action_failed`/`relationship.changed` 等新事件 reducer、world 状态投影（角色位置/关系/剧情/日程/天气/世界刻标签）、多角色节奏草稿、世界调试面板、设置新预算字段，并把浏览器演出 E2E 切到世界引擎；之后进入阶段 3 长期记忆与阶段 4 打磨加固。

## 11. v0.9.0 · 阶段 3 长期记忆后端子系统（已完成并接入世界演出；记忆调试 UI 待前端接管轮）

> 新增 `backend/stage/memory.py`（`StageMemoryService`）与 schema 增量列/表；每次世界引擎 `commit_world_tick` 在同一 SQLite 事务内确定性归档正典事件为新记忆，旧阶段 1 的 `beat` 归档路径不变。新增 `backend/test_stage_memory.py` 7 例，全部后端现为 **89** 例 OK。

- **正典事件派生记忆（不做二次幻觉写入）**：`derive_memories(base_world, events)` 纯函数逐事件使用提交前状态判断在场/位置/知情者；只有领域事件生成自动记忆，`narrative.committed`、`narrative.draft`、玩家 transcript `player.action`、runtime.* 不入记忆。`character.acted/moved/action_failed/emotion_changed` 生成 `fact`（内容含角色、位置、动作、对白/失败原因）；`relationship.changed` 生成 `character_belief`（owner=from，私密，只属于 from 的内心认知，按“我对 X 的…变化”记录，不自动让 to/旁观者知道）；`world.environment_changed` 为公共 `fact`；阵营声望/成员为成员知情 `fact`；`plot.changed/director/schedule` 为 `director` 系统事实（角色不可见，调试/导演可见）。记忆与领域事件同事务提交/回滚，坏事件批不会留记忆。
- **世界真值 ≠ 角色知识**：记忆明确 `memoryType ∈ fact/character_belief/speculation/rumor`、`ownerId`、`visibility ∈ public/observed/private/director`、`knownBy[]`、`confidence 0..1`、`confirmed`、`importance`、`status ∈ active/superseded/retracted`、`supersededBy`、来源 `eventSeq/sourceEventStart/sourceEventEnd/sourceTick`、`originSessionId/originMemoryId`、`contentHash`。`character.acted/moved/action_failed` 默认 observed，仅同一地点在场角色（出发/到达地点）可见；信封 `visibility:"secret"/"private"` 或 `system` 时只 owner/显式 `knownBy` 可见。测试：玩家秘密从房间移动到走廊后世界状态 location=hall，但甲/乙/丙都检索不到“悄然离开房间”，仅玩家本人与导演可见；角色不在场的房间内对白丙不自动获知。
- **生命周期**：`add_memory` 支持手工/模型后续写入 rumor/speculation/character_belief/fact，默认置信度分别 1.0/0.9/0.5/0.4，推测/传闻默认 `confirmed=false` 且检索分数按置信度折减；`supersedes` 原子把旧记忆置 `superseded` 并设 `supersededBy`，旧记忆永不进入检索；`update_memory` 可改 confirmed/confidence/importance/status/content（改 content 会清向量并重新入队），支持 retracted。`list_memories` 过滤 type/status/owner 并返回 byType/byStatus/embedding/jobs 统计与最近 10 条 RAG trace。
- **Embedding Outbox 异步索引**：每条新记忆入 `stage_memory_jobs(status pending/retry/done/failed/skipped, attempts/max_attempts=3,last_error)`。`ShowActor` 提交后通过 `WorldShowRuntime.kick_indexer(sid)` 在 asyncio 循环中异步排空队列（绑定 embedding 配置时 `asyncio.to_thread` 避免阻塞事件循环；未绑定则本地 SQL 标 `skipped` 并退化关键词）。`process_pending` 按会话+embeddingConfigId 分组批量调用 `model_runtime.invoke_model(...,"embedding")`，校验数量/维度/有限性，float32 BLOB 写回并记录 `embedding_model = "<configId>:<resolved model>"`、`embedding_config_id`、维度、attempts/时间；模型/配置变更后旧向量因 model tag 不同不参与查询。失败 attempts<3 置 `retry`、达上限置 `failed`，错误落库；`retry_failed`/`reindex(memoryIds?)` 可重试/重建。测试验证成功→hybrid、失败→keyword 仍可召回→重试最终 failed→恢复后 retry+process done→hybrid，全流程不阻塞正典提交。
- **混合检索 `retrieve(sid, actorId, query, topK, threshold, config)`**：① 强制 `session_id` + `status='active'` + ACL（`_can_know`：director/world/debug/system 全见；public 全见；owner/knownBy 可见）过滤；② 关键词：查询词/中文 bigram 子串匹配 + FTS5 trigram 候选（长词 MATCH，短词退化子串避免 tokenizer 下限问题），`keywordScore` 归一；③ 向量（可选）：读取绑定 embedding 配置生成查询向量，逐一余弦相似度，仅匹配同 embedding 配置+模型 tag+维度，失败记录 `embeddingError` 并退化关键词，绝不抛错阻塞演出；阈值过滤；④ 融合权重 hybrid=`0.55*semantic + 0.30*keyword + 0.10*importance + 0.05*recency`，keyword-only=`0.72*keyword +0.18*importance+0.10*recency`，未确认推测/传闻按 `(0.55+0.45*confidence)` 折减；⑤ 可选 rerank 配置对融合 top 候选重排，`0.7*rerank+0.3*fused`，失败保留融合顺序；⑥ topK 输出含 memoryId/type/content/score 各分量/visibility/owner/knownBy/sourceEventStart/End/sourceTick；写入 `stage_rag_traces`（session/actor/query/mode/trace_json 含候选数、退化原因、权重、排序评分、embedding/rerank 状态、命中）并递增 recall_count/last_recalled_tick。返回 `{hits, mode:"hybrid"|"keyword", trace}`。
- **上下文注入**：`ShowActor._character_messages` 在角色提议前调用 `retrieve`（查询由角色名/目标/场景标题描述/最近正典组成，topK/threshold 来自 session config.memory），注入“长期记忆（只检索你可见的…传闻/推测未确认时谨慎对待）”段落；每条带【事实/角色认知/推测/传闻 · 已确认/未确认 · 置信 · 相关度】。角色构造已移到 `asyncio.to_thread`，检索/嵌入失败时提示长期记忆暂不可用并继续。测试通过真实 ShowActor + chat mock 捕获提示词：A 看到自己的 private 机密，B 看不到；B 看到自己的传闻（标注“传闻 · 未确认 · 置信 0.40”）与推测（置信 0.25 折减），A 看不到；乙私有记忆不出现在甲提示；叙述草稿文本不作为自动记忆来源。
- **会话零串扰与分支素材**：所有归档/检索/统计/任务/轨迹按 session_id；`fork_memories(source_sid,target_sid,at_seq?)` 仅复制截至事件 seq（snapshot tick 辅助）的 active/superseded 记忆到目标新会话，生成新 memoryId、保留 originMemoryId 供溯源；已完成嵌入且 content_hash 对应者直接复用同一 float32 向量与模型标记，不新建任务，未完成者目标独立入队 pending；supersededBy 映射到目标新 ID。源会话内容/向量/状态不被目标后续 supersede/retract/新增影响；不同源会话互不可见。测试验证 env 两场隔离、fork 复制 1、向量复用无新 job、目标撤回源仍 active、目标新增不回源、cutoff 排除后续事件记忆。
- **HTTP 调试端点**（认证沿用）：GET `/api/stage/sessions/{id}/memories?type=&status=&owner=&limit=`；POST `/memories`（add，可 supersedes）；POST `/memories/retrieve`（actorId/query/topK/threshold，返回 hits/mode/trace）；POST `/memories/reindex`、`/memories/process`、`/memories/retry`。前端记忆面板/召回调试界面尚未实现（与 StageView 世界接管一起做）。
- **当前边界**：自动记忆只从确定性领域事件提取；`speculation/rumor/character_belief` 的 LLM 自动抽取（记忆整理角色）尚未接入，目前由 API/手工/后续汇总任务写入，类型/置信/生命周期/检索已就绪。向量为本地纯 Python 余弦（无 numpy 依赖），未引入 sqlite-vec/外部向量库；后台嵌入任务只在进程内 asyncio 循环调度（重启后 pending/retry 任务在下次 kick/手动 process 时继续，未做定时重试）；RAG trace 仅保留最近查询列表；记忆调试 UI、阶段4 万级回放/分支/媒体/成本/归档/故障注入与公网部署仍未做。

## 12. v0.9.0 · 阶段 4 后端基础：事件边界 Fork、无密钥归档、成本看板 API（本轮完成；前端/媒体/压力验收待续）

- **Fork API**：`POST /api/stage/sessions/{id}/fork` `{atSeq?, title?}` → `stage.archive.fork_world_session`。`atSeq` 会四舍五入到 ≤ 它的最近已提交快照边界（保证世界状态/版本一致），默认最新。新会话新 `stage` ID、`status waiting_player`、`headSeq=boundary`、`stateVersion=world.version`、预算/usage 重置、保留 `show.rotation` 与世界观；`config.forkedFrom` 记录源会话/边界/版本/时间。复制前缀正典事件到新会话独立日志（新 eventId，`origin_event_id=源 eventId`、`origin_session_id` 溯源，seq/stateVersion/causation 保持），复制前缀所有 `stage_world_snapshots` 以支持分支内历史投影；`_project_world` 重建关系投影；`memory.fork_memories(source,new,boundary)` 复制截至边界记忆（新 ID/origin/向量复用/归属独立）。源会话完全只读；分叉后的新拍只追加到分支，源头/世界摘要不变。测试覆盖早边界/最新边界、事件来源、历史投影 replay 与分支模型调用分叉。
- **归档导出**：`GET /api/stage/sessions/{id}/archive` → `schema=itavern.stage.archive.v1` bundle（exportedAt, source/title, config, world, events[含 stateVersion/origin], memories[含 hasEmbedding/embeddingBase64], calls, ticks 已提交摘要, state wrapper, checksum）。递归 `_sanitize` 移除 `apiKey/api_key/Authorization/Cookie` 等键，并对 `extraHeaders` 去掉名称含 auth/key/token/secret/cookie/signature 的请求头（如 `X-Custom-Token` 被去除，普通 `X-Trace` 保留），导出前 `_contains_secret` 再检查；`checksum=sha256(canonical payload)` 用于完整性校验。
- **归档导入**：`POST /api/stage/archive/import`（body 为 bundle 或 `{archive:bundle,title?}`）。校验 schema、checksum、world.v1、events seq 连续/负载上限/stateVersion 不超过 world.version、配置不得含凭据键；创建全新 stage 会话（绝不覆盖源），分配新 eventId/memoryId，保留/记录 origin 来源、ticks、calls 历史；记忆向量 Base64 校验维度后直接 done 复用，否则入新 pending job，重建 FTS；世界/关系投影/隔离均与原会话一致；源运行中状态导入为 paused，其他合法状态保留。测试：篡改标题 checksum 拒绝、注入 apiKey 拒绝、seq 断裂拒绝、无密钥泄漏、导入后 FTS/ACL 可用、`advance` 从导入版本继续追加事件且源会话不变。
- **成本/调用看板 API**：`GET /api/stage/sessions/{id}/costs` 与 `GET /api/stage/costs?sessionId=` → `StageStore.cost_summary`：totals（calls/ok/error/cancelled、prompt/completion/total/cached tokens、latencyMs），按 role/model/actor/status/configId@configVersion/session 分桶；`pricing.included=false` 明示只提供用量计价基础、不内置会过时的供应商单价。已有 `stage_model_calls` 调用账本与版本溯源继续作为唯一数据源。
- **测试**：`backend/test_stage_archive.py` 4 例（真实 world-show+mock 上游）：① 前缀 Fork/最新 Fork、独立日志/事件来源/记忆复制/向量复用/历史投影一致/分支继续与源不变；② 归档脱敏/tamper/密钥注入/seq 校验/导入隔离/FTS/继续执行；③ 成本聚合 tokens/角色/模型/actor/版本/状态/全局；④ 归档向量 Base64 复用不重入队。全套后端 93 例 OK（24经典+7模型+19旧演出+22世界+10世界演出+7记忆+4归档）；`npm run test:archive`。**仍未做**：前端世界演出/记忆面板/分支 UI/成本看板 UI；媒体异步图像/TTS/STT 资产与 SSE；万级事件前端虚拟化回放压测；独立定时 embedding worker；公网部署。

## 13–16. v0.9.0 · 阶段 4 已完成本地验收（第 4–8 轮汇总）

| 能力 | 实现/入口 | 验收 |
| --- | --- | --- |
| 世界演出工作台 | 设置→演出引擎选「世界模拟（新）」；`src/stores/worldStage.ts` + `WorldStageView.vue`：SSE草稿/正典、领域行、世界状态、控制、只读回放、Fork、归档导入导出、记忆/RAG调试、成本账本、响应式 | `npm run test:world-e2e` 真实 Edge **10/10** |
| Fork 与归档 | `backend/stage/archive.py`；`POST /api/stage/sessions/{id}/fork`、`GET .../archive`、`POST /api/stage/archive/import`；正典边界前缀复制新事件ID+origin、前缀快照、记忆/向量复制、源只读；归档脱敏（去 apiKey/Authorization/Cookie/敏感自定义头）、SHA-256 跨 JSON roundtrip 稳定、导入校验/独立新ID/向量与媒体复用 | backend archive 4 例 + world E2E 分支/导入 |
| 成本/调用看板 | `GET .../costs`、`/api/stage/costs`、账本版本溯源；媒体调用也入账 | backend archive/media + world E2E |
| 媒体异步 | `backend/stage/media.py`、`stage_media_assets`；`POST .../media`(202) image/tts/stt、`GET .../media`、`GET .../media/{id}/content`(CSP sandbox)、retry/cancel/process；BLOB本地缓存、cacheKey去重、voiceMap、TTS→STT或直接audioBase64、autoIllustrate/autoNarrate 仅在 narrative.committed 后排队不阻塞正文；每次调用入账；归档携带 BLOB | `npm run test:media` backend **5 例**（含失败重试/坏Base64/隔离/自动非阻塞/归档/周期worker）+ world E2E 媒体步骤（真实PNG解码/缓存不重复调用/WAV音频元数据/转写/503失败重试恢复） |
| 周期后台维护 | `WorldShowRuntime.start_maintenance` 由 backend.main 默认启动（15s，环境变量可配），`GET /api/stage/maintenance`；扫描 world 会话 pending/retry embedding jobs、pending/陈旧(>10min) generating media，逐一 kick 原执行器并发布 SSE；shutdown 可取消 | `test_stage_media.test_05` + create_server 启动路径 |
| 万级事件虚拟化 | `WorldStageView` 用 `@tanstack/vue-virtual` 动态测高窗口渲染；Overscan6，回放 seek 定位；`tools/bench_world_seed.py` 生成真实 10,000 正典事件；`tools/vue-world-perf-test.mjs`（`npm run test:world-perf`） | **4/4**：首次加载约1.2s，9500行仅挂载13–18行、DOM≤376、JS堆≤33.1MB；seek5000→world v250正确，seek10000→v500，回放只读；重载约1.1s；报告 `world-perf-report.json` |
| 故障/加固覆盖 | 模型超时/错误/无效JSON/重试与旁白确定性回退（show）、embed失败/重排失败降级（memory）、媒体503两次失败后手动重试/坏Base64不卡死/pending取消（media）、归档篡改/密钥注入/seq断裂拒绝（archive）、陈旧generating/重启中断恢复、恢复/幂等/并发/冲突结算/预算硬上限（world/show） | 后端 98 例 + 浏览器故障重试真实步骤 |
| 回归 | 经典5万消息 perf13/13、经典工作区 E2E19/19、旧演出 E2E14/14、新世界 E2E10/10、后端98、类型检查/构建 | `npm run test:all` 一次跑全，退出码0（本地/临时数据） |

**已知边界**：自动猜测/传闻的 LLM 记忆整理角色未接入（手工/API 写入、类型/置信/生命周期/检索完整）；成本面板只列真实 tokens/调用/延迟用量，不含供应商价格估算；上游图像仅返回 URL 时保留 remoteUrl 不代下载；跨环境归档导入后需本地重建 Provider/重绑配置；周期 worker 面向单进程部署；新世界引擎需在设置中选择（默认 `legacy` 以保留旧兼容）。**公网仍 v0.8.0 未部署、未改线上数据；发布评审须另行确认。**


## 剧情自定义背景（v2.5.0）

- 剧情顶部「背景」可上传本地 PNG/JPEG/WebP/GIF（单张≤8MB），仅作用于当前剧情；自动叠加暗色可读性遮罩，全屏保持。
- 背景独立保存在 `stage_backgrounds` BLOB，不写入角色卡或全局主题；支持更换、恢复默认、删除级联清理。归档导出/导入与事件边界 Fork 会保留背景。
- 服务端校验图片魔数与声明 MIME，拒绝 SVG/伪装格式/超过8MB；图片接口需要登录并使用私有不可变版本 URL，避免跨剧情串图。
- 真实 Edge 验收：`npm run test:card-e2e` 12/12（包含上传、字节校验、遮罩、全屏、刷新持久化与清除）。


### 背景覆盖修正（v2.6.0）

- 自定义背景改由整个剧情工作区统一承载：顶部信息栏、阅读区、底部输入与推进栏上下连续全覆盖，不再只铺中间阅读区。
- 顶栏与底栏使用半透明渐变加 `backdrop-filter` 模糊，按钮与正文仍清晰；侧边栏与正文故事卡保持独立深色以保证可读性。
- 全屏与普通模式共用同一张连续背景；`npm run test:card-e2e` 扩展为12/12，校验根节点覆盖顶栏到底栏、顶底栏透明渐变/实际模糊、全屏保持及刷新持久化。


## 对话工作台 3.0 · A 期（v2.7.0）

- 经典聊天默认进入沉浸满屏：宿主顶栏隐藏，聊天占满 `100vw × 100dvh`，会话/上下文收为抽屉；桌面顶栏仅保留角色与就绪状态、模型切换、后台、退出全屏。退出后恢复原侧栏与上下文检查器。
- 「后台」只读抽屉：概览显示当前真实配置/模型/供应商/预设、实际消息数、上下文预算占用、上下文块与记忆命中数量；模型调用页显示每次真实上游请求的模式、配置、模型、预设、首 token、延迟、输入/输出/总 tokens、缓存命中、取消或脱敏错误。
- 核心新增 `chat_model_calls` 账本与 `GET /api/chat/backstage?sessionId=`。流式成功、上游连接失败、生成中客户端取消均写状态；SDK/兼容请求只有经过配置解析且有效的调用才记录，不记录提示词正文或密钥。读取后台/历史/回放不产生新调用。
- 媒体任务与自动化页当前为诚实占位，分别在 B、D 期接入。真实 Edge 回归：`npm run test:chat-workspace`（Phase A 5/5）；原经典综合 E2E 20/20 保持通过。


## 对话工作台 3.0 · B 期（v2.8.0）

- 输入栏上方新增手动「生图」「语音输入」「音频转文字」「媒体模型」入口；仅在对话后台分别绑定有效的图像/TTS/STT 配置，不自动借用对话模型。
- 显式生图生成真实图片附件并异步展示；助手消息新增「朗读」，TTS 音频与来源消息关联；录音或上传音频由 STT 异步转写并自动进入可编辑输入框，不自动发送。
- 核心新增 `chat_media_jobs` 持久任务：pending/generating/ready/failed/cancelled、重试/取消、错误脱敏、租约 token/attempt/expiry fencing、重启回收、会话级联删除。原始附件只通过登录保护的 `/api/chat/media/:id/content` 读取，不写入文本消息/上下文。
- 对话后台「媒体任务」显示真实任务模型、配置、来源消息、尝试次数与结果；仅任务支持重试/取消。真实 Edge `npm run test:chat-workspace` 现为10/10；经典 E2E 20/20。


## 对话工作台 3.0 · C 期（v2.9.0）

- 「媒体模型」面板新增可选辅助生图规划开关与规划文本模型绑定，默认关闭。开启后每轮用户发送最多一次非流式结构化规划；模型只可提出 `image.generate`，URL/凭据样式文本、未知工具、非法参数、超预算动作都被宿主拒绝。
- 合法动作由宿主创建真实异步生图任务，回填给主模型的是仅含任务 ID/类型/状态的最小系统结果；规划调用记入聊天账本 `mode=planner`，有独立首 token/延迟/tokens。规划器失败、输出被拒或生图模型未绑定均降级为纯文本，不阻断主回复。
- 当前支持的是受控结构化规划器调用，不是把任意供应商原生 `tools/tool_calls` 自动透传；原生函数调用兼容仍属后续增强。D 期自动朗读/自动发送尚未开启。
- 真实 Edge `npm run test:chat-workspace` 为11/11：同轮恰好1次规划+1次主流式，真实任务生成并展示后台，提示词不泄漏给主模型。工具/编排后端11项相关测试通过。


## 对话工作台 3.0 · D 期与正式版（v3.0.0）

- 新增 `settings.chatAutomation` 默认全关：autoIllustrate、autoNarrate、voiceAutoSend 分别显式开启且需绑定对应模型；自动配图冷却默认30秒/每会话6张，自动朗读每会话20次，后端按会话+来源消息去重并强制预算，前端无法绕过。
- 新助手回复成功落库后，可按策略自动提交真实异步配图与TTS；自动任务只读来源已保存正文，不修改回复、不增加对话模型调用。重新生成同一消息不会重复创建自动任务。自动音频生成附件但不自动播放。
- 语音自动发送独立开关：转写后3秒倒计时，可点击取消，编辑输入也会取消；只有倒计时结束且文本未被修改才发送一次。未开启时只填输入框绝不自动发送。
- 后台「自动化」显示各开关、预算与规划状态；媒体任务标记「自动」。真实 Edge `npm run test:chat-workspace` 升级为13/13（A+B+C+D）；后端策略/编排/媒体12项通过；经典综合E2E保持20/20。
- 边界：C 期为宿主校验的结构化规划器而非原生供应商 tool_calls；真实麦克风 MediaRecorder 采集路径未在无声卡自动化中模拟，自动语音发送通过真实文件转写完成后续链路验收。


## 对话工作台 3.1 · 消息内嵌媒体（v3.1.0）

- 移除输入框上方的 `ChatMediaDock` 常驻生图/上传/附件托盘；模型设置、绑定、规划与自动化全部迁入「对话后台 → 媒体与自动化」。
- 输入框内嵌麦克风与回形针：上传录音/录制转写直接插入当前 textarea 光标处，编辑后发送；默认不自动发送；保留显式开启后的 3 秒可取消倒计时。
- TTS 是每条助手消息的功能按钮：生成中占位与最终 `<audio>` 播放器都嵌入该消息末尾，不修改正文、不占输入框。
- 生图：输入框 `/画 描述` 作为正常回合发送（可见用户文本不含命令），异步占位及图片嵌入目标回复；普通文本与图片分存。
- 后端 `chat_media_blocks` 可加性表与触发器：任务二进制仍只存一份；块支持 inline（start/end/paragraph:N）、character_card、gallery。上一版本已完成的图片/TTS 任务自动幂等迁移为消息末尾内嵌块，无目标图片归关联画廊，STT 保留为输入任务不创建消息块。
- 放置由模型在受限 schema 中提议，仅枚举/现有会话参与者可接受；非法落点回退当前回合文末，不能裸写 DOM、跨会话或把旁白生成图挂到错误角色。角色归属与画廊无目标块在消息流末尾展示。
- 规划器当前回合使用未保存的临时 assistant turnId 创建 pending 块，回复 POST/PATCH 后自动绑定真实 message ID；删除消息时块转会话画廊，不丢媒体；删除会话/任务由外键级联清理。
- 自动配图/朗读任务按来源消息去重并在持久化后直接生成对应内嵌块；自动化默认仍全部关闭。
- 验收：完整后端 156/156；真实 Edge `npm run test:chat-workspace` 13/13（A–D+v3.1）；经典综合 E2E 20/20。


## v3.1.1 — 登录门防缓存绕过

- 匿名访问 `/`、`/index.html`、任意深层路径均由服务端 302 到 `/login?next=...`；重定向、登录成功、已登录跳转、退出响应均 `Cache-Control: no-store`。
- 修复已加载/已缓存经典工作台在会话失效后展示离线只读 UI 的问题：API 统一在 HTTP 401 时 `location.replace('/login?next=...')`，原始 fetch 的导入/试聊/模型调用同样处理；bfcache `pageshow.persisted` 重新校验 `/api/bootstrap`。
- 真正网络离线仍保留只读缓存模式；只有服务端明确 401 才判定登录失效。
- `npm run test:auth-redirect`：真实 Edge 6/6，包括匿名根路径/index/伪造 Cookie/退出/运行中清除 Cookie/历史返回。


## v3.1.2 — 会话命名、界面细节与修改密码

- 经典会话默认标题取角色卡名称；旧版可证明由占位符或首条用户消息截取生成的标题在启动时一次性迁移。新增 `sessions.title_locked` 区分手动命名，后续消息不覆盖标题，最新消息仍作为预览。
- 左上角品牌改用 CSS `IT` 字母标识，不再加载角色图片；对话后台刷新/关闭按钮统一 31px 圆形 flex 居中。
- 设置新增「账号安全」：`POST /api/auth/change-password` 要求已登录并验证当前密码，新密码 8–128 字符且不可相同，失败限次，成功使用随机盐与至少 600,000 次 PBKDF2-SHA256 原子写入认证文件，保留其他字段与用户名；清除所有服务端会话并让当前 Cookie 失效，需用新密码重新登录。
- 回归：后端认证/标题单测 7/7、完整相关回归与真实 Edge `npm run test:ui-polish` 6/6（错误密码不变更、双会话全部失效、旧密码失败新密码成功）。


## v3.2.0 — 载入进度、插件底部抽屉与视图分离

- 应用启动显示真实阶段驱动的进度条（连接/读取 bootstrap → 解析设置 → 恢复会话 → 完成），`aria-valuenow` 同步；网络失败显示缓存回退阶段。
- 插件中心改为贴底限宽圆角抽屉 + 可关闭遮罩，支持关闭按钮、遮罩、Esc；打开时同步显示加载条。
- 「已安装」只管理原生插件与已安装 ST 兼容扩展；「安装插件」只展示 ST GitHub 链接安装、官方可选包下载/安装、本地 ZIP 导入。首次无已安装项默认打开安装页，已有安装默认已安装；成功安装自动切到已安装。
- 回归：`npm run test:plugin-drawer` 真实 Edge 5/5；更新后的 ST 夹具 E2E 9/9。
