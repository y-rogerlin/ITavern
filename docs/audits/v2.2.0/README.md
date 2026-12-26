# ITavern v2.2.0 架构审计与质量收敛报告

> 审计对象：v2.1.0；冻结时间：2026-12-26 12:17 CST。结论：**未发现已证实的 P0；发现并修复多项 P1 正确性/安全问题，另有结构性 P1 与测试债保留为下一步，不做无边界重写。** 结论只依据本目录报告、实际命令和临时库/本地 mock，不读取生产业务或主密钥。

## 1. 冻结与基线

- 线上停服冻结备份：`<TAVERN_HOME>-backups/20261226-121700-v210-audit-freeze/`，含 `data.tar.gz`、`secrets.tar.gz`、`release-v210-runtime.tar.gz`、旧 unit、SHA256SUMS；校验通过，服务恢复 `2.1.0 active/healthy`。主密钥备份与数据库分开，均 root 600。
- 本地无 `.git`，因此不能给出可信 commit/diff 追溯；以 [baseline-files.json](baseline-files.json) 的 128 个文件 SHA-256 清单冻结源码、配置、SQLite schema、文档。此为应当补齐的工程基线 P1。
- 原始测试记录见（原始运行日志含本机路径，仅保留在部署侧，不入公开仓库）。

## 2. 真实架构依赖图

```mermaid
flowchart LR
  subgraph Host["核心宿主 Python（同进程特权）"]
    MAIN["backend.main: HTTP/auth/routes/SSE"]
    AUTH["server.auth（legacy 模块被新核心复用）"]
    UP["server.upstream"]
    REPO["database.repo → connection/schema"]
    MR["services.model_runtime"]
    SEC["security AES-GCM"]
    PM["plugins.PluginManager"]
    ST["st_compat.STCompatManager"]
  end
  subgraph Stage["可选 stage 插件 Python（同权限，非沙箱）"]
    SVC["stage.service / show / gateway"]
    STORE["stage.store / world / arbiter / memory / media / cast"]
  end
  subgraph UI["浏览器"]
    VUE["核心 Vue + Pinia A"]
    SF["stage iframe + 独立 Pinia B"]
    XF["ST 扩展 opaque-origin iframe"]
  end
  MAIN --> AUTH & UP & REPO & MR & PM & ST
  MR --> UP & REPO & SEC
  PM -. 动态 import 挂载 backend.__path__ .-> SVC
  SVC --> REPO & MR & UP & AUTH
  STORE --> REPO
  ST -->|固定 GitHub HTTPS| GH[(GitHub API/codeload)]
  ST -->|静态资源/CSP sandbox| XF
  VUE -->|REST/SSE| MAIN
  VUE -->|插件同源 iframe| SF
  SF -->|REST/SSE| MAIN
  VUE <-->|plain snapshot/settings postMessage| XF
  VUE -. 共用源码但各自实例化 settings store + 各自 bootstrap .-> SF
```

后端 AST：39 节点/85 条静态边+2 动态边、Tarjan 无非平凡环；但 **core ⇄ stage 双向依赖**：核心入口 51 处 `STAGE` 属性、默认配置含舞台、`characters.stage_actor`；stage 直接用核心 repo/connection/model_runtime/upstream，`cast.py` 直查核心角色表。原生插件是同权限扩展点，不是隔离边界。ST 兼容层才是独立后端注册表 + 不透明源 sandbox，不能把两者混为一谈。

## 3. 问题清单与处置（必须修复 vs 可接受）

| ID | 级别 | 证据/影响 | 本轮状态 |
|---|---|---|---|
| S-02 | P1 安全 | 核心 urllib 与 stage aiohttp 跟随跨源 3xx，携带 Bearer/自定义头；本机双端口已证明 | **已修**：全部禁止自动重定向，3xx 作为错误；跨端口陷阱回归覆盖两栈 |
| S-01 | P1 安全信任 | 默认无认证 + Host 未限 + 原生插件自声明哈希，无签名信任根；DNS rebinding 可放大 | **部分修复**：无认证只接受回环 Host；原生插件新装/升级已强制固定公钥验证 Ed25519 发布者签名，已装未签名 v2.0.1 兼容加载（见 [PLUGIN-SIGNING.md](../../PLUGIN-SIGNING.md)）。非回环无认证部署、CSRF token 仍为上线公网前必须评审项；生产已启认证，不声称完整修复 |
| F2 | P1 数据一致 | 向量 outbox 后台线程/手动 API 并发重复调用、旧失败覆盖成功 | **已修单进程并加固 SQL 守卫**：同 DB 文件锁串行 process/update/reindex/retry；完成/失败仅允许预期尝试与未完成状态，陈旧结果不进计数。跨 OS 进程租约仍为后续 |
| F3 | P1 恢复 | 媒体崩溃回收混用带时区 ISO 与 UTC 空格字符串，+08 旧任务永不回收 | **已修**：`julianday` 比较；2 小时前 +08 回收、新鲜任务不误回收有回归 |
| F4 | P2 漂移 | stage `negative_prompt` 到核心生图被丢弃 | **已修**：snake_case 兼容，camelCase/默认优先级保留 |
| F1 | P1 架构 | “插件化”后核心仍与 stage 私有表/全局变量/实现双向耦合，capabilities 不授权 | 保留；重构需先定义窄 IPC/服务接口与独立迁移，不能靠机械拆文件。当前是可信可选模块，非第三方隔离 |
| 前端 P1-1 | P1 状态 | 宿主/舞台双 Pinia 全量回传旧切片覆盖 stage/memory/首选连接等 | **已修主要路径**：UI/stage/memory 分切片独立防抖 PATCH；同切片仍 last-write-wins，无版本 CAS |
| 前端 P1-2 | P1 恢复 | 世界 SSE overflow/EOF 后不重连，停旧游标 | **已修**：overflow 补洞再连、EOF 退避重连、手动断开抑制；8 项纯/模拟真实 Vue reactivity 回归 |
| 前端 P1-4 | P1 竞态 | 切 A→B 旧详情/额外请求可覆盖 B 并开旧流 | **已修**：选择代次+sid 在所有 await 后验证，旧 extras 丢弃 |
| 前端 P1-5 | P1 状态 | 乐观 pacing 回滚以代理身份比较原始对象恒失败 | **已修**：命令 token+字段匹配，旧失败不能盖新状态 |
| 节奏回归 | P1 核心可用性 | 基线 card E2E 自动推进在第一刻后被 legacy `maxAutoBeats=1` 停掉，与新「自动直到停止/硬预算」冲突 | **已修并真实验收**：显式 `auto.start` 持久 `indefinite`，legacy resume/skip/手动仍遵守旧配额；card **11/11** |
| 前端 P1-3 | P1 数据丢失 | 生成中切会话 abort 后旧目标查不到，助手草稿可能不落库 | **批次1已修**：捕获 origin sid、目标消息与原数组；流增量不再依赖当前可见数组，后台 finally 写回原会话并仅刷新 origin 缓存键；后台快照不得覆盖更新缓存。7 项 Node 回归覆盖 send/regenerate/continue、停止与 pre-stream 竞态。极端快速切回仍靠 loadLatest 收敛 |
| 前端 P1-6 | P1 兼容 | ST 桥仅监听 activeId/messages.length，漏空助手后的流式、编辑、swipe | **批次1已修主要事件**：深 watcher + 30ms 尾 flush 的派生 tracker，补 sent/received、stream_token_received/message_edited、message_swiped、generation_started/stopped/ended、删除/分页/切会话，历史加载只快照不伪装新消息；14 项回归。仍不宣称任意真实 ST 扩展兼容 |
| 前端 P1-7 / P2-5 | P1 误导 / P2 | 设置可选 card/world/legacy 但只实现 world；stageReady 漏总开关 | **批次1已修**：移除假下拉为只读「统一多模型推进」，stageReady 要求 enabled，禁用时向导阻止创建；13 断言。旧独立世界 UI 脚本的 runtime-engine 选择器随旧界面淘汰，待清理 |
| S-03/04/05 | P2 安全 | 启发式脱敏未覆盖 `key/sig`、URL userinfo；迁移/VACUUM 残影；Windows ACL/轮换原子性 | 保留并注明限制；当前按可信单管理员部署。下一轮采用安全白名单导出与统一清洗 |
| S-06 | P2 安全 | 原生 TLS Secure Cookie、next 制表符开放跳转 | **已修**并回归，保留 env/反代兼容 |
| S-08 | P2 安全授权 | ST 更新重装时把用户停用的扩展重新启用 | **已修**：已有记录继承 enabled，不兼容更新仍禁用 |
| S-07/09 | P2 | 旧导入 zTxt/CharX 解压上限；旧 README“明文/签名”与实际冲突 | 旧栈未改；原生插件新装/升级现已真实验 Ed25519 发布者签名，旧未签名安装仅兼容加载，说明见 [PLUGIN-SIGNING.md](../../PLUGIN-SIGNING.md)；ST ready 仍仅静态筛选，非签名信任根 |
| F6/F7/F8 | P2 | to_thread 不可强停、SSE 无服务端停用关闭哨兵/HEAD 流、路由删除语义与死代码 | 记录，不扩范围重构；保留 tick 幂等原子事务、先订阅再重放、回库补洞 |
| 质量 P2 | P2 | 37 非测试 Python 模块/797 函数；核心热点 `build_context`327 行、`_run_tick`250 行、`do_GET`231 行；显式 any287（宿主89/舞台198）；宽泛 except+pass/continue 52 处（核心15/舞台37，部分为可选清理）；无 lint/格式脚本；Python 仅宽范围、Node 无 engines；原生 zip 版本曾落后 | 不机械拆文件。已统一插件版本2.0.1重建；其余列入按热点提取纯函数、逐步类型化、可观测错误与依赖锁定。`npm audit --registry=https://registry.npmjs.org` 0 漏洞仅时点证据，不等于供应链安全保证 |
| P2-3 连接就绪单源 | P2 一致性 | 发送按钮用 settings.connected（失效 activeConfig 即 false），聊天守卫/顶栏却允许回退默认有效配置 | **批次2已修**：settings.connected 与 ChatComposer、chat.connectionPayload、顶栏标签统一使用 activeChatConfig；按钮、Enter、提示与实际请求同一判据 |

## 4. 测试覆盖与真实基线

初始快照耗时约1306秒，**不是全绿**：
- 类型检查两套通过；核心90项 **89 过/1 失败**：模型测试仍调用迁出的 `/api/stage/sessions` 得到404，属测试跨可选插件边界；已删除该 legacy 段，模型核心测试保留。
- 插件总 runner 240s 超时（当时已72项成功，非断言失败；world模块单独165.9s），8个模块分别跑 **80/80**。ST compat **9/9**、群聊 **11/11检查**、经典性能5万消息 **13/13** 通过；世界万事件性能240s超时；旧独立世界UI脚本0/10因选择器/未装插件淘汰。
- 经典 Vue E2E **12/19**：开场文案、撤销会话定位及设置/配置旧选择器失败；部分源自历史UI演进，未在本轮全部修复，**继续红色基线，不应假称独立验证通过**。
- 初始 card E2E **7/11**：实证暴露自动推进只跑一刻后被旧配额停掉；修复为主动模式 `indefinite` 后真实 Edge **11/11**。

修复后实际复跑：
- 两套 typecheck、宿主/插件 build、官方打包通过（stage2.0.1 SHA-256 `33a8cf38195d4581ae5c0f781c00644b023f92748f5a3b04f94363d5f859bf93`）。
- 核心 `test_backend+test_models+test_security+test_plugins+test_st_compat`：**90/90**。
- 新增审计回归：`test_audit_security` **11/11**、`test_audit_stage` **4/4**、`audit-worldstate-test.mjs` **8/8**；这些涉及插件模块导入的测试单独运行，避免与原生插件失败注入测试共享 `backend.stage.*` 模块缓存。
- `test_stage_show` 10/10；修复代理报告 memory7、media5、archive4、ModelRuntimeUnit2 定向通过，未重复宣称其余重型世界模块修复后全量。
- 真实 Edge：card **11/11**、ST compat **9/9**、群聊10/10检查通过并重生成离线观察台。

### 四层覆盖判断

1. **单元**：已有核心密钥/AAD/脱敏、规则/仲裁、世界验证、向量混合、插件哈希、ST归档静态扫描；补了跨源重定向、Host/next/TLS Cookie、ST启用继承、矢量并发、时区回收、Vue proxy回滚/重连/旧请求。
2. **集成**：HTTP+临时SQLite+mock上游覆盖六类模型、插件安装损坏回滚、ST设置桥、SSE重放。仍需真正故障注入：向量成功/失败交错目前以锁+条件更新测试但未多进程压测；媒体仅回收谓词回归未全链路崩溃恢复。
3. **E2E**：card/ST compat/群聊/经典性能通过；经典综合与独立世界旧脚本红色须迁移或明确废止；缺 ST 真实角色卡/世界书大规模导入矩阵（当前只有 fixture 与真实仓库静态探测）。
4. **故障恢复**：已有取消草稿、停止自动、立即停止/跳过/回放、插件失败回滚、密钥错键/篡改、向量重试、媒体超时重试；缺服务系统重启恢复演练（仅单元模拟启动恢复）、数据库迁移中崩溃/密钥切换自动恢复、网络断后自动重连真实浏览器 E2E、重复请求幂等 HTTP 压测。以上是测试盲区，不把未触发写成已发生事故。

## 5. 重构优先级与保留决策

**先做（上线公网默认形态前）**：① 前端 P1-3 切会话不丢生成；② S-01 剩余认证默认/CSRF/原生插件签名或明确仅可信管理员；③ F1 定义 stage 窄边界，停止读核心私表/全局 `STAGE` 泄漏；④ 若宣称 ST 生态兼容，先扩展桥接事件并逐真实扩展做运行验证，不能把静态 ready 当兼容。
**随后（稳定性/恢复）**：跨进程向量租约；统一导出清洗安全白名单与迁移残影处理；SSE 关闭哨兵/HEAD；为 `_run_tick` 按阶段提取可测函数；类型化世界事件、统一 API 错误、依赖锁定与 lint 门。
**可以接受/保留**：Kahn 无环的现有模块划分；SQLite WAL/立即事务/消息约束；Stage tick 命令幂等+事件/快照同事务；ST 独立 opaque sandbox/nonce/source 校验；原生插件有界校验与暂存回滚；AES-GCM 每字段 AAD；单管理员可信本地模型端点的开放 egress 能力。大文件本身不是重构理由，真实耦合点是优先目标。

## 6. 回归基线（v2.2.0）

```powershell
npm.cmd run typecheck
npm.cmd run typecheck:plugin-stage
npm.cmd run build
npm.cmd run build:plugin-stage
npm.cmd run test:backend          # 核心 90 项
npm.cmd run test:audit            # 安全+SDR审计回归，独立于插件缓存
node tools/audit-worldstate-test.mjs
npm.cmd run test:show            # 10 项，含 legacy resume 配额与显式自动节拍
npm.cmd run test:card-e2e        # 真实 Edge 11/11
npm.cmd run test:st-compat       # 真实 Edge 9/9；GitHub 为假客户端
npm.cmd run test:group-chat      # 真实应用+观察台，10 项检查
npm.cmd test                     # 经典 E2E：已知 12/19，待迁移，不作绿色门
```


## 7. 批次 1：数据完整性与显式配置（未改版本号，待批次发布）

范围严格限制为三个局部修复，不做 core-stage 边界重写。新增可复现回归：`tools/audit-chat-switch-test.mjs` 7/7、`tools/audit-st-bridge-test.mjs` 14/14、`tools/stage-ready-test.mjs` 13 断言；两套类型检查与构建通过。真实 Edge：卡片剧场 11/11、ST compat 9/9、群聊观察台通过。构建后的 stage2.0.1 包 SHA-256 `4fd2963386a1c6ee7d9d69fae6e7d671ebc3f98c333b72559eb575e5a5d15b6a`（批次发布用，不覆盖此前公网发布记录）。

保留下一批：F1 stage 窄接口、S-01 完整认证/签名、经典综合 E2E 迁移、跨进程向量租约与导出白名单。


## 8. v2.2.2 发布记录（公网自签 HTTPS 功能验证）

- 已部署 v2.2.2（提交 13c364f 的整改 + 版本号递增），原生 stage@2.0.1 重新安装为发布者签名包，SHA-256 `ea114087d56f9bdce6a1082f058a5e106cc6dbc6a063d9dc5730057c12b63a1f`。
- 公网部署端口切换为自签 RSA-3072/SHA-256 TLS，SAN 为部署 IP，证书 30 天有效；HSTS 与安全响应头已启用，未登录 `/api/plugins` 返回 401。此入口只用于 TLS 功能验证，浏览器不受信，不等同正式 HTTPS。
- 复核通过：核心安全 + 新导出去敏 20 项、stage archive + memory 14 项、新签名回归已由子代理报告通过；`git diff --check` 干净。
- 已知测试债：大组合 123 项中出现 1 项顺序相关失败 `test_failed_activation_rolls_back_install`，单独运行与完整 test_plugins 14/14 通过；尚需移除跨测试模块/环境残留后重跑全量。
- 未完成：经典综合 E2E 全绿迁移、stage 核心私有接口收口、真实 ST DOM/模块兼容和逐扩展验证。

## 9. v2.2.3：测试隔离与插件导入根

- 根因：测试服务器未在关闭时停止插件运行时，且舞台激活只移除当前根，可能从旧的临时安装根导入已缓存模块。现 `server_close` 释放插件运行时；激活前清除旧舞台模块与旧导入根，仅保留核心与已验证候选。
- 故障注入包改为不复制 `__pycache__`，审计单测自行注册 stage 源码根，不再依赖先前测试遗留的模块。
- 完整 123 项后端组合：**123/123 通过**（75.7s）。生产 v2.2.3 部署包含此运行时导入根修复。

## 10. v2.3.0：首个真实 ST 官方扩展兼容

官方 EmojiPicker 固定提交在真实 Edge 不透明源沙箱未 mock 通过 8/8（见 docs/SILLYTAVERN-COMPAT.md §8）；新增有界非持久内存 Storage 回退和同扩展绝对 chunk 路由。此前只读静态报告的限制仍然成立，不将此次单扩展实测扩展为完整 ST 生态保证。

## 11. v2.3.1 后续验证：认证沙箱与经典综合 E2E 收敛

- 新增 `tools/st-compat-auth-official-test.mjs`：真实临时启用登录门，Edge 经 `/login` 登录后安装并运行固定提交的官方 EmojiPicker。8/8 通过：证明不透明沙箱的 bootstrap/官方入口/懒加载 chunk 请求服务端均无 Cookie 但仍返回200且 chunk 哈希匹配；未登录 API 401 JSON、不存在资源404 JSON；表情插入成功且零页面/控制台错误。测试只使用临时随机凭据与临时数据。
- 经典综合 E2E `tools/vue-e2e-test.mjs` 已迁移到当前产品契约：**20/20 通过**（基线14/19）。五个旧失败均为过时断言：设置抽屉现为数据备份、可选舞台设置已迁出、嵌入配置激活不覆盖当前可用对话配置、默认导出为脱敏可移植状态；另新增真实点击发送、上游参数/上下文、流式回复与双方消息 SQLite 持久化检查。未发现这些失败对应产品回归。
- 命令：`npm run test:st-compat-official-auth`、`npm test`。

## 12. F1 边界小步收敛：显式 StageHost

- 新增 `backend/stage_host.py`，PluginManager 激活舞台时不再传入整个核心 Repo，而只暴露舞台静态 AST 证实使用的 11 个业务操作与 `db_path`。
- `backend/test_audit_stage_host.py` 扫描舞台源码，若再次访问未声明 `self.repo` 操作即失败；同时验证门面无导出数据库/账号/归档等任意核心能力。
- 这是权限面收窄与漂移护栏，不是完整解耦完成：舞台仍与核心共库，并直接导入核心加密/脱敏/模型运行时等辅助模块。后续可将这些能力也迁为显式宿主服务。
- 相关 `test_audit_stage_host + test_plugins + test_st_compat` 48/48 通过。

## 13. v2.4.0：第二个真实官方扩展 TypingIndicator

- 固定 `SillyTavern/Extension-TypingIndicator@3c5ef68e2c4bc4b152078965a153f12aa5aad513`，真实 Edge 10/10、零页面/控制台错误（官方 tarball 只在临时目录下载/哈希验证并删除）。
- 仅针对该扩展的具名导入增加四个 ITavern 自写静态虚拟模块 `/script.js`、`/extensions.js`、`/group-chats.js`、`/i18n.js`，共九个符号；分析器只接受白名单具名导入（含别名），其他符号/形式与内部模块仍 blocked。
- 提供范围极小的 `$`/`jQuery` show/hide 兼容与生成事件映射；官方设置抽屉及两开关可经桥持久化、刷新恢复；真实生成状态显示三个 SVG 动画点的 `.typing_indicator` 与文本，generation_ended/stopped/chat_id_changed 后移除，关闭任一开关抑制显示。
- 限制：`t` 仅做插值，无 ST 本地化目录；isStreamingEnabled 缺省为 true；未运行真实 LLM，由真实宿主 store/tracker 生成事件驱动；不承诺其他扩展或更广 jQuery/模块。
- 验证：ST 后端+安全审计 46/46；TypingIndicator 官方 E2E 10/10；此前 EmojiPicker 普通/认证版各8/8。

## 14. 跨进程租约的真实验收与最终后端基线

- 新增 `tools/audit-vector-multiprocess-test.py` / `npm run test:audit-vector-multiprocess`，用独立 Python OS 子进程和同一临时 SQLite 文件，通过注入文件时钟与短 TTL 验证，不改生产时钟后门。
- 独立主控与专项各运行通过：并发领取由两个 PID 各得4个互斥任务、8个不同 token；A 持租约停顿时 B 不得抢；租约过期 B 重领后 A 的迟到成功/失败均 `stale=1` 不能覆写 B 向量；连续3个持租约进程在尝试上限被终止后，下一 worker 零上游调用将任务退休 failed，后续不再派发。
- 此验收使用了受控文件时钟，不是墙钟压力测试，也不替代生产多实例部署建议；当前单实例仍应作为默认部署形态。
- 在 StageHost 门面、发布者签名与两个 ST 官方扩展改动后，主控独立重跑完整后端组合 **132/132 通过**（74.2秒）。

## 15. v2.4.1：真实多进程发现并修复媒体租约覆盖

- `tools/audit-media-multiprocess-test.py` 用独立 OS 子进程/共享临时 SQLite/受控时钟验证发现真实缺陷：媒体任务原先无所有权 token，过期 worker 的成功/失败按 id 无条件写入可覆盖新 worker 的媒体。
- 修复：`stage_media_assets` 可加性迁移 `lease_token/lease_expires_at`；`_claim_batch` 单事务回收+领取；完成/失败按 token+attempt+未过期租约条件更新，迟到结果计入 stale 且不写账本。失败重试仍受 max_attempts 约束，过期 exhausted 任务退休 failed。
- 验收7场景、连续4轮通过；媒体套件 9/9、审计舞台4/4。非阻塞测试将慢上游从1秒调为2秒并把墙钟预算从0.95改为1.5秒，避免 Windows 调度尖峰误报，同时若同步等待任一媒体调用仍必然超时。
- 局限：过期依赖主机时钟同步；恢复为 process_pending 时惰性回收，不是主动进程监控。

## 16. 认证/CSRF 策略收口结论

- 维持分层策略：会话 Cookie HttpOnly + SameSite=Lax + TLS 时 Secure；所有非 GET/HEAD/OPTIONS 请求拒绝 `Sec-Fetch-Site: cross-site/same-site` 和不匹配/`null` Origin；无 Origin/Fetch 元数据的本地 CLI 保留；所有 `/api/*` 仍验会话（资源例外仅限前文只读已校验静态文件）。
- 不启用额外同步器 CSRF token：现代浏览器路径已有 Fetch Metadata + Origin + SameSite + 不透明插件源四层；token 需改变所有原生/ST 插件写协议并引入 Cookie 轮换竞态，本轮无证据其净收益更高。残余风险限定为缺失 Fetch Metadata/Origin 的非浏览器客户端，以及能控制本机 CLI 的攻击者已超出 CSRF 威胁模型；此结论不是“零 CSRF 风险”。
- 新增加固回归：跨站/same-site Fetch Metadata、mismatch/null Origin、匹配 Origin、无元数据 CLI、安全方法仍必须登录，均通过；`test_audit_security + test_security` 32/32。

## 17. 域名 HTTPS 切换发现并修复 TLS accept 饥饿

- 证书签发后健康探测发现旧实现把 `ctx.wrap_socket` 直接套在监听 socket 上，Python `accept()` 返回后会在唯一 accept 线程同步 TLS 握手；一个不发 ClientHello 的裸 TCP 连接可阻塞全部用户请求。
- 修复：监听 socket 保持纯 TCP，每个已接受连接在独立处理线程里设10秒握手超时并 `wrap_socket(server_side=True)`，握手成功后移除超时以免影响 SSE/长连接；异常握手只关闭该连接。
- 回归 `backend.test_tls_accept`：保持一个裸 TCP 连接不发数据，同时另一条正常 HTTPS `/api/health` 必须200且2.5秒内返回；审计安全套件共16项通过。
- 这是可用性修复，不等于抗大规模连接耗尽；仍应使用有并发连接上限的反向代理/防火墙保护。
