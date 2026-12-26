# 微信工作台 · dsh-plugin-wechat-bot

在 DeepSeek Harness（DSH）里查阅和导出 Windows 微信的聊天记录与朋友圈，按群配置机器人，或让其他插件通过 MCP 查询群聊。

[功能索引与插件清单](docs/pages/guide/features.md) · [安装指南](https://wechat-bot.yaozeyuan.online/guide/getting-started) · [架构与流程图](https://wechat-bot.yaozeyuan.online/tech/architecture) · [MCP 接口](https://wechat-bot.yaozeyuan.online/tech/mcp)

## 安装和使用

支持 Windows x64 和 DSH 桌面版 0.3.0-rc.4 或更高版本。首版发布后，在 DSH 的「插件 → 添加插件」输入 `dsh-plugin-wechat-bot@0.0.1`。源码开发可直接选择构建完成的仓库根目录。

打开「微信工作台 → 服务控制」，启动服务。在「账号与读取」选择本机账号，按提示准备数据。首次使用可先用测试会话核对内容。启动失败时，直接在服务控制页点「查看运行日志」。

- **查阅**　支持单聊和群聊、日期定位、群成员筛选、图片预览和多层合并转发。
- **导出**　聊天支持 TXT 和离线 HTML 压缩包，联系人与群成员名单支持 CSV。先完整解压 HTML 压缩包再打开 `index.html`。
- **[我的朋友圈](docs/pages/guide/moments.md)**　按日期浏览自己发布的动态，导出 Markdown 或带图片的离线网页。
- **[岁末来信](docs/pages/guide/year-end-letter.md)**　在 DSH 中选年份、排除会话。工作台分批阅读本人的发言，按需补查回应和反例，保存笔记与草稿，写成一封私人来信。
- **[群机器人](docs/pages/guide/group-bot.md)**　核对读取账号、机器人身份和手机微信，按群启用插件并启动监听。接入[手机发送](docs/pages/guide/sender.md)后先做演练。
- **MCP**　默认地址为 `http://127.0.0.1:8000/mcp`，实际以服务控制页为准。调用 `currentUser({})` 获取工作台当前选中的读取账号，只能查询该账号的本机记录，电脑微信退出后也可查阅。按群或成员查历史默认每条预览 100 字，传 `full_text: true` 可读整页全文，也可用 `query_group_message` 展开单条。[MCP 工具参考与 Apifox 示例](https://wechat-bot.yaozeyuan.online/tech/mcp-tools)

只处理有权访问的数据。工作台的数据目录默认为 `%LOCALAPPDATA%\wechat-bot\dsh-workbench`。请保护本机配置、日志和导出文件，仅允许受信任的本机工具查询，勿将端口开放到公网。

## 模拟一次群聊提问

在 DSH 的微信工作台中打开「调试工具 → Agent 调试」，选群和提问者，输入「你怎么看我？」并点击「运行」。回复只在调试页展示。展开运行轨迹，可以分别看到自动带入的聊天、模型选用的 Skill、工具调用和最终回复。调试页可切换查看最近两轮。

每轮调试优先使用当前 DSH 会话的模型，无法取得时使用默认模型。所选群的聊天片段和查询结果会交给该模型处理。内置技能包括自由对话、回顾群友发言和查证。如何核对模型输入、导出 JSONL 日志和修改本机技能，见 [Agent 调试与 Skill](docs/pages/guide/agent.md)。

## 开发

在 Windows x64 上使用 Node.js 24.14+（24.x）和 pnpm 11.25.0。构建后由 DSH 加载插件，工作台无需单独的桌面安装程序。

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

根目录的 `src/`、`test/` 和 `cordis.patch.yml` 是 DSH 入口与集成测试。工作台前后端分别位于 `apps/web/`、`apps/server/`。可选的手机发送端在 `apps/android-sender/`，内置能力和独立群聊插件在 `packages/`，用户插件样例在 `examples/`。各模块的构建结果写入各自的 `dist/`。

## 发布

| 根目录命令 | 作用 |
| --- | --- |
| `pnpm release` | 生成 `release/dsh-plugin-wechat-bot-0.0.1.tgz` |
| `pnpm publish:dsh --dry-run` | 测试、打包、演练 npm 发布 |
| `pnpm publish:dsh` | 测试、打包后将完整插件公开发布到 npm 的 latest 标签 |
| `pnpm docs:dev` | 本机预览文档源码 |
| `pnpm docs:build` / `pnpm docs:preview` | 构建 / 预览 VitePress 站点 |

版本取自根目录 `package.json`。发布脚本会组装完整运行时，需使用上述命令。Vercel 导入仓库根目录即可使用 `vercel.json` 的静态站配置。[开发与发布说明](https://wechat-bot.yaozeyuan.online/tech/development)

## 许可

项目使用 MIT 许可。感谢 wcdb-key-tool、ChatTrace、Koffi 和 FFmpeg 等项目。第三方组件各自的来源和许可见仓库 `docs/third-party/` 和发行包 `runtime/notices/third-party/`。
