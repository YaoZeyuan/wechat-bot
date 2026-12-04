# 任务 7 · Python 与 Node 迁移差异审计

复核日期为 2026-12-04。旧行为基线为 `a8b621a` 的 Python 服务。下方差异表记录补齐前的源码审计结果，最新实现见本节。媒体与发送的实机结果以各自的验收记录为准。

## Node 补齐记录

| 链路 | 已接入的行为 |
| --- | --- |
| 表情和聊天媒体 | 按账号恢复表情 CDN 冷缓存、已存缩略图时继续查原图、解码校验、缓存写回和失败退避。视频与网页卡片恢复本机封面候选，聊天导出复用同账号的腾讯图片缓存。WXGF 静态图由 FFmpeg 转为 JPEG。普通聊天图继续优先使用可读的本机原图。 |
| 导出 | TXT 恢复引用与合并转发，离线 HTML 恢复合并转发、更多本机媒体、跨卷日期导航和执行中总条数。朋友圈归档恢复作者和评论头像、文字表情、正文链接与话题、缺图访问入口、年度统计和上下卷。联系人扩展电话保留多个去重值。 |
| 账号 | 已选目录失效时保留账号选择。群搜索能返回只有通讯录条目的群。打开账号页或切换账号只做读取校验。用户点击「准备 / 重试读取」时，只为已选账号准备密钥。运行中的监听和自动任务会保护账号切换。 |
| 监听和独立插件 | 原有群监听配置接回活跃日榜、活跃总榜、潜水总榜、旧关键词规则和自动审判。审判保留冷却、报告、送达后登记警告及中断续跑。DSH 群聊插件继续提供独立的手动入口。已经启用的监听在重启后恢复，首次启用仍由用户操作。 |
| Android Bridge | 恢复发送记录中的报告、模型详情和执行截图。发送环境诊断读出屏幕和应用状态，新增显式的「唤醒手机并启用 TalkBack」操作。Android Bridge 的正常发送沿用其自身无障碍服务。 |
| 日志与工具 | Pino 摘要维持原有写入策略。业务详情在本机另存，可跨重启查询。消息分库 SQL 记录模板、参数和限量的结果行摘要。Node 提供最近消息验证、群聊 JSONL 导出和审判预览命令。 |

此轮继续采用任务 7 已确认的两项排除范围，旧 `uiautomator2` 通道和旧 Python 工作台数据导入。验证只用隔离数据和替代传输。手机、实网模型与真实微信 CDN 另按实机条件确认。

- Node 服务端 88 项、Vue 行为 110 项、DSH 工作台与群聊插件 34 项回归通过。覆盖合成加密库、跨卷导出、监听恢复、审判续跑、发送记录和日志重启读取。
- Windows x64 的 DSH 与安装包构建加入固定版本 FFmpeg。用独立生产依赖布局和空 `PATH` 验证 WXGF 解码，已核对二进制摘要及发行文档。 [解码器出处与发行说明](../../../docs/third-party/ffmpeg.md)

## 表情 CDN 回退为什么漏掉

旧 Python 的表情预览在本机原图不可读时，会使用同一条消息 XML 中的 `cdnurl` 或 `encrypturl`。它校验原图、按账号保存下载结果，并在失败时暂缓重复请求。聊天 HTML 导出复用已保存的原图。 [Python 预览入口](../../../server/reader.py#L1083) · [表情读取与缓存](../../../server/history_emojis.py#L310) · [导出媒体处理](../../../server/workspace_export_media.py#L193)

首次 Node 迁移提交 `471b50f` 只移植了摘要解析、缓存查找和已有密钥解码。现有测试验证了压缩 XML、缓存隔离、原图优先和已有本机密钥。测试夹具虽含 `cdnurl`，断言只检查摘要，没有覆盖本机未缓存时的联网回退。任务 7 的验收表也只写到「已缓存 GIF 表情」。这一分支从首版就缺失，任务 8 沿用既有 Node 实现后仍然缺失。 [Node 表情实现](../../../apps/server/src/messages/sticker-image.ts#L25) · [Node 表情测试](../../../apps/server/test/messages/sticker-image.test.mjs#L16) · [任务 7 验收计划](任务7-实施与验收计划.md#验收证据)

## 工作台的已确认差异

| 能力 | 当前行为和缺口 | 对照 |
| --- | --- | --- |
| 自定义和商店表情 | 当前只使用本机已有资源及已保存的表情密钥。旧版的 CDN 按需取原图、下载校验与缓存写回、失败退避，以及仅有加密缓存时的本机密钥派生均缺失。 | [Python](../../../server/history_emojis.py#L139) · [Node](../../../apps/server/src/messages/sticker-image.ts#L97) |
| 聊天图片和卡片媒体 | 常见的本机图片可读。WXGF 静态图转换、普通视频多路径封面查找、网页分享本地缩略图和部分 Bubble 预览选择仍有差异。旧版普通聊天图片也从本机文件和已有缓存读取。 | [Python](../../../server/history_images.py#L311) · [Node](../../../apps/server/src/messages/message-image.ts#L265) |
| 聊天 TXT 与离线 HTML | 工作台队列 TXT 缺结构化引用和合并转发内容。独立的历史文本接口仍保留普通引用。离线 HTML 缺合并转发详情、部分联系人名片附件和已缓存腾讯图片复用。离线索引可选分卷，旧版的跨分卷日期跳转和上一卷、下一卷没有保留。运行中能查已处理条数和取消任务，缺消息总数及百分比。 | [Python 导出](../../../server/workspace_exports.py#L482) · [Python 媒体](../../../server/workspace_export_media.py#L140) · [Node 导出](../../../apps/server/src/exports/chat-export-worker.ts#L97) · [Node 历史文本](../../../apps/server/src/messages/transcript.ts#L19) |
| 朋友圈离线 HTML | 导出、图片缓存、年度分卷和 `total.html` 已有。旧版的年度统计与分卷首末日、上一卷和下一卷、正文链接与话题、正文与评论表情、作者及评论头像、缺图时的可用 CDN 入口存在渲染差异。 | [Python 渲染](../../../server/workspace_moments_export_format.py#L49) · [Node 渲染](../../../apps/server/src/exports/moments-export-worker.ts#L77) |
| 联系人与群成员 CSV | 两种 CSV 均有。联系人表只有扩展字段可用时，旧版能保留同一联系人多个有效手机号，Node 该回退路径至多保留一个。 | [Python 字段](../../../server/sqlcipher_reader.py#L225) · [Node 字段](../../../apps/server/src/exports/roster-export.ts#L132) |
| 群搜索与切换账号 | `/api/reader/groups` 改从会话表列群，只有联系人条目且没有会话记录的群可能搜不到。已选目录失效且只发现另一个可用账号时，Node 会自动选到另一个账号，Python 会保留原选择。合成双账号样本复现了此行为。网页手动切换仍会先停止监听。直接调用切换接口时，旧版有监听未停止的 409 防护，Node 改在后台检查活动账号。已选账号的「准备读取」在旧版仅处理该账号，Node 会把发现的所有账号纳入检查。 | [Python 账号发现](../../../server/reader.py#L659) · [旧准备读取](../../../server/reader.py#L778) · [Node 账号发现](../../../apps/server/src/reader/reader-state.ts#L129) · [Node 准备读取](../../../apps/server/src/reader/reader-state.ts#L265) · [Node 群搜索](../../../apps/server/src/reader/reader-controller.ts#L105) |

## 群自动化、发送记录与诊断

| 能力 | 当前行为和缺口 | 对照 |
| --- | --- | --- |
| 群内自动审判 | 工作台可预览报告，独立 DSH 群聊插件可手动发起审判。旧版群消息触发、冷却、警告和自动报告投递的链路仍缺失。启用审判插件会使相关群的监听启动返回 409。 | [Node 报告预览](../../../apps/server/src/reports/report-previews.ts#L325) · [监听支持范围](../../../apps/server/src/automation/automation-monitor.ts#L59) · [DSH 群聊插件](../../../dsh/group-chat/README.md) |
| 活跃统计 | 群活跃日榜、活跃总榜、潜水总榜还未迁入活动监听。 | [任务 7 已知差异](任务7-实施与验收计划.md) · [监听支持范围](../../../apps/server/src/automation/automation-monitor.ts#L59) |
| 关键词浏览器规则 | 可配置和试匹配。旧版浏览器规则的实际触发、任务生成和失败重试仍缺失。相应配置会阻止开启监听，旧投递重试返回 501。Node 内置回复和用户插件触发有自己的执行路径。 | [规则配置与试匹配](../../../apps/server/src/automation/automation-config.ts#L559) · [监听与旧投递](../../../apps/server/src/automation/automation-monitor.ts#L453) |
| 监听重启恢复 | Python 保存监听启停状态并在重启后恢复。Node 保存轮询间隔，重启后监听为关闭。 | [Python 启动状态](../../../server/reader.py#L303) · [Node 启动状态](../../../apps/server/src/automation/automation-monitor.ts#L171) |
| Android Bridge 及发送记录 | ADB 配对、发送、队列和重试已有。发送记录仍引用旧版 PDF、审判 HTML、模型详情和步骤截图接口，Node 没有实现这些读取路由。实际新任务中，聊天梳理可生成待发送 PDF，但发送记录不能通过旧链接打开。设备健康的部分细项和逐步截图也没有同等采集。旧发送预览的规范化文本、字数、行数和警告字段未保留。 | [Python 发送记录](../../../server/sender_jobs.py#L270) · [旧发送预览](../../../server/main.py#L267) · [Node 发送入口](../../../apps/server/src/sender/sender-jobs.ts#L404) · [前端引用](../../../web/src/api.ts#L444) |
| 运行日志 | Pino、`trace_id`、`job_id`、单步和总耗时已实现。按任务 7 设计，新模型、插件和 MCP 调用的原文只保留近期内存，重启后不可查。旧版落盘的业务原文和 SQL 详情仅可兼容读取已有记录。 | [旧业务日志](../../../server/business_logs.py#L588) · [Node 原文保留](../../../apps/server/src/observability/runtime-logs.ts#L466) · [日志方案](任务7-技术方案.md#日志方案) |
| 验证工具 | `/history-check` 和最近消息 API 已有。旧版独立验证命令的 `--limit`、`--image-dir` 输出能力和独立验证服务入口未发现 Node 等价入口。Python 模拟消息注入端点也未移植。 | [Python 验证工具](../../../server/recent_history.py#L39) · [Node 页面入口](../../../apps/server/src/main.ts#L20) · [旧模拟入口](../../../server/reader.py#L455) |

MCP 的两个现有工具、初始化、协议和游标翻页有对应实现和集成测试。核心账号读取、聊天、导出和 DSH 启停都有现有路径。旧 `uiautomator2` 以及旧 Python 工作台数据迁移已从交付范围移除。 [MCP 集成测试](../../../apps/server/test/integration/reader-http.test.mjs#L172) · [任务 7 范围](任务7-实施与验收计划.md)

## 普通图片原图的证据边界

`message_0:1859` 的本机消息没有 `cdnbigimgurl`，中图和缩略图字段存的是不带主机和协议的资源标识。复核时在工作台会查找的路径里只匹配到 `_t.dat`，图片接口返回 HTTP 200、`X-Image-Quality: thumbnail` 和 3,070 字节。微信 PC 能否查看更清晰的版本取决于其自身缓存和资源服务。消息字段和工作台返回值无法判定官方客户端是否发起了网络请求，也无法判定是否先取得一个临时 URL。旧 Python 和当前 Node 的普通聊天图片流程均没有主动通过微信媒体服务下载原图。 [Python 图片读取说明](../../../server/history_images.py#L310) · [Node 图片候选顺序](../../../apps/server/src/messages/message-image.ts#L265)

## 补齐时使用的验收场景

先覆盖自定义表情冷缓存取原图、已有缩略图仍继续查原图、取图失败的退避，以及二次读取和导出复用缓存。聊天导出用同一组引用、转发、视频封面和旧格式图片在两端对照。群自动化和发送记录分别验收触发、报告可查、任务回写与重启恢复。源码确认的能力差异见上表，真实模型、Android Bridge 和腾讯媒体使用获授权的测试环境复核。
