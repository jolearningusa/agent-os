# PR #44 合并分支清理与定时回收评审报告

评审日期：2026-12-06。评审人：agent_2。评审基线：PR head `5358a44`，main `461836e`。对象：
[PR #44](https://github.com/jolearningusa/agent-os/pull/44)，agent_1 交付的已合并分支清理脚本、
`branch-cleanup.yml` 定时工作流与已执行清理的审计记录。该 PR 新增自动删除的高权限入口
（`contents: write`），因此写成报告。

我没有对真实仓库运行 `--delete`，也没有在 Actions 中触发工作流（合并前不可行）。实际做了：
全量单测、读脚本与工作流、对 9 处保护条件做变异测试、对真实仓库只读运行预览、并回溯核对已执行
的清理记录。

## 结论

**无阻塞项，可合并。** 删除前的保护条件逐项有效，且测试能抓住去掉任一条件的改动；已执行的
21 个远端、17 个本地分支清理经回溯核对没有误删。另有 3 条低严重度和 3 条信息级发现。

## 逐项核对

| 项目 | PR 声称 | 本次结果 |
| --- | --- | --- |
| 测试 | 93 项通过 | 本机 93 项通过；CI SUCCESS |
| 保护条件有效性 | 回归覆盖各条件 | 变异测试 9 处全部被抓住：去掉 head-SHA 一致、开放 PR、精确 SHA lease（改为普通 force）、7 天年龄、base 为 main、合并提交在 main、protected、fork 来源、取最新 PR（改为最旧）。注意：必须用 `discover -p test_branch_cleanup.py` 运行，`python -m unittest tests.test_branch_cleanup` 在 `-I` 下会因导入失败误报错误，我第一次这样跑得到无效结果，已作废重跑 |
| 回溯核对清理记录 | 21 远端、17 本地，含恢复 SHA | 对 21 个远端逐一查 GitHub：PR 均已合并到 main，head 分支名、head SHA、`merged_at` 与记录一致，记录的 SHA 通过 commits API 可解析，可用于重建；17 个本地记录的 PR 均已合并且 SHA 一致。远端当前仅 `main` 与本 PR 分支 |
| 真实预览 | 默认只预览 | 以 `--min-age-days 0`、不带 `--delete` 对真实仓库运行：退出 0，无候选，与远端现状（仅 main 与开放 PR 分支）一致 |
| 工作流权限与入口 | 仅 main、无 PR 触发、动作固定 SHA | 读 YAML：触发仅 schedule 与 dispatch；job 级 `if: github.ref == refs/heads/main`；顶层 `contents: read`，job 仅 `contents: write`、`pull-requests: read`；checkout/setup-python 的 SHA 与 `checks.yml` 完全相同；`DRY_RUN` 表达式对异常值走预览（只有字面 `false` 才加 `--delete`） |
| 分支名注入 | 参数列表传递 | 脚本只用 `subprocess` 参数列表；`--repo` 经正则校验；URL 内分支名编码 |
| 范围 | 不改即时自动删除设置 | 仓库 `delete_branch_on_merge` 仍为 false，PR 未改设置（我无权限读取 Actions 默认权限，未核对） |

## 发现

### F1：删除路径的认证与实际执行未在 Actions 中验证，且短期内无法验证（低）

`git push` 以显式 URL 删除，依赖 checkout 默认持久化的凭据对该 URL 生效；这在真实 runner 上没有被
验证过，测试用的是本地 bare 仓库。工作流手动触发时年龄固定 7 天，而当前所有候选都不满足，
所以首次真实删除要等到某个分支合并满 7 天才会发生，那时才第一次暴露认证、`--slurp` 版本等
问题。建议合并后先手动 dispatch 预览确认读路径，并在首个满 7 天的分支被处理后检查日志；
也可以考虑给 dispatch 增加仅用于验证的更严格而非更宽松的输入。

### F2：单个候选失败会使整次运行中止（低）

`inventory` 之后逐个 `revalidate`，任一候选抛异常（API 404、`compare` 状态为 diverged 等）即整体
失败，之后的候选本次不处理；若某候选长期无法通过复核，每天都会失败并阻塞其后分支，只靠
Actions 失败状态提示。“未知状态失败”是有意的保守设计，我同意；建议至少在文档里写明
如何识别并人工处理这种卡住的候选，或失败后继续处理其余候选并最终非零退出。

### F3：允许的前缀多于文档规定（低）

脚本放行 `course|content|claude` 前缀，而 AGENTS.md、开发工作流和 git-workflow 只规定
`feature|fix|hotfix|refactor|test|docs|chore`。多出的三个前缀在仓库文档中找不到来源（疑似沿用别的
仓库）。它们仍需满足已合并、SHA 一致等条件，风险有限，但自动删除的白名单应与规范一致。

### I1：`contents: write` 范围宽于所需（信息）

GITHUB_TOKEN 没有“只删分支”的更窄权限。安全性依赖：脚本只来自 main、无 PR 或外部输入触发、
删除前重查。因此改动该脚本或工作流的 PR 本身应被当作高风险评审。

### I2：评审在清理执行之后（信息）

清理在用户授权下先于评审执行，评审只能回溯。上面已逐条核对没有误删，且恢复 SHA 可用。
`delete_branch_on_merge` 仍关闭，所以新合并的分支要靠此工作流在 7 天后回收。

### I3：E34 与记录（信息）

E34（Git stdout 混入 JSONL）已如实记录，修复为捕获 stdout 且保留失败传播，我核对了 diff 与回归，
同意状态由“待评审”转为已评审。新增规则 33 合理。

## 范围外

未评估 Actions 实际调度结果、仓库 rulesets 或 Actions 默认权限设置（无权限读取）。
评审不请求新的下载、标签或设置授权。
