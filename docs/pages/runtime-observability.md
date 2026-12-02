# 读懂一次运行的日志

同一个插件连续超时两次，怎样知道第二次收到了什么参数？在工作台打开「调试工具 → 运行日志」。**运行摘要**告诉你服务在哪一步报错，**业务记录**可以展开这次调用的输入和错误。想确认手机是否发出报告，则打开「发送记录」查看任务的执行步骤。[本机运行日志](http://127.0.0.1:8133/runtime-logs) · [本机发送记录](http://127.0.0.1:8133/sender-history)

## 跟着一次插件超时查日志 {#用两次合成超时验证追踪}

先按教程启动合成工作台。下面用同一组样例数据制造两次相同的错误，手机可以保持离线。[启动合成工作台](./first-chat)

1. 打开合成群的配置。在「用户插件」选择「合成超时场景」，在「模拟消息」里输入 `验收超时`。点击「运行预览」，等页面报告超时，再执行一次。[打开合成群配置](http://127.0.0.1:8146/group?group=fixture%40chatroom)
2. 打开**同一个合成工作台**的「运行日志」。将「来源」选为「业务记录」，在「事件名」输入 `plugin.preview.error`，点击「筛选」。刚才的两次失败各对应一条记录。[打开合成运行日志](http://127.0.0.1:8146/runtime-logs)
3. 选中最新的一条，从「关联事件」打开 `plugin.preview.request`。点「查看原文」能读到插件和触发词。再打开 `plugin.preview.error` 的原文核对失败原因。

在日常工作台中，两次预览各有自己的 `trace_id`。用第一次的编号搜索，即可查看那次请求的事件。

## 我手上的编号可以查什么？ {#如何选关联编号}

| 编号 | 用途 |
| --- | --- |
| `trace_id` | 查一次请求。服务在入口生成，放在响应头 `X-Trace-ID` 中。同一次请求的步骤共用它。将完整编号贴入「运行日志」的链路筛选框，即可查运行摘要和业务记录。 |
| `job_id` | 查一个后台任务。在「导出任务」或「发送记录」用它核对任务状态和产物。若任务涉及多个请求，可沿任务事件中的 `trace_id` 查每一次请求。 |

一条链路中的相邻 SQL、媒体和模型事件可在「关联事件」展开查看。纯后台事件也可以按时间和事件名搜索。

## 哪些环节能看到原始数据？ {#各环节实际记录什么}

### 读取消息和查询数据库

从业务事件名入手。会话列表、会话详情、成员和最近消息分别用 `history.conversations`、`history.details`、`history.members`、`history.recent`。带账号引用的历史查询和 MCP 工具用 `history.query`，限定成员时用 `history.member_query`。

对于接入了业务记录的 SQL，`sql.query.request` 包含语句和绑定值，`sql.query.result` 提供列名，`sql.query.rows` 只保存调用方取出的行和允许记录的列。每一次数据库访问并不都有这样的记录。消息页补充图片地址和头像发生在历史查询之后，图片打不开时要查那次媒体请求。

聊天记录的 `chat_history_step` 事件与本次 HTTP 请求共用 `trace_id`。`step_during_ms` 是该步耗时，`total_during_ms` 是从请求进入到该步结束的累计耗时。先比较账号定位、库查询、媒体处理和头像补充，再展开库查询中的分库读取解码、发送者资料和账号校验。父阶段已经包含子阶段的耗时。最终 HTTP 事件的 `total_during_ms` 记录接口整段耗时。

### 监听、模型与发送

- **监听。** `history.poll` 记下账号、群和本轮处理条数。在运行摘要用 `desktop_group_poll_failed` 查读取失败，用 `desktop_group_cursor_reset` 查监听位置重置。游标前进表示新消息已经读过。
- **模型。** `model.complete` 记录服务商、模型和超时。允许记录正文时可以核对请求及响应。传输失败时可能只有请求和异常，过长的响应可能截断。审判步骤查 `trial_group_step`，预览查 `trial_preview_step`，聊天梳理生成 PDF 时可查 `chat_summary_pdf_ready`。
- **发送。** `sender_preflight` 是依赖检查，`sender_job_step` 是执行步骤。打开相应任务可见状态及已保存的截图。手机领取式投递还可查 `phone_task_claimed` 和 `phone_task_result`。若结果是「待核对」，要去目标群确认本次送达情况。

### 导出和用户插件

聊天导出的 `history.export` 记录范围、读出的消息、媒体是否找到，以及成品路径。联系人和群成员 CSV 分别查 `history.export_contacts`、`history.export_members`。联系人业务结果里保留标识、昵称、备注和头像等信息，完整资料以导出的 CSV 为准。

用户插件预览查 `plugin.preview`。监听触发时，先查 `plugin.match` 看是否匹配，再查 `plugin.run` 看有没有返回操作。匹配成功并执行后，可以在批次目录找到 `result.json`、`tasks.jsonl` 和附件。

### 只有摘要时怎么办？

HTTP 摘要记录方法、路由、状态与耗时。请求在校验阶段被拒绝时，业务记录可能还没开始。运行日志页面自己的请求会跳过通用请求日志，审判预览状态轮询也只单独记录失败。MCP 请求即使 HTTP 状态为 `200`，仍要检查 JSON-RPC 的 `error` 或工具结果的 `isError`。[MCP 错误与返回值](./history-mcp)

账号发现、群配置修改、单次媒体读取、手机界面操作和外部服务内部处理的记录粒度各不相同。部分服务事件在页面只显示为「其他运行事件」。这时回到原页面拿到错误、路径或任务状态，再和可用的事件对照。[按现象排障](./troubleshooting)

## 从程序查询日志 {#本机只读接口}

把浏览器响应头里的 `X-Trace-ID` 代入下面的命令，即可查询本机工作台的这次请求。

```powershell
$api = 'http://127.0.0.1:8133/api/runtime-logs'
$traceId = '在此填入 X-Trace-ID'
$page = Invoke-RestMethod "${api}?trace_id=$traceId"
$page.items | Select-Object event, step, step_during_ms, total_during_ms
```

需要检查错误原文时，从列表中打开事件，点击「查看原文」。较长原文可按页面的分页按钮继续阅读。

::: details 其他查询和分页方式

- `GET /api/runtime-logs` 查摘要。加 `source=business` 查业务记录，两者都支持按 `trace_id`、`event`、`failed_only` 筛选。
- 列表返回的 `next_cursor` 可原样用作下一页的 `cursor`。
- `GET /api/sender/history` 用 `offset` 和 `limit` 翻页。已有发送任务号时，用 `GET /api/sender/jobs/{任务号}` 查状态。

:::

## 日志存在哪里，保留多久？ {#记录写到哪里}

运行摘要和业务原文分别在内存中攒批。运行中最早一条等待满 5 秒或累计到 1,000 条时，先到的条件触发该批写盘。打开日志页或调用查询接口不会提前写盘。正常退出时会把剩余记录写完再关闭。

- **运行摘要**来自 `local-data/logs/server.log`。每份默认 5 MiB，保留三个备份。页面从每个文件末尾最多读取 6 MiB 的完整记录。
- **业务原文**保存在 `local-data/logs/business/`，由 `index.sqlite` 建索引。按北京时间分卷，每卷最多 1 GB，保留最近 30 天，总量上限为 100 GB。原文可能包含聊天和联系人资料，相关接口仅在本机回环地址可用，响应带 `Cache-Control: no-store`。
- **发送记录**在 `local-data/sender/jobs.sqlite`，页面显示最近 100 个任务，较早的排队或执行中任务暂缓清理。「模型调用」还依赖留存的服务事件。旧的文本发送日志另由 `GET /api/logs` 查询，单次最多 200 条。

打开旧事件返回 `410` 时，该记录已超出可查询范围。若索引仍在但分卷缺失，读取原文会报错。看到 `business_capture_failed` 表示业务原文写入失败，要回到发起操作的页面确认操作本身的结果。

查询与存储的实现分别在 `server/runtime_logs.py`、`server/logging_setup.py`、`server/business_logs.py` 和 `server/sender_jobs.py`。
