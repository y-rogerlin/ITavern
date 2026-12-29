# ITavern 阶段一：v1.16.0 现状与架构审计

日期：2026-12-29（Asia/Shanghai）  
范围：只读审查 + 基线冻结，没有在阶段一修改业务代码、部署新版本或执行真实模型。

## 0. 一句话结论

**ITavern 值得保留，不宜重写；但“可维护的服务器核心”和“高权限角色卡原型”当前不在同一个可发布状态。** 生产运行的是 v1.16.0 标签，而本地 `main`/`HEAD` 在其上追加了生成网关、预算、绑定 UI 与大量未挂载原型。阶段二必须先统一边界与发布合同，阶段三优先关闭公网明文、代码目录可写、服务沙箱缺失与数据一致性风险；不再扩大任意第三方兼容面。

## 1. 基线与生产真相

| 项 | 结果 |
|---|---|
| GitHub 审计 HEAD | `7cc8453`，package/后端版本字段 1.16.0，但实际代码领先生产 |
| 本机基线清单 | 348 个已跟踪文件，`baseline-files.json` 含 SHA-256 与字节数 |
| 生产版本 | `v1.16.0`，`backend/main.py` 前缀 `25c0941a8fba`，与标签一致，与 HEAD 前缀 `c1a3188b4be4` 不同 |
| 生产已启用 | 受信正则/宏/世界书/声明式卡面，ST 兼容，Card Stage 只读租约/快照/脚本包；**无** generation HTTP、模型绑定额度 UI 或脚本执行 |
| 本地 HEAD 新增但未部署 | 生成网关、持久预算、模型绑定、高权限 facade/RPC/弹窗原型等 |
| 冻结备份 | `/opt/lin-tavern-v07-backups/20261229-222851-stage1-freeze/`，52MiB，两包 SHA-256 OK |
| 生产健康 | active；HTTP 8000，`1.16.0 / auth required`；SQLite quick_check=ok，外键违规 0 |
| 生产缺口 | 明文 HTTP、backend/dist 777、systemd 沙箱关闭、主机防火墙 inactive、SSH 允许密码/root（按配置；未碰云安全组） |

**发布漂移是独立 P1 流程问题**：多个功能提交保持 package 版本 1.16.0 且推到 main，造成“源码有、生产无”的审计歧义。阶段二需规定发布版本/标签/部署清单一一对应，原型不进入默认构建或使用明确 experimental 分支/命名空间。

## 2. 文档导航（各自报告只拥有对应文件）

- [后端架构与依赖](backend-architecture.md)：52 模块 AST，128 静态边 + 2 动态边，1 个非平凡 SCC；模块表、循环、DB/API/线程风险。
- [前端质量](frontend-quality.md)：65 个可执行模块、21,148 行、1,725 可调用项、161 显式 any；4 个原型文件占 5,200 行、约 24.6%，未进生产。
- [安全审计](security.md)：已聚焦 **189 项测试**，无已证实 P0（认证开启）；3 P1、4 P2；报告已按实际部署哈希校正。
- [测试基线](test-baseline.md)：正确入口、精确计数、失败波动和测试盲区。
- [主机姿态](host-posture.md)：systemd/权限/端口/SSH/备份/HTTP 头实测。
- `baseline-files.json`、`logs/`：可复现证据；日志不含生产密钥/角色正文。

## 3. 优先问题总表

| ID | 优先级 | 问题 | 证据/影响 | 阶段三方向 |
|---|---|---|---|---|
| R-01 | P1 | 公网明文 HTTP | 管理密码、会话 Cookie、聊天与解密后的 Provider 密钥可被路径观察/篡改 | 可达的 TLS 入口或受信隧道/VPN；HTTP 不称安全公网 |
| R-02 | P1 | 本地代码目录 777 且服务可读主密钥 | 任何能改写 backend/dist 的本地账户可在 ubuntu 服务进程内执行 | 代码 root-owned 只读，服务仅可写 data/插件运行目录 |
| R-03 | P1 | systemd 无隔离 | NoNewPrivileges/PrivateTmp/ProtectSystem 等均关闭，TasksMax约4323 | 启用沙箱、权限白名单、写路径/内存/任务上限并做插件安装回归 |
| R-04 | P1 | 网络暴露未最小化 | ufw inactive；sshd PermitRootLogin/PasswordAuthentication yes，端口22/23配置 | 云防火墙/VPN/端口限制、SSH 密钥与 root 关闭；先验证备用会话避免锁出 |
| R-05 | P1 | 发布漂移 | HEAD 生成路由/UI/原型未在生产；文档多处称已部署 | 版本号只随发布递增、部署前比哈希/构建清单、原型隔离 |
| R-06 | P1 | Card Stage 边界与限额漂移 | 后端16k/64k vs facade65k/131k；StageHost门面下仍17静态核心导入、6模块72处直连SQLite | 先统一 contract/tests，再决定是否接 RPC；插件 ABI 与数据库所有权进 RFC |
| R-07 | P1 | 聊天前端并发/持久化 | 双击/回车跨 await 可重复发送；EOFY提前结束落为完整回复；自动媒体可能用错新会话；麦克风不停止 | 单飞/幂等键、流结束原因区分、capture发起会话、生命周期释放，逐项回归 |
| R-08 | P1 | 高权限原型风险 | 5,200 行未挂载代码、opaque 不是出网边界、frame自报ACK不可信、架构不完整 | 冻结不投产；RFC 分层后仅将最小成熟层接入，其他归档/实验分支 |
| R-09 | P1 conditional | Auth 默认关闭且无认证依赖 loopback Host | 若生产误关登录门可被伪造 Host 利用 | 生产启动硬要求认证/显式危险 opt-in，loopback信任仅限本机 |
| R-10 | P1 | 公网线程/慢连接耗尽 | 安全报告指出未认证可选 thread、plain HTTP socket timeout 缺口 | 有界连接/线程池、超时、反向代理限速；不能仅靠更多线程 |
| R-11 | P2 | 数据/租约增长与迁移 | 11 张运行期建表无 ledger；两级租约无清理；audit/recovery 个别吞错 | 显式迁移账本与幂等测试、清理保留策略、结构化日志/指标 |
| R-12 | P2 | 解析/上传内存放大与 CSP | PNG zlib 解压与 multipart 可放大；主UI缺CSP；selected responses only | 导入压缩/总预算/流式上限；统一CSP与安全头回归 |
| R-13 | P2 | 前端大模块/重复API/状态集中 | 161 any、739KB main JS等；Vite warnings 阈值被调高 | 沿真实职责提取 typed API/单飞/错误契约，不机械拆文件 |
| R-14 | P2 | 测试入口与偶发连接错误 | 默认 discover 3导入错误，正确558/558过一次；另一轮一次Windows连接中止 | 固化 package 入口、隔离端口与临时目录、重试仅限已知瞬时场景并定位根因 |
| R-15 | P2 | 历史备份明文暴露面 | 82目录1.6GiB，24个world-readable位但受父750约束；旧备份含明文 | 分离轮换/离线加密、清理需明确确认，不直接删 |

安全报告中“无 P0”以认证启用为前提；**禁止把生产切换为无认证**。阶段三如必须暂留 HTTP，只能视作受限验证环境，并通过维护窗口尽快转 TLS；不应在明文链路上执行高权限脚本或输入真实 Provider Key。

## 4. 应当保留的优秀设计

- 配置/模型/预设/聊天的数据归属基本清晰；AES-GCM 字段 AAD、主密钥外置、导出白名单脱敏方向正确。
- 签名插件包、固定提交下载、不执行安装脚本，以及 ST 不透明源+nonce/source 校验值得保留。
- 有界正则 Worker、原文与派生显示分离、显式按卡信任/指纹撤销是正确兼容方向。
- 生成预算用 SQLite 原子 reserve/settle、角色/日期累计、崩溃 fail-closed，比内存预算更适合共享核心。
- 既有真实浏览器和故障回归资产丰富；不需要推倒重写。

## 5. 阶段一测试基线（事实与波动）

- `npm run typecheck` 通过，约3.8s；`npm run build` 通过，约1.5s，非致命Vite阈值警告。
- `python -m unittest discover -s backend -t . -p 'test_*.py' -v`：首轮 **558 total /557 pass /1 error**（Windows本机客户端连接中止，服务记录404）；隔离该测通过，再跑 **558/558 pass，0 fail/error/skip**，约110s。属于待定位的偶发/顺序敏感信号，不能永久忽略。
- 不带 `-t .` 的 discover 3个导入错误是入口解析问题，不是产品测试失败。
- Node 正则测试 **13/13、27/27**。
- 阶段一没有运行8个舞台插件模块（84注册项）、完整浏览器矩阵或真实供应商调用；它们应进入阶段三 canonical runner，无需所有测试每次都跑生产凭据。

## 6. 交给阶段二 RFC 的决策清单

1. Card Document 的 canonical raw、派生显示、受信变换与信任指纹分别归谁，写回是否只经命令/事务。
2. Renderer 与 HTML sanitizer 如何统一服务器/Web/native 语义与测试，拒绝两套 61KB 原型重复。
3. Macro/World Info/State 的顺序、预算、分支继承、变量所有权与持久化不变量。
4. Script Runtime 的隔离模型、权限/租约/配额、网络出口、导航/CPU/内存限制；未达到门槛不投产。
5. ST/TavernHelper API 版本、typing、allowlist、读写合同；只覆盖明确验证过的能力。
6. Generation Gateway 的唯一职责、预算账本事务、取消/流式合同、凭据不回传。
7. Platform Trust Policy：服务器默认保守；桌面/Android 不能因本地而削弱；原型与生产构建隔离。
8. 迁移账本、向后兼容窗口、回滚/恢复与数据正确性测试；废弃重复模块而非机械拆大文件。

阶段一结论是**具备继续演进的工程基础，但首先应收敛可信服务器边界，而非继续扩展高权限卡兼容**。见阶段二 [RFC-001](../rfc/RFC-001-unified-card-engine.md)。
