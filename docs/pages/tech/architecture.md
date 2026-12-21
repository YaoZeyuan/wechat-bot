---
description: 从打开 DSH 侧栏到加载聊天记录，了解微信工作台的宿主、服务进程、数据流和故障诊断。
---

<script setup>
import WorkbenchFlow from '../../.vitepress/theme/WorkbenchFlow.vue'
</script>

# 项目架构与流程图

微信工作台随 DSH 加载。DSH 负责显示面板和管理本机服务。服务启动后，用户可以在面板里[查看消息](../guide/history)、[发起导出](../guide/exports)，其他本机插件也可以通过 MCP 查询群聊。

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
| 工作台里的 Vue 页面 | 工作台子进程 | `/api/reader/history/messages`、`/api/reader/exports/chat` |
| 其他本机插件 | 同一个工作台子进程 | `POST /mcp` |

服务默认使用 `8000`。启动时指定 `0` 会由系统分配可用端口。同一 DSH 实例里的插件可通过 `ctx.get('wechatWorkbench')?.status()` 获取实际地址，详见 [MCP 接入](./mcp)。

宿主验证 DSH 用户身份和请求来源。本机服务检查回环地址、`Host` 以及请求携带的 `Origin`。MCP 工具没有独立的插件授权流程，只应让受信任的本机程序访问。不要把该端口转发到公网。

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
| 工作台页面与文件保存 | `apps/web/src/`、`apps/web/src/dshWorkbench.ts` |
| MCP 服务端和调用示例 | `apps/server/src/mcp/mcp-controller.ts`、`packages/group-chat/src/mcp.ts` |

Windows 默认把运行数据放在 `%LOCALAPPDATA%\wechat-bot\dsh-workbench`。该目录包含本机账号配置、日志和导出文件。排障时只分享已脱敏的错误和编号，避免上传整个目录。
