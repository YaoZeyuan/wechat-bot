---
description: 在工作台预览一份回执，用两个文件编写 TypeScript 插件，再通过 HTTP 检查回复和附件。
---

# 编写和预览用户插件

用户插件是一个由群消息触发的本地脚本。工作台把消息交给脚本，脚本返回它想生成的文字或附件。下面先用已有插件看清一次回复，再用两个文件写一个自己的插件。

## 先看看一份回执

打开群的机器人配置，找到「用户插件」。如果在使用[合成工作台](./first-chat)，已经安装了「群聊回执示例」。如果使用自己的工作台，将仓库自带的 `plugins/example_receipt` 整个目录复制到页面显示的安装目录（默认 `local-data/plugins/`），然后点「刷新插件」。

1. 选中「群聊回执示例」，在「模拟消息」输入 `生成回执`，点击「运行预览」。即使插件显示「已停用」，也可以预览。
2. 你会看到两项操作。第一项是「群聊回执已生成。」，第二项是 `回执.txt`。打开附件，里面记录了这次模拟消息的群 ID 和消息 ID。
3. 将模拟消息改成 `回执无操作` 再运行。这次触发成功，页面显示生成 **0 项操作**。如果输入 `你好`，页面会显示「未匹配触发词」，脚本没有运行。

这三种结果能分别验证输出、空结果和触发条件。预览只生成本地文件。要跟踪真实投递，请查看 [Sender 的发送记录](./runtime-observability)。

## 写一个只回复文字的插件

在页面显示的安装目录中新建 `hello_group` 文件夹，放入下面两个 UTF-8 文件。先写 `plugin.json`，告诉工作台收到哪句话时启动哪个脚本。

```json [plugin.json]
{
  "version": 1,
  "id": "hello_group",
  "name": "问候群友",
  "runtime": "node",
  "entry": "run.mts",
  "triggers": ["向群友问好"]
}
```

再写 `run.mts`。脚本从标准输入（stdin）读取一次触发事件，向标准输出（stdout）写一个含 `operations` 的 JSON 对象。数组的顺序就是回复的顺序。

```ts [run.mts]
import { readFileSync } from 'node:fs'

const request = JSON.parse(readFileSync(0, 'utf8')) as { event: { text: string } }
const greeting = `大家好！收到了「${request.event.text}」。`
console.log(JSON.stringify({ operations: [{ type: 'text', text: greeting }] }))
```

回到工作台，点「刷新插件」，选中「问候群友」。在模拟消息里输入 `向群友问好` 并运行预览。页面应显示“大家好！收到了「向群友问好」。” 到这一步就可以修改 `run.mts`，用下一次预览检验新的文案。

需要让群内真实消息触发时，先保存插件配置，再点「在本群启用」，并开启该群监听。启用状态按账号和群分别保存。同一群的两个已启用用户插件不能占用同一个触发词。[开启群监听](./message-flow)

## 从程序运行预览 {#http-preview}

自动化验收可以直接使用 HTTP。先[启动合成后端](./agent-tools#用合成群聊验证调用)，保持它在 `8149` 端口运行。下面的 PowerShell 示例使用预装的回执插件，无需安装上面的问候插件。

```powershell
$backend = 'http://127.0.0.1:8149'
$account = (Invoke-RestMethod "$backend/api/reader/local-accounts").selected.account_ref
$payload = @{
    account_ref = $account
    text = '生成回执'
    preview_id = [guid]::NewGuid().ToString()
} | ConvertTo-Json
$plugin = "$backend/api/reader/user-plugins"
$http = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$plugin/example_receipt/preview?group_id=fixture%40chatroom" `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($payload))
$result = [Text.Encoding]::UTF8.GetString($http.RawContentStream.ToArray()) | ConvertFrom-Json
$result.operations | Select-Object sequence, type, text
```

返回的 `matched_trigger` 应为 `生成回执`，`operations` 依次为 `text` 和 `file`。每次独立预览使用新的 UUID。相同预览 ID、触发文本、账号、群和插件会复用已完成批次。

要查看清单，用本次响应中的 `run_id` 访问 `preview-runs`。同一目录下，把 `tasks.jsonl` 换成文件操作实际返回的 `attachment.path`，即可取得附件。

```powershell
$batch = "$plugin/preview-runs/$($result.run_id)"
$download = Invoke-WebRequest -UseBasicParsing -Uri "$batch/tasks.jsonl?account_ref=$account"
[Text.Encoding]::UTF8.GetString($download.RawContentStream.ToArray())
```

## 插件接口

| 环节 | 约定 |
| --- | --- |
| 清单 | `version` 为 `1`。目录名等于 `id`，首字符是小写字母，之后使用小写字母、数字或下划线，总长 2–64。桌面版的 `runtime` 填 `node`，`entry` 指向目录内的 TypeScript 或 JavaScript 入口文件。直接运行的 TypeScript 使用 Node 支持的可擦除类型写法 |
| 触发与配置 | `triggers` 至少一项，去掉首尾空白后按整条消息匹配。可选 `settings` 提供默认值，工作台预览读取该群已保存的配置 |
| 输入 | UTF-8 JSON，顶层含 `version`、`run_id`、`account_ref`、`preview`、`event`、`settings` 和 `output_directory`。`event` 提供 `group_id`、`message_id`、`sender_id`、`timestamp_ms` 与 `text` |
| 文字操作 | `{"type":"text","text":"处理完毕"}`。文字不能为空，最多 20,000 字符 |
| 文件操作 | 先在 `output_directory` 中写入文件，再返回 `{"type":"file","path":"报告.txt"}`。路径相对该目录，单件上限 32 MiB |
| 执行限制 | stdout 只输出一个 JSON 对象，最多 1 MiB、20 项操作。诊断文字写 stderr。`timeout_seconds` 默认 15，可设 1–60。超时、非零退出码或结果无效会使本批次失败 |

### 去哪里找生成的文件

预览保存到 `local-data/plugin-previews/<批次 ID>/`，群监听触发的批次保存到 `local-data/plugin-runs/<批次 ID>/`。每批的 `tasks.jsonl` 一行对应一项操作。`batch_id` 等于预览返回的 `run_id`，`sequence` 从 1 开始，`source_message_id` 来自触发事件。每行还包含 `version`、`task_id`、`account_ref`、`group_id`、`plugin_id` 和 `type`。

文件操作的 `attachment` 给出 `resource/` 下的相对路径、原文件名、字节数、媒体类型和 SHA-256。群内重复处理同一触发消息时，同一插件会复用已完成的批次。若预览失败，在「运行日志 → 业务记录」查找 `plugin.preview` 并展开这次错误。[理解日志里的运行编号](./runtime-observability#如何选关联编号)

### 给本机 Harness 的开发提示词 {#给本机-harness-的开发提示词}

可以在项目根目录的 PowerShell 执行下面一行。输出会带上本机的项目绝对路径，复制后再补充你想实现的触发词与回复即可。

```powershell
"请在项目 $((Get-Location).Path) 中编写一个用户插件。先读 docs/pages/workspace-plugins.md 和 plugins/example_receipt/。沿用 version 1 的输入输出协议，用合成消息预览命中、未命中和附件下载，并说明如何复现。"
```
