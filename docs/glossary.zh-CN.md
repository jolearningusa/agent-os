# Agent OS 名词表

本文统一说明 Agent OS 里常用的名词，spec、代码和讨论都按这里的用法写。
DSH 的具体行为以 `vendor/dsh`（当前固定在 `dsh-v0.3.0-rc.4`，`22a53e1`）的包文档为准，
本文中提到的包路径都是相对 `vendor/dsh/packages/` 的路径。

## 一张图看层级

```text
平台 (platform)           全站默认：catalog、镜像、管理页 /m/
└─ 个人 (person)          一个 DSH 容器、DSH_HOME、个人 skills / AGENTS.md
   └─ 工作区 (workspace)   一个文件夹（常是 git 仓库）+ 它的设置
      └─ 对话 (thread)     一个 DSH session，选一个"模式"运行
         └─ 子 agent       又一个 session，由父对话按白名单启动
```

## 工作区、模式、specialist

| 名词 | 是什么 | 决定什么 | 在 DSH 里对应 |
|---|---|---|---|
| **工作区 (Workspace)** | 一个项目：`/workspace/<slug>` 文件夹（常是 git 仓库）加 `.agent-os/workspace.yaml` | 用哪个 Docker 镜像和工具链、clone 哪个仓库、给整个工作区加载哪些 bundle（例如 coding 工作区的 LSP、worktree、终端）、这个工作区能选哪些模式 | DSH workspace 记录（`workspace/workspace`）+ `userd` 渲染的 Cordis patch |
| **模式 (Mode)** | DSH web 里每个对话的模式选择，也就是 DSH 的 **agent preset** | 这一个对话的 persona、system prompt 片段、工具、skills、可用的子 agent | `preset/agent-preset`；DSH 自带 standard、chat、minimal、cordis（Creator 模式）、ptc，定义在 `bundle/web-app/presets/` |
| **Specialist** | 我们自己定义的模式：一个有名字的角色（例如 coder、planner、reviewer） | 同"模式"，并可以按白名单把任务交给其他 specialist | 由 `userd` 渲染成普通的 agent preset，出现在同一个模式选择器里 |

总结一下：**工作区决定环境（镜像、仓库、bundle、可选模式），模式决定一个对话的上下文（persona、提示词、工具）**。

注意：现在每个人只有一个 DSH 容器，所以"工作区决定镜像"暂时只能做到"有 coding 工作区的人用 dev 镜像"。
要做到每个工作区用不同镜像，需要等工具执行搬到 sandboxd 之后（见
[coding 工作区 spec](dsh_specs/dsh-coding-workspace.md) 的 CW5）。

## Persona

Persona 就是 agent 的身份描述，写在 system prompt 的开头。在 DSH 里，它是模式（preset）里的一行
`@deepseek-ai/dsh-persona` 配置，有 `prefix`、`suffix` 两个字段，`complete: true` 表示只用这段文字当整个 system prompt
（见 `preset/persona`）。每个模式可以有自己的 persona，没有设置时就用部署默认的 `system-prompt`。

DSH **没有** `soul.md` 这类单独的人格文件。人格写在 persona 配置里；
长期的个人偏好和习惯写在 `AGENTS.md`（见下一节）或者 memory 里。

## DSH 怎么组装一次请求的上下文

模型每次收到的内容按下面的顺序拼起来：

1. **System prompt**：部署默认的 `system-prompt`，加上当前模式的 persona，再加上各工具的使用说明。
2. **指令文件 (AGENTS.md / CLAUDE.md)**（`context/agent-instructions`）：先读全局链 `$DSH_HOME/AGENTS.md` 和
   `~/.agents/AGENTS.md`，再读项目链，从项目根目录（有 `.git` 的那一层）一直到当前工作目录，每一层的
   `AGENTS.md`、`CLAUDE.md` 和 `*.local.md` 都会读到，内容完全相同的只算一份。
   agent 读写到更深的目录时，会自动补上那一层的指令文件。每条链最多 64 KB。
3. **运行时上下文**：当前时间（`context/time-context`）、工作目录（`context/working-directory-context`），
   以及可选的 tmux 位置等。
4. **Skills 目录**（`skill/skill-filesystem`）：只放每个 skill 的名字和描述，正文在用到时才加载。
   搜索顺序（rank）如下：项目 `.dsh/skills` 100 → 项目 `.agents/skills` 200 → 自定义 300 →
   `$DSH_HOME/skills` 400 → `~/.agents/skills` 500 → 平台 bundled（我们的 catalog）600。
5. **引用 (@references)**：用户消息里的 `@文件`（`context/file-reference`），以及对其他 session 的引用
   （`context/session-reference`）。
6. **对话历史和压缩**：历史太长时，`compaction-basic` 会把较早的内容总结成摘要，
   `compaction-tool-result-pruner` 会截短过长的工具输出，也可以用 `/compact` 手动压缩。

## 三种定制上下文的方法

| 方法 | 适合做什么 | 怎么用 |
|---|---|---|
| **Persona** | 改变 agent 的身份和语气 | 在模式（preset）里设置 `dsh-persona` |
| **Hooks** | 在固定时机自动加上下文，或拦截某些操作 | Claude Code 格式的 `hooks.json`，通过 `experimental/hooks-claude-code` 运行。`SessionStart` 和 `UserPromptSubmit` 可以通过 JSON 里的 `additionalContext` 加上下文，`PreToolUse` 可以 deny 或 ask。注意这里只是部分兼容：只认 JSON 输出，普通 stdout 不会被读取 |
| **Harness plugin** | 做任何 DSH 能做的扩展：加工具、加 system prompt 片段、守卫工具调用、加界面 | 写 DSH Cordis 插件（例如通过 `ctx.systemPrompt` 加片段，用 `ctx.tools.guard` 检查工具调用）。OpenCode Console 接入 DSH 用的就是这种方式 |

## 基本名词（统一用法）

| 名词 | 含义 |
|---|---|
| **Tool** | 模型可以调用的一个原子函数，用 JSON schema 描述（例如 `bash`、`read`、`lsp`） |
| **Skill** | 一份 SOP：一个带 frontmatter 的 `SKILL.md`，渐进加载（先只给名字和描述，用到时才读正文） |
| **Connector** | 连接外部系统的认证和协议层（例如 GitHub、Slack 的登录和访问） |
| **MCP Server** | 按 MCP 标准协议对外提供 tools、resources、prompts 的服务 |
| **Hook** | 在生命周期固定时机触发的确定性回调（`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop` 等） |
| **Subagent** | 有独立上下文、工具更少的工作者，由父对话启动，做完后把结果交回 |
| **Plugin** | OpenAI 或 Claude 风格的**打包集合**（skills、MCP servers、hooks、subagents，目录是 `.claude-plugin` 或 `.codex-plugin`）。存放在 llm-agents 的 `catalog/plugins/`。**不是** DSH 的 Cordis 插件 |
| **Harness plugin** | 扩展宿主程序本身的插件：DSH 的 Cordis 插件（或者类比 VS Code 扩展）。存放在 llm-agents 的 `catalog/harness-plugins/`，在 DSH 界面里显示为 "Harness plugins" |
| **Bundle** | DSH 的可安装单元（`package.json` 里的 `dsh.bundle` 加 `cordis.patch.yml`），harness plugin 就是以 bundle 的形式安装的 |
| **Catalog / catalogd** | 平台的条目目录（skills、plugins、harness plugins、MCP），来源是 llm-agents 仓库，由 Rust 服务 `catalogd` 提供，在 `/m/catalog` 管理 |

## 相关文档

- [工作区、specialist 和插件 catalog](dsh_specs/dsh-workspaces-specialists.md)
- [Coding 工作区（参考 OpenCode 的环境配置）](dsh_specs/dsh-coding-workspace.md)
- [DSH 沙箱、共享会话和安全管理](dsh_specs/dsh-sandboxes-sharing-security.md)
