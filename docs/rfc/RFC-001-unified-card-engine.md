# RFC-001：ITavern 统一角色卡引擎与服务器收敛

- 状态：**Proposed / 阶段二设计交付**
- 日期：2026-12-29
- 适用基线：阶段一审计 [v1.16.0 README](../audits/v1.16.0/README.md)，已跟踪基线 `7cc8453`，生产冻结标签 `v1.16.0`
- 决策范围：服务器共享核心；阶段四离线/Android/Windows 不启动，但接口不为 Web DOM 绑定
- 相关材料：[生产主机姿态](../audits/v1.16.0/host-posture.md)、[后端依赖](../audits/v1.16.0/backend-architecture.md)、[安全审计](../audits/v1.16.0/security.md)、[测试基线](../audits/v1.16.0/test-baseline.md)、[SillyTavern 语义快照](../card-compat/SILLYTAVERN-SEMANTICS.md)

## 1. 摘要与决定

ITavern 保留现有 SQLite、加密仓库、模型运行时、聊天/媒体账本与签名插件基础；不推倒重写。新增一个**纯领域规则核心**，把目前分散在导入器、`repo.py`、`chat_tools.py`、`card_regex_engine/worker`、`safeCardHtml`、`card_widget_runtime` 与前端 facade 的规则收拢到可单独测试的合同。

**本 RFC 的关键决定：**

1. **原始卡是唯一不可变正典**。解析、正则、HTML 渲染、变量、世界书与生成结果都是带版本的派生视图；不能覆盖原始卡或原助手消息来伪装兼容。
2. **共享核心只执行数据和声明式命令**。受信正则、宏、世界书选择、安全渲染与 `data-itavern-*` 动作进入核心；任意第三方 JavaScript 不属于服务器共享核心。
3. **Script Runtime 冻结为未批准实验接口**。不接生产 RPC、不提供生产 UI 开关到执行器、不再为单张卡逐项补宿主 API。已有高权限原型不进入发布构建；若未来重新立项，须作为独立隔离服务重新过威胁模型和安全门槛，不是本阶段后续默认任务。
4. **信任以“产物内容指纹 + 能力”授权**：来源可信、正则可信、页面可渲染、状态可写、允许模型生成是不同能力，不因打开一个总开关全部获得。
5. **写操作统一走命令与事务**：脚本、声明式控件、宏和工具都不能直接写 SQLite。回合提交、变量/世界书状态、派生渲染与撤销记录有一致性边界。
6. **平台策略由宿主决定**：服务器默认最严格；不信任卡里自报权限，不把密钥或宿主内部对象交给卡代码；浏览器/未来的原生客户端只是适配器。
7. **发布可复现**：版本、Git 标签、生产部署清单、数据库迁移账本与前端产物哈希必须对应。阶段三不得继续让未发布原型与生产同版本号混在一起。

## 2. 目标与非目标

### 目标

- 明确 Card Document、Renderer、Macro Engine、World Info Engine、State Manager、Script Runtime、ST/TavernHelper API、Generation Gateway、Platform Trust Policy 的职责与不变量。
- 为 Web 服务器提供唯一权威执行路径；前端显示规则和原生客户端以后使用同一测试合同，禁止各写一套正则语义。
- 保留现有业务数据与可用功能，迁移可演练、可回滚、可观测。
- 关闭阶段一确认的服务器安全边界风险，建立跨平台可复用测试基线。

### 非目标

- 不承诺运行任意 SillyTavern 扩展或第三方卡内 JS。
- 不扩建新的游戏脚本运行时、不继续模仿整套 ST DOM/jQuery/事件系统。
- 不在本 RFC 实施 Android APK、Windows EXE 或离线包；只保证领域接口不依赖浏览器对象。
- 不重写所有大文件，不把“文件小于 300 行”当质量目标。

## 3. 真实依赖问题与目标依赖方向

阶段一实测：后端 52 模块、128 静态边 + 2 动态边，一个非平凡强连通分量；`StageHost` 仍透出共享连接，Stage 有 17 条核心导入、72 处直接 SQLite 连接。高权限前端原型 5,200 行且未进生产构建。

目标依赖必须单向：

```mermaid
flowchart TD
  UI["Web / 原生前端适配器"] --> APP["应用服务：聊天回合、设置、媒体、导入"]
  APP --> CORE["共享 Card Engine：纯规则与命令"]
  APP --> GW["Generation Gateway"]
  APP --> STORE["Repository / SQLite 事务适配器"]
  CORE --> CONTRACT["Domain Contracts / Value Objects"]
  GW --> MODEL["Model Runtime"]
  STORE --> DB[(SQLite)]
  COMPAT["ST 兼容扩展适配器（实验）"] --> STBRIDGE["受控宿主桥"]
  STBRIDGE --> APP
  SCRIPT["Script Runtime（冻结，未批准）"] -. "不得进入默认构建/权限路径" .-> STBRIDGE
  STAGE["官方舞台插件（可选、已签名）"] --> PUBLIC["公开 Host Port"]
  PUBLIC --> APP
```

规则：

- `CORE` 不导入 `backend.main`、SQLite 连接、HTTP 请求对象、Pinia、Vue 或 DOM；只接收不可变输入、返回计划/结果与显式领域错误。
- `Generation Gateway` 不依赖 Renderer；它只接收已由应用层验证、预算化的模型请求并记账。
- 替代导入/上下文里的“工具函数互相调用”前，先用端口接口隔离；第一阶段允许 Adapter 包裹现有模块，不强迫大搬迁。
- 可选 Stage 只能依赖显式 `StageHostServices`，禁止直接拿 `Repo` 或任意 `sqlite3.Connection`。数据库 schema 归核心所有；有界查询经宿主端口，事务所有权归宿主。
- ST 兼容沙箱是独立实验模块，不属于 Card Engine，也不因本 RFC 获得任意写权限。

## 4. 核心数据模型：Card Document

### 4.1 身份与版本

```text
CardArtifact
  artifact_id: UUID
  source_kind: PNG_V2 | PNG_V3 | JSON | CHARX | MANUAL
  original_sha256: hex[64]
  original_bytes_ref: archive blob ref        # 永不改写
  imported_at, importer_version

CardDocumentV1
  document_id: UUID
  artifact_id: UUID
  schema_version: 1
  display_name: string
  spec: ST_CARD_V2 | ST_CARD_V3 | ITAVERN_NATIVE
  normalized_fields: CharacterFieldSet       # 定义/人设/场景/首句/示例/提示词/depth_prompt等
  alternate_greetings: string[]
  lorebooks: EmbeddedLorebook[]               # 原始条目 + 解析后的规则；保留未知字段
  extensions: OpaqueEnvelope                  # 不执行；大脚本存 blob 引用，列表视图不加载
  compatibility: CompatibilityReport           # 已知、已支持、受限、未支持、去重计数
  document_fingerprint: sha256(canonical_json(spec + normalized_fields + rules + lore metadata))
```

不变量：

- `original_sha256` 只验证原件，不因用户信任选择、编辑角色资料、启用规则或策略升级改变。
- `document_fingerprint` 只覆盖**会影响行为的数据**；不因安装时间、缓存、界面文案、临时统计改变。格式必须确定性序列化（键排序、明确数值规范化、不包含原始二进制）。
- 输出改写不改 `CardDocument`；回合状态记录 `applied_rule_fingerprint`。
- 大脚本、未知扩展、UI 附件只存元数据/引用；列表和首屏不反序列化。隐私内容不写日志、不进审计报告或遥测。

### 4.2 规则与信任对象

统一 Rule 模型：

```text
RuleEnvelope
  rule_id: stable UUID / scoped index
  owner: card document | character persona | worldbook
  kind: display_regex | prompt_regex | rich_html | declarative_action | macro_template
  source_fingerprint: sha256(canonical(rule fields))
  capability_class: C0_INERT | C1_TRANSFORM | C2_STATE_COMMAND | C3_DISABLED_SCRIPT
```

任意 `tavern_helper` / `js_extensions` / 内联 script 归 `C3_DISABLED_SCRIPT`，可以统计与展示，不进入执行分发器。正则替换字符串不是脚本；函数替换/未知 flags 不提升为 C3 执行，标记 unsupported。

### 4.3 兼容性报告

每个导入版本生成稳定结构，供 UI 与诊断使用：

```text
CompatibilityReport
  spec, detected_features[]
  counts: {regex_display, regex_prompt, lore_entries, rich_blocks, scripts_disabled}
  warnings[]: {code, scope, user_action?}   # 不含卡正文
  unsupported[]: {feature, count, consequence}
```

导入审阅与真实运行能力使用同一能力表，不分别维护“看起来支持”的文案。

## 5. 角色卡导入与编译管线

```text
artifact bytes
→ 格式/签名/MIME/解压总预算守卫（卡级）
→ spec 解析器（V2/V3/JSON/CharX）
→ 不可变原件存档
→ CardDocument / 规则 / 世界书规范化（不执行）
→ CompatibilityReport + fingerprints
→ 角色索引轻量投影（无脚本/大世界书/全开场）
→ 按需加载 Text / Worldbooks / Rules / Attachments
```

- 导入是单个可恢复事务或临时 staging + 提交；重复导入同一原件与归一化结果应幂等。
- 上传解压、PNG zlib、文本解码设总预算与比率限制；超限返回明确 `413/422`，不吞成空字段。
- 未知扩展原样保留供导出；已支持字段保留 provenance（来自哪个 spec 版本）。
- 原型中的脚本解析/执行逻辑不参与导入编译，仅可读取统计。

## 6. Platform Trust Policy

### 6.1 信任与能力

| 能力 | 默认 | 授予范围 | 撤销/失效 | 宿主控制 |
|---|---|---|---|---|
| 静态字段/世界书展示 | 允许 | 当前卡 | 删除卡 | 纯数据，不走脚本 |
| C1 显示正则/富 HTML/CSS | 按卡显式“兼容信任” | 全局总闸 + 单卡指纹 | 规则变化、重新导入、关闭总闸 | Worker/样式作用域，输出上限、净化，不改原文 |
| C1 提示词正则/宏副作用 | 默认关，需明确受信模式 | 逐卡指纹 + 请求方向 | 指纹/总闸/会话切换 | 后端权威执行，写操作转命令 |
| C2 声明式动作 | 仅受信卡页面中启用 | 动作白名单/会话/角色绑定 | revision 冲突、结束会话 | 宿主校验参数、配额、事务与幂等 |
| 模型生成 | 默认禁止 | 全局明确授权 + 逐卡授权 + 显式保存的模型绑定 | 任一撤销、删除配置、预算耗尽 | Gateway 调模型与记账，帧永不拿密钥 |
| C3 任意 JS/TavernHelper | **平台禁用/冻结** | 无生产授权路径 | 不适用 | 不进入默认构建、不接线、不再扩张 API |

### 6.2 授权表示

```text
TrustGrant
  subject_fingerprint
  capabilities: bitmask subset {C1_DISPLAY, C1_PROMPT, C2_ACTIONS, GENERATION}
  granted_at, granted_by=local_admin
  policy_version
```

- 授权是用户决定，不是卡声明的 `trusted` 字段。
- 权限提升需二次明确动作；单次导入勾选不能自动授予生成费用权限。
- 后端为最终权威；前端隐藏按钮不是安全边界。
- 审计记录只记 subject hash、capability、时间、结果，不记秘密或卡正文。

### 6.3 服务器默认（Platform Trust Policy S1）

- 认证必须开启；除显式隔离的开发/测试配置外拒绝 no-auth 启动公网监听。
- 只可通过可达 TLS 或受信管理网络提供登录；明文 HTTP 不视为安全生产，阶段三优先收口。
- 进程最低权限、代码只读、数据与密钥仅服务账号；C3 不加载；模型 gate 默认关。
- Card Engine 的输出均为不可信内容，任何宿主操作必须 typecode 显式转换，不能把字符串拼进 SQL/命令/HTML。

## 7. Card Renderer

### 7.1 管线

```text
raw message + applied rules metadata + render options
→ 选择最终/流式路径
→ bounded display regex（仅最终完成文本）
→ bounded macro expansion（只读展示上下文）
→ Markdown / rich-safe HTML parse
→ output policy (plain / json / safe HTML / rich closed-scope)
→ RenderedBlock[] + warnings (无副作用)
```

- 流式期间绝不对半截字符串重跑非幂等正则；先显示转义纯文本/加载占位，完成后一次定型。
- 最终正文以服务端规范化结果为准；前端不得另用一套正则重算。Web Worker 可作为受控执行适配，但语义和测试语料以共享合同为唯一来源。若服务端未来也需渲染，同一算法及确定性测试；不能悄悄用 Python 与 JS 两套正则导致行为漂移。
- 富 HTML/CSS 仅允许静态结构与有界 CSS；默认无脚本、事件属性、外联资源、表单提交。用明确 `RichDocument` AST/Sanitizer，输出不可直接拼进宿主 DOM。
- Renderer 不可修改消息、变量、待发提示词；它只返回视图与诊断。

### 7.2 渲染合同

```python
class RenderTarget(Enum):
    DISPLAY_FINAL = "display_final"
    DISPLAY_STREAM_PARTIAL = "display_stream_partial"
    EXPORT = "export"

@dataclass(frozen=True)
class RenderRequest:
    document_fingerprint: str
    raw_content: str
    target: RenderTarget
    policy: TrustSnapshot
    locale: str = "zh-CN"

@dataclass(frozen=True)
class RenderedMessage:
    blocks: tuple[RenderedBlock, ...]
    warnings: tuple[RenderWarning, ...]
    rules_applied: tuple[str, ...]

class CardRenderer(Protocol):
    def render(self, request: RenderRequest) -> RenderedMessage: ...
```

失败策略：单条规则超时/不支持时跳过该规则并返回 warning；解析危险内容按白名单移除；不能用宽泛异常吞掉整个消息或破坏原文显示。

## 8. Macro Engine

### 8.1 分层

- **纯求值**：`expand(template, context, limits) -> MacroResult`，无网络、无 DB、无时钟隐式读取；时间、随机种子、变量快照由调用者注入，测试可确定复现。
- **上下文**：StaticCardFields、Persona、ConversationView、Variables（session/global）、Clock/RandomSource、Capabilities。未知字段不默认化为危险值。
- **副作用**：set/get/add/inc/delete 等转成 `StateCommand` 列表；`expand` 自身不提交状态。同一回合读取视图固定，写入按顺序在回合提交阶段应用；失败回滚整组。
- **预算**：模板长度、展开次数、单值长度、总输出、变量数量/大小、随机调用次数上限；循环/递归深度上限；不存在 `eval`。
- **支持边界**：先固定 ST 常用确定性集合与随机/掷骰/时间；第三方 helper 宏不自动执行。`pick` 等若上游不是字节等价，应在兼容矩阵标“语义近似”，并与上游 golden 对齐后再升级等级。

### 8.2 展开顺序（ST-1 profile）

1. 角色静态投影（字段、昵称、persona）在副本上展开。
2. 最终显示路径与出站提示词路径分别标记，不能重复应用同一规则。
3. Regex pattern/replacement 的二次宏仅允许注入的静态值；变量/时间/随机等动态宏若尚未定义顺序，保持字面量并警告，不隐式多轮重扫。
4. 输出进入 World Info 激活或 Prompt Plan；之后不再重复宏，除非协议有明确 phase 和轮次上限。
5. 同回合捕获的变量写命令和消息写命令一起通过 State Manager 提交。

顺序变化视为兼容 profile 版本变化，需要 golden diff 和迁移说明，不能靠零散测试意外决定。

## 9. World Info Engine

### 9.1 纯计划器

```python
@dataclass(frozen=True)
class WorldInfoRequest:
    document_fingerprint: str
    entries: tuple[WorldEntry, ...]        # 已解析、只含数据
    history_view: ConversationView
    scan_text: ScanSnapshot                # 由应用层决定扫描哪些消息、宏已如何展开
    timed_state: TimedEffectSnapshot
    budget: TokenBudget
    profile: str = "ST-1"

@dataclass(frozen=True)
class WorldInfoPlan:
    selected: tuple[ActivatedEntry, ...]  # 稳定排序
    injections: tuple[InjectionOp, ...]   # before/after/depth/role，可合并且受总预算
    next_timed_state: TimedEffectState     # 不直接写库
    diagnostics: tuple[ActivationReason, ...]

class WorldInfoEngine(Protocol):
    def plan(self, request: WorldInfoRequest) -> WorldInfoPlan: ...
```

- 纯 planner 只根据快照计算；sticky/cooldown/delay 等时间推进由应用层在正式回合提交时写回，取消/失败不消耗或推进。
- 分支是独立状态域：Fork 时在提交事务内复制必要 timed state，避免 A 分支冷却影响 B；删除分支只清其状态。
- 关键词/次关键词、正则键、概率、递归、分组、深度与预算都有硬上限；超时/失败一条只影响该条并出诊断。
- 世界书条目是设定数据，不拥有宿主工具权限；其中的指令只进入文本上下文，不触发模型/系统操作。
- 尚不支持的 generation triggers、角色/tag 过滤、`@@activate` 不假装启用；在 CompatibilityReport 与测试矩阵显式列出。阶段三若优先级高再按 profile 增加，不能混入“已完成”。

## 10. State Manager 与回合事务

### 10.1 唯一权威

SQLite 是服务器权威状态；Vue Pinia、iframe、原生 ViewModel 都是投影。服务端回合 revision 单调递增，客户端请求携带 `expected_revision` 或幂等键；冲突返回 `409 revision_conflict` 并刷新，不静默覆盖。

状态所有权：

| 状态 | Owner | 生命周期 | 写入路径 |
|---|---|---|---|
| CardDocument / raw artifact | Import Service | 卡生命周期，不因会话变 | 导入 staging + commit |
| messages / raw assistant output | Chat Service | 会话/消息 | 回合事务、编辑/分支命令 |
| message render cache | Renderer adapter | 可重建 | 不写原始消息，可删除缓存 |
| session/global variables | State Manager | session/global | typed StateCommand，事务批处理 |
| timed worldbook state | State Manager | session/branch | 正式提交时推进 |
| trust grants | Trust Service | subject fingerprint | 管理员明确操作，变化即撤销派生租约 |
| generation budget/reservation | Generation Gateway | 角色/UTC日或生命周期 | reserve/settle 原子事务 |
| script lease/capability | 冻结，不写入 | 不适用 | 无生产路径 |

### 10.2 回合提交协议

```text
begin_turn(session, request_id, expected_revision)
  → 构建只读视图 / Macro 展开 / WorldInfo.plan / PromptPlan
  → Generation Gateway 调用（预算预扣、可取消）
  → 得到候选助手文本（原样）
  → Renderer 生成显示派生（不改 raw）
  → 收集待提交：message、StateCommand[]、used world entries、timed delta、budget ledger refs
  → SQLite BEGIN IMMEDIATE：检查 revision+idempotency → 写入 → commit → revision+1
  → 发布域事件；更新前端投影/缓存可重建
```

不变量：

- 请求重复、SSE 断开、网络取消不能产生两条助手消息；同 `request_id` 返回同一结果或明确状态。
- 模型调用成功但客户端断开时，是否落库由回合状态机决定且唯一；不能把 EOF 半截当成完整成功。应区分 `complete / length / timeout / cancelled / transport_error`。
- 状态/媒体派生属于提交后异步工作，不能反向改变已提交原始助手文本；若失败可重试，有独立状态。
- 回合提交失败不能保留“已应用变量但没消息”的部分成功；预算预扣是外部计费事实，结算独立，不回滚已发生费用。
- 业务异常记录结构化 code、session hash、request id、阶段、耗时；不记录正文/密钥。清理任务失败有可查询状态，不空 `except: pass`。

### 10.3 并发与单飞

- 同一会话默认单个活动生成回合；发送、重新生成、自动媒体不得跨 await 抢占。
- 前端发送按钮与回车共享同一个 state machine guard；服务端同样以 `active_turn_id`/幂等键拒绝重复。
- 自动媒体捕获发起 `session_id + message_id`，不得读取全局“当前会话”；结果到达后只写发起会话并可被显式撤回。
- 麦克风等设备资源有 owner token 与卸载释放；所有 SSE 读取校验 generation/request id 丢弃旧帧。

## 11. ST / TavernHelper Compatibility API

### 11.1 仅公开已验证子集

兼容层是**宿主端口适配器**，不是核心。每个 API 条目有：版本、类型签名、读/写、权限、限额、测试证据、成熟度（Experimental/Verified/Unsupported）。

```text
readonly ContextPort
  getChatMessages(selector) -> ReadonlyMessageProjection[]
  getLastMessageId() -> int                         # 同步，已验证
  getLorebookEntries(lorebookId) -> Projection[]   # 仅授权卡绑定范围
  getVariables(option) -> DeepClone                # 不透露其他会话/全局敏感域
  getCharLorebooks() -> 名称/绑定投影

CommandPort（未批准脚本，仅内部服务适配）
  appendAssistantMessage(input) -> CommandReceipt
  applyVariables(ops, expectedRevision)
  updateWorldbook(scope, expectedRevision, patch)
```

- 所有值先从领域模型投影为普通不可变数据（深拷贝/冻结），脚本不能拿内部对象引用。
- 读操作有字段白名单；不返回脚本正文、其他会话、Provider 配置、Key、宿主路径。
- 写操作必须由核心 Command Service 验证 capability、session/card 归属、revision、幂等键、字段白名单、预算；返回 receipt，不返回任意 SQL 行。
- 只读即可支持真实卡的读取/展示原型；写入和生成属于尚未批准接线的提案，不在阶段三默认生产启用。
- ST 扩展兼容（EmojiPicker、TypingIndicator）是另一子系统，只保留已有隔离桥与测试，不扩成完整 DOM 模拟平台。

### 11.2 Compatibility Profile 与矩阵

| Profile / 能力 | ST-1 目标等级 | 当前证据 | 阶段三行动 |
|---|---|---|---|
| V2/V3 卡导入、头像、开场、设定字段 | Supported | 导入测试、原卡解析 | 收拢规范化/兼容报告 |
| 受信显示/提示词正则、分组、深度、substituteRegex 静态宏 | Verified（有界） | 引擎与真实卡部分 | 统一后端/前端算法与 golden，禁止两套漂移 |
| 动态宏在正则/变量持久化 | Partial | 静态宏、会话变量测试 | 合同测试与失败可观测；未支持明确标注 |
| depth_prompt、greeting、talkativeness 字段 | Supported/Partial | 阶段已实现与测试 | 群聊触发行为另列，不冒充完整 |
| 高级世界书关键词/递归/概率/定时 | Partial | 模块+运行时测试 | profile 对齐、分支继承与 generation triggers 明确分级 |
| 安全 HTML/CSS | Scoped supported | 净化测试、真实卡静态可渲染 | 统一 sanitizer；不再维护两套重复实现 |
| 声明式卡动作 | Experimental → Verified | 动作与真实点击挑战 | 核心 Command 合同迁移；脚本卡不自动转换 |
| ST 扩展 EmojiPicker/TypingIndicator | Experimental Verified | 真实官方 E2E | 保持窄能力，不扩张声明为 ST 全兼容 |
| TavernHelper/AutoCardUpdater/Mvu 任意 JS、交互游戏引擎 | **Frozen / Unsupported in server** | 隔离探针仅证明可加载/渲染部分；无完整主面板 | 原型归档/隔离；不接生产、不继续加 API |
| 第三方任意 JS、任意 DOM、slash commands/生成拦截 | Unsupported | 安全/依赖评估 | 明确拒绝，不伪造开关 |

## 12. Generation Gateway

### 12.1 职责边界

Gateway 是唯一可发起模型调用的宿主端口。输入只含已保存 `model_config_id`、应用层生成的规范化 prompt 或 messages、受限采样参数、预算/所有者/幂等键。**不接受调用方 URL、Key、任意 headers、base path、代理或原始 provider 参数。**

```python
@dataclass(frozen=True)
class GenerationRequest:
    owner: OwnerRef                 # session/card/feature, trusted host populated
    config_id: str                  # host-resolved saved chat config
    messages: tuple[ChatMessage, ...]
    max_output_tokens: int
    temperature: float | None
    request_id: str
    stream: bool = False

@dataclass(frozen=True)
class GenerationResult:
    call_id: str
    status: Literal["completed", "cancelled", "timeout", "error"]
    text: str | None
    finish_reason: str | None
    usage: TokenUsage
    error_code: str | None         # 脱敏

class GenerationGateway(Protocol):
    def generate(self, request: GenerationRequest, *, deadline_s: float, cancel: CancelToken) -> GenerationResult: ...
```

- 默认不支持任意脚本接入；即使未来批准，也只有宿主授予的 RPC 可调用配置，密钥只在服务端内存解析。
- 预算在调用前持久原子预扣；实际输出按返回结算，错误/超时/取消不自动退款，重启/新租约不重置。已实现在 `card_stage_budget.py` 的 reserve/settle 仅作为候选内部实现，正式迁移前要纳入统一迁移账本与网关合同。
- 一次取消只作用于本 call；父回合取消传播到媒体/生成任务但已提交副作用不假称回滚。流式必须带累积序号、最终 finish reason、重复幂等，不能把半截文本写成完成。
- 账本记录模式、配置/供应商/模型、tokens、耗时、状态、脱敏错误；不记 Key、原 prompt（除非独立的用户可见诊断同意项）。

## 13. Script Runtime（冻结，未批准）

它保留为未来选项，不是阶段三可交付。若未来独立立项，必须满足：

- 独立隔离执行域（不透明来源/独立进程/容器之一，具有可强制 CPU、内存、时间上限），绝不与宿主同源或持有宿主 Cookie/Key/DB 连接。
- 默认禁止网络出口；如 Connected 模式允许网络，必须显式逐卡权限并显示“会泄露被提供聊天内容给第三方/模型”的风险；CSP connect-src 不是唯一出网控制，还要覆盖导航、WebSocket、DNS、图片等，不将 opaque origin 当网络边界。
- 所有 DOM/jQuery/事件 façade 必须在沙箱侧；宿主只认版本化协议、nonce/source、限额与撤销；帧内自报 ACK/遥测不用于安全判定。
- 写入只发 Command，模型只发网关请求；不可直接连接核心数据库或读取其他会话。
- 现有 `cardStageExecutionDocument.ts/facade/popup` 约 5,200 行原型不得进生产默认构建。阶段三先将其移出可发布路径（归档/实验分支/独立 unsupported 目录明确排除），不继续补 API。
- 准入没有时间表；不以“真实卡可玩”为借口绕过安全评审。声明式动作与原生功能优先。

## 14. 持久化、迁移账本与数据所有权

### 14.1 迁移账本

阶段一发现 11 个运行期动态创建的表散落在模块中，静态 schema 无版本记录。RFC 要求：

```sql
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  app_version TEXT NOT NULL
);
```

- 每个迁移文件 SQL/代码有稳定编号与 SHA-256；启动时校验已应用 checksum，不一致立即拒绝升级而不是继续写半套结构。
- 每个迁移事务内执行并写入 ledger；SQLite 不支持事务的 `ALTER` 场景用明确重建/复制/验证步骤，备份先行；失败完整回滚，不把部分完成标成功。
- 所有动态建表改为注册迁移；新增表必须归属 Domain Owner 与清理/保留策略。数据导出/备份与恢复包含 ledger。

### 14.2 目标数据归属（增量，不一次搬空）

| 现有存储 | RFC 归属 | 策略 |
|---|---|---|
| `archive_items` 原始卡/扩展快照 | Import artifact store | 原件不重写；增加 sha/index 关联而非再复制整卡 |
| `characters`、`books/world_entries`、`character_books` | Card document / world projection | 读模型适配；逐步引用 `card_document_id`，保留旧列兼容窗口 |
| `character_regex_scripts/trust`、`message_text_versions` | Rule store + trust | 纳入迁移账本；显示派生可重建，不覆盖原文正典 |
| `session_variables/global_variables` | State Manager | typed commands、revision、事务；外部导入走校验 |
| `messages`、`sessions`、分支 | Chat read model | raw 不可变；回合/分支事务收敛；显示缓存不权威 |
| `chat_media_jobs/blocks`、`chat_reply_options`、`chat_model_calls` | Media/feature ledgers | 保留现有，纳入迁移；明确审计/清理与输出归属 |
| `card_stage_*` leases/grants/usage | Frozen experimental 或统一 Trust/Gateway | 不部署新生成面；若保留只读探针，租约清理与撤销；预算实现可纳入 Gateway 正式所有权 |
| 高权限原型 | 非生产实验代码 | 移出默认构建/包，保留设计记录与安全测试证据，不迁状态 |

### 14.3 Expand → Backfill → Shadow → Switch → Contract

1. **Expand**：备份 + 只增 schema/ledger/索引；旧代码可读；新表不做破坏性改名。
2. **Backfill**：幂等从现有原件/字段生成 CardDocument 投影与指纹；大批量分批、可暂停续跑、记录失败原因；无原始数据的旧记录标 `legacy_inferred` 不伪装完全保真。
3. **Shadow read**：新 Renderer/Macro/WorldInfo 在影子模式计算并与旧路径比较；只记计数/差异代码，不记录正文；不影响用户结果。原卡正典属性先行验证（原始校验、规则指纹、无写副作用）。
4. **Switch**：按功能 flag 小范围启用；每开关有回退到旧读路径；新写契约先 dual-write 只有可重建派生，权威状态只一个 owner，禁止长期双主写。
5. **Contract**：至少跨一个稳定发布/回滚窗口，备份+演练无回退需要后才删除废弃列/模块；阶段三不承诺删除历史卡原件。

回滚：停写→恢复上一发布备份或向后兼容代码+ledger 标记；不靠删除 ledger 行回滚。恢复后做 quick_check/foreign_key_check 与业务级 golden 校验，不仅比较表数量。

## 15. API 与错误合同

- 保持现有公开 Web API 路径兼容；内部先引入 typed service 接口，逐步替换 `main.py` 内的 God-router 逻辑。新接口用单一 JSON envelope/错误码，不以 HTTP 200 携带任意错误字符串。
- 认证：生产必须启用；Cookie HttpOnly + SameSite + 可达 TLS 的 Secure；CSRF 绑定 token 或更强方案，不依赖可伪造 Host 做唯一保护。原生本地客户端仅用短生命周期 loopback token；未来原生不属于本阶段实施。
- 错误类别：`validation`（400/422）、`unauthenticated`（401）、`forbidden/trust_required`（403）、`not_found`（404）、`conflict/revision`（409）、`budget_exceeded`（429）、`payload_too_large`（413）、`unavailable`（503）、`internal`（500）。错误含稳定 code、request_id、可重试布尔；不回显密钥、原始上游错误体、堆栈、卡正文。
- 媒体/导入/生成后台任务有明确状态机、取消与重试语义；重复请求幂等；服务器重启后恢复或失败可查询，不留下永久 pending 假活。
- SSE 包含单调事件 ID/revision；对 EOF、取消、完整 finish reason 分别处理；重连只补洞，不重复建回合或提交半条消息。

## 16. 跨平台测试基线

分层且无生产依赖：

1. **Domain golden/property**：卡片 fixtures（公开/自建，不存私卡正文）、正则/宏/世界书/渲染输入输出、预算/变量不变量；同一组 JSON golden 今后可被 JS/Python/Kotlin 适配器校验，避免语义分叉。
2. **Persistence/migration**：真实临时 SQLite、旧 schema 样本→迁移→ledger校验→约束/事务/重启；并发 reserve/settle、回合幂等与分支隔离；备份恢复演练。
3. **Integration API**：登录/CSRF/角色权限、导入、模型网关 mock、插件/预算/错误码、SSE 完成/断开/取消、大小和超时。
4. **Browser E2E**：真实 Edge 在临时后端，关键流程：普通聊天、受信正则/富渲染、空会话、媒体、插件安装、移动布局、原型非构建项。
5. **Fault/Recovery**：用本地 mock 模拟连接断开、DNS/TLS错误、超时、stdout慢流、磁盘满/只读、DB busy、迁移中断、重复请求、进程被杀；验证用户可见错误、无半提交、可重试幂等。不能用真实生产凭据或花钱模型作 CI 前提。

阶段三 canonical commands（设计目标，实施时改 package scripts）：`test:unit/domain`、`test:integration`、`test:backend` 使用 `discover -s backend -t .` 包限定、`test:e2e:web` 临时目录/端口、`test:recovery`。诊断“1/558 连接中止”：隔离端口、明确关闭顺序、重试仅限已知网络瞬态并记录原错误；不能把失败当通过。将 84 个 Stage 插件测试纳入或说明为可选签名包套件。

## 17. 阶段三建议执行包与验收

按小步、可回滚顺序；每包单独提交/测试/发布，不同时大改。

| 包 | 优先级 | 范围 | 验收 |
|---|---|---|---|
| P3-A 主机与传输 | P1 | TLS/受信网络入口；root-owned 只读代码；systemd sandbox/资源上限；SSH/防火墙/备份保留策略 | 公网无明文；本地非特权账户不能写代码；服务 active；插件安装/启停/升级仍过；SQLite quick_check/外键 |
| P3-B 版本与构建面 | P1 | 版本随发布递增；区分 deployed/HEAD；冻结原型移出默认构建；生产清单哈希 | release manifest 与生产一致；bundle 不含 facade；新克隆可建；不能靠文档宣称部署 |
| P3-C 聊天一致性 | P1 | 发送单飞/幂等、捕获会话、EOF 完整原因、麦克风释放、自动媒体隔离 | 并发双击只一轮；切会话自动媒体不串；EOF不落半条；生命周期释放真实浏览器/集成 |
| P3-D 会话与核心合同 | P2/P1 | State/CardDocument 接口、迁移 ledger、租约清理、SSE取消、误差结构；影子比较 Renderer | 每迁移中断可回滚；558+测试稳定两轮；无重复写入/孤儿；回归黄金数据 |
| P3-E 安全深度 | P2 | 导入解压/上传总预算、统一 CSP、认证默认/loopback 防误配、有界线程/socket timeout、备份策略 | 安全回归+资源上限故障；无认证公共配置拒绝启动；限速/配额验证 |
| P3-F 维护基线 | P2 | package canonical入口、跨平台 DOM-independent golden、文档当前状态、存档原型 | 全员测试在Windows及至少临时Linux流程通过；新特性不再绕过领域合同 |

**完成定义**：阶段三结束时，生产安全边界收紧且可核验；功能回归通过；共享核心合同有代码与测试边界；原型不再和正式能力混淆；迁移账本/回滚有证据。第三方任意 JS 完整可玩不是验收项，若有人要求，应另立安全项目。

## 18. 待产品负责人确认的决定记录

以下有推荐默认值，阶段三按推荐执行，若要更改需显式说明：

1. **任意第三方卡 JS 服务器版冻结**，不把当前原型投产；若需要卡交互，优先添加原生声明式控件能力。推荐：接受。
2. **明文 HTTP 不再视为可接受正式生产**。需要管理员提供可达 TLS 域名/端口/证书，或接受受信 VPN/隧道方案；在完成前不清称“公网安全”。推荐：优先解决传输。
3. **单管理员本地信任模型保留**；不扩展到多租户公开注册。若未来多人使用需重做租户与权限模型，不属于阶段三。
4. **阶段三只稳定服务器版**；Android/Windows/离线阶段四不改动、不继续脚手架投入。
5. **允许小步优先修安全/数据一致性而不是保持所有原型接口**；旧实验 API 无兼容承诺。

## 19. 附：阶段二接口清单（给实现拆分）

- `CardArtifactStore.load_original(id) -> bytes` / `verify(hash)`
- `CardCompiler.compile(artifact) -> CardDocument + CompatibilityReport`
- `TrustPolicy.evaluate(document, action, context) -> GrantDecision`
- `CardRenderer.render(RenderRequest) -> RenderedMessage`（纯）
- `MacroEngine.expand(template, MacroContext, limits) -> MacroResult{text, effects}`（纯）
- `WorldInfoEngine.plan(WorldInfoRequest) -> WorldInfoPlan`（纯）
- `StateManager.apply(commands, expected_revision) -> StateResult`（事务）
- `TurnService.submit(request_id, session_id, user_input) -> TurnReceipt`（幂等状态机）
- `GenerationGateway.generate(request, deadline, cancel) -> GenerationResult`（唯一模型出口）
- `TrustGrantService.grant/revoke/effective`（指纹绑定）
- `CompatibilityService.report(document) -> CompatibilityReport`
- `ScriptRuntime`：仅协议占位 `FROZEN/UNSUPPORTED`，无生产实现映射。

这些是领域合同；阶段三先以 adapter 包住现有实现并在关键路径启用，不一次性机械移动全部代码。目标是更清晰的可验证边界，而非另一种难维护的结构。
