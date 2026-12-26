# ITavern 1.0.0 — 发布前完整代码、架构与质量审计

审计对象：`a4683b4`（审计时版本 3.2.0），发布日期：2026-12-26。范围：Windows/Linux 服务端、现代浏览器及安卓手机/平板的响应式客户端；不是 APK，不承诺 macOS 专属打包。基线代码与历史 v2.2.0 报告保持可追溯。

## 1. 结论

**可在当前单管理员、本地优先工作台定位下发布为 1.0.0。** 审计发现并修复了 2 项发布阻断级安全/持久化缺陷和多项移动端/部署问题；没有发现已证实的远程任意代码执行、无需认证的密钥读取、跨源重定向泄露已修复路径、插件归档越界。仍有已明确记录的 P2 并发预算边界、ST 兼容生态限制和未做实体 Android 设备的验证。

## 2. 必须修复且已修复

| 严重度 | 发现与真实影响 | 修复与验证 |
| --- | --- | --- |
| P1 | 非聊天模型测试/试调用经 urllib 自动跟随跨源重定向，第二跳实际收到 `Authorization`/自定义头 | `model_runtime._NoRedirect` 拒绝 301/302/303/307/308；GET `/models` 与 POST 生图跨端口陷阱均无凭据送达；`test_release_hardening` |
| P1 | `chat_media` 固定 300s 租约而供应商超时可更长；慢成功到达时租约过期被忽略，输出丢失且重复计费 | `_finish` 只按 `generating + attempts + lease_token` fencing，不再要求墙钟未过期；0.2s 租约/0.35s 模拟成功结果为 attempts=1、输出保留；真正重领后旧 token 仍拒绝 |
| P1 | 登录验证后释放锁再插入 session；改密 clears 后旧密码登录可插回，导致旧密码会话残留 | 验证、失败限次、session 插入同一锁持续持有；确定性旋转重叠测试通过 |
| P1 | `Permissions-Policy: microphone=()` 禁止同源 iframe/聊天页使用麦克风，安卓 STT 实际不可用 | 改为 `microphone=(self)`，摄像头与定位仍禁用；头部回归通过 |
| P1 | 手机宽度下剧情侧栏被隐藏，新建/会话/角色/设置无替代入口 | `StageCardView` 手机导航条：新建剧情、角色、设置 + 横向滚动会话条；真实 iframe 360px 交互通过 |
| P1 | Linux systemd 示例指向不存在入口/旧 `site/`，运行脚本仅适配 Windows PowerShell | 新 `tools/launch.mjs` 跨平台选择 venv/`python3`/`python`；新 `deploy/itavern.service` 使用 `python3 -m backend.main`；launcher 实际启动健康 1.0.0 |
| P2→修复 | 登录 POST 未走 Origin/Sec-Fetch-Site 同源校验，可被跨站表单用于登录 CSRF | `handle_login_post` 调 `_same_origin`；跨站 Origin/Sec-Fetch-Site 拒绝，同源/无元数据表单客户端兼容 |
| P2→修复 | 手机设置导航被 84px 规则挤压，触控目标 20–28px，输入字号过小，无 safe area/virtual keyboard 策略 | 手机导航双 44px 页签、设置纵向布局、主要按钮≥44px、输入 16px、`interactive-widget=resizes-content` + `viewport-fit=cover` + `100dvh`/安全区；360/760px 真实 Edge 模拟 5/5 |
| P2→修复 | “导出当前数据 JSON”让用户误以为完整备份，实际不含消息/上传/插件/密钥 | UI 改为“导出配置 JSON”并明确警告，文档增加完整备份与主密钥分离说明 |
| P2→修复 | 文档自称 v2.2.0、称密钥明文，与实际 3.x 安全能力矛盾；部署资源/Launcher 文档陈旧 | README/ARCHITECTURE 重写为 1.0 项目介绍与当前边界；部署、ST、审计交叉链接更新 |

## 3. 架构判断

**值得保留**：单进程 Python HTTP + SQLite WAL 的本地工作台、规范化角色/世界/对话数据、具名模型+预设配置、后台真实调用账本、AES-GCM 分字段加密/白名单脱敏、任务租约所有权、显式插件签名、不透明源 ST 沙箱。核心无实际循环依赖；原生 stage 通过 `StageHost` 收窄了仓储访问。

**已偿还的债**：删除 12 个已确认无引用的旧栈工具/旧 ST 独立页面/死组件；第 1.0 重新纳入构建所需 CSS、字体、背景与签名官方 Stage ZIP，使 GitHub 检出的源码可构建、插件目录可用。已安装 stage 仍在同源权限执行并直导纯辅助模块，文档不再把它说成安全沙箱；完整第三方原生插件 ABI 留待 1.x。

**保持明确边界的复杂度**：事件驱动剧情、原生多模型账本、加密/租约、ST 同源隔离是需求固有复杂度，不机械拆文件。原生插件签名为来源/完整性，不替代 OS 级隔离；ST “静态前置通过”不等于运行兼容。

## 4. 仍保留的 P2 / 限制（不阻断本地优先 1.0，但不应被隐藏）

1. 自动媒体去重、每会话预算检查与插入不在单个数据库写事务中；极高并发重复 HTTP 可能超出预算或有重复任务。存储级幂等/原子配额是 1.x 首项优先改进。规划预算仍为单次请求作用域。
2. 测试使用 Windows Edge/Chromium；新增 360px 安卓 UA、触屏/移动仿真 + 760px 平板回归，但**没有实体 Android 手机/Chrome 专有测试**，也未打包 APK。Linux 启动器与 systemd 模板已语法/本地启动路径验证，但未在实际 Linux systemd 主机回归。
3. ST 真实验证仅 EmojiPicker、TypingIndicator 两个官方扩展；Objective 因生成管线写权限等标记 blocked。未支持任意内部模块、slash commands、完整 DOM/jQuery 等。
4. 原生插件信任基于固定发布公钥；发布私钥须离线保管。正式对外 TLS 仍需受信证书或反向代理；仓库无开源许可证文件，再分发授权由权利人确认。
5. 某些专项套件依赖 Windows Edge 路径或本地 ST fixture；没有 CI 持续多平台矩阵。测试后生成截图仍为本地产物，不纳入发布源码。

## 5. 新验证证据（最终候选 1.0.0）

- 后端串行组合：**149/149 OK**（核心、模型、安全、审计安全、改密、发布加固、聊天媒体/块/规划/账本、插件、ST 兼容）；此前组合首次因 Windows 测试进程连接中断一例，单独与整套插件均通过，最终串行全绿。
- 新 `backend/test_release_hardening.py`：**8/8**；定向安全/媒体/认证组合 60 项通过。
- 真实 Edge：经典综合 **20/20**；满屏对话+媒体+自动化 **13/13**；加载进度+插件抽屉 **5/5**；ST 夹具 **9/9**（含阻断与两步卸载）；移动/平板 **5/5**。
- `npm run typecheck`、`typecheck:plugin-stage`、`build`、`build:plugin-stage` 通过；`tools/launch.mjs` 实际启动临时库健康返回 1.0.0。
- 官方舞台重新打包签名，SHA-256 `ac3c00a0b02954e53b312c66083085c375a065523f021377f35feeabb23ad9bb`，纳入源码目录支持离线安装。

## 6. 清理清单

- 删除 tracked 无引用旧栈：`tools/{serve,screenshots,smoke-test,fullstack-test,vue-stage-test,vue-world-test,vue-world-perf-test}.mjs`、`tools/bench_world_seed.py`、`src/components/presets/PresetsView.vue`、`src/composables/useSSE.ts`、旧 `StageView.vue`/`WorldStageView.vue`、过期 `deploy/server.py` 与错误 systemd 示例。
- 删除本机可再生产物：旧 `screenshots/`（约18MB）、`legacy/`（重复静态JS与旧未签名包，约2.6MB）、根旧日志/性能报告、旧审计运行日志与 Vite/Python 缓存。未触碰生产数据、主密钥、证书、生产备份、已安装插件源或签名官方 ZIP。
- 保留并纳入 Git：构建关键 `assets/app.css`、字体（含许可证）、背景 SVG，以及签名官方 Stage ZIP；没有机械删除兼容迁移测试仍在使用的 `server/store.py` 等夹具。

## 7. 1.0 发布门

主分支、统一版本 1.0.0、注释标签 `v1.0.0` 与构建产物；生产先备份再部署并验证健康/鉴权/页面；正式版含义是**第一个可对外使用的本地优先写作工作台版本**，不是对全部 ST 生态或所有并发/平台场景的完整性承诺。
