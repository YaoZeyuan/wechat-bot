# 基座关键链路

基座包括本地聊天读取、群监听与插件分发、报告与名单导出、Android 投递以及运行记录。开发审判 Agent 时，可以从只读历史查询和本地预览接入。以下入口和产物对应当前仓库实现。

## 从哪里进入

| 入口 | 用途 |
| --- | --- |
| [本机工作台](http://127.0.0.1:8133/) | 选读取账号、看群聊、配置监听和插件、看导出与发送结果。 |
| [FastAPI 接口说明](http://127.0.0.1:8000/docs) | 看当前服务的 HTTP 请求、字段和响应模型。端口以本机启动配置为准。 |
| `/mcp` | 提供给本机 Agent 或 Harness 的只读工具。详见 [Agent 可调用的接口](./agent-tools)。 |
| [本机运行日志](http://127.0.0.1:8133/runtime-logs) | 查服务事件及带原始输入、输出的业务记录。[日志覆盖与编号](./runtime-observability) |

## 账号与聊天读取

1. **发现和选择。** 「账号与读取」显示上次保存的账号列表。刷新列表更新资料和文件占用状态，选择账号后用 `account_ref` 指定这份本机账号库。文件占用状态对应最近一次检测。
2. **验证可读。** `GET /api/reader/local-account/check` 实际查询联系人库和会话库。准备读取时会先复用已保存的密钥。消息分库按会话读取，有分库缺项时从失败页面进入「排障指南」，提示词带上分库名和可取得的请求编号。
3. **查询。** 聊天页通常从 `/api/reader/history/conversations` 取会话，再从 `/api/reader/history/messages` 查询消息。按群或成员的 MCP 查询共用历史读取层，能返回稳定的来源 `messageId`。同秒消息按完整位置分页，换账号时需要重取 `account_ref` 和查询结果。
4. **显示媒体。** 图片、表情和封面通过单独的接口解析。聊天查询可先返回正文和媒体类型。图片能展示到哪一级取决于本机是否有对应原图、预览图或缩略图。

源码入口为 `server/reader.py`、`server/history_query.py`、`server/history_mcp.py` 和 `server/sqlcipher_reader.py`。使用账号引用的历史查询进入 `history.query` 或 `history.member_query`。会话、群详情和成员查询分别查 `history.conversations`、`history.details`、`history.members`。[历史 MCP](./history-mcp) · [读取排障](./troubleshooting)

## 群监听到回复和投递

| 阶段 | 当前实现 | 去哪里核对 |
| --- | --- | --- |
| 轮询 | `server/reader.py` 调用 `server/polling.py`，只轮询已启用的群。首次从当前进度建立游标，后续倒查到游标，再按从旧到新处理新消息。 | 「群机器人」看全局和群开关、最后成功时间和错误。`history.poll` 查看每群的轮询输入和条数。 |
| 构造事件 | 入站文字和引用消息可形成 `MessageEvent`，包含群、事件编号、发送者、时间及正文。配置机器人身份后会跳过该身份的发言。 | 用账号引用、群 ID 和来源消息 ID 在聊天记录核对。监听事件编号可包含账号前缀。[消息与运行编号](./agent-tools) |
| 内置插件 | `server/group_plugins.py` 读取全局开关与群配置，按命令和路由分发。已实现审判、问答、聊天梳理、成员评价、秩序管理等入口。审判匹配单独一条普通文本 `审判`。 | 「群机器人」核对本群生效配置，「插件管理」核对总开关和默认配置。[配置与继承](./configuration) |
| 现有 Python 审判 | 按旧的小时窗口和消息上限准备证据，调用法官与书记官模型，生成 HTML。正式流程还处理群通知、报告投递以及配置允许时的后续警告。 | 看「发送记录」的审判步骤、模型请求和 HTML 报告，或用 `trial_group_step`、`trial_group_failed` 查运行日志。[一次审判实例](./message-flow) |
| Sender | 已生成的文本或受支持的附件进入 `server/sender_jobs.py` 的任务队列，由 Android 执行会话定位与确认。工作台保留每项状态、步骤和可用的截图。 | 用 Sender 任务编号开「发送记录」。状态为「待核对」时先确认原群是否已收到。[投递排障](./troubleshooting) |

轮询记录中的条数是该批被读取和处理的消息数。游标更新后仍应查看审判或发送任务的结果。现有审判的冷却时间和监听游标各有用途，任务 5 的上次成功审判位置需要单独保存。

## 可独立验证的链路

| 操作 | 会生成什么 | 观测入口 |
| --- | --- | --- |
| **审判预览** | 按所选群的现行设置调用 Python 审判，返回步骤和本机 HTML。入口 `POST /api/reader/trial-preview?group_id=...` 启动，`GET /api/reader/trial-preview/status?group_id=...` 查结果。模型调用使用该群生效的连接与配置。 | 预览状态中的 `id` 和报告链接，运行日志的 `trial_preview_step`、`trial_preview_failed`。手机可以离线。 |
| **用户插件预览或监听触发** | Python 或 Node 子进程按约定返回文本与文件操作，工作台校验并生成 `tasks.jsonl` 和附件，分别保存在 `local-data/plugin-previews/` 或 `local-data/plugin-runs/`。 | 预览结果中的批次编号、`plugin.preview`、`plugin.match`、`plugin.run`。Task JSONL 描述拟执行操作，Sender 送达需单独查发送记录。[用户插件协议](./workspace-plugins) |
| **聊天与名单导出** | 聊天导出是后台任务，输出 TXT 或 `index.html` 与资源目录。联系人和群成员通过独立的 CSV 接口直接返回。 | 聊天导出用 `job_id` 查任务状态，用 `history.export` 查读取过程和生成位置。名单查 `history.export_contacts`、`history.export_members`。[导出操作](./workspace-exports) |

审判预览与聊天导出任务的即时进度保存在当前服务进程。可保留生成的 HTML 或 TXT 和业务记录，用于服务重启后核对。

## 手机离线时验收基座

启动合成工作台，在同一个测试群完成历史筛选、MCP 查询、聊天导出与用户插件预览。用样例插件生成正文和附件，再触发合成超时，到运行日志按运行编号找到输入与失败内容。这个环境使用临时数据和离线设备状态，适合检查读取、调用协议和日志关联。[合成工作台启动与验收](./workspace-exports#用合成群聊验收) · [日志复现步骤](./runtime-observability#用两次合成超时验证追踪)
