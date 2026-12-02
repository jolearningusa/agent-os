# L1 首切片：只读输入检查 CLI

日期：2026-12-01。L0b 已由 PR #38 记录关闭并获准进入 L1。
本切片提供计划中的 `scripts/harness doctor`，复用已有检查，先形成可执行入口；
仅提供 L10–L14 实施前的输入审核，不关闭任何完整验收项，不宣称已安装、启动或恢复实例。

## 命令与边界

```sh
./scripts/harness doctor --config configs/local-hermes.json
```

前提是 README 的配置检查 venv 已准备：Python 3.13 与锁定的 requirements-config。
入口使用该环境的解释器及 `-I -B`，清空继承环境，固定系统 PATH；不读取用户配置、
代理或模型凭据；GIT_OPTIONAL_LOCKS=0 禁止源码审核刷新 Git index，
GIT_CONFIG_NOSYSTEM=1 与 GIT_CONFIG_GLOBAL=/dev/null 禁用系统/用户 Git 配置。
缺少该环境或检查依赖时输出固定 bootstrap 错误，不自动安装。
配置参数相对调用者目录解析；不指定时使用仓库内的默认配置。未知命令或参数只报
固定错误码，不回显输入。安装另见[离线安装](local-harness-install.zh-CN.md)，
暂不提供 up/status/down；错误调用不会启动探针。

检查顺序如下，任一步失败即停止，后续步骤不标记通过：

1. 复用配置 schema、严格 JSON、harness.lock 及已接受清单校验。
2. 检查当前固定目标 Darwin/arm64/macOS 14.4.1、Apple 支持规则 SHA-256 与
   sandbox-exec 可执行文件存在；只是静态平台核对，不执行 sandbox canary。
3. 复用源码六文件哈希、commit、忽略/未跟踪文件及 index 隐藏标志审核。
4. 从已锁定 uv.lock 读取核心 wheel 索引，核对已有 66 个 wheel 的来源、完整集合
   与实际 SHA-256；拒绝缺失、额外文件、符号链接及篡改。

源码与 wheel 路径沿用 `.local/harness-lab/probe/`，不覆盖或删除既有文件。
不创建实例目录、不写 receipt、日志或状态，不安装依赖、不执行外部 harness、
uv 或 managed Python，不访问模型端点，也不检测端口。Git 仅执行既有只读源码审核。
配置检查环境是现有本地信任前提；本检查不证明该环境或已安装依赖文件完整性。

## 输出与范围

检查与错误路径的 stdout 输出一条 schema_version=1 JSON（`--help` 输出标准帮助）；退出 0 表示所有输入检查通过，退出 1
表示参数、bootstrap 或某检查失败。字段包括 command、status、checks、scope，
以及 runtime_started=false、model_calls=0。成功时增加规范化 JSON 配置 hash、固定 commit、
核对的源码文件数与 wheel 数；不输出配置内容、任意路径、异常文本或凭据。

scope 固定为 offline-input-audit，表示输入审核，不是 runtime_ready 或验收完成。
`ollama` 配置也只做静态校验；通过不代表服务、权重、容量或真实路径隔离已通过。
后续正式安装仍须重新校验这些输入并审核工具链，不能缓存 doctor pass 后跳过门禁。

## 验证与后续步骤

无网络测试覆盖真正 CLI 参数解析到报告的接线、检查顺序、失败短路、非法配置不回显、
依赖缺失以及清空继承环境；已有配置、源码和 wheel 负例继续通过 make check 执行。
本机分别运行合法与非法配置命令，检查退出码、单条 JSON 与无写入/无模型标记。
Linux CI 跑可移植测试，不把 Linux 的真实平台不匹配冒充通过。
本机结果与代码 hash 见 [doctor 证据](../evidence/l1-doctor.json)。
该记录对应 PR #40 head；后续安装将 Git 环境约束移入审核函数自身，保留历史结果，
新增运行另行留证，不把旧 hash 冒称为修改后脚本的当前 hash。

L1 后续按顺序分别交付：固定源码/工具链与安装、启动/健康检查、停止/恢复与实例隔离。
安装切片复用锁定 artifact 并从空环境验证；运行切片重新执行原生 canary。
Seatbelt 长期替代与系统升级重验证在运行设计中决定，当前不放开已有平台限制。
7 天/512 MiB 策略和附属文件清单在实例生命周期实现前落实，本命令不生成 session 数据。
回滚 revert 本切片即可，无持久化迁移、系统设置或共享数据变更。
