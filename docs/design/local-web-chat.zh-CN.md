# C1 本地网页聊天设计

日期：2026-12-11。状态：设计草案，待评审；本文不包含实现代码。

依据 [本地交付计划](../plans/local-harness-deliveries.zh-CN.md) 的“近期交付调整”，
C1 在实现前提交聊天界面与项目自有消息/取消接口设计，明确状态、并发、大小限制、
会话隔离、错误和清理契约。本文是 C1 第一个切片（接口设计），验收项为 CHAT-01 至
CHAT-05。本文只定义项目自有接口，不把上游 Hermes 专属接口变成公共契约。

## 目标与范围

开发者执行 `./scripts/harness up` 后，终端给出 loopback 地址和一次性配对码。浏览器
打开该地址、提交配对码，即可与经项目适配层调用 Ollama 的真实 Hermes 进行多轮、
流式对话，并能取消正在生成的回复。

首版范围：单机、单用户、多个内存会话；纯文本输入与输出；工具默认关闭。

不在首版范围：持久历史与导出、Markdown/HTML 渲染、附件、工具调用展示、上下文
Inspector、多用户、远程访问、医疗功能。它们继续由原 L3–L5 和医疗里程碑承接。

## 前端选型：复用 Discord/Slack 还是自建

用户问是否应复用 Discord、Slack 一类现成聊天产品作为前端。对比如下：

| 方案 | 与 C1 约束的冲突 | 结论 |
| --- | --- | --- |
| Discord / Slack 机器人 | 消息正文经第三方云端；需联网和 bot token；与 L23 网络隔离、CHAT-04 本地配对和 CHAT-05 正文仅内存相矛盾；第三方保留消息不受本项目控制 | 首版不用 |
| Hermes 自带消息网关（Telegram/Discord/Slack 等） | 同上，且会把上游 Hermes 专属接口变成事实上的公共契约，违反适配层边界 | 首版不用 |
| Open WebUI / LibreChat 等自托管聊天前端 | 默认直连 Ollama 或 OpenAI 兼容端点，绕过 Hermes 与适配层；自带数据库持久化正文；需要新增 Node/Python 大依赖并完成来源、哈希和安装审计 | 首版不用 |
| 沿用 zhao5 全栈：FastAPI + Vue 3/Vite/TypeScript | 新增 Python 与 Node 依赖，须固定版本和哈希并纳入安装审计；得到 Pydantic 契约、生成的 OpenAPI 和组件化前端，可直接扩展为汇总多个 Agent 的界面 | **采用**（2026-12-11 用户选定） |
| 自建原生页面 + FastAPI 后端 | 只新增 Python 依赖；界面扩展时仍需迁移到前端框架 | 备选 |
| 自建页面 + 标准库 HTTP 服务 | 无新增依赖；路由、校验、SSE 需手写，没有生成的接口契约 | 备选 |

结论：自建，技术栈沿用 zhao5（2026-12-11 用户在三个选项中选定）。理由：C1 的验收核心
是安全边界和项目自有接口；现成产品要么把正文送出本机，要么绕过 Hermes，都需要改造到
与自建相当的工作量才能通过 CHAT-04/05。后端使用 FastAPI，请求/响应由 Pydantic 模型
定义，OpenAPI 成为接口契约，分层与 zhao5 一致；前端使用 Vue 3 + Vite + TypeScript，
与 zhao5 共享开发习惯，并为后续汇总界面打基础。计划要求新增 Node 工具链时先固定来源、
版本、哈希并完成安装审计，见“依赖”。

长期看，项目目标是在一个界面汇总所有 Agent 的对话。本文的会话/轮次/事件接口
与具体运行时无关（见“运行时适配”），后续 DSH 或其他 Agent 可作为新的适配器接入
同一页面。若以后需要在 Slack/Discord 中收发，可作为本接口之上的可选出站适配器，
经 Privacy Gateway 处理，并且只用于用户明确授权的非敏感数据；这不是 C1 的一部分。

## 进程与组件

```text
浏览器 ──HTTP(loopback)──> 实例服务（harness up 启动，FastAPI + uvicorn）
                              ├─ Vite 构建的静态资源 /, /assets/*
                              ├─ 鉴权：配对、会话 cookie、CSRF、Host/Origin
                              ├─ 会话存储（仅内存）
                              └─ 轮次执行器 ──stdin/stdout NDJSON──> 沙箱 Hermes worker
                                                                   └─> Ollama 127.0.0.1:11434
```

- 聊天接口与现有 `/health` 由同一实例服务进程提供，复用 L1 的实例锁、启动 ID、
  端口选择和 `down` 停止通道。`down` 停止服务即终止全部轮次和会话。
- 服务只绑定 `127.0.0.1`。浏览器只访问实例服务，不直连 Ollama，不接触任何提供方
  凭据。
- 每个轮次由执行器启动一个独立的沙箱 worker 子进程（沿用现有 Seatbelt 运行路径和
  受控请求校验）。worker 从 stdin 读取一次性请求，从 stdout 输出 NDJSON 事件。
  一轮一进程使取消和超时可以直接终止进程组，不依赖 Hermes 内部取消接口。
- 代码位置：聊天前后端统一放在仓库根目录 `web-ui/` 下，按 zhao5 布局分为
  `web-ui/backend/`（FastAPI 应用、服务层、`requirements-chat.txt`、测试）和
  `web-ui/frontend/`（Vue 工程、lockfile、Vitest 测试），与现有 `scripts/` 的 harness
  生命周期代码分开；`scripts/harness` 只负责启动该应用。
- 代码分层沿用 zhao5：路由只做鉴权与 Pydantic 校验，会话、轮次和执行器在服务层，
  无数据库层。路由不直接操作 worker 进程。
- 会话历史保存在服务内存，由服务在每轮把历史传给 worker；worker 不保存状态，
  也不写入 Hermes 会话数据库。

## 运行时适配

执行器只依赖下列项目自有 worker 契约，Hermes 是首个实现：

- 输入（单个 JSON 对象）：`turn_id`、`model`、`history`（按序的 user/assistant
  纯文本消息）、`text`、`limits`（输出 token、流字节、超时）。
- 输出（每行一个 JSON 对象）：`{"type":"started"}`、`{"type":"delta","text":...}`、
  `{"type":"completed","usage":{...}}` 或 `{"type":"failed","code":...}`。
- worker 退出码非 0、输出不是合法 NDJSON、未以 completed/failed 结束、超过大小限制，
  均由执行器归为 `worker_failed` 或对应错误码。

worker 内部继续使用现有探针的受控传输校验：只允许发往固定 Ollama URL 的 POST，
模型、`stream`、`max_tokens` 与预期一致，不含 tools，消息序列与服务给出的历史一致。

## HTTP 接口

所有接口位于实例端口，JSON 请求体为 UTF-8，`Content-Type: application/json`。
除配对和静态资源外，均要求有效会话 cookie；所有非 GET 请求还要求 Origin 与
CSRF 校验（见“鉴权与跨站防护”）。

| 方法与路径 | 作用 | 成功 |
| --- | --- | --- |
| `GET /` `/assets/*` | 前端构建产物 | 200 |
| `POST /api/pair` | 提交配对码，建立浏览器会话 | 200，设置 cookie，返回 CSRF token |
| `POST /api/logout` | 作废当前浏览器会话 | 204 |
| `GET /api/state` | 实例启动 ID、限额、“历史仅内存”提示、会话列表 | 200 |
| `POST /api/conversations` | 新建会话 | 201 `{conversation_id}` |
| `GET /api/conversations/{id}` | 读取会话消息与当前轮次 | 200 |
| `DELETE /api/conversations/{id}` | 删除会话；有进行中轮次时先取消 | 204 |
| `POST /api/conversations/{id}/turns` | 发送消息，开始一轮 | 202 `{turn_id}` |
| `GET /api/turns/{turn_id}/events` | 读取该轮事件流（SSE） | 200 `text/event-stream` |
| `POST /api/turns/{turn_id}/cancel` | 取消该轮 | 202，已结束则 200 返回终态 |

ID 为服务生成的 128 位随机值（URL 安全 base64），不可猜测，也不复用。

发送请求体：`{"client_turn_id": "<浏览器生成的 UUID>", "text": "..."}`。同一会话内
重复的 `client_turn_id` 返回已有 `turn_id`，不重复生成，用于防止重复点击和网络重试
导致的重复提交（CHAT-03）。

事件流使用 SSE，每个事件带递增 `id`。服务为每轮保留完整事件序列直到该轮结束后
60 秒，浏览器断线后可用 `Last-Event-ID` 续读；超过保留期返回 410。事件类型：

| 事件 | 数据 | 说明 |
| --- | --- | --- |
| `state` | `{"state":"queued"\|"running"}` | 已受理、worker 已启动 |
| `delta` | `{"text":"..."}` | 增量文本 |
| `completed` | `{"usage":{"input_tokens","output_tokens"}}` | 唯一成功终态 |
| `failed` | `{"code":"...","partial":true\|false}` | 失败终态 |
| `cancelled` | `{"partial":true\|false}` | 取消终态 |

错误响应统一为 `{"error":{"code":"...","message":"..."}}`，message 为固定的人可读
文本，不含正文、路径或上游异常原文。

## 状态与并发

轮次状态机：

```text
queued ──> running ──> completed
   │          ├──────> failed
   └──────────┴──────> cancelled
```

- 只有 `completed` 的轮次把用户消息和完整回复追加到会话历史。`failed` 和
  `cancelled` 的部分回复只在页面显示并标注“未完成”，不进入历史，后续轮次的上下文
  不包含它们，避免把部分回复当作成功。
- 失败后不自动重试。页面提供“重新发送”，生成新的 `client_turn_id`。
- 同一会话同一时间最多一个未结束轮次，第二次发送返回 409 `turn_in_progress`。
- 整个实例同一时间最多一个 `running` 轮次（本地 Ollama 一次只服务一路推理）；
  其他会话的发送返回 409 `instance_busy`，页面提示稍后重试。首版不排队，避免
  隐式积压和静默重复生成。
- 取消：执行器向 worker 进程组发送 SIGTERM，2 秒后 SIGKILL，回收后发布
  `cancelled`。已经到达终态的轮次再取消是幂等的，返回其终态。
- 会话彼此独立：历史、轮次和事件按会话 ID 隔离，新会话从空历史开始。

## 大小与时间限制

首版使用固定默认值，写入 `GET /api/state` 供页面显示；后续如需调整，经配置 schema
变更后再开放。

| 限制 | 默认值 | 超出时 |
| --- | --- | --- |
| 请求体 | 16 KiB | 413 `request_too_large` |
| 单条用户消息 | 8 KiB UTF-8，非空 | 400 `message_invalid` / 413 |
| 单个会话历史 | 64 KiB 或 40 轮 | 409 `history_full`，提示新建会话 |
| 会话数 | 16 | 409 `too_many_conversations` |
| 单轮输出 | 1024 token，流 256 KiB | `failed` `output_limit`，partial 为 true |
| 首个增量超时 | 120 秒（含模型加载） | `failed` `timeout` |
| 增量间隔超时 | 30 秒 | `failed` `stream_interrupted` |
| 单轮总时长 | 300 秒 | `failed` `timeout` |
| 配对码 | 有效 5 分钟，最多 5 次尝试 | 401 `pairing_failed` |

## 错误码

| 码 | 场景 | 页面状态 |
| --- | --- | --- |
| `model_missing` | 固定模型未在 Ollama 中就绪 | 失败，提示运行模型检查 |
| `ollama_unreachable` | 连接 Ollama 失败 | 失败，提示检查 Ollama |
| `timeout` | 首个增量或总时长超时 | 失败 |
| `stream_interrupted` | 中途断流或间隔超时 | 失败，显示部分回复并标注未完成 |
| `output_limit` | 超过输出限制 | 失败，显示部分回复并标注未完成 |
| `worker_failed` | worker 异常退出或协议错误 | 失败 |
| `instance_busy` / `turn_in_progress` | 并发限制 | 发送被拒，不生成 |
| `history_full` / `too_many_conversations` | 容量限制 | 发送被拒，提示新建或删除会话 |
| `unauthorized` / `csrf_invalid` / `origin_rejected` / `host_rejected` | 鉴权与跨站 | 回到配对页或拒绝 |
| `instance_stopping` | 正在 down | 失败，提示服务停止 |

`model_missing` 与 `ollama_unreachable` 由 worker 按受控请求的结果映射，复用 L2 模型
检查的判定；其余未分类异常一律为 `worker_failed`，不把上游原文透给浏览器。

## 鉴权与跨站防护

完全复用 L43 的本地配对与会话鉴权设计，C1 只是把它首次落到实现：

- 配对：`up` 成功后在终端打印地址和短时、单次的配对码（8 位，来自 32 字符字母表）。
  页面提交后作废该码，签发新的会话；失败 5 次或过期后作废，可用
  `./scripts/harness pair` 重新生成。配对码不出现在 URL 中。
- 会话 cookie：`HttpOnly; SameSite=Strict; Path=/`，loopback HTTP 不加 Secure。
  cookie 只含随机会话 ID，服务端在内存中查找。页面脚本无法读取 cookie。
- CSRF：配对响应返回与会话绑定的 CSRF token，页面放在内存中，非 GET 请求以
  `X-CSRF-Token` 头提交。cookie 与 token 分别校验，缺一拒绝。
- Host：只接受 `127.0.0.1:<port>` 与 `localhost:<port>`，防 DNS rebinding。
- Origin：非 GET 请求要求 `Origin` 与服务地址完全相等；缺失或不同即拒绝。
  `Sec-Fetch-Site` 存在且不为 `same-origin` 时也拒绝。
- CLI 凭据（如将来需要）使用独立授权头和独立校验路径，不能建立浏览器会话，
  浏览器 cookie 也不能用于 CLI 接口。
- 退出、`down` 和重启都使旧会话失效：会话表只在内存中，并与启动 ID 绑定（CHAT-05）。
- 响应头：`Content-Security-Policy: default-src 'none'; script-src 'self';
  style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none';
  base-uri 'none'; form-action 'self'`，以及 `X-Content-Type-Options: nosniff`、
  `Referrer-Policy: no-referrer`、`Cache-Control: no-store`。不设 CORS 头。

## 页面

- 前端位于 `web-ui/frontend/`，Vue 3 单文件组件 + TypeScript，Vite 构建为 `index.html` 和
  `assets/` 下带哈希的 JS/CSS，由实例服务直接提供。不使用 nginx 或独立前端进程；
  构建产物不引用外部 CDN、字体或图片，不生成内联脚本，CSP 可保持 `script-src 'self'`。
  使用 Vue 运行时构建（模板预编译），不需要 `unsafe-eval`。
- 开发时 `npm run dev` 的 Vite dev server 通过 proxy 把 `/api` 转发到实例服务，并改写
  Host/Origin 为实例地址；该模式仅用于开发，Origin 白名单不因此放宽。
- 布局：左侧会话列表与“新建会话”，右侧消息区，底部输入框、发送与取消按钮。
  顶部常驻提示“历史只保存在本次服务内存中，停止或重启后丢失”。
- 渲染：模型和用户文本一律使用 Vue 文本插值（`{{ }}`，自动转义），禁止 `v-html` 和
  直接操作 `innerHTML`（ESLint `vue/no-v-html` 设为 error），不解析 Markdown，满足
  L44 的文本安全渲染要求。
- 状态显示：发送中、生成中（流式追加）、完成、失败（含错误码对应提示）、已取消。
  未完成回复以不同样式标注。
- 防重复：发送后按钮立即禁用直到终态；每次发送生成新的 `client_turn_id`。
- 服务不可达或返回 401 时，页面显示“服务已停止或会话失效，请重新配对”。

## 依赖

后端（Python）：

- 新增 `fastapi`、`uvicorn`（不带 `[standard]` extras，仅 h11，不装 uvloop/websockets/
  watchfiles）及其传递依赖 starlette、pydantic、pydantic-core、anyio、h11 等。
  写入新的 `web-ui/backend/requirements-chat.txt`，与现有 requirements 一样固定版本和 macOS arm64 /
  Linux x86_64 wheel 哈希，以 `--require-hashes --only-binary=:all:` 安装进实例 venv，
  并纳入 L1 安装审计。具体版本在实现 PR 中经官方 PyPI 元数据核对后固定。
- 关闭 FastAPI 自带的 `/docs`、`/redoc` 和 `/openapi.json` 路由：Swagger UI 会从外部
  CDN 加载资源，与 CSP 和离线要求冲突。OpenAPI 由命令导出到仓库，作为接口契约评审，
  并由测试核对导出文件与代码一致。
- 不使用 FastAPI 的 CORS 中间件，不启用代理头信任。

前端（Node）：

- 依赖与 zhao5 对齐：运行时只有 `vue`；开发依赖为 `vite`、`@vitejs/plugin-vue`、
  `typescript`、`vue-tsc`、`eslint` + `eslint-plugin-vue`、`vitest` + `@vue/test-utils`
  + `jsdom`。不引入 UI 组件库、状态库或路由（单页足够）。
- `package.json` 使用精确版本，提交 `package-lock.json`（含 sha512 integrity），安装只用
  `npm ci --ignore-scripts`；Node 版本在 `.nvmrc` 和 `engines` 中固定。
- 运行聊天的用户不需要 Node：`harness install` 在安装审计后执行构建，或使用仓库 CI
  构建并核对哈希的产物（实现 PR 二选一并说明）。构建产物的文件哈希写入安装收据，
  服务启动时校验，不符则拒绝启动。
- 依赖升级单独 PR，附 lockfile diff 与 `npm audit` 结果。

## 数据、日志与清理

- 正文只在服务内存中：会话历史、进行中轮次的增量和事件缓冲。不写磁盘，不提供
  导出。worker 的 stdin/stdout 为管道，不落盘；worker 临时目录在轮次结束后删除。
- 普通日志只记录事件类型、错误码、字节数、token 数、耗时和随机 ID，不记录正文、
  配对码、cookie 或 CSRF token。调试正文采集仍按既定的显式合成数据授权和私有目录
  策略，C1 不新增开关。
- 删除会话立即释放其内存；轮次事件在终态后 60 秒释放。
- `down`：发布 `stopping` 后拒绝新请求（`instance_stopping`），取消全部进行中轮次并
  等待 worker 退出，再关闭监听。只终止本实例创建的进程，不停止或重启 Ollama（CHAT-05）。
- 无新增持久数据，无迁移。回滚：先 `down`，再回退代码。

## 验收对应与测试计划

| 验收 | 覆盖方式 |
| --- | --- |
| CHAT-01 | macOS 实机按 README 启动、配对、发送合成问题，记录真实 Hermes 经 Ollama 的回复证据；健康页面或 mock 回复不计 |
| CHAT-02 | 同一会话两轮：确定性接收端（mock worker）核对第二轮请求含首轮问答且顺序正确；另存真实模型 smoke；新会话不含旧标记；跨会话 ID 访问负例 |
| CHAT-03 | mock worker 注入模型缺失、不可达、首增量超时、总超时、中途断流、输出超限、异常退出；断言终态、partial 标注、历史不追加、无自动重试；重复 `client_turn_id` 只生成一次 |
| CHAT-04 | 真实 socket 负例：无 cookie、错 CSRF、错/缺 Origin、跨站 `Sec-Fetch-Site`、非法 Host、配对码过期/重用/超次；HTML/script 注入 fixture 经浏览器渲染后脚本标记不触发 |
| CHAT-05 | `down` 后旧 cookie 失效、端点不可达、Ollama 进程不变；重启后页面显示历史丢失提示；日志扫描不含合成正文标记 |

服务端、状态机和鉴权测试用 `unittest` 启动真实 uvicorn loopback 服务，以标准库
`http.client` 发请求，不另引入 httpx 或 pytest。
前端组件和 API 客户端用 Vitest 测试（状态显示、重复点击、错误码提示、文本插值转义）。
注入渲染与关键页面流程按 zhao5 的做法用 Playwright 在真实浏览器验证；Playwright 版本
在“浏览器负例”切片中固定。

## 实现切片

沿用计划中 C1 的三段划分，每段一个 PR，前一个合并后再开始下一个：

1. 本文：接口设计（C1a）。
2. 最小聊天闭环（C1b）：FastAPI 实例服务接口、轮次执行器、mock worker、Vue 页面与
   固定的前后端依赖，
   以 mock 覆盖 CHAT-02/03 的确定性部分和 CHAT-04 的 HTTP 负例；随后在 L22/L23
   通过后接入真实 Hermes worker，补 CHAT-01/02/05 实机证据。
3. 浏览器负例（C1c）：固定 Playwright 版本，完成注入渲染与页面状态的浏览器验证。

真实路径在 L23 网络隔离、L36 文件/工具边界通过前保持 blocked，只能用 mock 开发，
不能宣称本地真实聊天可用。

## 待评审决策

- 前端构建产物由安装时构建还是由 CI 构建后校验哈希提供。
- 聊天接口与健康端点共用实例服务进程（本文推荐），还是另起独立进程。
- 实例级单路推理直接拒绝（本文推荐），还是引入有界队列。
- 上表默认限额是否合适，特别是首个增量 120 秒是否覆盖目标机器的模型冷加载。
