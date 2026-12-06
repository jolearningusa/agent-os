# PR #41 L1 离线实例安装评审报告

评审日期：2026-12-06。评审人：agent_2。评审基线：PR head `3fdc89b`，main `a54ad8c`。对象：
[PR #41](https://github.com/jolearningusa/agent-os/pull/41)，agent_1 交付的
`scripts/harness install`（已有缓存工具链离线安装、实例目录与 receipt、失败回滚），并回应 #40 评审。

按评审规范，我没有运行真正的 `install`（会新建环境并安装 66 个包），也没有下载或安装任何东西、
启动 Hermes/Ollama 或模型、修改仓库设置。取而代之：全量单测、重算证据哈希、读脚本，
并对作者已创建的实例 `l1-install-final` 做只读核对（receipt、配置、requirements、权限、
用该实例解释器执行已有的 installed-runtime 审核）。该 PR 含 12 个文件、约 610 行，
并新增实例目录与 receipt 的持久化边界，因此写成报告。

## 结论

**无阻塞项，可合并。** 安装路径的所有权、失败回滚、哈希复核、环境隔离与权限设计成立，
声称的范围（只安装依赖环境，不启动 Agent）与实现和证据一致。另有 3 条低严重度和 3 条信息级发现，
均可在启动/健康切片处理。

## 逐项核对

| 项目 | PR 声称 | 本次结果 |
| --- | --- | --- |
| 测试 | 86 项通过 | 本机（独立 worktree、既有配置检查环境）86 项通过；CI `checks` SUCCESS |
| 证据哈希 | 9 个输入/代码 hash 与最终文件一致 | 全部重算一致 |
| 实例目录 | 0700，配置/requirements/receipt 0600 | 实测 `l1-install-final` 目录 0700，三个文件 0600，cache/home/tmp/data 0700，home/tmp/data 为空 |
| receipt | installed，含两种 hash | `config_file_sha256` 与 `effective-config.json` 实际字节哈希一致；实例配置与仓库配置内容相同；receipt 与证据中的 receipt 字段一致 |
| requirements | 精确哈希、仅已校验 wheel | 66 个包，与我重新导出的锁定集合包名一致，每包恰好一个 hash 且属于锁定集合（即只固定本机已验证的那一个 wheel）；`verified-wheels` 共 66 个 |
| 安装后审核 | 66 包 installed-runtime 通过 | 我用该实例 venv 的解释器（`-I -B`、空环境）运行 `check_probe_runtime.py`：`result=pass`，mode installed-runtime，66 包，源码干净，commit 一致，退出 0 |
| 无覆盖/无删除 | 现有实例一律拒绝 | 读代码：`instance_path` 在占用前拒绝已存在或符号链接；`owned` 仅在本次 `mkdir` 成功后置位，竞争失败者不清理；对应测试存在（并发 mkdir 归属、符号链接保留） |
| 范围 | 不启动 Agent，不下载 | 读代码：子进程仅 `uv --version`、解释器版本探测、`uv venv`、`uv pip install --offline --no-index --no-deps --require-hashes --only-binary`、审核脚本；环境白名单，HOME/TMPDIR 指向实例；无网络路径。`runtime_started=false`、`model_calls=0` |
| #40 响应 | 采纳 F1/F2，部分采纳 F3，跳过 F4 | 每项理由合理。F1：`audit_source` 内部固定环境，已在 diff 中；F2：receipt 分开记录两种 hash；F3：安装用真实改写合成 wheel；F4：推迟到启动切片，同意 |

## 发现

### F1：实例 venv 不自包含，依赖共享 probe 的解释器（低）

实例的 `venv/bin/python` 是指向 `probe/python/.../bin/python3.14` 的符号链接，`pyvenv.cfg`
的 `home` 也指向它。因此实例的运行依赖共享 probe 缓存里的解释器：该缓存被清理、重建或替换，
已 installed 的实例会失效或悄悄换成另一个解释器。receipt 记录了 uv 与 Python 的版本和来源标签，
但没有解释器路径或哈希，启动时无法发现这种漂移。设计文档只说明了“源码引用 probe/source”，
没有把解释器同样列为共享依赖。建议启动切片重新核对解释器路径/版本（最好含哈希），
或在完整 bootstrap 切片改为实例自带解释器。

### F2：中断窗口未被完全覆盖（低，读代码判断，未实测）

SIGTERM 被转换为 `KeyboardInterrupt`，可在任意位置抛出。（a）`destination.mkdir()` 成功到
`owned = True` 之间极小窗口内被打断，会留下目录且不清理；（b）回滚 `shutil.rmtree` 期间再收到一次
信号，`except OSError` 不会捕获，异常越过 `finally` 后以非 JSON 追踪退出，目录可能半删。
设计已承认 SIGKILL/断电会留目录并拒绝重装，这两条属于同一类，但“Ctrl-C/SIGTERM 清理”的措辞比实际更强。
建议把 `owned = True` 与 mkdir 放在同一临界区，并在回滚阶段屏蔽或重试中断，至少在文档中写明。

### F3：参数错误一律报为 doctor（低）

参数解析失败时 `main` 调用无参 `report()`，即使子命令是 `install` 也输出
`command=doctor`、`scope=offline-input-audit`。不会回显输入，也不影响退出码，但与同一 PR 中
bootstrap 失败按 `install` 报告的做法不一致，机器消费方可能误判。

### I1：receipt 没有 requirements 文件哈希（信息）

receipt 保存包数、配置哈希与审核摘要，但不保存 `requirements.txt` 的哈希。启动前若要证明
实例仍对应当时验证的 wheel 集合，需要重新推导。建议随启动切片补充。

### I2：多留了一个未在证据中说明的实例（信息）

`.local/harness-lab/` 下除 `l1-install-final` 外还有 `l1-install-smoke`（66 包，receipt 为 installed）。
PR 与证据只提到一个保留实例。它不影响仓库内容（`.local` 被忽略），但属于未登记的持久化产物。
是否删除由作者/用户决定，评审不动。

### I3：测试与证据范围（信息）

12 项新增测试以进程替身验证接线，真实篡改负例只覆盖 wheel；工具链（uv、解释器）仅核对
路径、版本、平台，PR 已明确这不是完整 bootstrap，也没有重新哈希原始归档。我同意这是
合理的信任前提，但它意味着“installed”不能解读为供应链完整性证明。本次没有独立重装，也没有实测
中断、竞争或超时路径，这些结论来自读代码与作者测试。

## 范围外

未评估原生会话、沙箱 canary、端口、Ollama 或 session 持久化；L10–L14 仍未整体关闭，由后续启动/健康切片承接。
评审不请求新的下载、标签或设置授权。
