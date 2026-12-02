# 前端交互回归

以下测试用于任务5.1的开发验证。生产页面仍调用实际后端；浏览器测试服务只供开发回归，不是产品演示模式。

## 构建和行为测试

从仓库根目录运行：

```powershell
Set-Location web
pnpm run build
node --test (Get-ChildItem -File tests/*.cjs).FullName
```

行为测试加载实际 Vue 组件，模拟 API、路由和必要的浏览器对象。账号、聊天、群监听及表情测试覆盖本地缓存、会话切换、监听状态和媒体降级。设置与发送测试覆盖模型密钥保留、插件草稿、发送记录深链接、设备状态恢复及取消配对后的迟到响应。

后端相关回归从仓库根目录运行：

```powershell
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_reader_monitoring.py
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_local_history_flow.py
```

这两组分别包含 8、24 项测试。本地流程组覆盖缓存跨重启复用、显式刷新、旧安装迁移、损坏恢复、失效账号不自动切换、刷新并发和共享图片密钥隔离。Windows 受限环境如果无法创建 asyncio 的本机 socketpair，应在正常终端运行；可将测试临时目录指定到忽略提交的 `debug/` 子目录。

系统通知、最近消息投影、图片优先级与表情读取另有五组回归，共 46 项测试：

```powershell
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_message_notices.py
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_recent_reader.py
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_history_images.py
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_history_emojis.py
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_reader_emojis.py
```

表情测试使用合成 GIF、临时数据库与模拟网络，覆盖压缩 XML、商店配文、本地密钥派生、原图校验、账号隔离、缓存复用及原始 HTTP/HTTPS 协议。图片测试覆盖资源索引里的原图不会被先找到的缩略图遮蔽。

## 隔离浏览器测试服务

运行日志有独立的验收入口。从仓库根目录构建工作台并启动服务：

```powershell
pnpm --dir web run build
.venv\Scripts\python.exe web/tests/runtime_log_preview.py --port 8146
```

浏览器打开 `http://127.0.0.1:8146/runtime-logs`，勾选「仅看异常」并筛选。列表包含两次相同的模型超时。选中时间较晚的一次，点击「复制给 Codex」，在新窗口打开提示词内的事件页和 JSON 地址。两处应指向同一事件，时间为 `2026-12-01T00:02:01Z`，关联的模型调用和发送任务均属于第二次。此服务使用生产日志查询接口，日志和任务索引均在临时目录生成。按 Ctrl+C 停止服务。

先完成构建，再从仓库根目录运行：

```powershell
.venv\Scripts\python.exe web/tests/preview_server.py --port 8135 --scenario ready --delay-ms 120
```

浏览器打开 `http://127.0.0.1:8135`，结束后在该终端按 Ctrl+C 停止。服务只监听本机，使用内存中的两个测试账号、会话、图片及群配置。它不导入生产服务，不访问 `local-data`、微信进程或手机，不代理请求，也不保存测试状态到磁盘。未覆盖的 API 写操作会被拒绝。

可选择的场景为 `ready`、`empty`、`partial`、`error`。运行期间可通过测试专用端点重置场景，例如：

```powershell
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8135/__test__/scenario' -ContentType 'application/json' -Body '{"scenario":"partial","delay_ms":600}'
```

重置后刷新浏览器页面。还可以设置 `selected_account`、`fail_paths`、`monitoring` 和 `device_connected`。通过 `GET /__test__/state` 可核对内存状态及请求顺序。

消息类型验收使用 `pnpm --dir web run build:message-gallery` 单独构建，再以 `--scenario message-gallery` 启动。打开 `/message-gallery`，可按类型及消息 ID 查看合成样例。[消息展示验收与类型对照](../../plan/任务列表/任务5-考虑迁移为spring-aI-alibaba/任务5-消息展示验收与类型对照.md)

发送设备默认离线。在“发送记录”中打开预置的审判记录，可检查执行步骤和 HTML 报告入口。在“设备连接”中生成测试配对图，模拟配对成功后，点击“前往发送调试”，选择“仅演练”并提交一条样例文本。通过“查看任务记录”可回到刚才的同一项任务。配置、配对和发送操作均只更新本次测试服务的内存。

建议浏览器检查：账号状态与失败恢复、会话筛选、图片晚加载、查看更早消息、群配置返回会话、插件未保存保护、新群默认暂停、间隔编辑保护，以及监听开启时切换账号的停止顺序。布局覆盖 1366 × 768、1920 × 1080 和窄窗口。

`ready` 场景的聊天与最近消息包含 `[自定义表情]`、`[摊手]` 和两帧合成 GIF；点击可打开原资源。`partial` 场景返回表情 404，保留配文与重试入口；将服务切回 `ready` 后，无需刷新页面即可点击“重试加载表情”验证恢复。

账号缓存回归还应核对请求记录：普通进入、刷新页面及页面往返只读取缓存列表和当前账号，不请求 `POST /api/reader/local-accounts/refresh`、`POST /api/reader/local-keys/refresh` 或 `GET /api/reader/recent`。前两类重操作及最近消息各有独立的用户触发入口；普通页面可以用轻量 GET 同步其他页面变更的当前选择。
