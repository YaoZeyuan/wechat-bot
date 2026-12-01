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
```

行为测试直接加载实际 Vue SFC 脚本及 Vue 响应式状态，模拟 API、路由和必要的浏览器对象，不需要新增测试依赖。三组分别包含 10、9、6 项测试；不读取真实账号或操作微信。

后端相关回归从仓库根目录运行：

```powershell
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_reader_monitoring.py
.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_local_history_flow.py
```

这两组分别包含 8、14 项测试。Windows 受限环境如果无法创建 asyncio 的本机 socketpair，应在正常终端运行；本次实际验证还将测试临时目录指定到忽略提交的 `debug/reader-state-tests`。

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
