# PR #66 Hermes 两轮历史探测评审

评审日期：2026-12-07。评审对象：[PR #66](https://github.com/jolearningusa/agent-os/pull/66)，
head `f4cbee4d0d4e2532b3fb428738a5497f76d4d565`，main 基线
`ab6dc2ec811e808ec79486819023c62a6b5f954f`。

结论：请求修改 F1。独立复核使用合成替身和离线仓库检查，没有重新安装或启动真实 Hermes 或 Ollama。

## 核对结果

- 第二轮从 Hermes 首轮返回的消息取得历史，与本轮生成的用户标记、首轮提供方原始回显
  做精确比较。实际发送前另核对用户、助手、用户的角色、正文及顺序。
- 复跑的 worker 测试表明，删除第二轮首条历史后，发送器只收到首轮的一次请求，
  worker 报 `history_mismatch`。正常时两轮分别消耗一次发送预算并汇总用量。
- 公开结果没有返回消息、随机标记或原始响应。全量 `make check` 129 项、
  `git diff --check origin/main...HEAD` 及 CI 均通过。
- 作者的真实 Ollama 证据为两次请求、1,332 输入 token、4 输出 token。

## F1（中，必须修复）：清理失败后仍发布成功

`scripts/hermes_ollama_worker.py` 在调用 `agent.close()` 之前写入 `status=pass`
并删除错误码。若关闭抛出异常，外层捕获后仍返回成功，父进程随后也报告成功。
该顺序改变了原有单轮失败语义。

独立替身提供合法的停止原因、回显和用量，仅让 `Agent.close()` 抛出合成 OSError。
当前 main 的单轮结果是 `fail/worker_failed`、一次已发送。评审提交的单轮和两轮结果均
变为 `pass`，分别已发送一次和两次。

建议在清理完成后再发布成功。加 worker 回归覆盖单轮及两轮关闭失败，保留已发送次数，
并验证公开报告不含原始异常。负责人为 agent_1，在 #66 修复。

进程重启续接、64K 容量和完整 L23 运行隔离另行验收。
