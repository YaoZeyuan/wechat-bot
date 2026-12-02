# 读懂一次运行的日志

同一个插件连续超时两次，怎样知道第二次收到了什么参数？在工作台打开「调试工具 → 运行日志」。**运行摘要**告诉你服务在哪一步报错，**业务记录**可以展开这次调用的输入和错误。想确认手机是否发出报告，则打开「发送记录」查看任务的执行步骤。[本机运行日志](http://127.0.0.1:8133/runtime-logs) · [本机发送记录](http://127.0.0.1:8133/sender-history)

## 跟着一次插件超时查日志 {#用两次合成超时验证追踪}

先按教程启动合成工作台。下面用同一组样例数据制造两次相同的错误，手机可以保持离线。[启动合成工作台](./first-chat)

1. 打开合成群的配置。在「用户插件」选择「合成超时场景」，在「模拟消息」里输入 `验收超时`。点击「运行预览」，等页面报告超时，再执行一次。[打开合成群配置](http://127.0.0.1:8146/group?group=fixture%40chatroom)
2. 打开**同一个合成工作台**的「运行日志」。将「来源」选为「业务记录」，在「事件名」输入 `plugin.preview.error`，点击「筛选」。刚才的两次失败各对应一条记录。[打开合成运行日志](http://127.0.0.1:8146/runtime-logs)
3. 选中最新的一条，点击「查看本次运行」。找到 `plugin.preview.request`，点击「查看原文」，可以读到插件、触发词和本次预览的标识。再打开 `plugin.preview.error` 的原文，就能看到这次失败的原因。

两次预览的触发词、错误甚至发生时间都可能相同，但各有自己的 `run_id`。用第一次的编号再查一遍，就能看到两次请求里各自的预览标识。排查真实故障时也可以这样排除相邻的操作。

## 我手上的编号可以查什么？ {#如何选关联编号}

在「关联编号」输入完整值。先判断编号来自网页、业务记录还是发送任务，再决定看哪个来源。

| 手上有什么 | 从哪里查 |
| --- | --- |
| 网页报错给出的 HTTP 请求号 | 在「运行摘要」查 `http_request_id`，看到接口和状态后，保留编号切换到「业务记录」。它通常也在响应头 `X-Request-ID` 中。 |
| 一条业务事件 | 用事件 ID 打开这条原文。同一次操作的请求、结果或错误共享 `operation_id`，同一上下文中嵌套的操作共享 `run_id`。 |
| 发送任务号 `job_id` 或模型请求号 `model_request_id` | 用「发送记录」查看任务，或在「运行摘要」按编号筛选。一次审判可以调用多个模型，按具体请求区分法官和书记官。 |
| 关键词规则的投递号 `delivery_id` | 在「运行摘要」按投递号查。使用手机领取式投递时，同一个号可以串起命中、领取和回写结果。 |

**还有两个容易认错的编号。** 聊天导出接口返回的 `id` 用来查导出进度，成品也会在 `history.export.result` 的原文里记录 `job_id`。用户插件预览响应中的 `run_id` 指插件产物批次，出现在批次目录和操作清单中。要找预览的业务日志，用 HTTP 请求编号定位请求，再取业务事件显示的 `run_id`。

后台监听通常没有 HTTP 请求号。可以先按时段和事件名找到候选，再在业务原文核对群、消息和运行编号。正式审判中的不同模型调用也可能各有一个业务运行编号。从发送任务的「模型调用」找到具体请求，再进入该模型事件对应的业务记录。

## 哪些环节能看到原始数据？ {#各环节实际记录什么}

### 读取消息和查询数据库

从业务事件名入手。会话列表、会话详情、成员和最近消息分别用 `history.conversations`、`history.details`、`history.members`、`history.recent`。带账号引用的历史查询和 MCP 工具用 `history.query`，限定成员时用 `history.member_query`。

对于接入了业务记录的 SQL，`sql.query.request` 包含语句和绑定值，`sql.query.result` 提供列名，`sql.query.rows` 只保存调用方取出的行和允许记录的列。每一次数据库访问并不都有这样的记录。消息页补充图片地址和头像发生在历史查询之后，图片打不开时要查那次媒体请求。

### 监听、模型与发送

- **监听。** `history.poll` 记下账号、群和本轮处理条数。在运行摘要用 `desktop_group_poll_failed` 查读取失败，用 `desktop_group_cursor_reset` 查监听位置重置。游标前进表示新消息已经读过。
- **模型。** `model.complete` 记录服务商、模型、超时和调用编号。允许记录正文时可以核对请求及响应。传输失败时可能只有请求和异常，过长的响应可能截断。审判步骤查 `trial_group_step`，预览查 `trial_preview_step`，聊天梳理生成 PDF 时可查 `chat_summary_pdf_ready`。
- **发送。** `sender_preflight` 是依赖检查，`sender_job_step` 是执行步骤。打开相应任务可见状态及已保存的截图。手机领取式投递还可查 `phone_task_claimed` 和 `phone_task_result`。若结果是「待核对」，要去目标群确认本次送达情况。

### 导出和用户插件

聊天导出的 `history.export` 记录范围、读出的消息、媒体是否找到，以及成品路径。联系人和群成员 CSV 分别查 `history.export_contacts`、`history.export_members`。联系人业务结果里保留标识、昵称、备注和头像等信息，完整资料以导出的 CSV 为准。

用户插件预览查 `plugin.preview`。监听触发时，先查 `plugin.match` 看是否匹配，再查 `plugin.run` 看有没有返回操作。匹配成功并执行后，可以在批次目录找到 `result.json`、`tasks.jsonl` 和附件。

### 只有摘要时怎么办？

HTTP 摘要记录方法、路由、状态与耗时。请求在校验阶段被拒绝时，业务记录可能还没开始。运行日志页面自己的请求会跳过通用请求日志，审判预览状态轮询也只单独记录失败。MCP 请求即使 HTTP 状态为 `200`，仍要检查 JSON-RPC 的 `error` 或工具结果的 `isError`。JSON-RPC 的 `id` 是客户端用来对应响应的编号。[MCP 错误与返回值](./history-mcp)

账号发现、群配置修改、单次媒体读取、手机界面操作和外部服务内部处理的记录粒度各不相同。部分服务事件在页面只显示为「其他运行事件」。这时回到原页面拿到错误、路径或任务状态，再和可用的事件对照。[按现象排障](./troubleshooting)

## 从程序查询日志 {#本机只读接口}

下面这段 PowerShell 会找出合成工作台最近一次插件预览失败，再列出同一运行的步骤。先完成页首的练习，保持合成工作台运行。

```powershell
$api = 'http://127.0.0.1:8146/api/runtime-logs'
$page = Invoke-RestMethod "${api}?source=business&event=plugin.preview.error&limit=1"
$failure = $page.items[0]
$run = Invoke-RestMethod "$api/runs/$($failure.run_id)"
$run.items | Select-Object event, id
```

要读该次错误的原文，请求 `GET /api/runtime-logs/{事件 ID}/payload`。较长原文的 `next_offset` 是 UTF-8 字节偏移，下一次请求原样传入 `offset` 即可。默认工作台的 API 地址为 `http://127.0.0.1:8000`。

::: details 其他查询和分页方式

- `GET /api/runtime-logs` 查摘要。加 `source=business` 查业务记录，两者都可按 `event`、`reference`、`failed_only` 等字段筛选。
- `GET /api/runtime-logs/{事件 ID}` 查一条事件详情和可关联的摘要。列表和 `/runs/{运行编号}` 返回的 `next_cursor` 可原样用作下一页的 `cursor`。
- `GET /api/sender/history` 用 `offset` 和 `limit` 翻页。已有发送任务号时，用 `GET /api/sender/jobs/{任务号}` 查状态。

:::

## 日志存在哪里，保留多久？ {#记录写到哪里}

- **运行摘要**来自 `local-data/logs/server.log`。每份默认 5 MiB，保留三个备份。页面从每个文件末尾最多读取 6 MiB 的完整记录。
- **业务原文**保存在 `local-data/logs/business/`，由 `index.sqlite` 建索引。按北京时间分卷，每卷最多 1 GB，保留最近 30 天，总量上限为 100 GB。原文可能包含聊天和联系人资料，相关接口仅在本机回环地址可用，响应带 `Cache-Control: no-store`。
- **发送记录**在 `local-data/sender/jobs.sqlite`，页面显示最近 100 个任务，较早的排队或执行中任务暂缓清理。「模型调用」还依赖留存的服务事件。旧的文本发送日志另由 `GET /api/logs` 查询，单次最多 200 条。

打开旧事件返回 `410` 时，该记录已超出可查询范围。若索引仍在但分卷缺失，读取原文会报错。看到 `business_capture_failed` 表示业务原文写入失败，要回到发起操作的页面确认操作本身的结果。

查询与存储的实现分别在 `server/runtime_logs.py`、`server/logging_setup.py`、`server/business_logs.py` 和 `server/sender_jobs.py`。
