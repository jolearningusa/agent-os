# L02b 固定 Hermes mock 会话与请求核对

日期：2026-12-01。承接 [实际沙箱](hermes-sandbox-probe.zh-CN.md) 与
[预检](hermes-probe-preflight.zh-CN.md)。只使用合成数据、本地 HTTP mock、固定 fork；
不下载模型，不调用外部模型，不进行医疗或模型质量评估。

## 运行边界

入口沿用逐次 artifact 校验、离线新 venv、源码/运行时审核和真实 canary。运行时、安装
清单及规则文件留在私有 run 根目录，仅 data 子目录可由沙箱写入；增加 runtime/规则
写入拒绝断言。显式拒绝其他进程的 process-info*，只允许 self（系统库需要自身 unique pid），
检验 proc_listpids/proc_pidpath/proc_name；
其余系统 metadata 仍可见，不承诺完整宿主信息隐藏。每类新能力继续增加负例，不能把
allow syscall* 当作生产隔离保证。

唯一允许的模型地址为配置里的 127.0.0.1:18080/v1，端口占用即失败。父进程持有端口，
限制请求大小、数量和时限；每次生成临时 capability header，只接受该运行的请求，
header 不记录。最多 4 次模型请求，未知端点/越界路由/额外请求均失败。
模型元数据只允许 GET /v1/models（固定模型）及固定源码探测的
/api/v1/models、/api/tags、/v1/props、/props、/version（返回 404 表示不提供对应服务）；
最多 16 次元数据请求，单独计数，不作为模型推理请求，不允许查询参数或任意路径。适配层将同一配置显式映射到
Hermes auxiliary.compression，本地 mock 使用公开标注的非秘密 fixture key；不依赖
辅助任务自动发现主 provider，也不对辅助调用使用静态返回值替代真实实现。

真实 AIAgent 关闭初始工具选择，构造后由项目适配层注册 fixture、固定最终 manifest
和 valid_tool_names；不以 harness 的 toolset 发现结果作为授权。唯一工具 fixture_lookup 只接受精确的合成
proof_id，返回固定合成结果，无文件/网络/系统查询。真实 Hermes registry 与工具循环
负责调用，项目校验器拒绝任意其他工具名/参数；不能接入通用终端或不可信工具。

## 观察与断言

围绕固定版本的真实调用点加观察包装，委托原实现，不替换会话循环或总结实现：

1. 捕获 build_system_prompt_parts 的 stable/context/volatile 组成，确认真实合成顺序。
2. 在 SDK create 前捕获最终参数，排除纯 transport 参数并合并 extra_body。
3. 在 httpx 发送边界捕获实际 JSON body；父进程独立捕获 HTTP 接收 body。
4. 同一 session/call 的预发送 JSON、wire JSON、接收 JSON 做完整对象相等比较；
   来源核对仅覆盖 system 的 stable/context/volatile 拼接、最终 fixture 工具 schema、
   合成用户提示、真实工具结果、summary prompt。未核对 16 条历史消息的逐条内容与顺序，
   也未对 model/max_tokens 等全部参数逐项追踪来源；这部分由 L3/L30 承接。
5. 首个响应要求 fixture 工具，第二个响应给固定答案，断言工具恰好执行一次。
6. 显式调用固定 Hermes 的真实 summary 入口，捕获生成的摘要 prompt 与辅助请求；
   没有实际辅助请求或摘要失败就不通过，不用静态摘要冒充模型路径。
   summary 的 parent_call_id=call-2 是适配层为该固定场景声明的关联，不是从 Hermes
   自动压缩事件推导；L3/L31 再验证自动触发、重试及并发关联。

原始正文只在两个进程的内存中用于核对，capture_body=false；不写入源码、证据或
普通日志。输出仅含调用标识、角色/来源类别、计数、哈希和断言状态。mock usage 为
合成值，不用于真实 token 节省结论。后台记忆、review、用户 context files 与会话持久化关闭，
Hermes 的 INFO 日志也可能包含正文，因此在导入 harness 前安装项目日志 record factory：
所有 harness 日志保留级别和时间，正文统一为固定诊断类别，清除参数、异常与调用栈文本。
详细失败原因由项目的阶段/异常类型元数据另报；结束时 drain 日志队列并关闭 handler，
对 data 目录做有界分块扫描（不跟随 symlink），检出合成正文标记即失败。这是固定
fixture 回归证据，不是对任意内容或编码的通用 DLP 保证。源代码不得自我修改。真实 Ollama、流式行为、完整压缩回放仍按后续验收执行。

## 验证与退出条件

探针只输出 `fixture_checks_passed` 这一运行事实字段，不再输出 `full_L02_passed`；
未运行 mock 时该字段为 false。JSON 消费者需使用新字段名；实验入口未承诺稳定 API。
验收结论单独保存在证据 `acceptance_status` 与评审记录中，脚本不宣布里程碑完成。
历史证据保留原始字段，不回写历史运行；v3 更名证据已在 PR #37 重新实际运行。
报告组装通过纯函数 `build_report`，原生入口只序列化其返回值；无网络回归实际执行
该函数及 JSON 编码，验证新字段、旧验收字段缺失、未运行/接收端未核对时不能为 true。
报告组装不发起检查、不替代运行门禁，也没有向 CLI 增加跳过预检或构造成功报告的模式。
后续纯序列化重构不回写已接受的历史运行哈希；该证据的 runner 对应 PR #37 head，
本次契约测试不冒称重新执行完整原生入口。

Hermes 仍会在私有 data 下创建 SOUL.md、工具发现缓存、配置备份及日志；“正文扫描
通过”不表示无文件写入。当前整个临时目录随运行清理；正式生命周期在 L1/L12–L14
维护产物清单，session 正文、缓存及查看器派生数据的保留/删除在 L3/L34 验证。

无网络单元测试覆盖协议认证、超量/非法请求、工具越权、接收内容变更、关联缺失和
正文不持久化；本机实际入口在固定 sandbox 下执行并留内容无关证据。只有真实
工具循环、主请求和摘要辅助请求全部核对通过，才可讨论关闭 L02；不把导入或静态
fixture 匹配当作会话通过。L23/L36 的完整生产隔离仍未关闭。

回滚只需 revert 本切片；临时环境/数据随运行清理，不迁移共享数据，不改系统配置。
L1 仍需评估长期沙箱替代与工具链固定。任何发现的宿主元数据限制需如实记入证据，
不向 mock 工具结果加入宿主进程路径或真实用户数据。
