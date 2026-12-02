---
description: 用一个合成群的七条消息，在 PowerShell 里发现 MCP 工具、读取最新发言，并翻到上一页。
---

# 第一次调用群聊工具

假设有人问「合成群聊里的最后一条发言是什么？」模型需要先拿到消息才能作答。工作台通过 MCP（模型上下文协议）提供群聊历史。本教程用 PowerShell 充当客户端，依次发现工具、传入参数、读回结果。最后，你会拿到可以引用的消息 ID。

## 启动一个示例群 {#用合成群聊验证调用}

在 Windows 上打开项目根目录，使用已经安装项目依赖的 `.venv`。以下命令在 `8149` 端口启动一个带七条合成消息的后端。示例数据保存在临时目录，手机与微信均可离线。[安装项目依赖](./getting-started)

如果上一节的示例工作台仍在运行，可以直接使用它，跳到下一节，把 `$backend` 里的端口改为 `8146` 即可。[读一段示例聊天](./first-chat)

```powershell
.\.venv\Scripts\python.exe -c "import uvicorn; from tests.workspace_53_fixture import create_app; uvicorn.run(create_app(serve_frontend=False), host='127.0.0.1', port=8149)"
```

保持这个终端打开。看到 `Uvicorn running on http://127.0.0.1:8149` 后，在**第二个 PowerShell 终端**里依次执行下文的代码块。

## 让客户端发现工具 {#mcp-工具调用}

先定义一个发送 JSON-RPC 请求的小函数。它把命令发往同一个 `/mcp` 地址，返回响应中的 `result`。后面可以专心看每次调用做了什么。

```powershell
$backend = 'http://127.0.0.1:8149'
$headers = @{ Accept = 'application/json, text/event-stream' }

function Invoke-Mcp($method, $parameters, $id) {
    $request = @{ jsonrpc = '2.0'; method = $method; params = $parameters }
    if ($null -ne $id) { $request.id = $id }
    $json = $request | ConvertTo-Json -Depth 8
    $http = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$backend/mcp" -Headers $headers `
        -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json))
    if ($http.StatusCode -eq 202) { return }
    $response = [Text.Encoding]::UTF8.GetString($http.RawContentStream.ToArray()) | ConvertFrom-Json
    if ($response.error) { throw $response.error.message }
    if ($response.result.isError) { throw $response.result.content[0].text }
    $response.result
}
```

客户端和服务端先协商协议版本，然后用 `tools/list` 获取工具清单。

```powershell
$init = Invoke-Mcp 'initialize' @{
    protocolVersion = '2025-11-25'
    capabilities = @{}
    clientInfo = @{ name = 'history-tutorial'; version = '1.0' }
} 1
$headers['MCP-Protocol-Version'] = $init.protocolVersion
Invoke-Mcp 'notifications/initialized' @{}
$catalog = Invoke-Mcp 'tools/list' @{} 2
$catalog.tools.name
```

你会看到 `query_group_history` 和 `query_group_member_history`。前者读取一个群的发言，后者只读取群里某位成员的发言。对于开头的问题，选第一个。

## 问这个群最后说了什么 {#获取账号、群和成员-id}

群名可以重复。查询需要当前账号的引用 `account_ref` 和目标群的内部 ID `group_id`。示例群的 ID 是 `fixture@chatroom`，账号引用可以向本机后端获取。

```powershell
$account = (Invoke-RestMethod "$backend/api/reader/local-accounts").selected.account_ref
$query = @{ account_ref = $account; group_id = 'fixture@chatroom'; limit = 1 }
$call = @{ name = 'query_group_history'; arguments = $query }
$page = (Invoke-Mcp 'tools/call' $call 3).structuredContent
$page.items[0] | Select-Object messageId, text
```

```text
messageId   text
---------   ----
message_0:7 生成回执
```

现在就有了答案。这个群最后一条发言是「生成回执」，来源是 `message_0:7`。`text` 是消息正文，`messageId` 让你能在同一账号、同一群里找回这条依据。

## 再向前读一条

刚才只取了一条，`$page.has_more` 是 `True`。把返回的游标原样放进下一次调用，其余查询条件沿用上一页。

```powershell
$query.cursor = $page.next_cursor
$older = (Invoke-Mcp 'tools/call' $call 4).structuredContent
$older.items[0].messageId
```

这次应得到 `message_0:6`。如果问题换成了“这位成员上一次说了什么？”，可以从刚才的消息取出发送者 ID，向另一个工具发起全新的查询。

```powershell
$member = @{
    account_ref = $account
    group_id = 'fixture@chatroom'
    member_id = $page.items[0].sender.username
    limit = 1
}
$byMember = Invoke-Mcp 'tools/call' @{ name = 'query_group_member_history'; arguments = $member } 5
$byMember.structuredContent.items[0].text
```

示例里的这位成员是 `two`，你会再次看到「生成回执」。练习结束后，可以在第一个终端按 `Ctrl+C` 关闭示例服务。

## 把这次查询放进 Agent {#接入审判-agent}

刚才是你读了工具说明，决定查整个群还是某个成员。开发审判 Agent 时，模型也需要看到这些说明，应用负责执行它提出的调用。

1. **应用准备上下文。** 收到触发事件后，记住这次运行的账号和群，把 `tools/list` 返回的工具名称、说明和输入结构提供给模型。
2. **模型提出查询。** 例如，模型希望用 `query_group_member_history` 查看某位成员先前的发言。应用填入已绑定的账号和群，执行 `tools/call`。
3. **应用带着结果再问模型。** 将 `structuredContent` 作为工具结果传回。模型据此撰写回复，或者请求下一页。引用发言时，一并保留账号、群和 `messageId`。

这三个步骤是拟接入 Kotlin 审判 Agent 的位置。当前已经可以在本机验证的是两个只读历史工具。连接自己的账号、查询时间范围或配置 DeepSeek Harness 时，可查阅 [群聊历史 MCP 参考](./history-mcp)。

## 如何验证回复内容 {#用-http-预览插件输出}

如果接下来要验证一段文字和一份附件能否正确生成，可以复用同一个示例群，通过 HTTP 运行「群聊回执示例」，直接查看回复和清单。该预览会执行用户插件并保存本地文件，适合在手机离线时调试。[运行插件预览](./workspace-plugins#http-preview)
