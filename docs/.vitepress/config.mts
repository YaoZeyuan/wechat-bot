import { defineConfig } from 'vitepress'

const logo = '/wechat-bot.svg'

export default defineConfig({
  lang: 'zh-CN',
  title: '群聊机器人工作台',
  description: '在自己的 Windows 电脑上查看微信聊天、导出记录与名单，了解如何接入 Agent 和排查回复失败。',
  srcDir: 'pages',
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: logo }]],
  themeConfig: {
    siteTitle: 'wechat-bot 文档',
    logo: { src: logo, alt: '' },
    nav: [
      { text: '指南', link: '/getting-started', activeMatch: '^/(first-chat|getting-started|moments|workspace-exports|message-flow|configuration)' },
      { text: '开发', link: '/agent-tools', activeMatch: '^/(agent-tools|workspace-plugins|platform-flows|workbench-delivery)' },
      { text: '参考', link: '/history-mcp', activeMatch: '^/(history-mcp|runtime-observability)' },
      { text: '排障', link: '/troubleshooting' },
    ],
    sidebar: [
      { text: '开始使用', items: [
        { text: '连接本机微信', link: '/getting-started' },
      ] },
      { text: '使用工作台', items: [
        { text: '查看自己的朋友圈', link: '/moments' },
        { text: '导出聊天记录与名单', link: '/workspace-exports' },
        { text: '让测试群回复一次审判', link: '/message-flow' },
        { text: '配置与作用范围', link: '/configuration' },
        { text: '体验示例群聊', link: '/first-chat' },
      ] },
      { text: '开发指南', items: [
        { text: '第一次调用群聊工具', link: '/agent-tools' },
        { text: '编写和预览用户插件', link: '/workspace-plugins' },
        { text: '工作台怎样处理消息', link: '/platform-flows' },
        { text: '一次工作台改版的交付记录', link: '/workbench-delivery' },
      ] },
      { text: '参考', items: [
        { text: '群聊历史 MCP', link: '/history-mcp' },
        { text: '运行日志与编号', link: '/runtime-observability' },
      ] },
      { text: '排障', items: [{ text: '按现象查找原因', link: '/troubleshooting' }] },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/YaoZeyuan/wechat-bot' }],
    outline: { label: '本页内容', level: [2, 3] },
    docFooter: { prev: '上一页', next: '下一页' },
    sidebarMenuLabel: '目录',
    returnToTopLabel: '回到顶部',
    darkModeSwitchLabel: '外观',
    lightModeSwitchTitle: '切换到浅色模式',
    darkModeSwitchTitle: '切换到深色模式',
    skipToContentLabel: '跳到正文',
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          options: {
            tokenize: (text: string) => Array.from(new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(text))
              .filter(word => word.isWordLike)
              .map(word => word.segment),
          },
        },
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            noResultsText: '没有匹配的文档',
            resetButtonTitle: '清空搜索',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
          },
        },
      },
    },
  },
})
