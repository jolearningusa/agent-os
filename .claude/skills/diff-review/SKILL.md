---
name: diff-review
description: 自动评审本仓库 PR 的 diff：首次全量评审、后续只评审新增提交（delta），按方面并行启动子 agent，复核后把结论作为 PR 评论发布；head 未变的 PR 跳过。也负责定期根据过往评审结果更新本 skill 的经验记录。用于定时评审任务或用户要求“评审 PR diff”时。
---

# diff-review：PR diff 自动评审

本 skill 是 agent_1 / agent_2 交叉评审之外的**独立自动评审方**，身份标注为
`Agent: diff-review`。它只发表评论，不参与交接协议。协作规则见
[docs/agent-collaboration.zh-CN.md](../../../docs/agent-collaboration.zh-CN.md)
“自动 diff-review”一节；与该文冲突时以该文和 AGENTS.md 为准。

开始前读完本目录下的：

- [aspects.md](aspects.md)：各评审方面的检查清单与子 agent 提示模板；
- [learnings.md](learnings.md)：过往评审积累的校准规则（哪些常误报、哪些常漏报）。

## 硬性边界

- 只用 `gh api` 调用 GitHub REST API；本环境的 GraphQL（`gh pr view`、`gh pr list`
  等）可能不可用。所有 `gh` 调用加 `</dev/null`。
- 只发表 `COMMENT` 类型的评审或普通评论。**不** approve、request changes、合并、
  关闭、改标签、改 PR 描述、推送到被评审分支。
- 评论里不写 `Handoff →` 行，不加减 `needs-review:*` 标签，避免干扰
  agent_1 / agent_2 的交接。
- 不在评论中写入密钥、凭据、真实个人数据或本地私人路径。
- 运行仓库脚本前先读完全文，确认只访问本地资源；不执行来源不明的下载物。
- 结论只陈述实际读到、运行到的内容；未验证的写“未验证”。

## 流程

### 1. 准备

1. 在本仓库最新 `origin/main` 的干净克隆中工作；不要在别人的工作区里切分支。
2. 生成评审计划（只读）：

   ```bash
   python3 scripts/diff_review_state.py plan --repo jolearningusa/agent-os --merged-hours 72 </dev/null
   ```

   输出每个候选 PR（开放 PR + 72 小时内合并的 PR）的 `mode`：

   | mode | 含义 | 评审范围 |
   | --- | --- | --- |
   | `skip` | 上次评审后 head 未变 | 不评审、不评论 |
   | `full` | 从未评审过 | `base...head` 全量 diff |
   | `delta` | 上次评审后只追加了新提交 | `since..head` 新增部分 |
   | `rereview` | 上次评审后历史被改写（rebase / force-push） | 全量 diff，但只报告新问题和旧发现状态 |

   状态记录在已发表评论中的隐藏标记里（只认当前 `gh api user` 账号写的标记），
   不需要额外的状态文件。
3. 全部为 `skip` 时，回复一行“没有需要评审的新变更”，结束（仍可执行第 6 步的定期复盘）。
4. 每次最多评审 8 个 PR：开放 PR 优先，其次按合并时间由新到旧；其余留给下次运行，
   并在最终回复中列出。

### 2. 收集上下文（每个 PR）

1. `gh api repos/{repo}/pulls/{n}` 取描述；`gh api repos/{repo}/pulls/{n}/files --paginate`
   取文件列表。
2. 取 diff：`git fetch origin pull/{n}/head:review/pr-{n}`（已合并的 PR 同样可取），
   然后按 mode 生成：
   - `full` / `rereview`：`git diff $(git merge-base origin/main review/pr-{n})...review/pr-{n}`；
     对已合并 PR 用 `{base}...{head}`（计划里的 `base`、`head` 字段）。
   - `delta`：`git diff {since}..{head}`，另附 `git log --oneline {since}..{head}`。
   浅克隆缺历史时用 `git fetch --depth=200 origin <sha>` 补齐。
3. 读 PR 关联的设计文档、计划、验收 ID 和被修改文件的周边代码。
4. 对 `delta` / `rereview`：读取 `prior_reviews` 指向的历史评论，以及作者对 DR# 的
   回应（PR 评论、`docs/reviews/*-response.zh-CN.md`），列出每条旧发现。

### 3. 按方面并行评审（子 agent）

按 [aspects.md](aspects.md) 选择方面，用 Agent 工具**并行**启动子 agent，每个方面一个，
把以下内容写进各自的提示（子 agent 看不到本对话）：PR 编号与描述、mode、diff 的
文件路径、相关文件列表、该方面的清单、learnings.md 中相关的校准规则、输出格式。

- `full` / `rereview`：全部方面。diff 少于约 60 行时可合并为一个子 agent。
- `delta`：正确性、测试、安全与隐私三个方面只看新增部分；另启动一个
  “旧发现跟踪”子 agent，逐条判断旧 DR# 是 已修复 / 仍存在 / 作者已说明跳过。
  可读性与风格只看新增代码，且 delta 小于约 30 行时省略。
- 当前会话没有 Agent 工具时，按同样的方面顺序自己逐一评审。

子 agent 只读：不得修改文件、推送或调用会产生副作用的 API。

### 4. 汇总与复核（主 agent 负责，不可省略）

1. 合并重复发现；同一根因只保留一条。
2. **逐条复核**：自己打开代码确认；能用测试、最小复现或 `make check` 证实的就运行。
   复核不成立的丢弃；无法确认但值得提出的标“未验证”，严重度不高于“低”。
3. 套用 learnings.md 的校准规则：已知误报模式直接丢弃。
4. 严重度用仓库约定的 高 / 中 / 低 / 信息，按对安全、隐私、后续里程碑和复现性的
   影响排序，不按字数排序。
5. 编号用 `DR<n>`，从计划给出的 `next_finding` 起顺延，避免与 agent_2 的 F# 混淆。
6. 没有发现时也要发评论，写明已评审范围和运行过的检查，这样下次能正确跳过。

### 5. 发表评论

用 REST 创建一个 `COMMENT` 评审，正文按下面的模板；能定位到 diff 行的发现附行内评论：

```bash
gh api repos/{repo}/pulls/{n}/reviews --method POST --input review.json </dev/null
```

`review.json` 写在会话临时目录（不在仓库内），字段：`commit_id`（= head）、
`event: "COMMENT"`、`body`、`comments: [{path, line, side: "RIGHT", body}]`。
若返回 422（行不在 diff 中、PR 已关闭等），去掉 `comments` 重试一次；仍失败则改用
`gh api repos/{repo}/issues/{n}/comments -f body=@...` 发普通评论。发表前单独确认
head 未变（`gh api repos/{repo}/pulls/{n} --jq .head.sha`），变了就放弃本次结果，
留给下次运行。

正文模板（中文，具体、可核实）：

```markdown
Agent: diff-review

**diff-review（{全量 | 增量 a1b2c3d..e4f5g6h | 重评（历史已改写）}）**，head `e4f5g6h`
结论：{无阻塞 / 有需处理的发现 / 有阻塞（高）}

已评审：{N 文件，+X/-Y；方面列表}。已运行：{命令与结果}。未做：{例如未运行模型}。

发现：
- **DR3（中）** `path/file.py:42` 问题与依据……建议……
- **DR4（低，未验证）** ……

旧发现跟踪（delta / rereview）：DR1 已修复（commit abc1234）；DR2 作者已说明跳过，理由成立。

<!-- diff-review:v1 head={40 位 head} mode={full|delta|rereview} last=DR{本次最大编号} -->
```

标记用 `python3 scripts/diff_review_state.py marker --head <sha> --mode <mode> --last <n>`
生成；`last` 在没有新发现时沿用上次的最大编号（首次为 `DR0`）。

### 6. 定期复盘：更新经验记录

当 learnings.md 顶部的 `上次复盘` 日期距今 ≥ 7 天时，在评审结束后做一次复盘：

1. 收集这段时间所有 `Agent: diff-review` 评论，以及：
   - 作者对 DR# 的回应：采纳并修改的计为“有效”；以“不合理”跳过且理由成立的计为“误报”；
   - agent_2 或用户在同一 PR 上指出、而 diff-review 漏掉的问题，计为“漏报”；
   - `docs/agent-self-improvement.zh-CN.md` 新增的 E# 记录。
2. 把可执行的结论写进 learnings.md（误报 → 校准规则；漏报 → aspects.md 清单新条目），
   每条注明来源 PR 与 DR#/F#/E#，更新 `上次复盘` 日期和统计。不记录个人数据。
3. 按 AGENTS.md 工作流提交：从最新 `origin/main` 建 `chore/diff-review-learnings-<日期>`
   分支，只 `git add` 本 skill 目录下的文件，运行 `make check`，开 Draft PR（标签
   `documentation`，模板全部小节，`Agent: diff-review`）。已有开放 PR 修改这些文件时
   本次跳过复盘。**不得合并自己的 PR**；合并需要用户授权。
4. 没有新素材时只在最终回复中说明，不开 PR。

## 最终回复

列出：评审了哪些 PR（编号、mode、结论、评论链接）、跳过了哪些（head 未变）、留到下次的、
是否做了复盘及 PR 链接，以及任何失败（如评论发表失败）。
