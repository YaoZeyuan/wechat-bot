# 运行日志与链路追踪

本机工作台的「调试工具 → 运行日志」有「运行摘要」和「业务记录」两个来源。查看某次业务操作的输入、返回或错误时用「业务记录」，查看接口状态、进程事件或发送阶段时先用「运行摘要」。已知发送任务号时，可以直接打开「发送记录」。 [本机运行日志](http://127.0.0.1:8133/runtime-logs) · [本机发送记录](http://127.0.0.1:8133/sender-history)

## 记录写到哪里

| 记录 | 存放位置和保留范围 | 可以查看的内容 |
| --- | --- | --- |
| 运行摘要 | `local-data/logs/server.log` 和 `.1` 至 `.3`。默认以 5 MiB 轮转，保留 3 个备份，工作台逐文件最多读取末尾 6 MiB 的完整记录。 | JSON 行日志。页面提取已识别的事件名、级别、时间、状态、耗时和可用的关联编号。原始服务文件可能记录更详细的异常、路径或字段。 |
| 业务记录 | `local-data/logs/business/`，分卷内容由 `index.sqlite` 索引。按北京时间日期分卷，单卷最多 1 GB，按最近 30 天和分卷总量最多 100 GB 清理。 | 接入的操作可记录输入、结果、错误和具体阶段，可分页查看同一运行的记录与原文。 |
| 发送记录 | `local-data/sender/jobs.sqlite`，发送历史保留最近 100 个任务，较早但还在排队或执行中的任务暂不裁剪。 | 任务请求、状态、步骤及时间，有产物时可打开报告或步骤截图。模型调用页另读模型事件及可取得的原文，保留期限取决于相关日志。 |
| 文本发送日志 | `/api/logs` 查询发送器的 `send_log`，单次最多返回 200 条。 | 旧的文本发送记录。结构化运行事件由运行日志接口查看。 |

## 各环节实际记录什么

| 环节 | 运行摘要里查什么 | 业务记录或任务里查什么 |
| --- | --- | --- |
| 服务及 HTTP | 启停、热重载和 `http_request`。请求行记录方法、路由模板、状态、耗时等元数据，响应通常带 `X-Request-ID`。 | 业务原文取决于接口内是否接入记录。运行日志接口自身跳过通用请求日志，审判预览状态轮询只单独记录失败。 |
| 账号与读取 | 账号选择、读取配置保存失败、连接验证、聊天读取结果。用 `reader_account_selection_saved`、`desktop_probe_failed`、`chat_history_read_failed` 等事件缩小范围。 | `history.conversations`、`history.details`、`history.members`、`history.recent` 保存接入操作的参数及结果。使用账号引用的消息查询和历史 MCP 可查 `history.query` 或 `history.member_query`。业务记录里的查询结果可能含真实的消息、联系人信息。 |
| SQL | 查看所属请求或后台轮询是否失败。 | `sql.query.request` 保存已接入查询的 SQL 和绑定值，`sql.query.result` 提供列信息，`sql.query.rows` 保存调用方实际取出的数据及所允许的列。普通数据库访问、事务和配置写入的 SQL 由代码决定是否记录。 |
| 后台监听及规则 | `desktop_messages_processed`、`desktop_group_poll_failed`、`desktop_group_cursor_reset`，以及群启用、插件开关、规则保存、`keyword_delivery` 等事件。 | `history.poll` 记录一次群读取和处理条数，并可关联读库 SQL 和在同一上下文执行的插件操作。关键词规则投递优先按 `delivery_id` 追踪。监听游标的前进仅表示读到的位置。 |
| 内置审判、梳理及模型 | `trial_group_step`、`trial_group_failed`、`chat_summary_pdf_ready`、`ai_chat_request`、`ai_chat_response`、`ai_chat_http_error`、`ai_chat_transport_error`。解析失败和响应正文无效有单独事件。 | `model.complete` 保存服务商、模型、超时、调用编号和结果。允许保留正文时可查看请求和响应，过大响应可能截断，连接失败可能只有请求和错误。任务详情另有执行步骤、报告和模型调用。 |
| 导出 | 提交、状态和下载的 HTTP 结果。 | `history.export` 记录聊天导出范围、查询行、媒体路径及字节数、媒体缺失原因和成品。联系人、群成员 CSV 分别查 `history.export_contacts`、`history.export_members`，记录行数、文件名和字节数。联系人结果中的行只记录身份、昵称、备注及头像等字段，电话和描述等详情在导出的 CSV 里查看。 |
| 工作区用户插件 | 预览通常从 HTTP 请求定位，监听内失败也可能出现在服务日志。 | `plugin.match`、`plugin.preview`、`plugin.run` 记录匹配、请求或结果，失败事件可见超时、退出或协议错误。成功批次保存 `result.json`、`tasks.jsonl`、附件；该批次只说明插件已产出操作。 |
| 发送及设备 | `sender_preflight`、`sender_job_step`、`sender_step_screen_failed` 和 ADB 连接事件。使用领取式投递时查 `phone_task_claimed`、`phone_task_result`。 | 「发送记录」查看依赖检查、步骤、截图和结果。`uncertain` 表示需要核对原群，连接成功或产物已生成单独不能证明收到。 |

「运行摘要」按已登记的事件生成描述。未识别的事件，如部分插件监听错误，会显示为「其他运行事件」。筛选范围是时间、模块、事件、状态和已支持的编号，消息 ID、群 ID、会话 ID 及原文通常要在对应业务记录里核对。账号发现、群配置修改、单次媒体读取、手机内部界面和外部服务内部状态没有统一的逐步业务记录。日志也可能只看到下游调用的边界，例如回调是否成功。 [消息流程](./message-flow) · [排障指南](./troubleshooting)

接口在进入业务操作前失败时，这次可能只有 HTTP 摘要和页面错误。聊天历史里的图片地址和头像是在历史业务记录写出后补充的，核对媒体失败时还应查看对应媒体请求。历史 MCP 的 JSON-RPC 请求 ID 与 HTTP 编号独立，HTTP 状态为 `200` 时也要检查 JSON-RPC `error` 或工具的 `isError`。 [历史 MCP](./history-mcp)

`server/runtime_logs.py` 负责摘要筛选和关联逻辑。`server/business_logs.py` 的 `business_operation` 与 `execute_business_sql` 分别记录接入的业务操作和 SQL。发送阶段的状态和步骤可从 `server/sender_jobs.py` 对照。

## 如何选关联编号

| 编号 | 对应范围 | 用法 |
| --- | --- | --- |
| `http_request_id` | 一次 HTTP 请求，通常可从响应的 `X-Request-ID` 取得。 | 可在两个来源按完整值查找。切换筛选来源时保留同一个编号。后台监听等没有对应 HTTP 请求的操作通常使用自己的运行编号。 |
| `run_id`、`operation_id` | 业务记录的运行和操作。嵌套操作共享 `run_id`，每个操作各有 `operation_id`，操作内各阶段也各有事件 ID。 | 用「查看本次运行」展开同一运行；查某条记录时选择它的事件 ID。 |
| `job_id`、`model_request_id` | 发送任务和模型请求。 | 运行摘要在仍能匹配发送历史时提供任务链接。一个任务可触发多次模型请求；比较具体法官或汇总调用时使用模型请求编号或对应事件。 |
| `delivery_id` | 关键词规则的一次投递。 | 在运行摘要中按完整编号找规则投递、领取和结果；每次领取或回写也有各自的 HTTP 请求编号。 |
| 导出任务 ID、插件 `batch_id` | 导出进度和成品，或用户插件操作清单。 | 用导出状态、文件目录或插件结果核对这些编号。导出任务 ID 和插件批次号与业务日志的 `run_id` 分开生成，可在业务事件原文里核对对应值。 |

同一秒内的记录可能来自不同操作。没有共同编号时，结合群或会话、业务输入和结果继续验证。 [排障示例](./troubleshooting)

现有 Python 审判的法官、书记官模型调用可能各自生成业务运行编号。正式审判可以从保留的发送任务找到模型请求编号，再从对应模型事件进入 `model.complete` 的原文。预览阶段用预览 ID 查看步骤，用模型请求编号核对具体调用。发送记录的模型列表依赖仍留存的服务事件。

## 本机只读接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/runtime-logs` | 查询运行摘要，传 `source=business` 切换为业务记录。可按时间、级别、模块、事件、关联编号和失败状态筛选；按返回的 `next_cursor` 翻页。 |
| `GET /api/runtime-logs/{事件 ID}` | 查看准确的一条事件和同编号的关联摘要。 |
| `GET /api/runtime-logs/runs/{运行编号}` | 查看同一次业务运行的各阶段，按 `next_cursor` 翻页。 |
| `GET /api/runtime-logs/{业务事件 ID}/payload` | 查询该业务事件的原文。用返回的 `next_offset` 继续读取大结果；偏移量按 UTF-8 字节计算。 |
| `GET /api/sender/history` | 按 `offset` 和 `limit` 查看发送历史。任务状态也可用 `GET /api/sender/jobs/{任务号}` 查看。 |

业务记录列表、事件、运行和原文接口限制本机回环访问，响应带 `Cache-Control: no-store`。业务文件和导出文件都可能包含个人信息。给本机 Codex 或 WorkBuddy 时可先复制故障提示词，让它用工作台生成的链接读取对应记录。查询已过期的事件会返回 `410`。分卷缺失时会提示读取失败。原文写入失败可能显示 `business_capture_failed`，原业务操作仍可能成功。 [本机运行日志](http://127.0.0.1:8133/runtime-logs)

## 用两次合成超时验证追踪

1. 按合成工作台说明启动样例。在群配置的「用户插件」中，使用「合成超时场景」连续两次预览 `验收超时`。[启动合成工作台](./workspace-exports#用合成群聊验收)
2. 打开同一个合成工作台的「运行日志」，选择「业务记录」，在「事件名」填 `plugin.preview.error`。两次失败的文字相同，每次执行各有一个业务运行编号。
3. 选中第二次失败，点「查看本次运行」，核对同一运行的 `plugin.preview.request` 和错误原文。请求应对应此次插件和触发词，错误应说明该次预览超时。用第一次运行的编号对照两个请求，确认每个编号只展开自己的记录。

运行编号以当前合成工作台生成的值为准。查询和下载都可使用同一个后端地址，适合在手机离线时验证排障路径。

查询与存储的实现入口分别是 `server/runtime_logs.py`、`server/logging_setup.py`、`server/business_logs.py` 和 `server/sender_jobs.py`。要核对某条业务记录的字段，先按表中的操作名搜索 `business_operation` 调用，再查看它记录的参数、阶段和返回值。
