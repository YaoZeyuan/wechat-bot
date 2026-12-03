# DSH 群聊插件首版

审判、对话和档案是独立的 Cordis 插件。每个插件有独立的浏览器验证入口，公共 Host 负责账号与群绑定、调用 Python MCP、运行 DSH Agent 和保存排障日志。启动器可只载入需要的插件。

## 在 DSH 桌面版安装

从源码构建时，在仓库根目录运行 `node dsh/group-chat/build.mjs`。构建复用工作台的 TypeScript 依赖。若尚未安装这些依赖，在 `dsh/group-chat/` 运行 `npm install` 后再构建。

在 DSH 桌面版打开「插件 → 添加插件」，选择或粘贴本机的 `dsh/group-chat` 目录。这个目录包含 DSH 安装清单、Cordis 配置和构建后的 `dist/`。安装包一次载入三个功能，调试启动器支持按功能单独载入。

安装后从 DSH 左侧栏底部打开「群聊 Agent 验证」，也可在聊天输入框执行 `/group-chat` 查看入口提示。验证页顶部的「返回 DSH」会在当前窗口回到 DSH。桌面版从已打开的旧版升级时，可从 Windows 系统托盘退出 DSH，再重新启动以载入新代码。桌面版按其自身配置保留本地会话与附件。需要退出时清理原生调试会话和图片，可使用下方的独立 Web 启动器。

## 本机启动

已在 DSH 桌面版登录 DeepSeek 时，从仓库根目录运行以下命令，使用该账号调用远程模型。

```powershell
.\dsh\group-chat\start.ps1 -UseDesktopLogin
```

启动器默认使用 PATH 上的 `dsh` 或本机安装的 DeepSeek Harness 桌面版 CLI。默认在回环端口 3087 启动 DSH Web，并用端口 8149 的合成群提供只读 MCP。也可用 `-DshCommand` 指定其他 DSH CLI，用 `-Port` 更改端口。

| 验证页 | 最短验证步骤 |
| --- | --- |
| [群聊审判](http://127.0.0.1:3087/group-chat/trial) | 选择群和成员 A，录入模拟发言或添加一张本机测试图。切换到成员 B，发送「审判」。查看建议、证据和运行轨迹。 |
| [群聊对话](http://127.0.0.1:3087/group-chat/dialogue) | 选择群与发言成员，勾选直接 @，提问本群最近的发言或需要联网查证的公开信息。 |
| [群友档案](http://127.0.0.1:3087/group-chat/memory) | 选择群和成员，直接 @ 后询问「分析我的发言风格」。同一人再次提问可以检查档案复用。 |

`-UseDesktopLogin` 让 DSH 官方凭据服务直接使用桌面登录文件。启动器默认使用项目内的独立 DSH 配置目录。也可省略 `-UseDesktopLogin`，在 DSH Web 的模型设置中配置远程模型，或用 `-HarnessHome` 指向已有的 DSH 配置目录。选择真实群时需要现有 Python 工作台的读取端可用，默认地址为 `127.0.0.1:8000`。真实查询使用现有 `query_group_history` 和 `query_group_member_history`，以选定账号和群为范围。

可在本机的 `local-data/dsh-group-chat/preferences.json` 写入 `{"groupName":"群名","memberName":"群成员名"}`。首次打开或刷新验证页时会尝试选中该真实群和成员，之后可搜索和切换。群名或成员名重复时，可分别设置 `groupId` 或 `memberId` 优先按 ID 匹配。

只运行审判插件：

```powershell
.\dsh\group-chat\start.ps1 -Features trial
```

模拟聊天由验证页暂存，运行报告可按运行 ID 查询。插件排障 JSONL 和群友档案分别写入 `local-data/dsh-group-chat/runs/` 和 `local-data/dsh-group-chat/profiles/`。DSH 运行中的原生会话及图片使用本次启动的临时目录，启动器正常关闭时清理该目录。

## 查看运行轨迹

发起运行后，在右侧点击「查看本轮轨迹」。展开「发送模型请求」可查看 DSH 实际交给模型适配器的系统提示、消息、上下文和工具定义。工具的参数与返回内容分别在「请求调用工具」和「工具返回」，用调用 ID 与每步模型请求对应。图片以附件标记显示。

对话中的「判断对话意图」会显示模型如何理解当前请求。答复阶段根据这个判断开放群历史或公开资料工具，随口接话可以直接回复。

复制运行 ID，刷新后在右侧「查找排障日志」中回查。最近 12 次运行的详细内容由当前服务暂存。服务重启或超过这个范围后，仍可用运行 ID 查看保存在 `local-data/dsh-group-chat/runs/<运行ID>.jsonl` 的步骤摘要、耗时、状态、工具名称和证据编号。

桌面版的会话仍在本机时，运行结果还会给出「打开 DSH 会话」。在 DSH「设置 → 通用设置」启用「显示代码工作视图」后，可在该会话选择 DSH 原生的「轨迹」视图。

## 验证命令

```powershell
node dsh/group-chat/build.mjs
node --test dsh/group-chat/feature.test.mjs dsh/group-chat/test/debug.test.mjs
node dsh/group-chat/test/mcp-probe.mjs http://127.0.0.1:8149
```

构建会检查 TypeScript 并生成插件运行文件。固定用例覆盖审判证据校验、分页、链接与表情口径、直接 @、档案缓存及排障日志。MCP 验证连接正在运行的合成群服务，检查实际握手、工具发现、群历史分页和成员筛选。

本机安装的是 DSH 桌面版时，也可以通过脚本模型验证真实 DSH 的工具调用链。在一个 PowerShell 窗口运行 `.\dsh\group-chat\start.ps1 -Port 3088 -ScriptedModel`，在另一个运行 `node dsh/group-chat/test/web-smoke.mjs`。该测试使用合成群和固定模型输出，适合检查 MCP、图片传递、结构化结果及日志能否连通。

## 首次联调结果

本机 DSH `0.2.2-rc.5` 已通过隔离桌面配置的插件安装和卸载检查。该版本的 Desktop Host 加载了侧栏入口并提供三个验证页。十一项固定测试覆盖审判取证、模拟图片、对话意图和上下文、档案建立与复用以及日志回查。

使用桌面登录复用的独立 DSH Web 已用合成群验证远程模型调用。远程模型对真实群的判断质量留给现场验收。
