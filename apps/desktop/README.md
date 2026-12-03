# Windows 桌面版与旧数据演练

安装版默认把应用数据放在 `%APPDATA%\wechat-bot\workspace`。开发模式使用 `workspace-dev`。设置 `WECHAT_BOT_DESKTOP_DATA_DIR` 可以选择独立的 Electron 用户目录，应用使用该目录下对应的子目录。查看工作台的运行位置可以核对实际使用的数据路径。

## 从旧版离线备份准备验收

在旧版退出后先制作备份，保留原有的目录结构。供演练的副本可以只保留想验收的几项数据。

| 旧备份路径 | 演练中的用途 |
| --- | --- |
| `config.json`、`automation.db` | 读取发送选项、模型和群级配置。复制后的默认发送方式为演练，ADB 目录和指定设备清空 |
| `local-data/group-plugins.json`、`local-data/global-ai.json`、`local-data/trial-ai.json` | 旧文件配置的首次迁移。也支持这些文件位于备份根目录 |
| `plugins/ai_chat/config.json` | 旧模型路由配置 |
| 备份中的 `bot.db` 或 `config.json` 指定的备份内数据库 | 旧文本发送记录与统计 |
| `local-data/sender/jobs.sqlite`、同目录的 `assets` 和 `screens` | 旧发送任务、附件及截图。中断的发送状态由服务恢复为失败或待确认 |
| `local-data/logs/server.log*`、`local-data/logs/business/` | 旧运行日志和业务日志 |

以下命令创建全新的验收目录。脚本只读取指定的备份，并复制 SQLite 主库及其已有 WAL 或回滚日志。新目录的父目录应已存在。路径换成自己的离线备份和验收位置。

```powershell
node .\apps\desktop\scripts\prepare-rehearsal.mts 'D:\旧版离线备份' 'D:\桌面版迁移验收'
$env:WECHAT_BOT_DESKTOP_DATA_DIR = 'D:\桌面版迁移验收'
$env:WECHAT_BOT_PORT = '18398'
& '.\apps\desktop\artifacts\win-unpacked\wechat-bot.exe'
```

如果通过 `pnpm dev` 验收，准备目录时在命令末尾加 `--dev`，将最后的启动命令换成 `pnpm dev`。任选一个空闲的非默认端口，独立客户端使用对应的本机 MCP 地址，例如 `http://127.0.0.1:18398/mcp`。

1. 打开工作台，检查运行位置、发送默认设置、群配置和旧发送记录。保持群监听关闭，阅读已有任务的状态。
2. 在「账号与读取」选取自己提供的数据库副本和已保存的逐库密钥清单。检查联系人、会话、消息及朋友圈。若复制了含个人信息的旧日志，此时可在隔离目录比对记录。
3. 从本机客户端调用 MCP，并在隔离目录生成一次新的导出。旧导出文件保存在原备份，可单独查阅。旧导出任务索引和待执行队列不随演练目录导入。
4. 验收结束后关闭工作台，退出设置了环境变量的终端即可撤销临时路径。旧备份可继续用于回退。

已有微信数据库和密钥按账号从工作台导入。旧账号缓存、媒体缓存及自定义插件按需重新选择或安装。演练目录中的账号与日志同样属于本机数据。

仓库根目录可执行 `node --test apps/desktop/scripts/prepare-rehearsal.test.mjs`，用合成 SQLite 验证复制和路径限制。
