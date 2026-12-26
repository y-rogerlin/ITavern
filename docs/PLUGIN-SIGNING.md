# 原生插件发布者签名与信任根

适用：`backend/plugins.py` 管理的原生 `.itavern-plugin.zip`（包括 `stage` 与纯前端插件）。本机制回应 v2.2.0 审计 S-01 的“原生插件自声明哈希、无发布者信任根”；它不是运行时沙箱，已安装的插件后端及同源前端仍以 ITavern 进程/用户的权限运行。

## 策略

- **新装、重装、升级一律要求可信发布者签名**，不按插件 ID 或是否含后端区分。未签名、自签名、签名后改包均拒绝。
- **已安装的旧包继续加载、停用、重新启用。** 启动与 `enable` 沿用注册表和已安装文件的逐文件哈希校验，不回溯要求历史包带签名。因此升级核心不会让现役未签名的 `stage@2.0.1` 失活。
- **旧包不能被新策略重新安装。** 对现役未签名的 `stage@2.0.1` 再次上传/从目录安装，会返回 `400 signature_required`，原服务和文件保持不动。升级必须换成发布者签过名的新包。
- 信任配置缺失或损坏只阻止新的安装/升级并明确报错，不会阻止核心启动或现有插件加载。旧安装未被追溯认证；若需“只运行签名包”，管理员应停用、卸载并从官方目录重装已签名版本（卸载保留业务数据）。

## 签什么

`plugin.json` 的 `signature` 是标准 Base64 编码的 64 字节 Ed25519 分离签名，不放进 `files`，也不是 ZIP 整个容器的哈希。签名消息为：

```
itavern-plugin-manifest-v1\n
+ UTF-8(JSON(normalized_manifest_without_signature,
              sort_keys=true, separators=(",", ":"), ensure_ascii=false))
```

`normalized_manifest_without_signature` 是校验器实际使用的规范字段：`id`、`name`、`description`、`version`、`apiVersion`、`capabilities`、`backend`、`frontend`、`files`。`files` 中每个条目的 `path`、`sha256`、`size` 均受签名保护。域分隔前缀避免签名被挪作其他用途；原始 JSON 的空白、键顺序以及运行时不采用的未知扩展字段不在签名范围内。先验签清单，再逐文件校验长度/大小/SHA-256，并检查归档与清单集合一致。

签名格式错误（非标准 Base64、非字符串、长度不是 64 字节）返回 `invalid_signature`；格式正确但没有一枚固定可信公钥验证通过返回 `untrusted_signature`；没有 `signature` 字段返回 `signature_required`。这些客户端包错误均为 HTTP 400。公钥配置问题返回 HTTP 500：`plugin_trust_unavailable` 或 `invalid_plugin_trust_config`，并按失败关闭处理。

## 固定公钥

内置信任文件为 `backend/plugin-trust.json`，只含官方公钥，格式：

```json
{
  "version": 1,
  "keys": [
    {
      "id": "official-2026-12",
      "algorithm": "Ed25519",
      "publicKey": "<Base64(DER SubjectPublicKeyInfo)>"
    }
  ]
}
```

- `LIN_TAVERN_PLUGIN_TRUSTED_KEYS` 指向同格式的外部文件时，**替换**内置信任集，不会在内置公钥之外追加。环境变量指向缺失或损坏文件时失败关闭，不回退到内置钥。测试/自建发行可用它固定自己的发布公钥。
- `PluginManager(..., trusted_keys=<文件路径或已加载 Ed25519 公钥可迭代对象>)` 可编程覆盖；显式参数优先于环境变量。`validate_package(raw, trusted_keys=...)` 支持同类的临时测试注入。
- 每个信任包 1–32 枚公钥。验签依次尝试，任意一枚通过即接受，便于轮换：先把新公钥加入信任包并发布新版客户端，再用新私钥签包；旧包过渡期后移除旧公钥。不要在旧客户端未信任新钥时先撤掉旧公钥。
- `backend/plugin-trust.json` 必须随核心发行物一起部署；漏部署只影响新安装/升级，已安装插件仍按旧路径运行。

## 发布操作

发布私钥默认生成于仓库外 `~/.itavern-release/official-stage-ed25519.pem`（PKCS#8 PEM、无口令），仅对应公钥 `official-2026-12` 进入仓库。私钥应离线备份并限制访问：POSIX 密钥文件由 CLI 以 `0600` 创建，Windows 下放在当前用户主目录内依赖用户配置目录 ACL（Python `chmod` 不改变 Windows ACL），不要放到共享目录或 CI 日志。丢失私钥且无备份时，已固定该公钥的客户端无法验证用新钥签的包；需发布内置新公钥的新版核心。

```powershell
# 只需从仓库外生成一次；已有任一目标文件时拒绝覆盖
python tools/sign_plugin_package.py keygen --public-key backend/plugin-trust.json
# 输出 keyId、公私钥路径和公钥 SHA-256，不输出任何私钥字节

# 官方发行：设置发布私钥后打包；缺失/无效密钥直接失败
$env:LIN_TAVERN_PLUGIN_SIGNING_KEY = "$HOME/.itavern-release/official-stage-ed25519.pem"
python tools/package_stage_plugin.py --output plugin-packages/stage-2.0.1.itavern-plugin.zip
```

`--unsigned-dev` 是显式的不安全开发出口：只有未设置 `LIN_TAVERN_PLUGIN_SIGNING_KEY` 时才生成无签名开发包，官方信任根与任何正常信任配置都拒绝安装它。不要发布这种 ZIP。`tools/package_stage_plugin.py` 的 Python 构建函数同样默认要求签名，只有显式 `allow_unsigned=True` 才可产出无签名开发包。相同源码/签名钥下 Ed25519 与确定性 ZIP 输出稳定。

旧基线 ZIP 原本无签名；仓库中的 `plugin-packages/stage-2.0.1.itavern-plugin.zip` 已用上述命令和官方发布私钥重建为带签名发布包（清单含 64 字节签名，内置信任根可验证），新运行时不会再把无签名包当作可安装更新。若手头仍是旧的无签名 ZIP，新运行时会以 `signature_required` 拒绝把它装进全新数据目录；必须改用签名包。最终源码若有变更，发布/部署前仍须重新构建并更新发行校验和。已有安装无需重装即可继续运行。

## 验证

```powershell
python -m unittest backend.test_plugin_signing -v   # 信任边界、篡改/自签/无签名、旧装兼容、工具链
python -m unittest backend.test_plugins -v          # 签名夹具下的完整安装/更新/回滚/CLI 生命周期
python -m unittest plugins.stage.tests.test_stage -v
```

安全回归全部使用临时目录中的一次性发布测试密钥；内置信任根仅用发布私钥签发过的公开测试向量（静态前端、无可执行代码）验证。测试不读取发布私钥。`python tools/run_plugin_tests.py` 可跑插件后端全套；任何自行构建原生测试包的外部脚本都应改用测试公钥并通过 `LIN_TAVERN_PLUGIN_TRUSTED_KEYS` 信任，不能依赖 `--unsigned-dev` 的包被正式安装。
