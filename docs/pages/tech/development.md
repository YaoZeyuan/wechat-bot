# 开发与发布

## 在 DSH 里调试

插件使用 pnpm 工作区。在 Windows x64 上安装 Node.js 24.14 或更高的 24.x 版本、pnpm 11.25.0 和 DSH 桌面客户端。在仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm build
```

在 DSH 的「插件 → 添加插件」中选择仓库根目录，打开「微信工作台」。修改后先在工作台停止服务，再构建并重载插件。调试其他插件调用时，可以另行构建并加载 `packages/group-chat`。

| 目录 | 主要职责 |
| --- | --- |
| `src/`、`test/` | DSH 宿主、面板入口、服务启停和宿主集成测试 |
| `apps/web/` | Vue 工作台和交互测试 |
| `apps/server/` | NestJS 服务、数据读取、MCP、离线导出、群监听和发送队列 |
| `apps/agent/` | DSH 内的 Agent 运行时、内置 Skill、工具权限与模型输入处理 |
| `packages/builtin-plugins/` | 服务复用的内置插件 |
| `packages/group-chat/` | 独立的群聊插件，演示如何使用工作台的 MCP |
| `examples/example_receipt/` | 用户插件示例 |
| `apps/android-sender/` | 可选的 Android 发送端，阅读和导出无需安装 |
| `scripts/` | 桌面扩展资源构建、打包和发布 |

DSH 默认将本机工作台数据写到 `%LOCALAPPDATA%\wechat-bot\dsh-workbench`，包括账号设置、运行日志和导出任务。不要把数据目录或真实导出文件放进版本库。测试使用隔离的临时目录。

## 构建 Android 发送端 {#android-sender}

需要发送微信时，使用 Android Studio 打开 `apps/android-sender`，安装项目所需的 Android SDK 34，完成 Gradle 同步后构建调试 APK。也可在已有兼容 Gradle 和 Android SDK 的环境中，从仓库根目录执行下列命令。

```powershell
gradle -p apps/android-sender assembleDebug
```

在 `apps/android-sender/build/outputs/apk/debug/` 查找生成的 APK，安装到专用测试手机。已有同包名应用时先核对签名，签名不同会影响覆盖安装。安装后按[发送环境诊断](../guide/sender#prepare)启用 WeChat Sender 无障碍服务和 TalkBack，先做演练。构建工作台网页或重启服务不会替换手机上的 APK。

## 验证与发布 npm 包

```powershell
pnpm test
pnpm release
```

第一条命令构建工作台并运行自动化测试。第二条命令生成 `release/dsh-plugin-wechat-bot-0.0.1.tgz`，包含插件入口、网页、服务、Windows x64 生产依赖和许可说明。可在 DSH 中加载这个本地安装包验收。

发布版本取自根目录 `package.json`。先执行演练，确认包名、版本、文件和目标仓库。正式发布需要拥有 npm 发布权限并完成登录。

```powershell
pnpm publish:dsh --dry-run
pnpm publish:dsh
```

两条命令都会重新测试和打包，只有第二条会上传到 npm 并设置 `latest`。直接在源码目录执行 `npm publish` 会遗漏内嵌服务，项目已为此添加检查。

## 维护文档站 {#handbook}

以[功能索引](../guide/features)作为工作台功能清单。新增、调整或下线功能时，按以下顺序同步文档。

1. 核对 `apps/web/src/AdminLayout.vue` 中的入口和 `apps/server/src/automation/automation-config.ts` 中的插件目录。在 `docs/pages/guide/features.md` 更新名称、入口、插件 ID、触发条件和验证方法。
2. 在 `docs/pages/guide/` 对应指南中写明适用账号、开关范围、默认行为、操作步骤和失败时能看到的提示。涉及调用模型或对外发送时，标明数据范围、预览和实发的区别。
3. 新页面加入 `docs/.vitepress/config.mts` 侧栏。主要功能入口在 `docs/.vitepress/theme/HandbookHome.vue`。涉及服务边界或调用方式时同步 `docs/pages/tech/`。MCP 参数表从工具定义生成，操作示例须同步核对。
4. 使用虚构群和成员名。检查页面搜索、索引链接和实际界面是否一致，再构建并预览。不要把真实群聊、设备地址或调试日志提交到公开文档站。

仓库的 `pnpm test` 会核对功能索引中的内置插件名称和 ID、Agent 指南中的内置技能，以及 MCP 工具参考中的参数表。已构建工作台时，也可以单独运行 `node --test test/handbook.test.mjs`。预览和构建文档站使用以下命令。

```powershell
pnpm docs:dev
pnpm docs:build
pnpm docs:preview
```

本机默认地址为 `http://127.0.0.1:8136/`。构建输出为 `docs/.vitepress/dist`。用 Vercel 导入 Git 仓库时保留根目录为项目目录，选择 Node.js 24.x，使用根目录的 [vercel.json](https://github.com/YaoZeyuan/wechat-bot/blob/main/vercel.json) 配置。部署后在项目的 Domains 下添加 `wechat-bot.yaozeyuan.online`，按平台给出的记录完成域名验证。

Vercel 只构建和托管静态文档。工作台、聊天数据和 MCP 服务仍在用户电脑上运行。
