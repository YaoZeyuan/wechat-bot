# 任务6 DSH 技术方案

更新：2026-12-03

按定稿的[业务需求](./任务6-业务需求.md)实现 TypeScript/Cordis 群聊插件。首版在 DSH Web 验收远程模型、群聊取证、模拟多身份审判、群友档案和批量评测。实现对象、状态和用例见[DSH 详细设计](./任务6-DSH详细设计.md)。

## 1. 组件职责

| 组件 | 职责 |
| --- | --- |
| DSH Web Client 扩展 | 群和成员选择、模拟发言、触发审判与直接 @ 对话，展示证据和校验结果。运行过程使用 DSH 的 Trajectory。 |
| DSH Host 插件 | 管理调试会话和每轮运行范围，调用 Python 只读接口，将业务工具注册到本轮 Agent，组装 Markdown 群规与上下文，校验结果、维护档案、写排障日志。 |
| DSH 运行时 | 远程模型适配、Agent 调用循环、工具执行、会话事件和运行轨迹。 |
| Python 工作台 | 提供现有账号、会话、成员和媒体读取接口，以及群和成员历史 MCP。真实群监听、发信和警告执行是后续 Python 插件职责。 |

插件拟放在仓库的 `dsh/group-chat/`，分别构建 Host 和客户端入口。DSH 通过独立调试配置加载 Host 包。客户端产物从包清单的 `dsh.client` 和 `./client` 导出加载，用 Web 插槽挂载控件，经 API Gateway 请求 Host。选用实际发行版后，先验证一个按钮能完成客户端到 Host 的回显，同时确认 Trajectory 的运行可关联到业务运行 ID。[DSH 插件加载](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/) · [Client Modules](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/client-modules) · [Web Slots](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/slots) · [API Gateway](https://deepseek-harness.github.io/deepseek-harness/en/reference/api-gateway)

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
- **对话**。Host 识别直接 @ 提出的问题，附上允许的最近群聊上下文。需要外部信息时复用 DSH 的 `web_search` 和 `web_fetch`，审判工具集仅提供业务取证及结果提交。公网页面内容作为资料处理，来源及时间随回复展示。实际可用的搜索和抓取服务随调试配置验证。[DSH 联网工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/web/tool-web/README.md)

首个真实模型用例验证工具调用和结构化提交。图片单独用合成图验收，确认所选远程模型和 DSH 适配器能实际读取画面，并验证本机取图失败时的文字路径。[DSH 模型配置](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers)

## 4. 临时会话、记忆和日志

| 数据 | 保存方式 |
| --- | --- |
| 调试发言、Agent 回复、当前证据及取证结果 | 插件调试会话内存，用于当轮轨迹和证据详情，页面刷新后允许清空。 |
| 群友档案 | 在 `local-data/dsh-group-chat/` 下单独持久化。以数据域、账号、群和成员区分档案。只有自己询问自身且档案缺失或超过 7 天才刷新，更新失败按需回查。评测档案与日常调试隔离。 |
| 排障事件 | 每轮按运行 ID 追加本机 JSONL。记录步骤、时间、工具参数和结果摘要、证据 ID、校验结果、模型与群规版本及错误，供刷新后查阅。 |

DSH 原生会话与插件排障日志分别管理。调试使用独立 profile，原生会话采用独立临时存储，插件日志和档案写入项目本地数据目录。用所选 DSH 版本实测刷新、重启、原生会话落盘情况，以及远程请求是否有额外会话日志上传，确保符合业务需求 §7.1。会话能够恢复哪些原始内容取决于 DSH 持久化配置。排障入口读取独立日志。[DSH 会话持久化](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/persistence) · [会话日志上传配置](https://deepseek-harness.github.io/deepseek-harness/en/guide/python-sdk)

## 5. 开发与验收顺序

| 顺序 | 交付 | 可验证结果 |
| --- | --- | --- |
| 1 | Host 与 Web 最小插件，准备合成群和 DSH 调试配置 | 插件可加载，Web 能调用 Host 并跳转目标轨迹，MCP 协议能与 Python 测试服务协商并查询。 |
| 2 | 多身份调试、只读 MCP、审判结果校验 | A 发测试消息，B 发「审判」，合成用例能主动取证。选择真实群时只查绑定的群，轨迹能找到原消息。 |
| 3 | 对话、联网、媒体与档案 | 直接 @、真实搜索和抓取、合成图视觉输入、档案失效和跨群隔离均可分别验收。 |
| 4 | 排障与批量评测 | 刷新后按运行 ID 看日志。脚本模型和固定工具结果可复现错误，真实模型和只读真群查询验证端到端行为。 |

批量评测与 Web 使用相同插件执行入口。每项用例固定群规、消息、时间、工具结果和起始档案，比较动作、证据引用与工具路径。真实联网和真实群读取得到的结果会变化，单独做集成验收。已有档案的回复耗时先按业务需求的口径记录，积累实测后再定目标。

DSH 发行版和所选远程模型的实际组合待首轮接入验证。本方案中的插件、Web 扩展和验收步骤均为待开发设计。
