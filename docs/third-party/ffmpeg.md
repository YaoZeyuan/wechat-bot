# Windows 发行中的 FFmpeg

微信工作台把 FFmpeg 作为独立的本机工具运行，用于将 WXGF 单帧图片转换成 JPEG。Windows x64 安装包与 DSH 插件从锁定的 npm 包 @seankit/ffmpeg-win32-x64 9.0.1 提取 FFmpeg 9.0.2。该工具使用 GPL-3.0-or-later。

- 发行件中的二进制、许可证正文和原始编译配置都在 node_modules/@seankit/ffmpeg-win32-x64 目录。
- 二进制 SHA-256 为 3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec。打包时会校验所有文件位于发行目录内，并验证二进制摘要。
- npm 包中的程序与 Gyan 发布的 9.0.2 Essentials 构建逐字节一致。FFmpeg 源码和该构建依赖的库及编译选项见发行方提供的信息。向他人发布二进制时，应保留许可证和编译配置，并按其许可证提供对应源码。 [上游构建](https://www.gyan.dev/ffmpeg/builds/) · [FFmpeg 9.0.2 源码](https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz) · [FFmpeg 许可说明](https://ffmpeg.org/legal.html)
