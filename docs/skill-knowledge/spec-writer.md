# spec-writer：agent-os 知识来源

供共享 skill spec-writer（`llm-agents/shared/skills/spec-writer/SKILL.md`）的
知识收集步骤读取。只记录本仓库特有的来源；跨仓库通用的内容放在 llm-agents。

## 规格放在哪里、用什么语言

- 设计文档放在 `docs/design/`，中文，文件名 `<主题>.zh-CN.md`。
- DeepSeek Harness（DSH）相关规格放在 `docs/dsh_specs/`，不放 `docs/design/`。
- 示例：C1 本地网页聊天设计 `docs/design/local-web-chat.zh-CN.md`（PR #72）、
  [L1 生命周期](../design/local-harness-lifecycle.zh-CN.md)。

## 验收编号与计划

- [本地交付计划](../plans/local-harness-deliveries.zh-CN.md) 定义里程碑、验收编号
  （L 加两位数字形式，以及 CHAT-01 形式）、前置条件和 PR 切片顺序。
- 规格只引用计划中已定义的编号；`scripts/check_docs.py` 会拒绝悬空编号。

## 检查与流程

- `python3 scripts/check_docs.py`：链接、锚点、验收编号、尾随空白。
- [自我改进记录](../agent-self-improvement.zh-CN.md)：开始前读“预防规则汇总”。
- PR 描述规则见根目录 `AGENTS.md` 的 “Pull requests”：先写人能读懂的 Summary，
  再附真实 CLI 输出或网页截图作为 Evidence。

## 架构约束

- 外部 harness（Hermes、DSH）只作为可替换适配器，规格中定义项目自有接口。
- 正文与私有数据的边界、日志不含正文、loopback 与本地鉴权：见 `AGENTS.md`
  “Architecture boundaries” 与计划中的 L43/L44。
- Web UI 技术栈沿用 jolearningusa/zhao5（FastAPI + Vue 3/Vite/TS），代码放在 `web-ui/`。
