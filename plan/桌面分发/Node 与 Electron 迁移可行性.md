# Node 与 Electron 迁移可行性

## 结论

Windows x64 实测通过。Node 和 Electron 自带的 Node 运行时都能使用已保存的逐库密钥，只读查询本机微信数据库的副本。桌面分发按 Node + Electron 路线推进，读库已具备迁移依据。Electron 安装包和完整后端的兼容性仍待验证。 [现有 Python 读取器](../../server/sqlcipher_reader.py#L349) · [Node 驱动兼容模式](https://github.com/m4heshd/better-sqlite3-multiple-ciphers/blob/v13.2.0/README.md#encryption)

## 本机验证

使用 `better-sqlite3-multiple-ciphers@13.2.0`，分别在 Node 24.14.0 和 Electron 43.3.0 的 Node 模式下运行。两套运行时均能读取样本行，抽查表数及记录数与 Python 一致。

| 数据库 | 抽查表的记录数 |
| --- | ---: |
| 联系人库 `contact.db` | 32,618 |
| 会话库 `session.db` | 2,738 |
| 朋友圈库 `sns.db` | 4,442 |
| 消息分库 `message_11.db` 中的一个会话表 | 6,213 |
| 消息分库 `message_9.db` 中的一个会话表 | 10 |

合成 SQLCipher 4 样例中，Node 能读到已提交但尚未写回主库的 WAL 记录。错误密钥样例返回 `SQLITE_NOTADB`。本机样本使用临时加密副本，脚本结束后自动清理，输出仅记录表数、抽样状态和计数。Node 直接加载原生驱动执行查询，Python 负责准备测试样本和比对结果。

验证脚本放在本机 Git 忽略的 `debug/node-sqlcipher-probe/`。已安装依赖时，可从项目根目录执行以下命令。

```powershell
.\.venv\Scripts\python.exe debug/node-sqlcipher-probe/verify.py
.\.venv\Scripts\python.exe debug/node-sqlcipher-probe/verify.py --saved-account
```

当前已确认的初始化输入是已有逐库密钥清单。正式版可设计导入入口。后续优先在 Windows x64 安装产物上验证驱动加载和真实读库，再按现有查询、媒体与导出、后台任务和设备发送的顺序评估迁移。

## 加密数据库读取

当前读取器通过 `sqlcipher3` 只读打开数据库，使用 SQLCipher 4 兼容模式，能消费现有逐库密钥清单。候选驱动必须正确处理已有的原始二进制密钥语义，并保留只读与查询结果的行为。 [当前读取实现](../../server/sqlcipher_reader.py#L318) · [SQLCipher API](https://www.zetetic.net/sqlcipher/sqlcipher-api/)

| 方案 | 判断 |
| --- | --- |
| Node 内置 `node:sqlite` 或普通 `better-sqlite3` | 可处理普通 SQLite。SQLCipher 改动了 SQLite 内核，Node 的 `loadExtension()` 无法把它作为普通扩展装入。 [Node SQLite 文档](https://nodejs.org/api/sqlite.html#databaseloadextensionpath-entrypoint) · [SQLCipher 构建方式](https://www.zetetic.net/sqlcipher/design/#packaging) |
| `better-sqlite3-multiple-ciphers` | 首选验证对象。基于 SQLite3 Multiple Ciphers，支持显式选择 SQLCipher 4 兼容模式。v13.2.0 提供 Windows x64 和 ARM64 的 Node-API 预编译模块，声明支持 Node 22+、Electron 35+。仍需在最终安装产物中确认原生模块及所需文件能正常加载。 [兼容模式文档](https://utelle.github.io/SQLite3MultipleCiphers/docs/ciphers/cipher_sqlcipher/) · [发行说明](https://github.com/m4heshd/better-sqlite3-multiple-ciphers/releases/tag/v13.2.0) · [Electron 原生模块](https://www.electronjs.org/docs/latest/tutorial/using-native-node-modules) |
| 绑定原版 SQLCipher | 如果兼容驱动读出的结果与 Python 有差异，可以评估使用原版 SQLCipher 的 Node 原生绑定。需要自行承担 Windows 构建、依赖打包和升级测试。作为统一 TypeScript 的备选方案。 [SQLCipher 社区版源码](https://github.com/sqlcipher/sqlcipher) |

同类项目 WeFlow 已采用 Electron 加原生数据库组件，本地参考版本通过 Koffi 调用 WCDB DLL。它能说明桌面架构可行，本项目候选驱动的兼容性要用自己的测试样本验证。 [WeFlow 项目](https://github.com/hicccc77/WeFlow)

## 完整迁移的验证门槛

1. 先复用现有 Python 测试所用的合成加密库样例，再用有读取授权的本地数据库副本交叉验证联系人、会话、多个消息分片和朋友圈。把两端的关键字段、结果数量和分页顺序对齐，测试 64 位消息 ID 的精度。 [现有分片读取测试](../../tests/test_recent_reader.py#L18)
2. 加入带 WAL 日志的样例，确认已提交且尚未写回主数据库的消息也能查到。验证缺失或错误密钥能得到明确错误，读取过程保持源数据库只读。 [SQLite 只读 WAL 条件](https://www.sqlite.org/wal.html#read_only_databases)
3. 先以 Windows x64 为验收环境。最终安装包应在没有开发环境的 Windows 上启动，并通过同一组读库校验。对比现有 Python 的查询与大批导出耗时。使用同步驱动时，将较长的查询放进后台进程或工作线程，避免阻塞窗口。 [驱动的工作线程支持](https://github.com/m4heshd/better-sqlite3-multiple-ciphers/tree/v13.2.0)

## 两条交付路线

| 目标 | 路线 |
| --- | --- |
| 先分发可用的 Windows 桌面版 | Electron 加载现有 Vue 构建产物，管理仅监听本机的 Python 后端。后端可随包附带私有 CPython 环境，也可评估用 PyInstaller 打包。原生依赖、模板、样式和媒体资源随包交付。安装用的 `.exe` 可让用户在没有 Python、Node 或 uv 开发环境时启动工作台，并沿用现有 `/api` 契约。 [前端配置](../../web/vite.config.ts) · [PyInstaller 打包机制](https://pyinstaller.org/en/stable/operating-mode.html) · [Electron 安装包资源](https://www.electron.build/v26/docs/contents/) |
| 统一 TS/Node 后端 | 读库验证通过后，先迁只读查询，再迁导出与媒体、任务和日志、MCP/插件及设备发送。保留现有 API、配置库和用户数据的兼容性。现有 Python 后端还承担消息解码、朋友圈导出、任务恢复和 Android 设备交互，SQLCipher 通了只是第一道验收。 [服务入口](../../server/main.py#L69) · [导出任务实现](../../server/workspace_exports.py) · [后端依赖](../../pyproject.toml) |

桌面版要把安装资源与用户可写数据分开，并兼容已有配置、日志和导出目录。现有插件依赖可执行的 Python 或 Node 解释器。若首版包含用户插件，优先随包附带相应运行时并单独验收。 [现有配置路径](../../sender/config.py#L11) · [插件运行入口](../../server/workspace_plugins.py#L161)
