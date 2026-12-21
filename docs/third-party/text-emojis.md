# 本机文字表情素材

`apps/server/src/messages/text-emojis.ts` 按本机 PNG 文件名，将 `[捂脸]`、`[破涕为笑]` 等文字标签显示为行内图片。未知标签仍显示原文字。这里处理的是消息正文中的文字表情，与独立的动态贴纸消息分开。

本机素材来自用户指定的 `D:/win_www/weflow_微信数据导出/public/assets`。只复制 `face`、`gesture`、`animal`、`blessing`、`other` 五个表情目录的 PNG；同名时优先 `face`。本次共 109 张图片，保留中文或原始文字文件名，图片内容未经修改。

运行时读取 `%LOCALAPPDATA%\wechat-bot\dsh-workbench\text-emojis/<标签>.png`。素材留在本机，不随插件分发。本项目不依赖 WeFlow 的安装路径或其运行进程；复制完成后直接读取本地素材。分享代码后的使用者需要自行提供有权使用的 PNG；没有素材时保留 `[标签]` 原文。没有远程下载或远程默认图片。

## 来源与用途声明

本机原始资源与 WeFlow 安装的 `wechat-emojis` 1.0.2 包一致。该包作者为 `xxk8`，项目地址为 <https://github.com/xxk8/wechat-emojis>。其 `package.json` 标注 MIT，但 `README.md` 的图片版权声明另有如下内容：

> 本项目为非官方项目，与腾讯公司及微信团队无关。表情图片版权归腾讯公司所有。本项目仅供个人学习和非商业用途使用。任何商业用途请事先获得腾讯公司的授权。

因此，这些本机图片不按本仓库的 MIT 许可重新授权，也不作为公开仓库内置素材。当前模块独立实现名称解析及图片复制，没有复制 WeFlow 或 CipherTalk 的页面代码。

离线 HTML 导出会将当前可用图片复制至 `resource/text-emoji/`，以标签 UTF-8 的 SHA-256 作为文件名，避免中文文件名编码和路径歧义；每个表情复制一次，保留原图字节，并附 `README.txt` 来源和用途说明。导出包包含本机图片时，图片仍适用上述来源声明。
