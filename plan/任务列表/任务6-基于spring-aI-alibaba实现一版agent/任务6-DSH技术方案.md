# 任务6 DSH 技术方案

更新：2026-12-03

按定稿的[业务需求](./任务6-业务需求.md)实现 TypeScript/Cordis 群聊插件。首版在 DSH Web 验收远程模型、群聊取证、模拟多身份审判、群友档案和批量评测。实现对象、状态和用例见[DSH 详细设计](./任务6-DSH详细设计.md)。

## 1. 组件职责

| 组件 | 职责 |
| --- | --- |
| DSH Web 验证页 | 群和成员选择、文本模拟发言、触发审判与直接 @ 对话，按步骤展示模型请求、工具出入参和证据，可返回 DSH。 |
| DSH Host 插件 | 管理调试会话和每轮运行范围，调用 Python 只读接口，将业务工具注册到本轮 Agent，组装 Markdown 群规与上下文，校验结果、维护档案、写排障日志。 |
| DSH 运行时 | 远程模型适配、Agent 调用循环、工具执行、会话事件和运行轨迹。 |
| Python 工作台 | 提供现有账号、会话、成员和媒体读取接口，以及群和成员历史 MCP。真实群监听、发信和警告执行是后续 Python 插件职责。 |

首版位于 `dsh/group-chat/`。公共 Host、三个 Cordis 插件和验证页都使用严格模式 TypeScript，构建后由 DSH 加载 `dist/`。桌面安装使用含 Cordis 清单的 `dsh/group-chat` 目录，独立启动器也支持按功能加载。在 DSH 的同源本机路由 `/group-chat/` 下，Host 提供验证页和调试 API。运行轨迹结合 DSH 模型请求、会话事件和插件业务步骤，可按运行 ID 回查。[首版启动和验收说明](../../../dsh/group-chat/README.md) · [DSH 插件加载](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/)

## 2. 群和历史接口

| 数据 | 现有来源 | 插件处理 |
| --- | --- | --- |
| 可读账号、群、成员 | 工作台本地账号、群会话和群成员 HTTP 接口 | 建立调试会话时绑定账号引用和群 ID，成员靠内部 ID 区分。 |
| 真实群历史 | Streamable HTTP MCP 的 `query_group_history`、`query_group_member_history` | 按需分段查询、按服务端游标翻页、保留原消息引用。查询空结果单独处理，协议、账号变化和读取错误写入运行状态。 |
| 普通图片 | 工作台本机图片接口，使用绑定的账号、群和真实消息 ID | Host 取图片字节后封装成远程模型可读取的视觉输入。Python 负责原图、预览和缩略图回退，插件记录可用或缺失。 |
| 模拟发言和合成群 | 本地调试会话、仓库合成群服务和固定评测样例 | 模拟发言留在 Host 会话内存，历史工具把它与同一会话中允许查询的数据一起呈现，并标明来源。 |

每轮运行锁定账号、群、真实历史的排他时间上界和模拟消息序号。Host 给模型注册项目包装工具，调用 Python MCP 时由 Host 写入账号、群和上界，模型选择群历史或成员历史及所需范围。分页沿用原条件。这个范围限制约束本轮读取，真实历史仍由工作台按查询时的可用记录提供。[现有 MCP 契约与 DSH 配置](../../../docs/pages/history-mcp.md) · [工作台读取实现](../../../server/reader.py) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

仓库示例里的 DSH MCP 配置用于基础连通验证。实际调试由 Host 内的 MCP 客户端复用同一协议和现有 Python 服务，工具只绑定到当前运行。真实记录与模拟记录各保留稳定来源，证据展示按运行内索引还原对应消息。[DSH MCP 集成说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/mcp.md)

## 3. 审判与对话

- **审判**。Host 从冻结的调试输入确定待审集合，载入群规，并为每条当前消息和工具返回的历史证据登记引用。链接卡片提供标题，表情包提供可用的解析文字。普通图片按业务需求的 20 张上限与优先级预取，取不到时在结果中统计。
- **结构化收尾**。让模型通过 `submit_trial_result` 提交结果。使用 DSH 工具 schema 检查结构，再由 Host 核验规则、成员、证据和待审范围。接受且成功结算的提交作为业务结果，并结束回合。合法的空建议表示无违规。数据不足、无有效提交、工具超时和运行失败按明确状态展示。[DSH 工具契约](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/tools)
- **对话**。Host 确认直接 @，模型根据最近消息与本条请求提交意图。Host 为回答阶段按意图开放群历史查询、`web_search` 或 `web_fetch`。先前的请求和机器人回复用于理解语境。公网页面内容作为资料处理，来源及时间随回复展示。[DSH 联网工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/web/tool-web/README.md)

首个真实模型用例验证工具调用和结构化提交。图片单独用合成图验收，确认所选远程模型和 DSH 适配器能实际读取画面，并验证本机取图失败时的文字路径。[DSH 模型配置](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers)

## 4. 临时会话、记忆和日志

| 数据 | 保存方式 |
| --- | --- |
| 调试发言、Agent 回复、当前证据及取证结果 | 插件调试会话内存，用于当轮轨迹和证据详情，页面刷新后允许清空。 |
| 群友档案 | 在 `local-data/dsh-group-chat/` 下单独持久化。以数据域、账号、群和成员区分档案。只有自己询问自身且档案缺失或超过 7 天才刷新，更新失败按需回查。评测档案与日常调试隔离。 |
| 排障事件 | 每轮按运行 ID 追加本机 JSONL。记录步骤、时间、工具参数和结果摘要、证据 ID、校验结果、模型与群规版本及错误，供刷新后查阅。 |

独立 Web 验证使用临时原生会话和附件目录，正常退出时清理。插件排障日志和档案保留在项目本地数据目录。启动器可通过 DSH 凭据服务引用本机已有的桌面登录，继续使用独立的会话存储。桌面插件为群聊验证会话关闭 DSH 推理请求附带的会话日志上传，本机原生会话和附件仍按桌面的存储方式保存。[DSH 会话持久化](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/persistence) · [会话日志上传排除](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/session/session-log-deepseek/README.md#upload-exclusions)

## 5. 开发与验收顺序

| 顺序 | 交付 | 可验证结果 |
| --- | --- | --- |
| 1 | Host 与 Web 最小插件，准备合成群和 DSH 调试配置 | 插件可加载，Web 能调用 Host 并跳转目标轨迹，MCP 协议能与 Python 测试服务协商并查询。 |
| 2 | 多身份调试、只读 MCP、审判结果校验 | A 发测试消息，B 发「审判」，合成用例能主动取证。选择真实群时只查绑定的群，轨迹能找到原消息。 |
| 3 | 对话、联网、媒体与档案 | 直接 @、真实搜索和抓取、合成图视觉输入、档案失效和跨群隔离均可分别验收。 |
| 4 | 排障与批量评测 | 刷新后按运行 ID 看日志。脚本模型和固定工具结果可复现错误，真实模型和只读真群查询验证端到端行为。 |

批量评测与 Web 使用相同插件执行入口。每项用例固定群规、消息、时间、工具结果和起始档案，比较动作、证据引用与工具路径。真实联网和真实群读取得到的结果会变化，单独做集成验收。已有档案的回复耗时先按业务需求的口径记录，积累实测后再定目标。

首版在本机 DSH `0.2.2-rc.5` 上验证了本地插件安装、三个 Web 入口、合成群 MCP 和脚本模型的完整调用链，也用桌面登录向远程模型发出合成对话并收到回复。用真实群历史取证和模型判断质量列入现场验收。
