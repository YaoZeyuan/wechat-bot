# 前端交互回归

以下测试用于任务5.1的开发验证。生产页面仍调用实际后端；浏览器测试服务只供开发回归，不是产品演示模式。

## 构建和行为测试

从仓库根目录运行：

```powershell
Set-Location web
pnpm run build
node tests/history-workspace.cjs
node tests/reader-setup.cjs
node tests/group-monitoring.cjs
node tests/message-emoji.cjs
```

行为测试直接加载实际 Vue SFC 脚本及 Vue 响应式状态，模拟 API、路由和必要的浏览器对象，不需要新增测试依赖。四组分别包含 14、21、6、3 项测试，共 44 项；不读取真实账号或操作微信。账号组覆盖本地缓存、主动刷新、轻量校验、最近消息按需读取及跨页面选择同步；聊天和账号组同时覆盖“拍一拍”系统通知标题。表情组挂载实际组件模板，覆盖配文与动图资源、失败重试、空资源地址；表情配文不会被误当作系统通知。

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

先完成构建，再从仓库根目录运行：

```powershell
.venv\Scripts\python.exe web/tests/preview_server.py --port 8135 --scenario ready --delay-ms 120
```

浏览器打开 `http://127.0.0.1:8135`，结束后在该终端按 Ctrl+C 停止。服务只监听本机，使用内存中的两个测试账号、会话、图片及群配置。它不导入生产服务，不访问 `local-data`、微信进程或手机，不代理请求，也不保存测试状态到磁盘。未覆盖的 API 写操作会被拒绝。

可选择的场景为 `ready`、`empty`、`partial`、`error`。运行期间可通过测试专用端点重置场景，例如：

```powershell
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8135/__test__/scenario' -ContentType 'application/json' -Body '{"scenario":"partial","delay_ms":600}'
```

重置后刷新浏览器页面。此接口还支持 `selected_account`、`fail_paths` 和 `monitoring` 覆盖值；`GET /__test__/state` 可核对内存状态及请求顺序。它们只存在于本测试服务。

建议浏览器检查：账号状态与失败恢复、会话筛选、图片晚加载、查看更早消息、群配置返回会话、插件未保存保护、新群默认暂停、间隔编辑保护，以及监听开启时切换账号的停止顺序。布局覆盖 1366 × 768、1920 × 1080 和窄窗口。

`ready` 场景的聊天与最近消息包含 `[自定义表情]`、`[摊手]` 和两帧合成 GIF；点击可打开原资源。`partial` 场景返回表情 404，保留配文与重试入口；将服务切回 `ready` 后，无需刷新页面即可点击“重试加载表情”验证恢复。

账号缓存回归还应核对请求记录：普通进入、刷新页面及页面往返只读取缓存列表和当前账号，不请求 `POST /api/reader/local-accounts/refresh`、`POST /api/reader/local-keys/refresh` 或 `GET /api/reader/recent`。前两类重操作及最近消息各有独立的用户触发入口；普通页面可以用轻量 GET 同步其他页面变更的当前选择。
