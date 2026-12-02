import { defineConfig } from 'vitepress'

const userPages = [
  { text: '从零打开第一段聊天', link: '/getting-started' },
  { text: '一条群消息怎样变成回复', link: '/message-flow' },
  { text: '消息与名单导出', link: '/workspace-exports' },
  { text: '架构与配置', link: '/configuration' },
]

const developmentPages = [
  { text: '基座关键链路', link: '/platform-flows' },
  { text: 'Agent 可调用的接口', link: '/agent-tools' },
  { text: 'MCP 查询群聊历史', link: '/history-mcp' },
  { text: '安装并调试用户插件', link: '/workspace-plugins' },
  { text: '运行日志与链路追踪', link: '/runtime-observability' },
  { text: '群里没有收到报告', link: '/troubleshooting' },
]

export default defineConfig({
  lang: 'zh-CN',
  title: '群聊机器人工作台',
  description: 'wechat-bot 的消息处理、配置、Agent 接入和运行日志手册。',
  srcDir: 'pages',
  themeConfig: {
    siteTitle: 'wechat-bot 文档',
    nav: [
      { text: '使用手册', link: '/getting-started' },
      { text: '开发文档', link: '/platform-flows' },
      { text: '排障', link: '/troubleshooting' },
    ],
    sidebar: [
      { text: '使用手册', items: userPages },
      { text: '开发与排障', items: developmentPages },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/YaoZeyuan/wechat-bot' }],
    outline: { label: '本页内容', level: [2, 3] },
    docFooter: { prev: '上一页', next: '下一页' },
    sidebarMenuLabel: '目录',
    returnToTopLabel: '回到顶部',
    darkModeSwitchLabel: '外观',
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
