# 微信工作台 · dsh-plugin-wechat-bot

在 DeepSeek Harness（DSH）里查阅 Windows 微信的本地聊天记录，导出离线副本，或让其他插件按时间、群和成员查询发言。

[功能介绍](https://wechat-bot.yaozeyuan.online/guide/getting-started) · [架构与流程图](https://wechat-bot.yaozeyuan.online/tech/architecture) · [MCP 接口](https://wechat-bot.yaozeyuan.online/tech/mcp)

## 安装和使用

支持 Windows x64 和 DSH 桌面版 0.3.0-rc.4 或更高版本。首版发布后，在 DSH 的「插件 → 添加插件」输入 `dsh-plugin-wechat-bot@0.0.1`。源码开发可直接选择构建完成的仓库根目录。

打开「微信工作台 → 服务控制」，启动服务。在「账号与读取」选择本机账号，按提示准备数据。首次使用可先用测试会话核对内容。启动失败时，直接在服务控制页点「查看运行日志」。

- **查阅**　支持单聊和群聊、日期定位、群成员筛选、图片预览和多层合并转发。
- **导出**　聊天支持 TXT 和离线 HTML 压缩包，联系人与群成员名单支持 CSV。先完整解压 HTML 压缩包再打开 `index.html`。
- **MCP**　默认地址为 `http://127.0.0.1:8000/mcp`，实际以服务控制页为准。按群或成员查历史默认每条预览 100 字，传 `full_text: true` 可读整页全文，也可用 `query_group_message` 展开单条。[MCP 工具参考与 Apifox 示例](https://wechat-bot.yaozeyuan.online/tech/mcp-tools)

只处理有权访问的数据。工作台的数据目录默认为 `%LOCALAPPDATA%\wechat-bot\dsh-workbench`。请保护本机配置、日志和导出文件，仅允许受信任的本机工具查询，勿将端口开放到公网。

## 模拟一次群聊提问

在 DSH 的微信工作台中打开「调试工具 → Agent 调试」，选群和提问者，输入「你怎么看我？」并点击「运行」。回复只在调试页展示。展开运行轨迹，可以分别看到自动带入的聊天、模型选用的 Skill、工具调用和最终回复。调试页可切换查看最近两轮。

每轮优先使用当前 DSH 会话的模型，无法取得时使用默认模型。所选群的聊天片段和查询结果会交给该模型处理。首次调试会在工作台数据目录的 `skills` 下安装[回顾群友发言](apps/agent/skills/member-review/SKILL.md)。展开「模拟输入」可查看本机目录。在子目录中修改 `SKILL.md` 后再次运行即可对照效果。文件头用 `---` 包围单行的 `name:` 和 `description:`，下面写供模型阅读的正文。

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
