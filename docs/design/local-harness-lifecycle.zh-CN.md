# L1 本地合成服务生命周期

在完成离线安装后，从仓库根目录执行：

```sh
./scripts/harness up --instance l1-receipt-verification
./scripts/harness status --instance l1-receipt-verification
./scripts/harness down --instance l1-receipt-verification
```

up 使用现有 startup-check 完成真实 Hermes 合成会话和安装审计，然后启动项目自己的
常驻健康服务。健康服务只提供 loopback 的 /health，不对外提供推理接口。Ollama 接入、
常驻 Hermes 推理、会话保留和恢复由后续切片实现。

每个私有实例目录使用文件锁协调并发启动，锁在服务退出时释放。服务绑定后原子发布
启动 ID、进程 ID、端口、源码版本和配置哈希。status 向实际端点请求同一启动 ID。
up 默认使用操作系统分配的端口，可显式指定端口；占用时失败。重复 up 返回既有健康
实例。若锁已被占用但启动状态尚未发布，status 返回 starting，up 与 down 返回
instance_starting，可在首次启动结束后重试。down 此时不会取消前置检查。
端口冲突以 loopback 绑定是否被操作系统拒绝为准。合成探针允许回收刚关闭连接的
固定 TCP 端口，其监听仍会拒绝同一地址上已经活跃的服务。
启动失败清理本次子进程，后续 up 可回收旧状态。

down 通过实例目录内的 Unix socket 向持有锁的进程发送独立的停止凭据。
该凭据仅写入 0600 状态文件，健康端点只返回启动 ID。命令不依据
持久 PID 发信号。成功停止后保留安装收据、venv 与配置。旧状态在取得锁后才可回收。
健康请求在独立线程处理。即使客户端只发送部分 HTTP 请求，停止通道仍可响应。
回滚可先 down，再 revert 代码，安装数据继续保留。

停止请求通过校验后，服务在持锁期间原子发布 `stopping`，再关闭监听。
`status` 返回 `pass/stopping`，`service_running=false`。并发 `up` 返回
`instance_stopping`，并发 `down` 等待锁释放后完成清理。取得锁的控制命令保留
不含凭据的 `stopped` 标记并清理控制 socket。下一次 up 原子替换为 `starting`。
健康查询失败时重新读取阶段，并复核锁，区分退出竞态与服务仍在运行但不可达。
调用方应同时检查 `state=healthy` 和 `service_running=true` 来确认服务就绪。

恢复验证使用两个已安装实例。停止并重新启动 A 时，B 的健康端点与启动身份保持
不变，两个实例的安装记录与配置文件也保持不变。A 会获得新的启动身份。
这个检查覆盖服务和安装文件隔离。会话数据库隔离与消息恢复仍需真实推理路径验证。

验收使用真实本地 socket 验证健康、重复与并发启动、端口冲突、失效状态、失败回滚、
停止后不可达及其他实例仍可访问。macOS 另跑包含真实合成探针的完整命令闭环。
