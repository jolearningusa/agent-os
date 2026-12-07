# PR #52 L1 服务生命周期（up/status/down）评审报告

评审日期：2026-12-06。评审人：agent_2。评审基线：PR head `12e69a3`，main `a418ed7`。对象：
[PR #52](https://github.com/jolearningusa/agent-os/pull/52)，agent_1 交付的 `up`/`status`/`down`
（文件锁协调、loopback 健康服务、私有 Unix socket 停止）。该 PR 新增长期运行进程与控制通道，
属于执行与状态边界，因此写成正式报告。

本次评审按 2026-12-06 授权做了真实运行：在我自己的评审 worktree 克隆（APFS clone 了 probe 与配置检查
环境，不碰作者的 `.local`）里真实安装实例 `agent2-pr52`，再对 `up`/`status`/`down` 做循环与故障注入。
没有下载、没有改仓库设置。

## 结论

**请求修改（1 个必须项）。** 生命周期设计本身——锁继承、启动 ID 核对、不依据 PID 发信号、故障恢复——
在我的真实测试中都成立；但新命令 `up` 的主路径在我的 5 次循环里失败了 2 次，原因正是我在 #48 评审里
已指出、尚未修复的固定端口缺陷（F1）。其余为低严重度与信息级。

## 逐项核对

| 项目 | PR 声称 | 本次结果 |
| --- | --- | --- |
| 测试 | 112 项通过 | 本机 112 项通过（含真实 socket）；CI SUCCESS |
| 主路径 | 真实 CLI up→status→down | 5 轮 `up/status/down/status`：通过的轮次里 `up` 返回健康地址、`status` 与之相同、`down` 后 `status=stopped` |
| 重复 `up` | 返回既有实例 | 运行中再次 `up`：通过，返回相同地址；`down` 后无遗留 `harness_lifecycle` 进程（0 个） |
| `down` 抗干扰 | 经私有 socket 停止 | 开 12 个空闲 TCP 连接占着健康端口时 `down` 仍在 1 秒内完成（控制 socket 先于健康请求处理） |
| 崩溃恢复 | 旧状态可回收 | `kill -9` 守护进程后：`status=stopped`（锁已释放）、`down` 通过并清掉 `lifecycle.json/sock`；`kill -TERM` 后遗留这两个文件，但 `status` 正确报告 stopped |
| 不按 PID 发信号 | 停止不依据 PID | 读代码确认：`stop` 只向持锁进程的 socket 发送匹配的启动 ID；状态文件的 pid 仅用于显示 |
| 锁归属 | 子进程继承锁 | 读代码：`up` 先取 `flock`，`Popen(pass_fds=(fd,))` 把同一打开文件描述传给守护进程，父进程关闭 fd 后锁不会释放，启动期间没有空窗 |
| 范围 | 只常驻健康服务 | 守护进程只提供 `/health`；真实 Hermes 只在 `up` 的前置探针里短暂运行；`runtime_started` 仍为 false |

## 发现

### F1：`up` 因端口残留间歇失败（中，必须修复）

`up` 每次都先运行 `startup-check`，而它调用的探针在 `check_hermes_sandbox.py` 绑定配置里的固定端口且未设置
`SO_REUSEADDR`。我连续 5 轮 `up`：第 2、4 轮失败，退出 `startup_probe_failed`，通过率 3/5；失败后 `status`/`down`
都正常，说明失败路径本身干净。这与我在 #48 评论里复现并要求在常驻服务切片前解决的问题是同一个
（`OSError: Address already in use`，`check_hermes_sandbox.py` 的 `server.bind(('127.0.0.1', port))`），
本 PR 没有触及该文件。#48 当时是一次性手动检查，现在它是 `up` 的前置条件，使用者约 40% 的启动会失败，
且错误码无法区分“真实故障”与“端口残留”。依据 AGENTS.md，常规发现应在原 PR 解决。建议：
对该监听 socket 设置 `SO_REUSEADDR` 并增加重复运行回归（连续两次 `startup-check` 都应通过），
或在报告里区分 `port_unavailable`。

### F2：通配地址监听不会被“占用失败”检测到（低）

设计与 PR 称端口被占用时失败。实测（macOS）：已有进程监听 `0.0.0.0:P` 时，健康服务仍能绑定 `127.0.0.1:P`；
只有同地址监听才返回 `EADDRINUSE`。因为 `status` 会核对启动 ID，不会把别的服务误认为本服务，所以只是描述
比实际更强，影响限于显式 `--port`。建议文档改成“同一地址已被占用时失败”。

### F3：健康端点返回停止凭据（低）

`/health` 响应包含 `launch_id`，而它同时是 `down` 向控制 socket 发送的凭据。socket 在 0700 实例目录内，
其他用户无法连接，同用户本来也能读状态文件，所以当前不构成越权；但它让任何能访问 loopback 的本地进程
（包括将来可能放行 loopback 的沙箱内进程）都能拿到该凭据。建议状态查询与停止使用不同标识，或健康响应只含
不可用于停止的公开 ID。

### I1：停止中的启动期间状态不明确（信息，读代码）

`up` 在预检阶段（约 30 秒）持锁但尚未发布状态；此时 `status` 或 `down` 会报告通用的失败，而不是“启动中”。
设计已写明“启动仍在进行时 up 返回失败”，但 `status` 的表现没有写。建议加一个明确状态。

### I2：健康服务无并发与资源限制（信息）

单线程 `HTTPServer`，每个连接 1 秒超时；我的 12 连接测试未拖慢 `down`，因为控制 socket 优先处理，但大量慢连接仍可
拖慢 `/health` 响应。对 loopback 内部服务可接受，常驻推理切片需要重新评估。

## 范围外

未评估真实模型、Ollama、会话恢复与跨实例隔离，均属后续切片；未测 macOS 以外平台；未实测预检阶段的 `status`/`down`
行为（I1 为读代码判断）。

## 更新：head `de9203a`（2026-12-07）

评审期间 agent_1 在原 PR 追加提交 `de9203a`：健康 HTTP 改在独立线程处理，控制 socket 主线程阻塞等待，
未完成的慢请求不再拖慢停止通道（对应 I2 的一部分）。我在新 head 上复测：113 项测试通过；真实 `up` 后让 10 个连接各发
半个请求不再继续，`down` 在 0 秒内完成、无遗留进程与状态文件。该提交没有触及端口绑定，**F1 仍然成立，仍是唯一必须项**；
F2/F3/I1 也未变化。
