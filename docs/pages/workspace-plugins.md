# 安装并调试用户插件

从群机器人配置打开「用户插件」。把仓库中的 `plugins/example_receipt` 整个目录复制到 `local-data/plugins/`，然后刷新插件。选中「群聊回执示例」，用 `生成回执` 运行预览。工作台显示一条文字和一个可下载的 `回执.txt`，还可以下载 `tasks.jsonl`。输入 `回执无操作` 可以检查返回空数组的情况。

预览使用已经保存的配置，生成目录位于 `local-data/plugin-previews/<批次 ID>/`。启用本群插件后，由既有群监听处理真实触发，生成目录位于 `local-data/plugin-runs/<批次 ID>/`。这两条链路的输出是操作清单和附件，生成完成时可以在运行日志核对结果。

要从程序发起预览，可以调用本机 HTTP 接口。工作台当前提供生成与下载插件操作清单的能力，实际发送阶段的证据在 Sender 任务中查看。预览失败时，在「运行日志 → 业务记录」筛选 `plugin.preview`，按业务运行编号展开本次请求和错误。[HTTP 预览示例](./agent-tools#用-http-预览插件输出) · [关联编号](./runtime-observability#如何选关联编号)

## 插件接口

| 文件或字段 | 约定 |
| --- | --- |
| `plugin.json` | `version: 1`、`id`、`name`、`runtime`、`entry`、`triggers`、可选 `timeout_seconds` 和 `settings`。目录名等于 `id`。支持 `python` 与 `node` 两种运行时。 |
| `triggers` | 使用去掉首尾空白后的整条文本匹配。同一个账号同一个群只允许一个已启用的用户插件占用同一个触发词。 |
| stdin | UTF-8 JSON，含 `version`、`run_id`、`account_ref`、`preview`、`event`、`settings`、`output_directory`。`event` 包括群 ID、消息 ID、发送者 ID、时间和正文。 |
| stdout | 一个 UTF-8 JSON 对象，形如 `{"operations":[{"type":"text","text":"处理完毕"},{"type":"file","path":"报告.txt"}]}`。最多 20 项，按数组顺序处理。 |
| 附件 | 写入 `output_directory`，返回相对路径。单件最多 32 MiB。工作台把文件复制到批次的 `resource/`，记录文件名、字节数、媒体类型和 SHA-256。 |
| 失败与超时 | 退出码、无效返回或超时记入日志，整批生成失败。stdout 仅写协议 JSON，诊断文字写 stderr。超时默认 15 秒，可设 1–60 秒。 |

每行 JSONL 代表一项操作，包括 `version`、`batch_id`、`task_id`、`sequence`、`account_ref`、`source_message_id`、`group_id`、`plugin_id` 和 `type`。文本操作附 `text`，文件操作附 `attachment`。相同账号、群、消息和插件的已完成批次会复用同一组编号。

## 给本机 Harness 的开发提示词

```text
在当前仓库为工作台编写一个本机用户插件。先阅读 docs/pages/workspace-plugins.md 和 plugins/example_receipt/，沿用 version 1 的 stdin/stdout 协议。用唯一的插件 ID 和明确的整条消息触发词实现需求。返回有序 operations，文件写到 output_directory 并使用相对路径。用合成群聊验证命中、空操作、文件下载和无效返回。提交清单、脚本、使用说明及测试结果。
```
