---
layout: home
hero:
  name: wechat-bot
  text: 群聊机器人工作台
  tagline: 在 Windows 上查看群消息，配置机器人，追踪一次回复如何送达。
  actions:
    - theme: brand
      text: 从零打开第一段聊天
      link: /getting-started
    - theme: alt
      text: 跟随一条群消息
      link: /message-flow
    - theme: alt
      text: 接入 Agent
      link: /agent-tools
---

## 我正在处理什么问题？

| 你想做的事 | 从这里开始 |
| --- | --- |
| 第一次运行，在没有手机的情况下验证读取 | [启动工作台，确认当前账号可读](./getting-started#读取验收) |
| 理解一条消息经过哪些模块，用什么证据判断进度 | [从读取群发言到生成报告和投递](./message-flow) |
| 查基座有哪些链路和接口，各自生成什么 | [账号读取、监听、插件、导出和投递](./platform-flows) |
| 开发 Agent，确认工具参数和怎样调用 | [Agent 可调用的接口与本机验收](./agent-tools) |
| 确认日志记录了哪些输入、输出和阶段 | [日志覆盖、查询入口和关联编号](./runtime-observability) |
| 调整一个群的规则，判断其他群是否受影响 | [配置范围、继承和数据库迁移](./configuration) |
| 已在群里触发审判，却没有收到报告 | [用运行日志定位这一次故障](./troubleshooting) |
| 按成员查看历史并保存聊天或名单 | [消息读取和离线导出](./workspace-exports) |
| 让本机 Harness 调用只读群聊历史 | [MCP 工具说明](./history-mcp) |
| 开发插件并在手机离线时调试 | [用户插件协议和示例](./workspace-plugins) |

本手册可以单独阅读。文中的「本机工作台」链接用于已经在自己电脑上启动服务的读者。以下截图使用测试样例。

![聊天工作区中的合成会话、消息和群配置入口](../screenshots/chat-workspace.jpg)
