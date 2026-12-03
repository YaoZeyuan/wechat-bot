# 任务6 DSH 详细设计

更新：2026-12-03　状态：首版已接入 DSH Web

业务行为以 [任务6-业务需求](./任务6-业务需求.md) 为准。技术边界与实施顺序见 [任务6-DSH技术方案](./任务6-DSH技术方案.md)。本文的类型和操作名是项目契约，DSH 的具体 SDK 绑定在接入验证后确定。

## 1. 模块与入口

代码位于 `dsh/group-chat/`，TypeScript 源码在 `src/`，构建输出在 `dist/`。`package.json` 和 `cordis.patch.yml` 声明 DSH 本地安装入口。[首版启动和验收说明](../../../dsh/group-chat/README.md)

| 模块 | 职责 |
| --- | --- |
| `src/host.ts`、`src/runtime.ts` | 装配 Cordis 插件、工具和 Web API，管理 DSH 回合生命周期 |
| `src/mcp.ts` | 调用 Python MCP 与工作台只读接口，处理身份绑定、分页、来源映射和图片读取 |
| `src/trial.ts` | 组装待审输入和群规，维护证据索引，验证结构化建议 |
| `src/dialogue.ts` | 识别模拟 @、分派请求和按需提供联网工具 |
| `src/memory.ts` | 读取、生成与更新群友档案，隔离调试与评测数据 |
| `src/debug.ts` | 管理单轮运行与本机默认群，按运行 ID 写入和查询排障摘要 |
| `src/web/app.ts`、`src/desktop/` | 提供验证页的群与身份选择、模拟输入、结果、可展开轨迹和 DSH 导航 |
| `test/`、`feature.test.mjs` | 固定场景、脚本模型及 MCP 契约测试 |

Host 负责账号校验、首次和后续读取、模型输入及状态提交。首版由 DSH Web 的 Host 路由提供三个同源验证页及 `/group-chat/api/` 下的群列表、成员、运行和日志接口。Host 复核所选群和发言身份。页面显示运行轨迹、结果卡片和证据。

本机默认群与发言人从 `local-data/dsh-group-chat/preferences.json` 读取。页面启动时按群名和成员名或配置中的 ID 匹配。没有唯一匹配时保留正常的群与身份选择流程。

`src/runtime.ts` 通过 DSH 的 `llm/stream` 捕获所绑定会话的已组装模型请求，通过 `session/event` 记录助手消息、工具调用和工具结果。`src/trace.ts` 将引用、文本和工具定义投影给验证页，图片与文件用附件标记表示。`src/debug.ts` 暂存最近 12 次运行的详细轨迹，并将本机 JSONL 摘要与页面运行 ID 关联。[DSH 模型请求](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/llm-streaming) · [DSH 会话事件](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/session)

桌面版运行结果为当前 DSH 配置中存有的会话提供「打开 DSH 会话」。客户端等待会话目录就绪后加载目标会话。DSH 中启用「显示代码工作视图」后，可在会话内打开原生「轨迹」。

## 2. 调试会话和运行契约

```ts
type GroupBinding =
  | { source: 'real'; accountRef: string; groupId: string }
  | { source: 'fixture'; fixtureId: string; groupId: string }

type RunScope = {
  runId: string
  sessionId: string
  group: GroupBinding
  mode: 'trial' | 'dialogue'
  realEndMsExclusive: number
  simulationSeqExclusive: number
  triggerEventId: string
  ruleVersion: string
  policyVersion: string
}

type MessageRecord = {
  evidenceId: string
  source: 'real' | 'fixture' | 'simulation'
  sourceMessageId: string
  role: 'member' | 'bot' | 'system'
  memberId: string | null
  timestampMs: number
  simulationSeq?: number
  kind: 'text' | 'link' | 'sticker' | 'image' | 'other'
  text: string
}
```

真实消息的来源键为读取账号、群 ID 与 Python 返回的原始 `messageId`。合成群用夹具 ID、群 ID 和原始消息 ID。模拟发言使用调试会话和 Host 分配的单调序号。Host 为参与一轮的记录分配 `evidenceId`，只允许模型提交在该轮已提供的证据 ID。真实历史和模拟发言即使原始 ID 或成员昵称相同，也能分别定位。

| 项目操作 | 请求 | 返回 |
| --- | --- | --- |
| 创建调试会话 | 已选真实群或合成群的标识 | `sessionId`、已绑定群信息和可选成员 |
| 追加模拟消息 | `sessionId`、`clientRequestId`、发言成员、待发送内容、模拟 @ 的目标 ID | 消息 ID、模拟序号，触发运行时附 `runId` |
| 查看运行 | `runId` | 进度、结果状态、工具与证据摘要，进行中可获取增量事件 |
| 读取证据 | `runId`、`evidenceId` | 本轮仍可查阅的来源、消息内容和时间线定位，或证据已释放状态 |
| 查看日志 | `runId` | 落盘诊断摘要和错误 |

Host 在受理触发时固定真实历史的排他时间上界，以及模拟消息的排他序号上界。指令消息不进待审清单。该轮后续分页沿用同一上界，其他调试会话与触发后追加消息均在范围之外。切换群或账号创建新绑定，旧轮仍保留原范围。Python 提供的是时间范围查询，一轮内对重复查询复用已读页，外部历史数据的跨页快照隔离仍受读取端能力约束。

真实历史可由调用方作为初始上下文按需取入，后续查证通过同一视图。只有调用方明确划入待审清单的消息可判，本次查到的其他消息可作佐证。调试页用截止前的会话消息构造待审输入，固定评测场景可直接给定待审范围。历史与模拟消息以时间合并，同时间沿用各来源内部顺序和固定的来源排序，控制事件从视图剔除。

运行进度为 `queued → preparing → running → finished`，终态附业务结果。相同会话里的同一个 `clientRequestId` 只受理一次。工具超时、模型错误、DSH 结束时仍无有效提交或用户取消都产生可查询的终态，释放当前运行的工具上下文。

## 3. Python 查询和消息适配

### 3.1 本机连接、范围和错误

| 用途 | 已有接口 |
| --- | --- |
| 当前读取账号 | `GET /api/reader/local-accounts`，使用 `selected.account_ref` |
| 群列表 | `GET /api/reader/history/conversations?kind=group&account_ref=…`，沿用搜索和分页 |
| 群成员 | `GET /api/reader/monitored-groups/{group_id}/members?account_ref=…`，按返回的 `id` 切换身份 |
| 整群历史 | Streamable HTTP `POST /mcp`，调用 `query_group_history` |
| 成员历史 | Streamable HTTP `POST /mcp`，调用 `query_group_member_history`，附 `member_id` |
| 单条本机图片 | `GET /api/reader/recent/image?account_ref=…&session_id=…&message_id=…`，其中 `session_id` 为群 ID |

Host 在本机使用 MCP TypeScript 客户端协商协议并读取工具返回。现成的 DSH MCP 配置用于连通验证。调试路径向模型注册项目的取证工具，模型可选择时间、已知成员和本轮分页标识。适配层从 `RunScope` 补齐 `account_ref`、`group_id`，用固定上界收敛 `end_ms`，审判查询遵循近 90 天的业务范围并应用本轮查询预算。已退群成员可以通过该轮允许的已知历史 ID 查询。成员昵称只作展示。

Python 的时间条件为 `[start_ms, end_ms)`，服务端将毫秒上界适配到秒级消息时间。每页最多 100 条，下一页沿用原查询的 `next_cursor`，账号、群、成员与时间范围必须一致。适配层按查询范围维护实际 MCP 游标，模型只接触与本轮绑定的分页标识。真实和模拟结果分来源保留游标位置与缓存，按固定顺序合并并以来源键去重。没有下一页时结束，重复游标作为异常处理。[群聊历史 MCP 契约](../../../docs/pages/history-mcp.md)

按 HTTP 状态、JSON-RPC `error`、`result.isError` 的顺序检查。成功页优先读 `structuredContent`，服务契约允许回退到 `content[0].text` 的 JSON。校验响应中的账号引用、消息范围与游标结构。成功空页显示无记录。超时、调用失败和返回格式错误各有诊断原因。遇到读取账号切换等 `409`，该轮报告账号变化，下轮重新绑定。证据不足且无法继续核实则输出 `insufficient_evidence`。

### 3.2 交给模型的内容

| 消息种类 | 模型输入 |
| --- | --- |
| 文字 | 正规化后的文本、角色、时间、成员、证据 ID，保留用于区分转发和评论的消息类型 |
| 链接卡片 | 消息中可见的卡片标题和证据 ID，摘要、URL 和封面留在原数据源 |
| 表情包 | 消息中已转换出的有效文字和证据 ID，缺文字时按占位处理 |
| 普通图片 | 同条消息的文字和证据 ID，附本轮可获取并已纳入视觉输入的图片，记录选取结果和不可获取状态 |

优先纳入待审普通图片，一轮最多 20 张。按业务需求优先少文字、近期被提醒成员，再按时间倒序，关联状态由调用方提供。对真实图片按绑定账号、群和原始消息 ID 调用本机媒体接口，服务内部优先原图、预览图、缩略图。接口返回的是图片字节和 MIME 类型，读取档次只在来源明确提供时展示。Host 将图片转成所选 DSH 模型适配器接受的视觉输入，接入验证须用合成图片走一次实际模型。图片不可获取时只判断文字，报告使用不可获取的**消息条数**。同一轮若重新引用已发送的图片，复用原证据 ID，保持 20 张上限。[本机媒体接口](../../../server/reader.py) · [现有图片择优策略](../../../server/history_images.py)

## 4. 审判与对话输出

### 4.1 审判

Host 把待审清单、带稳定规则键的 Markdown、允许使用的已核对警告状态与邀请关系交给 DSH。警告状态、豁免位置和邀请关系缺失时按未知处理。日配额以东八区自然日统计成员发言，管理员适用该配额，系统通知及机器人报告排除。需要完整日历史时逐页查证，达到预算前未读取完整数据时说明限制。

```ts
type TrialFinding = {
  memberId: string
  action: 'verbal_reminder' | 'warning' | 'no_escalation'
  ruleId: string
  reason: string
  primaryEvidenceIds: string[]
  supportingEvidenceIds: string[]
  suggestRemovalReview?: true
}

type TrialSubmission =
  | { status: 'ok'; findings: TrialFinding[] }
  | { status: 'insufficient_evidence'; reason: string; relevantEvidenceIds: string[] }
```

模型通过本轮限定的 `submit_trial_result` 提交结果。Host 校验字段、动作、成员、规则键和证据归属。提交中同一成员最多出现一次，每条建议必须引用待审清单内的主证据，补充证据须来自本轮可见的记录。长时记忆用于提供取证线索。只有输入状态已核对且达到上限时可提出移出审议建议。图片事实只能指向该轮已提供视觉输入的消息。

收到非法提交时由工具返回校验错误，修正受本轮预算约束。校验通过后调用 `ToolRunContext.concludeTurn()` 请求收尾。Host 在工具结果成功结算后接受提交，每轮只接受一次。普通模型文本可在轨迹查看，业务结果由工具提交和校验生成。有效空数组表示无违规。无有效提交、运行失败或取消由 Host 生成 `failed`，带标准错误代码和运行 ID。报告中的图片缺失条数由 Host 统计。[DSH 工具执行参考](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/tools)

### 4.2 对话与联网

Host 用结构化的模拟 @ 目标 ID 和本条请求判断是否进入对话，再取最近 10 条文字补充上下文。单独补 @、缺有效任务或需要关键信息的请求输出 `no_reply`，保留原因。用户同条提出多个有效任务时按顺序回复，同一请求只提交一次答复。对话结果用 `replied`、`no_reply`、`failed` 区分，可在输出中附本轮证据 ID、来源链接和时间。Web 按业务需求默认展示 300 字内的回复。

对话按需提供 DSH 的 `web_search` 和 `web_fetch`。需要公开时效性信息时调用搜索，用户要求阅读或需要核对具体公开网页时允许抓取。回复附来源和时间。搜索与抓取错误应显示可辨认的失败状态。审判卡片处理只用消息标题，工具集按任务范围装配。网络返回、历史聊天和模拟文本作为输入数据处理。[DSH 联网工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/web/tool-web/README.md)

## 5. 群友档案、数据和日志

档案键由用途域、来源域、账号、群、成员组成。调试和固定评测各用独立的用途域，合成与真实群则分来源域。成员就本人发言通过有效 @ 提问时，读取本人在当前群的档案。离上次成功更新时间不超过 7 天就复用，超时或缺档时生成。首次按时间倒序读取，覆盖近 90 天范围和最近 3000 条中的较大范围，历史耗尽则使用已有记录。后续根据档案记录的水位补充最近发言，更新近 30 天等滚动统计。读取或生成失败时查本轮所需的历史片段回答并记录状态，旧档案仍保持上次成功版本。

档案单独保存在 `local-data/dsh-group-chat/profiles/` 内。文件记录键、结构版本、更新时间、最近消息水位、统计与可核对来源的摘要。按档案键串行化更新，校验成功后原子替换。会话消息、工具原始结果和待审证据在活跃会话或本轮上下文中保留，重新打开页面可从空调试会话开始。业务数据库和 Python 原聊天记录与该数据目录隔离。

`local-data/dsh-group-chat/runs/` 下使用 JSONL 记录 `runId`、本轮范围、时间、阶段、模型与规则版本、工具参数摘要与结果条数、证据 ID、图片状态、档案命中或更新、校验错误及耗时。避免写入完整对话、回复、原始工具响应、凭据或图片字节。完成后仍可以按 ID 读取诊断摘要，消息内容只在对应调试会话可用时可定位。若日志写入失败，Web 显示可诊断状态。

DSH Web 使用独立调试配置，验证框架的会话落盘与额外会话日志上传设置符合业务需求，项目摘要日志与 DSH 会话记录的生命周期各自明确。上游默认行为在接入前实测，不能仅凭项目的内存消息容器确认完整会话的保存行为。[DSH 会话持久化](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/persistence)

## 6. 验收与接入验证

固定回归从与 Web 相同的 Host 运行入口启动，每个场景单独设置规则、历史、时间、初始档案和工具响应。对规则动作、证据归属与工具调用断言，正文措辞允许变化。真实模型验收记录版本、工具调用结果、证据 ID 和耗时，便于与固定回归结果对照。

| 验收 | 最小验证 |
| --- | --- |
| 插件与 Web 载入 | 验证外部 Host 加载、Client 扩展与已认证调用、工具注册、作用域绑定和回合结束。用一条合成群消息从 Web 发起并展示轨迹 |
| 时间边界与取证 | 固定两群、两会话，触发后分别追加消息。检查本轮实参中的群和时间上界、模拟序号边界及下一页条件。用真实群做只读查询验收 |
| 输出与错误 | 从合成历史判断需警告与无违规两种。模拟空页、超时、账号切换、格式非法、凭空引用证据和预算耗尽，区分无违规、证据不足、失败 |
| 媒体与来源 | 测试图片可以进入真实视觉模型、只有缩略图、图片缺失仍审文字和 20 张上限。测试链接标题、表情文字及来源区分 |
| 对话与联网 | 测试无效 @、同条多任务、相同请求一次，实际调用搜索和公开网页抓取各一例，固定回归使用脚本返回 |
| 记忆和日志 | 测试新建、边界 7 天、过期刷新、刷新失败、重启复用及同成员跨群隔离。刷新清空调试聊天后，按运行 ID 读取 JSONL 诊断摘要 |

接入验证记录 DSH 版本、Host 与 Client 实际注册点、当前回合和工具调用的关联方式以及配置。模型工具和多模态的实际兼容性由真实验收确认。
