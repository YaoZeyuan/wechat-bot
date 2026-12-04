# <img src="docs/pages/public/wechat-bot.svg" width="36" height="36" align="middle" alt="" /> wechat-bot

**项目文档**　从示例群读一段聊天，再试着让 Agent 找出同一条发言。[在线文档站](https://wechat-bot.yaozeyuan.online/) · [本机上手指南](docs/pages/getting-started.md) · [Agent 教程](docs/pages/agent-tools.md) · [MCP 参考](docs/pages/history-mcp.md) · [运行日志](docs/pages/runtime-observability.md)

## 在 DSH 中使用微信工作台

准备 Windows x64、DSH Desktop、Node.js 24.14 或更新的 24.x，以及仓库指定的 pnpm 11.25.0。在仓库根目录构建可直接加载的插件目录。

```powershell
pnpm install --frozen-lockfile
pnpm build:dsh
```

在 DSH 的「插件 → 添加插件」中选中 [微信工作台插件](dsh/workbench)。打开项目中的一个会话，点击侧栏的「微信工作台」。服务运行时直接进入聊天记录。服务已停止时，同一个标签页会显示「设置 → 服务控制」。点击「启动服务」，就绪后自动进入聊天记录。需要关闭服务时，可在工作台内返回「设置 → 服务控制」。

在内嵌页面可查看聊天、朋友圈或发起导出。文件生成后会打开系统保存窗口，也可从「导出任务」再次保存。服务默认监听 `127.0.0.1:8000`，MCP 地址为 `http://127.0.0.1:8000/mcp`。

需要审判、对话或群友档案时，可在同一 DSH 配置中另外加载 [群聊 Agent 插件](dsh/group-chat)。更新已有安装时，先在「服务控制」停止服务，再构建并重载插件。 [DSH 迁移与验收](plan/任务列表/任务8-DSH插件托管微信工作台/任务8-完整迁移与验收.md)

## 独立 Windows 桌面版

从仓库根目录运行以下命令。开发环境需要 Node 24.14 或更新的 24.x 和根目录锁定的 pnpm 11.25。Windows 安装包自带运行时。

```powershell
pnpm install --frozen-lockfile
pnpm dev
pnpm test
pnpm package:win
```

x64 安装包生成在 `apps/desktop/artifacts/`。Windows 微信登录后，从「账号与读取」准备数据，单账号自动选中，多账号可选择。密钥验证通过后按账号保存在本机，后续复用，也支持导入已有逐库清单。数据目录可用 `WECHAT_DATA_DIR` 指定。本机 MCP 默认地址为 `http://127.0.0.1:8000/mcp`。旧版服务占用该端口时，先结束旧版，或在启动前用 `WECHAT_BOT_PORT` 指定其他端口。旧配置可按[演练说明](apps/desktop/README.md)用离线备份验证。

独立桌面版的验收基线见[任务 7](plan/任务列表/任务7-整体迁移为ts与electron方便分发/任务7-实施与验收计划.md)。

## Python 版运行说明

以下内容对应旧版服务，可用于核对旧配置和运行流程。

> [!CAUTION]
> **一定会被封号！**
>
> **一定会被封号！**
>
> **一定会被封号！**
>
> **使用微信小号，不要用日常主号！**
>
> 搭建测试环境时，请按测试号最终会被封禁来准备。项目开发期间已有账号被锁定，下面是微信弹出的安全验证提示。

### 测试环境必选配置

- **独立微信小号**。仅用于本项目测试，不要用主号测试❗❗❗
- **独立测试机**。转转二手红米 14C，6 GB + 128 GB，参考成本 **519 元**。
- **独立测试号码**。中国移动保号套餐，参考成本 **9 元/月**。

以上是项目测试配置。独立设备和号码用于隔离主账号与日常设备承担的风险。

<img src="resource/readme/wechat-account-risk.jpg" width="300" alt="微信提示当前账号存在安全风险，需要进行设备网络验证" />

面向个人用户的本地微信机器人。Windows 端使用 SQLCipher 只读访问已配置的微信数据库，Android 端通过 USB 执行发送，Web 控制台管理初始化、群监听、插件和发送任务。

要预览当前工作区的文档，进入仓库的 `docs` 目录运行下列命令，再打开[本机文档站](http://127.0.0.1:8136/)。

```powershell
pnpm install --frozen-lockfile
pnpm run dev
```

工作台侧栏的「项目文档」打开在线文档。DSH 内嵌工作台使用系统默认浏览器。使用浏览器查看本地文档改动时，在 `web/.env.local` 写入 `VITE_DOCS_URL=http://127.0.0.1:8136/`，重启前端开发服务或重新构建后生效。[在线文档站](https://wechat-bot.yaozeyuan.online/)

文档站可单独发布到 Vercel。项目根目录选 `docs`，构建命令填 `pnpm run build`，产物目录填 `.vitepress/dist`。

- 在 Web 分页查看联系人、群聊和聊天记录。
- 按群 ID 监听，最多同时启用 50 个群。首次开启从当前进度开始。
- 每群配置测试关键词按整条文本精确匹配。日榜按北京时间统计当天发言数。
- 文字任务优先在目标会话内发送。会话定位失败时使用微信分享确认收件人。PNG、JPEG、TXT 和 PDF 通过微信分享发送。混合任务先发附件，再发文字。Web 显示逐步日志和手机画面。

## 架构

```mermaid
flowchart LR
  A[Vue 控制台] -->|REST API| B[FastAPI]
  C[(Windows 微信数据库)] -->|SQLCipher 只读| B
  B --> D[群监听与插件]
  D --> E[Sender 任务]
  B --> E
  E -->|ADB 转发| F[Android 无障碍 Sender]
  F --> G[微信分享界面]
```

`sender_channel: "accessibility"` 用于 Web 任务和插件发送。项目也提供 `u2` 通道，可通过 uiautomator2 执行文字调试。群与插件设置存放于根目录的 `automation.db`，发送任务和步骤保存在本地 Sender 数据库。

## 环境要求

| 组件     | 要求                                                      |
| -------- | --------------------------------------------------------- |
| Python   | 3.10 及以上（开发验证用 3.13）                            |
| Node.js  | 20.19+ 或 22.12+（Vite 8 的要求，验证用 22）              |
| 安卓手机 | 开启开发者选项与 USB 调试，微信已登录，保持解锁与屏幕常亮 |
| adb      | Android SDK `platform-tools`，需在 PATH 中或写入配置      |
| 操作系统 | Windows 实测，其他平台可使用相同的 uv 启动命令            |

## 快速开始

```bash
git clone https://github.com/YaoZeyuan/wechat-bot.git
cd wechat-bot

uv sync

cd web
pnpm install --frozen-lockfile
cd ..
```

首次运行会自动从 `config.example.json` 生成一份本机私有的 `config.json`（默认是「文件传输助手 + 演练模式」，不会真的发消息）：

```bash
uv run python check_env.py
```

环境检查会列出 Python、ADB、手机和微信的状态。按下文「手机无障碍 Sender」安装并启用手机服务，将本机 `config.json` 的 `sender_channel` 设为 `accessibility`。

启动 Web 控制台（两个终端）：

```bash
# 终端 1：API 服务，监听 127.0.0.1:8000
uv run dev-server

# 终端 2：前端，默认 http://127.0.0.1:8133
uv run dev-web
```

启动前端需要 Node.js。`dev-web` 优先使用 PATH 中的 pnpm，也支持通过 Corepack 调用项目指定的 pnpm 版本。首次启动会安装缺少的前端依赖。

前端通过 Vite 代理把 `/api` 转发到 8000。Windows 上 `5101–5200` 可能被系统保留为动态端口（Hyper-V / WSL），所以前端默认用 8133；如被占用改 `web/vite.config.ts` 的 `port`。

### 从零搭建并验收

**先查看聊天记录（不需要连接手机）：**

1. 在 Windows 微信登录专门的测试小号，启动上面的 Server 和 Web。打开[工作台](http://127.0.0.1:8133/)，首次进入会引导到[账号与读取](http://127.0.0.1:8133/setup)，已有可用账号时进入聊天工作区。
2. 单账号自动选中；有多个本地账号时，按头像、昵称和微信号选择。准备过程优先复用本机密钥，检查当前账号的联系人库和会话索引后即可进入聊天。全账号最近消息及图片改为主动读取，不阻塞进入工作区。已有的逐库清单也可放入 `local-data/` 复用。
3. 账号列表默认使用本地缓存；只有“刷新账号列表”才重新发现账号、更新资料和登录检测，不会强制重新取钥。读取失败时使用“准备 / 重试读取”；仍失败时查看“读取诊断与恢复”。轻量检查不代表所有消息分库和图片都完整可读。

聊天图片按本地可读的原图、预览图、缩略图依次选择，点击图片可打开当前可用的完整资源。微信以 WXGF/HEVC 保存的静态照片可在本机转为 JPEG 预览。表情方面，自定义表情显示 `[自定义表情]`，商店表情优先显示配文，例如 `[摊手]`，下一行展示表情并保留 GIF / WebP 动画。表情按需读取本地缓存，缺少原始资源时尝试消息中已有的微信 CDN 地址；成功后缓存到 `local-data/<账号>/emoticons/`，后续复用。资源失效时保留配文并提供重试，不影响文字阅读。

**再让机器人回复（需要测试手机）：**

1. 在独立测试机登录测试微信，开启开发者选项、USB 调试和 USB 安装。通过 USB 连接并在手机上允许调试，或在同一 Wi-Fi 下使用无线配对。在“调试工具 → 设备连接”可查看设备型号和授权状态、扫码配对或重连。[设备连接](http://127.0.0.1:8133/wireless-debug)
2. 在 Android Studio 打开 `android-sender`，构建 `assembleDebug`，安装 `android-sender/build/outputs/apk/debug/` 里的调试 APK。在无障碍设置启用 **WeChat Sender**。若微信控件树为空，可按下文的 TalkBack 兼容说明配置测试机。
3. 在本机 `config.json` 设定 `"sender_channel": "accessibility"`，需要时填写 `adb_dir`。从“调试工具 → 发送调试”进入 [Sender 页](http://127.0.0.1:8133/sender)，选择文件传输助手，先演练，再发送一条测试文字核对。设备已连接不代表发送已经验证通过。
4. 在聊天记录打开测试群，点击“添加并配置”。新增群默认暂停；完成插件配置后启用此群，到[群机器人](http://127.0.0.1:8133/group)启动全局监听。全局监听作用于全部已启用的群。
5. 用另一账号在测试群触发已启用的插件，在群内核对回复；失败时查看[发送记录](http://127.0.0.1:8133/sender-history)的步骤和截图。首次监听建立当前位置，暂停后恢复会继续处理暂停期间的新消息。

切换读取账号时，先停止监听并等待当前读取结束；切换成功后不会自动恢复监听。群与插件配置是本机共享设置，需重新核对群、机器人身份和实际发送账号。暂停不会撤回已经生成或正在执行的发送任务。

## 配置说明

`config.json` 是本机私有文件，**不要提交**。所有可配置项：

| 字段                              | 说明                                                      |
| --------------------------------- | --------------------------------------------------------- |
| `adb_dir`                         | platform-tools 目录；留空则依赖系统 PATH 中的 adb         |
| `sender_channel`                  | 模板默认 `u2`，Web 系统分享和插件实发使用 `accessibility` |
| `serial`                          | 设备序列号，留空自动选择；WiFi 连接填 `IP:端口`           |
| `default_target`                  | 默认会话名，模板为「文件传输助手」                        |
| `dry_run`                         | `true` 时只填文本不点发送，模板默认 `true`                |
| `step_delay` / `page_load_delay`  | 点击间隔 / 页面切换等待（秒）；微信响应慢就调大           |
| `wait_timeout` / `verify_timeout` | 控件等待 / 发送后校验超时（秒）                           |
| `max_chars`                       | 单条文本长度上限，默认 1800，超出直接拒绝                 |
| `result_class`                    | 会话名控件的类名                                          |
| `selectors`                       | 各步骤的控件候选，按顺序匹配；微信改版只改这里            |
| `debug_dir` / `database`          | 调试快照目录 / SQLite 文件                                |

文本在发送前会被规范化：CRLF 转 LF、移除 NUL 等控制字符，保留换行、制表符、emoji 与零宽字符；纯空白或空文本会被拒绝。

## 使用方式

### 命令行

```bash
uv run dev-sender --text "内容"                 # 发到默认目标
uv run dev-sender --to "某群名" --text "内容"   # 指定会话
uv run dev-sender --text "内容" --dry-run        # 只演练
uv run dev-sender --file rank.txt               # 从 UTF-8 文件读多行文本
uv run dev-sender --devices                     # 列出 adb 设备
uv run dev-sender --dump                        # 导出当前界面层级，用于调选择器
```

`--dry-run` 和失败时会在 `debug/` 保存截图与界面层级 XML，方便排查。

### HTTP API

| 方法        | 路径                            | 用途                                   |
| ----------- | ------------------------------- | -------------------------------------- |
| GET         | `/api/health`                   | Python / u2 / FastAPI 版本与数据库状态 |
| GET         | `/api/devices`                  | adb 设备列表与连接状态                 |
| GET / PATCH | `/api/config`                   | 读取 / 修改本机配置                    |
| POST        | `/api/send/preview`             | 预览规范化后的文本、长度与告警         |
| POST        | `/api/send`                     | 执行发送（支持 `dry_run`）             |
| GET         | `/api/logs`                     | 最近发送日志                           |
| GET         | `/api/runtime-logs`             | 按时间、模块、级别、事件和编号分页查询本机运行日志 |
| GET         | `/api/runtime-logs/{id}`        | 读取指定事件的诊断摘要、源码目录和关联事件 |
| GET         | `/api/stats`                    | 今日发送次数统计                       |
| POST        | `/api/sender/jobs`              | 提交 Web 和插件共用的版本化发送任务    |
| GET         | `/api/sender/jobs/{request_id}` | 查询任务结果和中文步骤日志             |

接口文档在 server 启动后的 `/docs`。

### 微信版本与选择器

以下步骤用于 `u2` 通道，其控件候选配置在 `config.json` 的 `selectors`。

1. 手机停在出问题的界面，运行 `uv run dev-sender --dump`；
2. 打开 `debug/hierarchy.xml`，找到目标节点的 `text`、`resource-id` 或 `class`；
3. 把新的候选追加到对应选择器数组的最前面。

已验证过的输入方式：`selector.set_text()` 能可靠写入中文与多行文本；`d.send_keys()` 在部分设备上会静默失败，因此代码对每次写入都做结果校验，失败时依次回退到 `send_keys` 与剪贴板粘贴，三者都失败会明确报错而不是误报成功。

## 隐私与忽略规则

以下文件包含本机环境或聊天数据，**已在 `.gitignore` 中排除，请勿提交**：

| 路径                                            | 原因                                           |
| ----------------------------------------------- | ---------------------------------------------- |
| `config.json`                                   | 本机 adb 路径、设备序列号、真实会话名          |
| `debug/`                                        | 手机界面截图与层级，可能含聊天内容、昵称、头像 |
| `*.db`、`*.db-*`                                | 发送日志，含目标会话与消息正文                 |
| `.venv/`、`web/node_modules/`、`web/dist/`      | 依赖与构建产物                                 |
| `.workbuddy/`、`__pycache__/`、`*.log`、`.env*` | 本地工作记录、缓存与可能的凭据                 |

仓库里只保留 `config.example.json` 模板，不含任何真实设备、账号或会话信息。

## 风险与免责

- 自动化操作个人微信号可能违反微信软件许可及服务协议，存在被限制登录、功能受限或移出群聊的风险。
- 建议低频、单群、使用非主力账号；本项目不提供绕过限制、批量群发或多账号管理能力。
- 本项目仅供个人学习与自用，与微信官方无任何关联；使用者需自行承担账号与数据风险。

## 后续计划

继续验收真实群插件回复和附件加文字的混合发送。网页分享、引用原消息和 @ 群成员的实现计划见 [项目计划](plan/项目计划.md)。

## 许可证

MIT，详见 [LICENSE](LICENSE)。

## 根目录开发命令

安装 uv 和Node.js 和 pnpm 后，分别在终端运行：

```sh
uv run dev-server
uv run dev-web
uv run dev-sender --help
```

前两个命令分别启动 API（8000）和 Web（8133）。发送器是按次执行的 CLI，例如 `uv run dev-sender --devices`。读取本地数据库无需开启 Mock。

「Sender」标签（`/sender`）显示是否有且仅有一台已授权的手机。让手机微信停在首页，填写完整的联系人或群聊名称和文本。默认显示「实际发送」，需要验证定位时手动勾选「仅演练」，由后端调度 sender。

Sender 的 JSON 任务中，单条 `text` 超过 500 字会按顺序分段发送。每段优先在第 400 字之后、第 500 字以内的第一个换行处切分，找不到换行时在第 500 字切分。各段加上 `(1/3)` 形式的序号，最多发送 5 段，剩余内容以 `……(此处略去x字)` 标注。图片和文件按原协议发送。

`uv run dev-server` 默认监控 `server/` 和 `sender/` 中的 Python 文件并自动重启 API。需要关闭热重载时使用 `uv run dev-server --no-reload`。

`dev-server` 在终端和 `local-data/logs/server.log` 同时输出 JSON 日志。常见日志的 `msg` 为中文，`event` 保留原始事件。日志单个文件约 5 MiB，最多保留 3 个历史文件。请求日志包含路由、状态码、耗时和请求 ID，可用响应头 `X-Request-ID` 定位对应请求。规则和手机任务按投递 ID 关联。

在「调试工具 → 运行日志」筛选并选中一次故障，点击「复制给 Codex」，把提示词粘贴到同机且可访问项目目录的 Codex 会话。提示词包含本次事件的页面、只读 JSON 地址、故障摘要和已知关联编号。[运行日志](http://127.0.0.1:8133/runtime-logs)

运行日志还包含独立的业务记录。按运行编号可查已登记链路的参数、查询和结果，再用相关的 HTTP 请求编号或 Sender 任务编号核对各阶段。[日志覆盖、留存和查询](docs/pages/runtime-observability.md)

在「聊天记录」打开群聊，点击「添加并配置」，该群会出现在「群机器人」的监听群列表。列表最多同时启用 50 个群。全局轮询间隔（1–100 秒，默认 5 秒）在列表页设置。点击群列表的「配置」或直接打开 `/group?group=<群 ID>` 可配置该群的插件。群 ID 用于匹配，界面优先显示备注。暂停群监听会保留规则和游标。

插件参考 MaiBot 的稳定标识、注册表和配置分离方式。所有群共用一份插件目录，规则引用插件 ID，开关按群保存。「活跃日榜」默认关闭，启用后收到同名指令会回复北京时间当天的前十名。「活跃总榜」按本地历史累计发言数降序展示最多 20 人。「潜水总榜」只看当前群成员，含零发言，按发言数升序展示最多 20 人。两个总榜默认关闭，启用后发送同名关键词触发。内置插件的全局默认值与各群的覆盖值保存在 `automation.db`。命中时由 Server 按插件顺序提交 Sender 文字任务。聊天页的会话和消息按页读取，接口单页最多返回 100 条。

「全局配置」分别保存机器人身份和默认模型。「插件管理」按名称或 ID 搜索插件，设置全局开关、群默认参数，并单独保存审判模型连接。「发送记录」可以在手机离线时查看已有任务、执行步骤及已生成的报告。[全局配置](http://127.0.0.1:8133/rules) · [插件管理](http://127.0.0.1:8133/plugins) · [发送记录](http://127.0.0.1:8133/sender-history)

### 自动读取本机微信聊天和图片

数据库取钥、图片密钥派生及所需辅助实现均随项目源码提供，运行时不依赖 WorkBuddy 或外部 Skill，也无需单独安装 `wcdb-key-tool`、ChatTrace。`docs/third-party/` 记录参考源码的出处与许可；正常安装项目的 Python 依赖即可使用这些本地模块。

保持 Windows 微信已登录，打开「账号与读取」或独立预览页。默认加载先校验当前账号，不自动取钥；点击「准备 / 重试读取」后，才按需只读查询微信进程，校验数据库密钥并保存到 `local-data/<账号 ID>/database-keys.json`。界面显示头像、昵称和微信号，多个候选账号由用户选择。切换微信登录账号后可点击「刷新账号列表」，需要准备所选账号时再使用「准备 / 重试读取」。取钥扫描需要 64 位 Python 和当前用户对微信进程的读取权限，单次上限 90 秒。来源与许可见 [wcdb-key-tool](docs/third-party/wcdb-key-tool-LICENSE.txt)。

界面的「上次检测登录」来自最近一次 Windows Restart Manager 数据库占用检测，是缓存结果；「当前读取」表示项目当前选择的账号。账号元数据保存在 `local-data/account-cache.json`，包括昵称、微信号、头像及检测时间，不包含数据库密钥。普通页面加载和历史查询不重新扫描全部账号；要更新其他账号资料或登录状态，请主动刷新账号列表。微信关闭后，已有可用密钥仍可读取已保存的聊天。

把已有的 `all_keys.json` 或 `database-keys.json` 放在 `local-data/`。有多份清单时按 `local-data/<账号 ID>/all_keys.json` 存放，账号自己的文件优先。每个条目的键是相对数据库路径，例如 `message/message_0.db`，值是包含 `enc_key`（64 个十六进制字符）和可选 `salt`（32 个十六进制字符）的对象。旧版已验证的账号配置仍可使用。整个 `local-data/` 由 Git 忽略。

首次没有账号缓存时，从 Windows 微信记录的数据目录和常用目录发现账号；后续沿用缓存。也可把环境变量 `WECHAT_DATA_DIR` 指向数据根目录、账号目录或离线 `db_storage`，更换后主动刷新账号列表。一个候选账号自动选中；多个候选时在 Web 页面选择，选择保存在 `local-data/account-selection.json`，CLI 和控制台共用。刷新发现新账号不会取消现有选择；切换账号前先停止监听。

账号选择页使用缓存展示本人的微信头像和昵称，账号 ID 与目录用于核对同名账号。昵称来自该账号的 `contact/contact.db`，头像优先取 `head_image/head_image.db` 的本地缓存，也可使用本人联系人记录中的微信头像地址。若页面显示「未获取昵称」，请选中对应账号后准备读取，或提供包含联系人库条目的已有清单，再刷新账号资料。磁盘上其他账号的历史目录可能暂时只能显示 ID。

返回最近消息的会话、发送者、时间、正文和来源消息 ID。某个消息分库缺少密钥时，结果会列出缺失的分片；所有分片都无法读取时返回错误。图片按消息查找本地缓存，区分原图、预览图、缩略图、文件缺失、缺少图片密钥和无法解码。如已有图片密钥，可在 `local-data/<账号 ID>/image-keys.json` 中填写 `image_aes_key`、`image_xor_key`。单账号也可使用 `local-data/image-keys.json`。

新式 V2 图片首次读取时，会从本机微信 `kvcomm` 缓存文件名和账号 ID 派生候选图片密钥，使用该账号的完整图片样本校验后保存至 `image-keys.json`，优先使用缩略图校验，后续复用。此流程仅读取本地文件。可读的原图优先展示，原图为暂不支持的格式或本机缺失时尝试预览图和缩略图。[图片派生实现](server/image_keys.py) · [来源与 MIT 许可](docs/third-party/ChatTrace-LICENSE.txt)

正常使用直接打开主控制台的[微信初始化](http://127.0.0.1:8133/setup)，再进入[聊天记录](http://127.0.0.1:8133/history)。初始化、聊天历史、后台监听与导出共用所选账号和本地密钥缓存；主聊天页支持展示图片及原图、预览图、缩略图状态。已有可用缓存的离线账号也可读取。切换账号后旧图片链接失效。

旧 DLL 加载、重启取钥、进度接口及对应开关已经删除，旧代理诊断和手填密钥配置入口一并移除。当前自动取钥只有 Windows 数据库只读扫描与图片本地派生两条路径；已有的 `reader-profile.json` 仅保留读取兼容，新流程按账号写入逐库清单和图片密钥。

### Node 读取与导出命令

命令使用 Node 服务的数据目录。要与 DSH 使用同一账号和逐库清单，可将 `WECHAT_BOT_DATA_DIR` 设为该工作台「运行位置」中的数据目录。

```sh
pnpm --filter @wechat-bot/server verify:history --limit 5
pnpm --filter @wechat-bot/server verify:history --limit 10 --image-dir local-data/preview-images
```

独立预览工具只启动本机读取验证页。首次运行前在仓库根目录构建工作台。

```sh
pnpm build:dsh
pnpm --filter @wechat-bot/server verify:history --web
```

打开[独立读取验证页](http://127.0.0.1:8134/history-check)查看最近 5 条和关联图片。默认端口为 8134，可用 `--port` 更改。

命令行默认从主控制台所选账号导出一个群的文本消息，使用同一初始化与缓存流程：

```sh
pnpm --filter @wechat-bot/server export:history --group "群名或群 ID" --output local-data/history.jsonl
```

已有一致的离线数据库副本时，同时指定 `--snapshot` 和 `--account`，读取该账号已保存的密钥。缺少密钥会提示先初始化或导入清单，不再弹出手填密钥提示。

```sh
pnpm --filter @wechat-bot/server export:history --snapshot local-data/snapshot --account wxid_example --group "群名" --output local-data/history.jsonl
```

JSONL 输出使用目标目录的硬链接原子发布，可用于 NTFS 等支持硬链接的文件系统。导出会保留同名文件。

本机审判预览可通过 Node 命令生成，使用现有审判配置，也可只渲染离线示例。

```sh
pnpm --filter @wechat-bot/server preview:trial --group "群 ID" --hours 3 --limit 100
pnpm --filter @wechat-bot/server preview:trial --sample
```

## AI 问答插件

把 [plugins/ai_chat/config.example.json](plugins/ai_chat/config.example.json) 复制到 `plugins/ai_chat/config.json`，在本地填入两个服务商的 API Key。火山方舟的 `models.default.id` 填写账号已开通的模型 ID。可在每个服务商的 `models` 下添加多个别名，再在 `routes` 里选择对应的服务商和模型别名。服务端每次触发时读取配置，修改后即可生效。真实配置已由 Git 忽略。

模型默认关闭深度思考。可在模型别名下设置 `"thinking": "disabled"`，使用 `"enabled"` 开启，或用 `null` 让服务商采用自身默认值。旧版字符串形式的模型 ID 也默认关闭思考。

配置顶层的 `reply_prefix` 会原样作为两个模型的 `system` 消息内容。留空时省略这条消息。

在目标群的配置页启用「AI 问答」。可在本地配置的 `routes.<路由名>.prefixes` 修改触发词，英文大小写均可。`strip_prefixes` 指定发给模型前要移除的触发词。提问人、正文和引用放在 `user` 消息里，模型回答和耗时由 Sender 发回原群。

### 聊天梳理

在「全局配置」填写默认 AI 的 API Base、API Key 和模型 ID，可编辑内置的群聊纪事提示词。再到目标群的「群配置」启用「聊天梳理」。生成 PDF 需要本机可执行的 Edge 或 Chromium。

- `梳理` 处理北京时间当天的聊天，已有缓存时直接返回。
- `梳理20261111` 或 `梳理 20261111` 处理指定日期。
- `重新梳理` 删除北京时间当天的缓存并重新生成。带日期时（如 `重新梳理20261111`），重新生成指定日期的梳理。

指令匹配整条消息。插件从本地数据库读取当天的完整 Markdown 聊天记录，一次交给默认模型，不访问记录里的链接。模型输出按 Markdown 渲染为 HTML，再打印成 PDF 发回原群。PDF 按读取账号、群和日期在 `local-data/` 缓存 30 天，默认模型配置存放于 `automation.db`。

## 参考项目与致谢

感谢这些项目公开源码和设计，让本项目有了可以对照的实现。

- [CipherTalk（密语）](https://github.com/ILoveBingLu/CipherTalk) 与 [CipherTalk-Backup](https://github.com/Nixer-2301/CipherTalk-Backup)（[本项目使用的 fork](https://github.com/YaoZeyuan/CipherTalk-Backup)）。参考了账号初始化、数据库和图片密钥流程，以及聊天记录展示。
- [FlowBot](https://github.com/xlrpa/FlowBot)。参考了安卓执行端与电脑端任务调度的分工。
- [AstrBot](https://github.com/AstrBotDevs/AstrBot)。参考了消息事件、关键词指令和插件处理函数的分层。
- [MaiBot（麦麦）](https://github.com/Mai-with-u/MaiBot)。参考了 WebUI 将运行状态、配置和执行记录分区的方式。
- [Arco Design Vue](https://github.com/arco-design/arco-design-vue)。用于后台导航及界面组件。
- [android-rpa](https://github.com/1parado/android-rpa)。参考了手机微信搜索控件候选和过滤搜索框、定位会话结果的方式。

## 手机无障碍 Sender

在 `android-sender` 目录用 Android Studio 或 Gradle 8.2 构建
`assembleDebug`，安装 APK 后，在手机系统的无障碍设置中启用
「WeChat Sender」。将项目根目录的本机 `config.json` 中的
`sender_channel` 改成 `accessibility`。先结束旧的 uiautomator2
会话，再将所需的微信实例切到前台。从 Web 的 Sender 页先做一次文字演练，
步骤日志会显示手机服务读到的微信可见节点数。

手机服务经 ADB 转发接收命令，使用 Android 无障碍控件定位和校验。
支持文字、图片和文件的演练与发送。双开选择框出现时，按 Web 日志提示在手机上选择微信实例。群聊发送前会核对群 ID 和唯一显示名。

参考项目 [wechat-rpa-demo](https://github.com/AbbottKilig/wechat-rpa-demo)。

### 部分手机上的微信无障碍兼容性

在单微信测试机上，系统设置可读但微信只返回空根节点。同时启用系统 TalkBack 后，Sender 读到微信首页的 189 个可见节点，并向文件传输助手实发了一条文字测试。该测试机于 2026-11-11 开启并保留 TalkBack。若同一台手机复现此现象，可在系统无障碍设置中启用 TalkBack，再打开微信。TalkBack 会改变触摸手势，停用后微信节点可能再次缺失。

### 文本消息的 @ 位置

群聊文本消息可用 `mention_position` 指定 `mentions` 的位置。`end` 为默认值，先写正文，再换行添加微信 @；`start` 先添加微信 @，再写正文。长文本分段时，分别在最后一段或第一段添加 @。
