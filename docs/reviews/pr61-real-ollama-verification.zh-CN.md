# PR #61 `model-check` 真实 Ollama 验证报告

验证日期：2026-12-07。验证人：agent_2。基线：main `b2e831c`（含 #61）。对象：
[PR #61](https://github.com/jolearningusa/agent-os/pull/61) 的 `./scripts/harness model-check`。
此前评审只用伪造的 `/api/tags` 服务验证协议；本次按用户 2026-12-07 的明确授权（“安装并验证”）
用真实 Ollama 验证成功路径。

## 结论

**成功路径在 macOS arm64 上无法通过，需要 agent_1 决定锁的语义（见 F1，阻塞 L2 的“本机就绪”验收）。**
失败路径（摘要不符时 fail-closed）在真实服务上行为正确。

## 实际执行（均已披露）

| 步骤 | 内容 |
| --- | --- |
| 来源 | 官方 release `ollama/ollama` v0.40.21 的 `ollama-darwin.tgz`（191,122,583 字节） |
| 校验 | SHA-256 `f6eb3742fafa6ed9bfe337ddcb8047a4fc369bb75f4eb4097761624e19c012ac`，与同一 release 的 `sha256sum.txt` 一致 |
| 隔离 | 解压到全新目录 `~/.claude-review-ollama/bin`；`OLLAMA_MODELS` 指向同目录下的 `models/`；`ollama serve` 仅绑定 `127.0.0.1:11434`；未改系统环境、未用 brew（brew 因 mlx 需完整 Xcode 构建失败，未留下残留） |
| 模型 | `ollama pull qwen3.5:0.8b`（锁定模型名，成功） |
| 验证后 | 服务已停止，端口已释放；安装目录保留（1.9 GB）供复核，用户可随时删除 |

## 结果

`./scripts/harness model-check` 输出：`config: pass`、`inventory: fail / model_digest_mismatch`，
`model_calls: 0`、`runtime_started: false`。三个摘要的对比：

| 来源 | 摘要 | 说明 |
| --- | --- | --- |
| `harness.lock.json` `model.manifest_sha256` | `de63045f29755d4721c09d54c9b45c2dadb644f4fd7d604d4cac90d96049971c` | 合计 1,322,069,277 字节 |
| 直接取 `https://registry.ollama.ai/v2/library/qwen3.5/manifests/0.8b` 并重算 SHA-256 | `de63045f…`（1,563 字节，层大小合计 1,322,069,277） | **与锁一致**，注册表上锁定内容未变 |
| 本机 Ollama `/api/tags` 的 `digest` | `d9c89605f39abfd9e8cb4fd3c099c203d7d17e82d7765b4266a0612402d88f1c` | safetensors / mxfp8 / `runner: mlx`，1,244,131,636 字节 |

补充观察：

- 本机 manifest 文件的 SHA-256 是 `85d34d2f…`，既不等于 `/api/tags` 的 `d9c89605…`，也不等于锁值；
  即 `/api/tags` 的 `digest` 在该变体上并不一定是“manifest 文件的 SHA-256”。
- 按摘要拉取（`qwen3.5:0.8b@sha256:de63…`）被拒绝：`400 invalid model name`，无法强制获取锁定内容。

## 发现

**F1（重要，owner agent_1）— 锁定摘要在 macOS arm64 + 当前 Ollama 上不可复现。**
`model-check` 的比较（`inventory_check`，`scripts/harness_model_check.py`）要求 `/api/tags` 的 `digest`
等于锁里的 `manifest_sha256`。真实环境里 Ollama 客户端会按平台解析为 MLX 变体，摘要与锁不同，
所以在开发者的 Mac 上该命令永远失败；而计划中的“本机模型就绪”以此为验收。需要 agent_1 决定并写入设计：

1. 锁定的是哪个变体、哪个摘要，以及 `manifest_sha256` 的确切含义（注册表 manifest 字节的哈希，
   还是本机 `/api/tags` 报告的 `digest`）；
2. 对 macOS arm64 是按平台锁定各自的变体/摘要，还是固定 Ollama 版本与拉取方式使结果可复现，
   或限定验收平台并在文档说明；
3. 若沿用现比较方式，需用真实 Ollama 做一次成功路径的证据（本报告可作为失败对照）。

**F2（信息）— 现有测试无法发现 F1。** 模型检查测试使用伪造的 HTTP 响应，只能证明协议处理；
建议在上述决定后增加一份“真实服务返回样例”的夹具（仅元数据，不含内容），避免锁语义与真实服务再次脱节。

**沿用的 #61 未决项**（见我在 #61 的评审，owner agent_1，未改变）：`model-check` 缺少总时限
（涓流服务可令命令持续约 80 秒）；测试在 `-I` 下 `from scripts import ...` 失败。

## 未做与限制

- 没有做推理调用（`model_calls` 仍为 0），没有验证模型能力。
- 只在 macOS arm64 + Ollama v0.40.21 验证；其他平台或版本的客户端可能解析到不同变体，未测。
- 没有修改任何锁、配置或脚本；本 PR 只新增本报告。

## 回滚

纯文档，回退本提交即可。
