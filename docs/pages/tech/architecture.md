---
description: 了解微信工作台的 DSH 宿主、NestJS 子进程、群监听、Agent 运行时、Android 发送队列和故障诊断。
---

<script setup>
import WorkbenchFlow from '../../.vitepress/theme/WorkbenchFlow.vue'
</script>

# 项目架构与流程图

微信工作台随 DSH 加载。DSH 负责显示面板、管理本机服务和运行 Agent。NestJS 子进程负责[读取](../guide/history)、[导出](../guide/exports)、[群监听](../guide/group-bot)和投递任务。其他本机插件可以通过 MCP 查询群聊。

<WorkbenchFlow />

## 从点击启动到显示聊天

1. **加载插件。** DSH 读取 `cordis.patch.yml`，加载宿主插件和桌面扩展。宿主注册 `/wechat-workbench` 路由，桌面扩展在侧栏添加「微信工作台」。
2. **检查运行条件。** 用户点击「启动服务」，宿主检查服务入口和 Vue 构建产物，创建数据目录并取得 SQLite 写锁。即使端口不同，两个实例也不能同时使用同一数据目录。
3. **启动子进程。** 宿主调用 Node.js 的 `fork`。子进程启动 NestJS，绑定 `127.0.0.1`，通过进程间通信（IPC）回报实际端口。
4. **核对服务身份。** 宿主请求子进程的 `GET /api/health`，核对 `ok`、运行时和数据目录。检查通过后才把状态切到 `running`，面板随即嵌入工作台页面。
5. **读取账号。** 页面获取本机账号列表，用户在「账号与读取」准备好数据后，就可以选择会话。服务就绪只说明后端已响应，账号能否读取还需单独检查。

## 两个服务地址怎么区分

| 调用方 | 请求发往 | 示例路径 |
| --- | --- | --- |
| DSH 侧栏、服务控制面板 | DSH 宿主的 Web 服务 | `/wechat-workbench/status`、`/wechat-workbench/logs` |
| Agent 调试页 | DSH 宿主的 Web 服务 | `POST /wechat-workbench/agent/runs` |
| 岁末来信个人页面 | 验证所有者身份的 DSH 宿主 | `POST /wechat-workbench/letter` |
| 工作台里的 Vue 页面 | 工作台子进程 | `/api/reader/history/messages`、`/api/reader/exports/chat` |
| 其他本机插件 | 同一个工作台子进程 | `POST /mcp` |

服务默认使用 `8000`。启动时指定 `0` 会由系统分配可用端口。同一 DSH 实例里的插件可通过 `ctx.get('wechatWorkbench')?.status()` 获取实际地址，详见 [MCP 接入](./mcp)。

宿主验证 DSH 用户身份和请求来源。本机服务检查回环地址、`Host` 以及请求携带的 `Origin`。MCP 工具没有独立的插件授权流程，只应让受信任的本机程序访问。不要把该端口转发到公网。

## 一条群消息如何得到回复 {#dialogue}

以「自由对话」为例，工作台的 DSH 宿主插件加载 TypeScript Agent 运行时。群内提问通过父子进程之间的 IPC 发起，无需再启动一个 Agent HTTP 服务。

| 环节 | 执行位置 | 处理内容 |
| --- | --- | --- |
| 读取 | NestJS 子进程 | 按读取账号和群保存进度。首次定位到最新消息，后续按时间顺序处理新消息 |
| 分发 | 群监听 | 仅在插件全局和本群都启用时注册直接 @ 处理器。按微信记录的被提及成员 ID 判断，排除机器人自己。普通插件仍只接收入站消息 |
| 请求 | 子进程 → DSH 宿主 | 绑定账号、群、提问者和引用信息，经 IPC 发送请求。相同账号和群已有任务时，直接生成忙碌提示 |
| 查询与回答 | DSH 宿主 | 根据问题选用 Skill，按需调用[只读群聊工具](./mcp#scope)。运行时精简提交给模型的结果，将回复文本经 IPC 返回 |
| 入队 | NestJS 子进程 | 再检查群和插件开关。按群、触发消息和插件生成稳定的任务 ID，避免重复入队。目标群来自触发消息 |
| 执行 | 发送队列与 Android 手机 | 检查设备和 TalkBack，核对微信收件人，按任务模式演练或发送，保存执行步骤 |

微信消息方向以**电脑读取账号**为准。此账号直接 @ 另一个机器人时方向为 `out`。只有包含真实机器人 @ 标记的文字或引用可以从这条路径进入自由对话。详见[触发规则](../guide/group-bot#mention)。

[Agent 调试](../guide/agent)从 DSH 面板直接启动一轮运行，保留模型与工具交互轨迹，止于预览。群内自动回复可在[运行日志](../guide/group-bot#diagnosis)查看请求和入队阶段，再按任务 ID 对照[发送记录](../guide/sender#diagnosis)。

## 岁末来信怎样续写 {#year-end-letter}

[岁末来信](../guide/year-end-letter)从 DSH 面板发起。宿主校验面板消息来源、请求来源和所有者身份，随后通过 IPC 将控制命令发给自己启动的工作台子进程。子进程每次按当前读取账号取任务，并检查本轮允许的会话和时间范围。公开 MCP 工具仍限定单群，群内 Agent 只加载群内技能。

1. 工作台固定预览过的账号、模型、会话集合和发起时刻。消息依据会话和原记录位置定位。人物、会话、消息的编号只在本任务内有效。检索和补查也遵循这份范围。
2. 子进程按会话分批读取候选记录。数据源支持按发送人筛选时，查询优先限定本人发言。本机整理最多分配 16 分钟。按月份和会话分散选材，兼顾单聊、群聊、长短发言和低频会话里的具体事件。重复寒暄会让出部分阅读位置。进度分别记录实际检查的候选、已识别的本人发言、入选材料和已完成阅读的本人发言。
3. 工作台按一小时累积运行时间安排整理、阅读和写作。参考已用时间和模型每轮耗时调整后续阅读批次，为草稿、核对和成信预留时间。计划、分批阅读、回查、草稿、改稿和成信各自使用独立的 DSH 模型会话。私有 Skill 位于 `apps/agent/skills/.private/year-end-letter/`。
4. 宿主将本次请求、模型输出和可核查的笔记交还工作台。工作台按返回的查询词和编号，在范围内检索、补读、展开旧笔记，再备好下一轮材料。
5. 每轮落盘时，在同一事务中保存笔记、版本、下一次阅读的位置和待查问题。暂停或重启后按最近一次提交的位置接续。运行轨迹单独记录，因此也能看到失败轮次。暂停期间停止累计运行时间。旧版仍在整理资料的任务在升级后首次继续时，保留原先的阅读位置并从这次继续开始计时。
6. 每轮等待最多约 175 秒。连续两轮超时就直接尝试成信，连续三轮超时或时间用尽时优先保留有本人原消息出处的草稿。若缺少可用稿件，工作台从已保存的本人原话整理「本机短笺」，标明来源并提示覆盖缺口。模型授权或回复格式异常时记录中断并保留继续入口。范围内缺少本人材料时提示重新选取。

读取和模型输入各有自己的限制。本机按会话和时间查询，每个分库每页最多取 1,000 条本人候选，正文与来源合计约 256 KiB 时提前换页。单条超出页预算的材料单独处理。模型精读每批约 24,000 个序列化字符，首次选材最多排 36 批。工作台按最近每轮耗时缩短精读，最后预留约 30 秒用于保存。已整理但未入选的本人发言仍可用关键词补查。

任务数据存放在工作台数据目录的 `year-end-letter.sqlite`，包含阅读材料、资料出处、草稿和模型请求。实现位于 `apps/server/src/letter/`、`src/letter-bridge.ts` 和 `apps/agent/src/letter.ts`。

## 失败与退出

**服务没有启动，怎么读日志？** DSH 面板直接向宿主要日志。宿主保留最近 50 条插件事件，并从数据目录的 `logs/server.log` 末尾读取至多 50 条服务诊断，再按时间合并。即使子进程在写入第一条日志前退出，面板仍可显示宿主记录的启动阶段和错误。

| 现象 | 优先检查 |
| --- | --- |
| 状态暂不可读 | 面板与 DSH 插件的连接及身份验证。先打开面板的「运行日志」查看请求错误 |
| 服务在就绪前退出 | 插件资源、原生依赖及数据目录权限。若提示端口占用，可改用空闲端口 |
| 运行中但没有会话 | 「账号与读取」中的当前账号、读取状态和本机可见的历史记录 |

用户停止服务或 DSH 卸载插件时，宿主通过 IPC 要求子进程关闭。子进程也会检查宿主是否仍在运行，防止宿主意外退出后继续占用端口。子进程关闭后，宿主释放数据目录锁。

## 源码导航

| 修改目标 | 从这里开始 |
| --- | --- |
| DSH 路由、侧栏与面板 | `src/host.ts`、`src/desktop/`、`src/client.ts` |
| 服务启停和诊断 | `src/service.ts`、`src/server-logs.ts` |
| 本机 HTTP 服务 | `apps/server/src/main.ts`、`apps/server/src/app.module.ts` |
| 账号、消息及导出 | `apps/server/src/` 下的 `reader/`、`messages/`、`exports/`，见[读取与导出实现](./implementation) |
| 监听进度、插件配置与分发 | `apps/server/src/automation/` 下的 `automation-polling.ts`、`automation-config.ts`、`automation-monitor.ts` |
| Agent 请求和运行时 | `apps/server/src/automation/automation-agent-dialogue.ts`、`src/agent-ipc.ts`、`apps/agent/src/` |
| 任务队列与手机控制 | `apps/server/src/sender/`、`apps/android-sender/` |
| 工作台页面与文件保存 | `apps/web/src/`、`apps/web/src/dshWorkbench.ts` |
| MCP 服务端和调用示例 | `apps/server/src/mcp/mcp-controller.ts`、`packages/group-chat/src/mcp.ts` |

Windows 默认把运行数据放在 `%LOCALAPPDATA%\wechat-bot\dsh-workbench`。该目录包含本机账号配置、日志和导出文件。排障时只分享已脱敏的错误和编号，避免上传整个目录。
