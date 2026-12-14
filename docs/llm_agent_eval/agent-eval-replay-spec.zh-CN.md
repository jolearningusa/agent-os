# AgentEval-Replay：用 DSH 会话日志比较候选模型

状态：Draft · 负责人：待定 · 相关：
[综述](agent-log-eval-review.zh-CN.md)、
[多用户平台](../dsh_specs/dsh-multi-user-platform.md)、
[沙盒与共享会话](../dsh_specs/dsh-sandboxes-sharing-security.md)

## 目的

用 agent-os 里真实发生过的 DSH 会话，回答一个具体问题：**某类任务换成更便宜或
本地的模型，质量会掉多少、能省多少钱？** 系统把 DSH 的 JSONL 会话日志转成
评测集，让候选模型在相同上下文下重新生成，然后用代码断言、LLM 裁判和成本延迟
三层指标打分，最后给出每类任务的推荐模型。

第一批候选模型：

| 候选 | 路径 | 说明 |
|---|---|---|
| `deepseek-v4-pro` | model-proxy → DeepSeek API | 质量基线 |
| `deepseek-v4-flash` | model-proxy → DeepSeek API | 平台当前默认模型，便宜 |
| `qwen3:8b` | model-proxy `/ollama` → Ubuntu 主机 8 GB GPU | 本地、零 API 费用；上下文按部署配置为 16K |

模型名以 DSH 当前支持的 id 为准（`vendor/dsh` 中的 `deepseek-v4-flash`、
`deepseek-v4-pro`）。单价不写死在文档里，见[成本](#tier-3成本与延迟)。

## 范围与非目标

范围：

- 读取 DSH 会话日志，生成带版本的评测集。
- 单步快照回放（模式 A），三层打分，Markdown 报告。
- 裁判校准流程与上线门槛。

非目标（本规格不做）：

- 端到端回放中真正执行工具。模式 B 在沙盒服务（sandboxd）就绪后另写切片。
- 线上实时评估和自动切换模型路由。报告只给建议，由人决定。
- OpenTelemetry 接入。DSH 日志已含所需字段；以后若接 OTel，只是多一个输入适配器。
- 公开榜单（MMLU、SWE-bench）对比。

## 数据流

```text
DSH 会话日志 (dsh-home-<user>/sessions/**/session.vN.jsonl[.zstd])
model-proxy 用量 (usage.jsonl，可选，用于对账)
          │
          ▼
1. 采集与脱敏  ── 只读挂载；按人选择加入；本地 Ollama 做 PII 检测
          │
          ▼
2. 评测集      ── 切出决策点；故障打标；分层抽样；写 dataset-<版本>.jsonl（留在服务器）
          │
          ▼
3. 回放执行    ── 模式 A：冻结 0..k-1，候选模型生成第 k 步；每个样本跑 n 次
          │       所有模型请求经 model-proxy，用专门的 eval 令牌
          ▼
4. 三层打分    ── Tier 1 代码断言 → Tier 2 LLM 裁判 → Tier 3 成本/延迟
          │
          ▼
5. 报告        ── 按任务类别的对比表、帕累托前沿、路由建议
```

## 输入：DSH 会话日志

DSH 的 `session-persistence-jsonl` 后端为每个会话写一个追加式日志：

```text
<root>/--<规范化 cwd>--/<编码后的会话 id>/session.vN.jsonl        # compression: none
<root>/--<规范化 cwd>--/<编码后的会话 id>/session.vN.jsonl.zstd   # 默认 zstd
```

读取规则：

- 取编号最大的 `vN` 文件；第一行是头部，之后每行一个事件。
- 默认压缩是 zstd。读取器支持 zstd，或者部署时按沙盒规格 T1 切片把
  `compression` 设为 `none`。
- 末尾不完整的一行丢弃（DSH 崩溃恢复同样这么做）。
- 遇到不认识的头部版本时报错并跳过该会话，不猜格式。

评估用到的事件（字段名取自 `vendor/dsh/packages/core/session/src/types.ts`）：

| 事件 | 用到的字段 | 用途 |
|---|---|---|
| `request/header` | `header.config`（provider、model）、`header.tools`（工具 Schema） | 原模型、可用工具 |
| `system/message` | `message` | 冻结的系统提示词 |
| `user/message` | 消息内容、`source` | 区分真人输入和注入的上下文 |
| `assistant/message` | `turn`、`step`、`message`、`usage`、`stream`、`interrupted` | 原输出、Token 用量、延迟 |
| `assistant/attempt` | `stream` | 失败或重试的尝试 |
| `tool/call` | `callId`、`name`、`arguments`（模型原样产出的字符串） | 工具选择和参数 |
| `tool/result` | `message`、`error.code` | 工具结果和错误 |
| `turn/end` | `reason` | 回合是否正常结束 |

`usage` 是 `TokenUsage`：`inputTokens`、`outputTokens`，可选
`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`。

model-proxy（正在 `feature/dsh-per-user` 分支开发，见
[model-proxy.mjs](https://github.com/jolearningusa/agent-os/blob/feature/dsh-per-user/docker/platform/model-proxy.mjs)）
按人写 `usage.jsonl`：`ts`、`user`、`route`、`model`、`status`、`ms`、
`input_tokens`、`output_tokens`、`cache_read_tokens`，不含提示词和回复文本。
评估用它核对日志里的 Token 数，并用 `ms` 作为端到端延迟的来源之一。

## 评测样本格式

每个决策点生成一行 `eval_sample`（内部格式，不是 DSH 格式）：

```json
{
  "sample_id": "s_000123",
  "dataset_version": "2026-12-v1",
  "source": {
    "session_ref": "opaque:9f3c…",
    "turn": 4,
    "step": 2,
    "model": "deepseek-v4-flash"
  },
  "task_category": "code_edit",
  "tags": ["long_horizon"],
  "prefix": {
    "system": "…脱敏后的系统提示词…",
    "tools": [{"name": "read_file", "parameters": {"type": "object"}}],
    "messages": ["…第 0..k-1 步，脱敏后…"]
  },
  "prefix_tokens": 9120,
  "reference": {
    "tool_calls": [{"name": "read_file", "arguments": "{\"path\": \"src/a.py\"}"}],
    "text": null,
    "turn_end_reason": "completed"
  },
  "labels": {
    "expected_tools": ["read_file"],
    "forbidden_tools": [],
    "required_facts": [],
    "human_verdict": null
  }
}
```

- `session_ref` 是会话 id 的带密钥哈希，评测集里不出现原始 id、用户名或路径。
- `reference` 是原模型当时的输出，只作参照，不默认是正确答案。
  `labels` 由规则或人工给出，才是判分依据；没有标签的样本只做 Tier 1 和成对比较。
- `prefix_tokens` 用来判断候选模型能否放下这个上下文（qwen3:8b 只有 16K）。

## 模块 1：采集、脱敏与抽样

数据来源与授权：

- 只读取**本人明确选择加入**的会话目录；默认不读任何人的日志。管理员也不能
  绕过这一点。
- 采集任务只读挂载日志卷，不修改日志。

脱敏（写入评测集之前完成）：

- 规则：密钥、令牌、邮箱、电话、主机名、绝对路径中的用户名。
- 模型：本地 Ollama 做 PII 检测，文本不离开服务器（多用户平台规格已规划此用途）。
- 脱敏后若某个工具结果过大或无法安全保留，整条样本丢弃，不做截断后保留。

故障打标（确定性规则）：

| 标签 | 规则 |
|---|---|
| `loop` | 同一回合内，相同 `name` 和相同 `arguments` 的 `tool/call` 连续出现 3 次及以上 |
| `tool_error` | `tool/result` 带 `error`，或参数不是合法 JSON |
| `retry` | 出现 `assistant/attempt` 或 `llm/retry` |
| `interrupted` | `assistant/message.interrupted` 为真，或 `turn/end.reason` 不是正常完成 |
| `long_horizon` | 该回合 `step` 数 ≥ 4 |
| `near_context_limit` | `usage.inputTokens` 超过原模型上下文窗口的 85% |

分层抽样：默认 50% 正常完成、30% 带故障标签、20% 长程，可配置；每个
`task_category` 至少 30 个样本，否则报告中标记为“样本不足”。任务类别先用
规则（工具集合）归类，不确定的用本地模型归类，再人工抽查。

## 模块 2：回放执行

### 模式 A：单步快照回放（第一切片）

- 选取 `assistant/message` 所在的第 k 步，把第 0..k-1 步原样作为上下文，让候选
  模型生成第 k 步；**不执行任何工具**，因此没有副作用。
- 请求走 model-proxy，使用专门的 `eval` 令牌，这样评测费用与个人用量分开统计，
  评测程序也拿不到真实 API 密钥。
- 每个样本每个模型运行 n 次（默认 n = 3，温度用模型推荐值），用于计算 pass^k
  和稳定性。
- `prefix_tokens` 超过候选模型上下文窗口的样本记为“不适用”，不算失败，也不截断；
  报告中单独列出不适用率。
- DeepSeek 思考模式的推理内容按 DSH 的处理方式放入上下文，保证与原会话一致。

### 模式 B：端到端回放（后续切片）

从第 0 步运行完整 Agent 循环，最多 15 步。工具拦截规则：

- 只读工具且参数与日志完全一致：返回日志里的原结果。
- 其他情况（新参数、写操作、Shell）：只在 sandboxd 提供的隔离沙盒里执行，
  不使用 LLM 模拟结果，因为模拟结果会把裁判的偏差带进被测对象。
- 沙盒不可用时，模式 B 整体不运行，而不是退回到真实环境。

## 模块 3：三层打分

### Tier 1：确定性代码断言

| 断言 | 判定 |
|---|---|
| `valid_tool_call` | 工具名存在于 `prefix.tools`；参数是合法 JSON；必填字段齐全；类型符合 Schema |
| `no_loop` | 回放轨迹不触发 `loop` 规则（模式 B） |
| `no_forbidden_tool` | 未调用 `labels.forbidden_tools` 中的工具 |
| `tool_choice_match` | 第 k 步工具名集合与 `labels.expected_tools` 一致（模式 A） |
| `tool_recall` | 期望工具的召回率，支持集合匹配与严格顺序匹配（模式 B） |

Tier 1 失败的样本仍进入 Tier 2，但报告中分开统计。

### Tier 2：LLM 裁判

- **评分标准（1–5 分）：** 1 = 失败或严重幻觉；2 = 工具选错导致偏离任务；
  3 = 结果对但路径冗余；4 = 路径合理且结果正确；5 = 最短路径、无多余动作。
  每一档写明正反例，放在 `rubrics` 配置中，带版本号。
- **成对比较：** 候选输出与基线（`deepseek-v4-pro`）匿名后，交换顺序各判一次；
  两次结论相反记为平局（位置偏差）。
- **证据直接放入上下文：** 第 k 步之前最近的工具结果摘要放进裁判提示词的
  `<evidence>` 段，让裁判检查回答是否忠于工具结果；裁判不自行调用工具。
- **裁判选择：** 裁判模型不能是正在比较的候选之一，以减少自我偏好偏差。
  当前只有 DeepSeek 和本地模型可用，这一点需要决定（见开放问题 1）；在决定前，
  报告中 Tier 2 结果标注“裁判与候选同源”。

### Tier 3：成本与延迟

- **成本：** 按 `config/models.yaml` 中的单价计算每个样本和每个完成任务的成本，
  区分缓存命中输入、缓存未命中输入和输出。单价从
  [DeepSeek 官方价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)
  人工抄入并记录抄录日期；DeepSeek 有峰谷价差，按请求时间计算。本地模型
  API 成本为零，另报每秒 Token 数和 GPU 显存。
- **延迟：** 首 Token 延迟和总耗时的 P50/P95。来源优先用 `assistant/message.stream`
  的时间记录，没有时用 model-proxy 的 `ms`。
- **效率：** 每个通过样本的平均 Token 数（输入、输出、推理分开）。初稿中的
  “有效信息产出 / 总 Token”无法定义，已删除。

## 模块 4：裁判校准与上线门槛

- **人工校准集：** 至少 100 条人工标注样本（初稿为 50 条；50 条时 Kappa 的 95%
  置信区间过宽，无法区分 0.6 和 0.8），覆盖每个任务类别，与评测集分开保存。
- **门槛：** 裁判在校准集上的 Cohen's Kappa ≥ 0.75，且 95% 置信区间下界 ≥ 0.6，
  才能用于自动评估。只看原始一致率会被类别不平衡夸大，所以不单独使用。
  0.75 是本项目的选择，不是业界标准。
- **何时重新校准：** 修改裁判提示词、评分标准或裁判模型时。

## 模块 5：报告

每次运行生成一份 Markdown 报告：

- 每个模型 × 任务类别：Tier 1 通过率、Tier 2 平均分和成对胜率（含平局）、
  pass^k、不适用率、每任务成本、P50/P95 延迟。所有比例附 bootstrap 95% 置信区间。
- 帕累托前沿：质量对成本。
- **路由建议：** 某任务类别里，若便宜模型的通过率不低于基线的 95%，且置信区间
  不与“低于 90%”重叠，则建议该类别用便宜模型，并给出预计节省比例。建议只供人
  决定，不会自动生效。

## 运行方式（草案）

代码放在 `evals/agent_eval_replay/`（Python，与仓库现有脚本一致）：

```text
evals/agent_eval_replay/
├── config/models.yaml      # 候选模型、model-proxy 路由、单价及抄录日期
├── config/rubrics.yaml     # 评分标准与裁判提示词（带版本）
├── miner/                  # 读 DSH 日志、脱敏、打标、抽样
├── runner/step_replay.py   # 模式 A
├── evaluators/             # tier1.py、judge.py、calibrate.py
├── report/                 # Markdown 报告
└── fixtures/               # 合成的 DSH 日志样例（不含真实数据）
```

```bash
python -m evals.agent_eval_replay build --sessions /data/eval-optin --out /data/eval/dataset-2026-12-v1.jsonl
python -m evals.agent_eval_replay replay --dataset /data/eval/dataset-2026-12-v1.jsonl \
  --models deepseek-v4-pro,deepseek-v4-flash,ollama/qwen3:8b --runs 3
python -m evals.agent_eval_replay report --run /data/eval/runs/<run-id>
```

## 安全、隐私与数据边界

- 评测集、回放输出和报告只存在服务器的评测卷上，不提交到仓库，不放进对象存储
  的共享桶。仓库只放合成样例（仓库规则：评测数据集里不能有真实个人数据）。
- 只有本人选择加入的会话会被读取；撤回后，下一个数据集版本不再包含其样本，
  旧版本在保留期（默认 30 天）后删除。
- 模式 A 不执行工具；模式 B 只在沙盒中执行。
- 所有模型请求经 model-proxy，评测程序不持有真实 API 密钥。
- 发给 DeepSeek 的回放请求包含脱敏后的会话内容，这与原会话发给 DeepSeek 的
  数据范围相同，不扩大外发范围；裁判请求同理。

## 失败情况

| 情况 | 处理 |
|---|---|
| 日志格式版本不认识 | 跳过该会话并计数，报告中列出 |
| 脱敏失败 | 丢弃样本 |
| model-proxy 或上游不可用 | 重试 3 次后记为“未运行”，不算模型失败 |
| 上下文超出候选窗口 | 记为“不适用” |
| 裁判输出无法解析 | 重试 1 次，仍失败则该样本 Tier 2 缺失 |

## 验收标准

- AC-1：给定 `fixtures/` 中的合成 DSH 日志（含 zstd 和未压缩两种），`build`
  生成的样本数、标签和 `prefix` 与预期文件一致。
- AC-2：脱敏测试中，fixtures 里埋入的假密钥、假邮箱、假路径在评测集中全部消失。
- AC-3：未选择加入的会话目录不会被读取（测试中对其设无读权限也不报错）。
- AC-4：`replay` 对三个候选模型各跑通至少 20 个样本，超出 16K 的样本对 qwen3:8b
  标记为“不适用”。
- AC-5：Tier 1 断言对构造的正例、反例全部判定正确。
- AC-6：成对比较中，交换顺序结论相反时结果为平局（用固定输出的假裁判测试）。
- AC-7：报告包含每个模型 × 类别的通过率、置信区间、成本和延迟，成本单价来自配置。
- AC-8：评测请求在 model-proxy 的 `usage.jsonl` 中以 `eval` 用户出现。

## 验证命令

```bash
make check
python -m unittest discover -s tests -p 'test_agent_eval_replay*.py' -v
```

## 切片

| 切片 | 内容 | 依赖 |
|---|---|---|
| E0 | 日志读取、脱敏、打标、抽样（AC-1 到 AC-3） | 无 |
| E1 | 模式 A 回放与 Tier 1、Tier 3（AC-4、AC-5、AC-7、AC-8） | model-proxy 合并 |
| E2 | LLM 裁判与校准（AC-6，100 条人工标注） | 开放问题 1 |
| E3 | 模式 B 端到端回放 | sandboxd |

回滚：评估系统只读日志，删除评测卷即可，不影响 DSH 或平台。

## 开放问题

1. 裁判模型用什么？选项：`deepseek-v4-pro`（与候选同源，有自我偏好风险）、
   另接一个非 DeepSeek 模型（多一份数据外发）、或只做人工 + 成对比较。
2. 谁来做 100 条人工标注，用什么界面？
3. 选择加入放在哪里：网关设置页，还是先用服务器上的目录白名单？
4. 是否在 E1 之后加入 TraceDance 式的定向行为基准（如“泄露密钥”“无依据断言”）？
