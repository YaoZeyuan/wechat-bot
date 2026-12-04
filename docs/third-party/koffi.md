# Koffi Windows API 适配

桌面版服务使用 `koffi` 3.4.0 调用 Windows 官方 API。依赖由根 pnpm 锁文件管理，Windows x64 发布包包含对应的 `@koromix/koffi-win32-x64` 原生模块，模块位于 Electron ASAR 外的服务资源目录。

Koffi 使用 MIT 许可。发布的生产依赖保留该包的许可文件。源码与说明见 [Koffi 仓库](https://github.com/Koromix/koffi)和 [API 文档](https://koffi.dev/)。

Windows 打包完成前，脚本会用待发布的 Electron 运行时加载 Koffi，调用 `GetCurrentProcessId`，核对结果与当前测试进程一致。该检查同时验证依赖位于发布目录内部，可捕捉原生模块缺失和误用开发机依赖的问题。
