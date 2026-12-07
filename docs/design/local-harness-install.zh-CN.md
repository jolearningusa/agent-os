# L1 离线实例安装

日期：2026-12-01。承接 [doctor](local-harness-doctor.zh-CN.md)，交付 L10/L11 的安装子项；
不关闭完整 L1，不启动 Hermes、Ollama 或模型。

```sh
./scripts/harness install --instance lab-a --config configs/local-hermes.json
```

## 输入与信任前提

显式调用 `install` 时，参数解析失败的 JSON 仍使用 `command=install` 和
`scope=offline-install`，并以退出码 1 和 `invalid_arguments` 报告错误。

通过实例参数/目录校验后，每次新安装重新执行 doctor；随后重新核对配置的规范化 hash、源码锁及 wheel 实际 hash，
不信任缓存的 pass。复用 L02a 已批准并安装到 probe 的 uv 0.13.8、managed Python
3.14.10 与 66 个已锁定 wheels；本命令没有下载功能，缺失即失败。
现有 bootstrap/managed Python 是本地信任前提，仅核对路径、版本与平台，不宣称重新
验证其原始压缩包或全部已安装工具文件的哈希。完整空机器 bootstrap 仍是后续工作。
不复用旧依赖 venv；每个实例从已校验 wheels 安装全新环境，禁止索引、sdist、构建、
extras、依赖解析和 Python 下载。源码继续引用固定 probe/source 缓存，不复制或修改；
正式启动时必须重审该源码，缓存变化不允许实例静默跟随升级。

## 目录、状态与失败

遵循 ADR 的 `.local/harness-lab/<instance-id>/`；id 为小写字母开头、最多 32 字符，
只含小写字母/数字/连字符，probe 和 config-check-env 保留。拒绝路径穿越、符号链接
祖先及非本人拥有/可被其他用户写入的父目录。父目录可保留已有权限，不修改旧目录。
创建实例目录时使用原子 mkdir，0700；配置、requirements 与安装 receipt 为 0600。

先占用最终实例路径，再在该路径创建 venv，避免移动 venv 破坏绝对路径。
创建中写 installing receipt，依次创建新 venv、离线按精确哈希安装、执行已有
installed-runtime 审核；全部通过才原子替换为 installed receipt。
installed 仅表示依赖环境安装完成；runtime_started=false、model_calls=0。
receipt 保存固定 commit、规范化配置与文件 hash、requirements 文件 hash、
共享 Python 可执行文件 SHA-256、包数和工具版本。安装结束前复核这些文件及 venv
解释器指向。未来启动入口复用同一校验函数，并从受信工具链配置确定预期解释器路径。
旧 receipt 缺少新字段时校验失败。可用新实例 ID 重新安装，旧实例保留。
可执行文件哈希用于发现本地漂移，覆盖范围为文件本身。

现有实例一律拒绝，不覆盖、不自动重装或删除；两次并发争用同 id，只有 mkdir 成功者
拥有清理权。普通失败、超时、Ctrl-C/SIGTERM 清理本次创建的目录；子命令只终止自身
拥有的进程组。SIGKILL/断电可能留下 installing 目录；下次拒绝并要求识别后处理，
自动恢复由后续 L11/L12 切片提供。不删除共享 probe、其他实例、Ollama 或系统 Python。

uv 与 Python 子进程使用空白名单环境、实例自己的 HOME/TMPDIR；不继承密钥或代理。
Git 查询在审核函数自身固定环境，直接调用 Python CLI 也不能继承 GIT_DIR 等覆盖。
失败输出只含阶段和固定错误码，子进程正文/异常/路径不回显、不写共享日志。
解释器、源码与依赖安装不计入 ADR 的 session 调试配额；尚无 session 数据。

## 验证与回滚

无网络测试覆盖有效安装接线、重入拒绝、非法 id/路径、失败短路、安装/审核失败回滚、
中断与进程组清理、权限、环境、哈希漂移和真实篡改负例。测试替身不计为实际安装。
本机复用已有工具与 wheels 真正安装一个人工合成实例，审核包集合，重复安装必须失败；
证据只保存版本、hash、计数、退出码与状态。未验证服务健康或实际 Agent 会话。
本机安装、重复拒绝与权限结果见[离线安装证据](../evidence/l1-offline-install.json)。

回滚代码用 revert；已创建实例不自动删除，先确认未被后续运行使用再由用户处理。
后续按序交付启动/健康检查、停止/恢复与隔离、正式空环境 bootstrap。
运行设计仍须决定长期沙箱替代，复跑原生 canary，并落实 session 保留/配额；
安装成功不授权真实医疗或个人数据。
