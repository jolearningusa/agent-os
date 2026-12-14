# 基于 Agent 运行日志的大模型评估：学术与工业综述

整理日期：2026-12-14。状态：研究综述，不是已接受的设计。配套规格：
[AgentEval-Replay 规格](agent-eval-replay-spec.zh-CN.md)。

本文由另一个 LLM 生成的初稿改写而来。初稿里的每篇论文、arXiv 编号、会议、
数字和工业来源都在 2026-12-14 用网络检索逐条核对过；核对结果见文末
[引用核对表](#引用核对表)。凡是只核对到摘要、没有读到全文的说法，正文都写成
“摘要称”，不当作已验证的细节。

## 结论

1. 只看最终回答的评估不够：同一个正确答案可能来自错误的工具路径，换一次
   提示词就会失败。学术综述和工业工具都把评估分成三层：**最终回答**、
   **轨迹（工具调用序列）**、**单步决策**。
2. 用真实运行日志构建评测集已经是主流做法：从日志里切出“决策点”，冻结之前的
   上下文，只让候选模型生成下一步，这样不需要重放外部环境（TraceDance 的做法）。
3. LLM 裁判（LLM-as-a-Judge）可用，但必须校准：交换顺序消除位置偏差，并定期
   和人工标注比对一致性。
4. 对 agent-os 来说，DSH 的 JSONL 会话日志已经记录了每一步的模型输入、工具
   调用、工具结果和 Token 用量，足够作为评估的原始数据，不需要先接入
   OpenTelemetry。

## 1. 代表性工作

### A. 综述与评估分类

- **Survey on Evaluation of LLM-based Agents**（Yehudai 等，
  [arXiv:2503.16416](https://arxiv.org/abs/2503.16416)，2025-03 首发；修订版收录于
  [Findings of ACL 2026](https://aclanthology.org/2026.findings-acl.1330/)）。
  按能力（规划、工具调用、自我反思、记忆）、应用领域基准、通用 Agent 基准和
  评估框架四个方面梳理 Agent 评测；修订版指出成本效率、安全、鲁棒性以及
  细粒度、可扩展的评估方法仍是空白。
- **Evaluation and Benchmarking of LLM Agents: A Survey**（Mohammadi 等，SAP，
  [arXiv:2507.21504](https://arxiv.org/abs/2507.21504)，KDD 2025，
  DOI [10.1145/3711896.3736570](https://doi.org/10.1145/3711896.3736570)）。
  提出二维分类：评估目标（行为、能力、可靠性、安全）× 评估过程（交互方式、
  数据集、指标计算、工具）。同时强调企业场景常被忽略的问题：按角色的数据
  访问、可靠性保证、长程交互和合规。初稿列出的“调用必要性准确率、工具选择
  准确率、参数匹配度”三项指标没有在全文中核对到，本文不再归给该论文，而作为
  通用指标在规格中定义。

### B. 从真实日志构建基准集

- **TraceDance: An Automated System for Building Agent Behavior Benchmarks from
  Real-World Agent Deployment Traces**（Min 等，
  [arXiv:2609.33295](https://arxiv.org/abs/2609.33295)，
  [代码](https://github.com/ZhishanQ/TraceDance)）。开发者用自然语言描述想测的
  **不良行为**（例如泄露机密、无依据的断言），系统在部署日志里找到出现该行为的
  位置，在它**之前**切断，让候选模型生成下一轮，再用针对该行为的评分标准打分，
  不需要重放外部环境。摘要称：构建了 107 个基准、4,125 个实例，95.3% 的构建
  请求得到满足，前沿模型平均只通过约 27% 的实例；作者特别说明这不是部署中
  不良行为的发生率，只代表选定决策点上的表现。初稿把它描述成通用的“下一步
  动作平行打分”，实际重点是针对指定行为的定向测试。
- **Production-oriented evaluation and testing of LLM-based agents: A systematic
  literature review**（Jiménez-Bravo 等，
  [Information and Software Technology, 2026](https://www.sciencedirect.com/science/article/pii/S0950584926003794)，
  [复现包](https://zenodo.org/records/20583928)）。综述 88 篇面向生产环境的研究：
  61% 的评估是自动化的，但只有 9% 接入了 CI/CD；88 篇中只有 5 篇同时使用客观
  指标、LLM 裁判和人工评估。初稿称它总结了“失败 Trace 自动转为回归用例”的方法，
  核对到的摘要没有这样写，本文不采用这一说法。
- **τ-bench**（Yao 等，[arXiv:2406.12045](https://arxiv.org/abs/2406.12045)，
  ICLR 2025）。初稿未收录，此处补充：用最终数据库状态而不是对话文本判定成功，
  并提出 pass^k（同一任务独立运行 k 次全部成功的概率），专门衡量非确定性下的
  可靠性。论文报告 gpt-4o 级别的函数调用 Agent 完成不到一半任务，零售领域
  pass^8 低于 25%。规格中的重复运行与可靠性指标采用这一定义。

### C. 轨迹归因与证据评估

- **Long-Horizon Agent Trajectory Attribution: A Unified Benchmark and
  Fine-Grained Annotation Framework**（Chen 等，
  [arXiv:2608.06909](https://arxiv.org/abs/2608.06909)，2026-08）。把不同来源的
  轨迹映射到统一的组件结构，为每条轨迹标注主要归因组件，并在适用时标注攻击链
  和执行链；定义了“主要归因定位”和“归因链恢复”两个任务，基线方法包括增量
  贡献和组件级留一扰动。
- **Agent-as-a-Judge: Evaluate Agents with Agents**（Zhuge 等，
  [arXiv:2410.10934](https://arxiv.org/abs/2410.10934)，ICML 2025）。用 Agent 去
  评判 Agent，对中间步骤给出反馈；在 55 个代码生成任务（DevAI，365 条分层需求）
  上，作者报告其可靠性接近人工评估、明显优于普通 LLM 裁判。
- **EVIDENT: Evaluating Evidence Grounding in GUI Agents**
  （[arXiv:2611.20488](https://arxiv.org/abs/2611.20488)）。裁判先从截图中提取可观察
  证据，再把 Agent 的断言对应到证据上；答案正确但无法核实也算失败。
- **Grounded but Not Immune: Confirmation Bias in Agent-as-a-judge**
  （[arXiv:2611.05662](https://arxiv.org/abs/2611.05662)）。会自己调用工具查证据的
  裁判仍可能被一条错误线索带偏。这提醒我们：给裁判看的证据要由评估系统选取并
  直接放入上下文，而不是完全交给裁判自行检索。
- **ATBench: A Diverse and Realistic Agent Trajectory Benchmark for Safety
  Evaluation and Diagnosis**（[arXiv:2604.02022](https://arxiv.org/abs/2604.02022)，
  2026-04）。1,000 条轨迹（503 条安全、497 条不安全），平均 9.01 轮、3.95k Token，
  按风险来源、失败模式、实际危害三个维度分类，并用“长上下文延迟触发”协议模拟
  多阶段出现的风险。Hugging Face 上公开的数据集版本是 500 条，与论文数字不同。
  初稿称它“揭示了通用大模型在识别工具描述注入和过度授权调用上的盲区”，摘要
  没有这样写，本文不采用。
- **已删除：** 初稿中的 *Evidence-Grounded Evaluation of Agent Trajectories*
  （“ICLR 2027 under review”，“Pass Recall 从 63.8% 提升到 70.2%”）在 OpenReview
  和网络检索中都找不到，标题和数字均无法核实，视为不可信引用。它想支持的观点
  （把关键证据直接放进裁判上下文更可靠）由上面的 EVIDENT 和确认偏差论文部分
  支撑，规格中作为设计选择而不是已证实的结论。

### D. LLM 裁判的偏差

- **Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena**（Zheng 等，
  [arXiv:2306.05685](https://arxiv.org/abs/2306.05685)，NeurIPS 2023）。系统研究了
  位置偏差、冗长偏差和自我偏好偏差；强裁判与人类偏好的一致率超过 80%，与人类
  之间的一致率相当。规格中的“交换顺序各判一次、结果翻转记为平局”来自这一
  工作。

### E. 工业实践

| 来源 | 核对到的做法 |
|---|---|
| [LangSmith 评估文档](https://docs.langchain.com/langsmith/evaluation-approaches)、[轨迹评估](https://docs.langchain.com/langsmith/trajectory-evals)、[Trajectories 功能介绍](https://www.langchain.com/blog/langsmith-trajectories-tracing) | 评估对象分为最终回答、单步、轨迹三类；开源 `agentevals` 提供轨迹匹配和 LLM 裁判；离线数据集评估与线上采样评估分开。 |
| [Langfuse：Agent 评估指南](https://langfuse.com/resources/engineering/ai-agent-evaluation)、[评估示例](https://langfuse.com/guides/cookbook/example_pydantic_ai_mcp_agent_evaluation) | 黑盒（最终回答）、玻璃盒（轨迹）、白盒（单步）三种方式；能用代码判定的用确定性检查，语义问题用 LLM 裁判，人工标注用来校准两者。 |
| [MLflow `mlflow.genai.evaluate`](https://docs.databricks.com/aws/mlflow3/genai/eval-monitor/concepts/eval-harness) | 输入数据集和一组 scorer；scorer 可直接读取 trace，修改 scorer 后对已存 trace 重新打分，无需重跑应用。 |
| [Datadog LLM Observability Experiments](https://docs.datadoghq.com/llm_observability/experiments/) | 把生产中的问题 trace 导入 Playground，换提示词、模型或参数重放，比较延迟、成本和质量；从标注过的 trace 构建版本化黄金数据集。 |
| [OpenTelemetry GenAI Agent Spans](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-agent-spans/) | 定义 `invoke_agent`、`execute_tool` 等操作名和 `gen_ai.usage.input_tokens` 等属性；该规范目前仍是 Development 状态。 |

初稿说三家工具“共同确立了三层黄金标准”，并列出几篇 2026 年博客标题；这些
标题没有找到。三层划分在 LangSmith 和 Langfuse 文档中确实存在，本文改为引用
真实文档。

## 2. 范式演进

| 范式阶段 | 核心做法 | 优点 | 局限性 |
|---|---|---|---|
| **1. 静态公开榜单**（MMLU、SWE-bench 等） | 在固定公开集上跑模型 | 零冷启动成本，横向对比方便 | **数据污染**与**饱和**（例如 OpenAI 已于 2026-02 停止报告 SWE-bench Verified，原因是测试缺陷和训练污染，见[报道](https://dev.to/jgnoncelogic/why-we-no-longer-evaluate-swe-bench-verified-59gc)与[记忆化研究](https://arxiv.org/abs/2506.12286)）；无法反映业务特有的工具 Schema 和提示词约束 |
| **2. 黑盒结果评估**（Outcome-only） | 只比较用户输入与最终回复 | 评估逻辑简单，不依赖内部实现 | **掩盖推理缺陷**：答案碰巧正确但路径错误，改动提示词就失败；无法定位出错的步骤 |
| **3. 灰盒轨迹评估**（Trajectory + Step） | 基于完整 trace，结合确定性规则与 LLM 裁判 | 同时覆盖结果正确性、工具顺序合规性和 Token/延迟效率 | 需要规范的 trace 记录、工具结果缓存或模拟、裁判偏差校准，以及多次运行以应对非确定性 |

## 3. 对 agent-os 的启示

- **数据已经有了。** DSH 每个会话写一份追加式 JSONL 日志，事件包括
  `request/header`（模型配置和工具 Schema）、`user/message`、
  `assistant/message`（含 `usage` Token 用量）、`tool/call`（原始参数字符串）、
  `tool/result`（含错误码）和 `turn/end`（结束原因）。这已经覆盖评估所需的
  全部字段，规格直接以它为输入。
- **先做单步回放。** 单步快照回放不执行任何工具，没有副作用，适合先比较
  DeepSeek 和本地 qwen3:8b。端到端回放需要工具沙盒，等沙盒服务就绪后再做。
- **日志里有真实个人数据。** 仓库规则禁止把真实个人数据放进评测数据集，所以
  评测集只能留在服务器上、经过脱敏，仓库里只放合成样例。
- **非确定性要量化。** 每个样本至少运行多次，报告 pass^k 和置信区间，而不是
  一次运行的通过率。

## 引用核对表

核对方式：2026-12-14 网络检索（本环境无法直接打开 arxiv.org，因此以检索到的
摘要页、会议页和镜像为准）。

| 初稿引用 | 结果 | 处理 |
|---|---|---|
| Yehudai 等，arXiv:2503.16416，“2025/2026” | 存在；2025-03 首发，修订版收录于 Findings of ACL 2026 | 补充正式出处 |
| Mohammadi 等，arXiv:2507.21504，2025 | 存在；KDD 2025；二维分类属实 | 三项工具指标未在全文核对到，不再归给该论文 |
| TraceDance，“arXiv 2026”，无编号 | 存在，arXiv:2609.33295 | 补编号；更正描述为针对不良行为的定向基准 |
| Production-Oriented SLR，IST 2026 | 存在；Jiménez-Bravo 等，88 篇研究 | 补作者与链接；删除未核实的“Trace 转回归用例”说法 |
| Chen 等，arXiv:2608.06909 | 存在；2026-08 | 描述与摘要一致，补充两个任务 |
| Evidence-Grounded Evaluation of Agent Trajectories，“ICLR 2027 under review”，63.8% → 70.2% | **找不到** | 删除；以 EVIDENT 和确认偏差论文替代并降级为设计选择 |
| ATBench，“Li 等”，arXiv:2604.02022，1,000 条 | 存在；1,000 条属实，三维分类属实 | 作者未核实，去掉作者名；删除未核实的“盲区”结论 |
| LangChain/LangSmith《LLM Evaluation Framework: Trajectories vs. Outputs》(2026) | 该标题**找不到** | 换成 LangSmith 真实文档 |
| LangFuse《How to Evaluate LLM Agents》 | 有对应指南 | 换成真实链接 |
| MLflow《LLM Agent Tracing》(2026) | 该标题**找不到** | 换成 `mlflow.genai.evaluate` 文档 |
| “通过 OpenTelemetry 采集嵌套 Span 树” | GenAI Agent Spans 规范存在，状态为 Development | 注明状态 |
| 新增 | τ-bench、Zheng 等、Agent-as-a-Judge、EVIDENT、确认偏差、Datadog、SWE-bench Verified | 补充真实来源 |
