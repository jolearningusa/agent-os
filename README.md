# Agent OS

Build and deploy a customizable agent operating system, adapting open-source
agent harnesses where they provide a strong foundation.

This repository's Agent OS is the project documented here. It is not Agno's
AgentOS product. Agno is cited only as an external completeness checklist.

## 名词表 / Glossary

工作区、模式（preset）、specialist、persona、上下文组装、Plugin 与 Harness plugin 等名词的统一用法：
[Agent OS 名词表](docs/glossary.zh-CN.md)。

## Research and architecture

- [Agent OS landscape and recommended architecture](docs/research/agent-os-landscape.md)
- [Agent OS reference architecture and component model](docs/research/agent-os-reference-architecture.md)
- [资源感知 Harness：三个产品方案（中文，待评审）](docs/research/resource-aware-harness-options.zh-CN.md)

## Local Harness Lab

- [Hermes 本地实验交付物与里程碑（中文，待评审）](docs/plans/local-harness-deliveries.zh-CN.md)
- [PR #10 评审与改进建议（中文，待评审）](docs/reviews/local-harness-deliveries-review.zh-CN.md)

- [L0a 决策与平台验证 ADR](docs/adr/0001-hermes-local-lab.zh-CN.md)
- [PR #15 L0a 产出检查报告（中文，待评审）](docs/reviews/pr15-l0a-verification.zh-CN.md)
- [PR #26 L04b 评审报告（中文，待评审）](docs/reviews/pr26-l04b-review.zh-CN.md)
- [PR #28 L02a 评审报告（中文，待评审）](docs/reviews/pr28-l02a-review.zh-CN.md)
- [PR #31 L02b 执行前预检评审报告（中文，已接受）](docs/reviews/pr31-preflight-review.zh-CN.md)
- [PR #33 L02b 沙箱探针评审报告（中文，已接受）](docs/reviews/pr33-sandbox-review.zh-CN.md)
- [PR #35 L02b mock 会话评审报告（中文，已接受）](docs/reviews/pr35-mock-session-review.zh-CN.md)
- [PR #41 L1 离线实例安装评审报告（中文）](docs/reviews/pr41-offline-install-review.zh-CN.md)
- [PR #44 合并分支清理评审报告（中文）](docs/reviews/pr44-branch-cleanup-review.zh-CN.md)

当前 L0b 配置契约可独立校验。本地平台为 macOS arm64 / Python 3.13，CI 目标为
Ubuntu x86_64 / Python 3.13.0；两者 wheel 哈希均已固定。以下安装仅用于校验工具环境。

```sh
umask 077
python3 -m venv .local/harness-lab/config-check-env
.local/harness-lab/config-check-env/bin/python -m pip install --require-hashes --only-binary=:all: \
  -r requirements-config.txt -r requirements-quality.txt
.local/harness-lab/config-check-env/bin/python scripts/check_harness_config.py configs/local-hermes.json
make check
```

推送和提交 PR 之前先把 `make check` 跑到通过。GitHub Actions
`.github/workflows/checks.yml` 的 `checks` 作业再执行同一命令。命令内容见
[质量门禁](docs/design/quality-gate.md)。

L1 首个 CLI 切片可检查已有本地输入（不下载、不安装、不启动）：

```sh
./scripts/harness doctor --config configs/local-hermes.json
```

输出为单条 JSON；`scope=offline-input-audit` 表示配置、固定平台、源码及离线 wheels
通过检查，不能据此认定运行时或模型已就绪。缺失配置检查 venv 时先完成上面的准备。
完整范围与后续步骤见 [doctor 设计](docs/design/local-harness-doctor.zh-CN.md)。

已有 L02a 工具与锁定 wheels 时，可离线安装一个全新实例：

```sh
./scripts/harness install --instance lab-a --config configs/local-hermes.json
```

安装到私有 `.local/harness-lab/lab-a/`，已有实例会被拒绝。成功仅表示环境已安装，
尚未启动 Agent；工具缓存缺失时不会自动下载。前提、失败清理与限制见
[离线安装设计](docs/design/local-harness-install.zh-CN.md)。

安装后，可用 `./scripts/harness up --instance lab-a` 执行合成启动验证并启动本地健康服务，
再用同一实例 ID 执行 `status` 和 `down`。范围和回滚方式见
[本地服务生命周期](docs/design/local-harness-lifecycle.zh-CN.md)。

字段与失败行为见 [本地配置契约](docs/design/local-harness-config.zh-CN.md)。
事件结构与离线校验见 [上下文事件契约](docs/design/local-harness-events.zh-CN.md)。

L02b 在已完成 wheel 准备的 macOS 14.4.1 上可运行实际沙箱与 Hermes 导入探针：

```sh
python3 scripts/check_hermes_sandbox.py --import-hermes
```

[运行边界、前提与验证范围](docs/design/hermes-sandbox-probe.zh-CN.md)。单独 import 模式不构造
Agent。已有离线 wheels 的同一环境可继续执行完整合成 mock 探针：

```sh
python3 scripts/check_hermes_sandbox.py --mock-session
```

[会话设计与验证](docs/design/hermes-mock-session.zh-CN.md)：构造真实 Hermes Agent、
执行 fixture 工具、调用真实 summary 辅助路径，检查三次请求的来源/发送/接收一致；
输出仅含哈希与元数据；`fixture_checks_passed` 只代表本机检查事实，验收另行记录。
[本机证据](docs/evidence/l02b-mock-session.json)已按新字段重跑，等待本次改动的独立复核。
当前不是正式 harness 启动器或查看器，也不包含 Ollama/真实模型质量验证。

## Vendor harnesses

Agent OS references external harnesses as pinned, auditable sources. Each vendor
harness is a replaceable adapter behind project-owned interfaces, not a public
contract.

### Hermes

- Fork: `jolearningusa/hermes-agent` (pinned in `harness.lock.json`)
- Role: experiential learning, skill lifecycle, scheduled tasks reference

### DeepSeek Harness (DSH)

- Fork: `jolearningusa/deepseek-harness` (pinned in `dsh.lock.json`)
- Submodule: `vendor/dsh`
- Role: call lifecycle, model streaming contract, and plugin architecture
  reference for the capability plane
- [DSH 子模块设计（中文，待评审）](docs/design/dsh-submodule.zh-CN.md)

Clone with submodules:

```sh
git clone --recurse-submodules https://github.com/jolearningusa/agent-os.git
```

If already cloned without submodules:

```sh
git submodule update --init --recursive
```

## Medical Agent development

- [医疗 Agent 开发设计（中文，待评审）](docs/design/medical-agent.zh-CN.md)
- [实施步骤与逐项验证计划（中文）](docs/plans/medical-agent-implementation.zh-CN.md)
- [医疗 Agent 设计合理性与可行性评审（中文）](docs/reviews/medical-agent-design-feasibility.zh-CN.md)

- [PR #5/#6 后续评估与小步修改建议（中文）](docs/reviews/medical-agent-followup.zh-CN.md)

## Contributing

- [Trunk-based development workflow](docs/development-workflow.md)
- [Repository instructions for coding agents](AGENTS.md)
- [agent_1 / agent_2 分工与 agent_2 评审操作规范（中文，待评审）](docs/agent-collaboration.zh-CN.md)
- [Agent 自我改进记录（中文，待评审）](docs/agent-self-improvement.zh-CN.md)
