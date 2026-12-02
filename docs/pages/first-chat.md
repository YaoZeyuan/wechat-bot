---
description: 用同一段示例聊天，在文档中试用成员筛选，再到本机工作台找出同一条消息。
---

<script setup>
import MemberFilterExample from '../.vitepress/theme/MemberFilterExample.vue'
</script>

# 读一段示例聊天

谁在群里说了「生成回执」？这里摘了测试群的两条发言，试试按成员筛选。

<MemberFilterExample />

把 **发言者 ID** 改为 `two`，就只剩下一条「生成回执」。改成 `one`，则会看到一条 7.5 秒的语音。群里可能有昵称相同的人，成员 ID 可以把他们区分开。后面的 Agent 教程也会用到这条「生成回执」。

## 在 Windows 上打开完整示例

想试试真实的聊天界面，可以启动仓库自带的示例工作台。它会临时创建一个有两位成员、七条消息的群，使用项目的聊天读取和导出接口。这个练习只需要一台电脑。

在已装好 Git、Python 3.10 或更高版本、uv、Node.js 和 pnpm 的 Windows 电脑上，打开 PowerShell。项目使用 pnpm 11.25.0，下面的命令可在 Node.js 24 上运行。

```powershell
git clone https://github.com/YaoZeyuan/wechat-bot.git
cd wechat-bot
```

已有源码时，直接进入仓库根目录。安装依赖并构建工作台界面。

```powershell
uv sync
cd web
pnpm install --frozen-lockfile
pnpm run build
cd ..
```

从仓库根目录启动示例服务。保持这个终端打开。

```powershell
.\.venv\Scripts\python.exe -m uvicorn tests.workspace_53_fixture:create_app --factory --host 127.0.0.1 --port 8146
```

当终端显示 `Uvicorn running on http://127.0.0.1:8146` 时，浏览器就可以访问示例了。[打开本机示例工作台](http://127.0.0.1:8146/history)

## 找到同一条发言

1. 在会话列表中打开 **合成群聊**。时间线上可以看到文字、两份同名附件、图片和语音。
2. 打开会话右上角的 **筛选**，在 **发言者 ID** 填入 `two`，点击 **定位消息**。筛选栏会收起，时间线只剩「生成回执」。
3. 点 **已筛选 → 清除条件**，再打开 **更多 ··· → 群成员**。两位成员昵称相同，点进成员详情可以核对各自的 ID。

结束体验时，在启动服务的终端按 `Ctrl+C`。示例数据随服务关闭而清理。如果想留下一份聊天副本，请先导出并保存到别处。

想让程序回答同一个问题，继续读 [第一次调用群聊工具](./agent-tools)。要保存这段聊天，可以跟着 [导出聊天记录与名单](./workspace-exports) 操作。准备读取自己的测试账号时，请按 [连接本机微信](./getting-started) 启动日常使用的工作台。
