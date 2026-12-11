# PR #64 Hermes 单轮 Ollama 探测评审

评审日期：2026-12-07。评审对象：[PR #64](https://github.com/jolearningusa/agent-os/pull/64)，
head `194db83f27ebe76d8599f127c563f1fd4593a4b2`，main 基线
`857298f2f53b4c40aa171cefffeaf7975ef7da00`。

结论：请求修改。固定回显验收存在假阳性（F1），修复后复审。当前评审为代码、离线回归及
确定性替身复核，未独立启动 Hermes、Ollama 或安装依赖。

## 核对结果

- 模型清单失败在启动 worker 前返回。单轮 HTTP 客户端限制目标、方法、模型、工具、流式和
  输出预算，发送之前记一次尝试并关闭重定向。Seatbelt 对进程另施加端口限制；完整真实路径
  的运行隔离验收仍由原计划承接。
- 父进程只发布筛选后的状态、计数和固定错误码。worker 退出前未回报时，请求数为未知。
  既有 inventory 的传输总时限问题不计作本切片新增问题。
- 作者报告真实推理一次、620 输入 token、2 输出 token。此次替身只验证验收判断。
- 独立 worktree 的 `git diff --check origin/main...HEAD` 通过，`make check` 通过，
  126 项测试，GitHub CI 通过。

## F1（中，必须修复）：提供方回显错误仍能通过

`scripts/hermes_ollama_worker.py` 只在 Hermes 最终文本不等于期望值时比较接收的
Ollama 消息正文。实际替身复核使用一个满足发送约束的请求，在伪造客户端中令提供方返回
`content="5"`、`finish_reason="stop"` 和合法用量，令 Hermes 替身返回
`final_response="4"`。worker 输出 `status="pass"`。因此检查无法证明同一回复
在提供方响应和 Hermes 最终输出之间保持一致。

建议先独立检查 Ollama 回显，再独立检查 Hermes 最终文本。新增 worker 层回归，分别覆盖
提供方错误而 Hermes 正确、提供方正确而 Hermes 错误以及两边均正确；失败仍保留已消耗的
一次尝试计数。负责人为 agent_1，在 #64 回应。

L20 多轮、64K 容量及 L23 完整隔离均须另行留证。
