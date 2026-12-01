# L02b 实际沙箱边界与 Hermes 导入探针

日期：2026-11-30。承接 [执行前预检](hermes-probe-preflight.zh-CN.md)。本切片验证运行
边界和源码导入。2026-12-01 的[真实 mock 会话切片](hermes-mock-session.zh-CN.md)
已补工具循环、上下文匹配及摘要辅助调用；本文保留 import 模式说明。

## 执行与信任边界

目标是既定 macOS Seatbelt 路径，使用 deny-default，禁止直接复用 L0a 的 allow-default
网络 canary。固定 macOS 14.4.1 和本机 Apple dyld-support.sb 哈希，导入该最小启动
规则（Cryptex 系统文件、根目录打开与 loader 操作）并开放独立 syscall 过滤；文件/网络/
Mach 操作仍受各自拒绝规则约束，不导入宽泛 system.sb。
可读路径仅为系统运行库、固定 Python、私有新 venv、固定 Hermes 源码及
合成只读 fixture 及项目 scripts；全局允许文件 metadata，文件内容读取仍按白名单。
仅私有 run/data 子目录可写，运行时与规则不可写；拒绝其他进程 process-info*、允许 self。允许执行固定 Python、fork 和 self signal，子进程继承沙箱；无任意命令入口。

网络仅开放父进程持有的一个 loopback TCP 监听端口。其他 TCP、UDP、Unix socket 和
Mach service lookup 拒绝。使用真实存活的阻断端点及合成文件，不以超时、服务不存在或
连接拒绝作为隔离成功。Mach lookup 先在父进程证明服务可达；子进程必须为权限拒绝。

启动入口在同一流程内重新校验源码及 wheel，失败不启动；从已校验本地 wheel 离线新建
临时 venv，不复用历史 pass 或旧执行环境。安装使用固定 uv、无索引/缓存/构建、哈希
约束；only-binary 单独用于禁止构建。运行环境清空继承的模型凭据、代理、用户 profile；
HOME/HERMES_HOME/TMPDIR 均指向 run/data 目录，使用 -I -B。不会下载任何东西。

先运行合成 canary：允许端口连接、私有目录读写、只读 fixture 读取；拒绝其他网络、
目录外读写、只读 fixture 写入、符号链接绕出及子进程越界。随后才使用同一 profile
尝试导入固定源码的 run_agent；不构造 AIAgent、不调用模型或真实工具。导入失败如实
记录类别，禁止用放开默认权限或忽略负例来让门禁通过。

## 证据与限制

结果只保存状态、计数、版本和 profile 哈希（路径规范化后），不输出路径、fixture
正文或原始 traceback。失败诊断仅写入忽略目录的 last-sandbox-error.log（0600），不提交原始 traceback；
由用户识别后删除，日志自动保留/清理仍由 L1/L3 实现。
新 runtime 为每次调用临时创建并清理；进程超时终止本探针拥有的进程组，不处理其他进程。
私有目录 0700，进程 umask 0077。无模型/患者数据、无共享存储迁移。

这不是生产隔离证明：系统 metadata 及根目录列表可见、同用户检查后篡改和完整工具授权仍是独立边界。
只关闭实际运行探针中明确证明的子项，不关闭 L02/L23/L36，也不进入 L1。真实模型仍不运行。
CI 使用无下载的纯逻辑回归；macOS canary 在本机单独运行并留证，Linux CI 不伪装通过。

## 运行和检查

在已完成预检下载的仓库根目录运行（不会联网安装）：

```sh
python3 scripts/check_hermes_sandbox.py --import-hermes
```

预期退出 0、status=pass、16 项 canary 断言匹配（新增进程信息、runtime/规则写入拒绝）、hermes_import.status=pass，且
model_calls=0 / fixture_checks_passed=false（历史 v1 证据字段为 full_L02_passed）。已有 wheel 目录混入 .DS_Store 等文件时仍失败：
由用户识别后移除无关文件，再重跑；脚本不自动删除、忽略或放宽白名单。

```sh
make check
```

CI 只运行可移植回归：预检失败不启动、系统规则漂移拒绝、端口/路径安全、超时/拒绝
不得算作权限阻断、仅终止自己进程组、诊断权限、凭据/代理不传给子进程。
原 13 项 import 本机结果见 [历史运行证据](../evidence/l02b-sandbox.json)，
当前 16 项及真实会话见 [mock 证据](../evidence/l02b-mock-session.json)。回滚为 revert 本切片；
不修改系统配置、用户 profile 或外部 harness 源码。下一切片复用该边界，运行真正
mock 会话并核对上下文与请求，不能把导入成功当作会话验收通过。
