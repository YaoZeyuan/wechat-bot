import { defineConfig } from 'vitepress'
import { mcpReference } from './mcp-reference.mts'

const origin = 'https://wechat-bot.yaozeyuan.online'
const logo = '/wechat-bot.svg'

export default defineConfig({
  lang: 'zh-CN',
  title: '微信工作台',
  description: '在 DSH 里查阅和导出本机微信聊天记录，为其他插件提供群聊历史 MCP 接口。',
  cleanUrls: true,
  sitemap: { hostname: origin },
  transformHead({ pageData }) {
    if (pageData.isNotFound) return []
    const path = pageData.relativePath.replace(/(?:index)?\.md$/, '')
    return [['link', { rel: 'canonical', href: origin + '/' + path }]]
  },
  srcDir: 'pages',
  markdown: {
    config(md) {
      md.core.ruler.before('normalize', 'mcp-reference', state => {
        state.src = state.src.replace(/<!-- mcp-reference: (\w+) -->/g, (_, name) => mcpReference(name))
      })
    },
  },
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: logo }]],
  themeConfig: {
    siteTitle: '微信工作台',
    logo: { src: logo, alt: '' },
    nav: [
      { text: '功能介绍', link: '/guide/getting-started', activeMatch: '^/guide/' },
      { text: '技术文档', link: '/tech/architecture', activeMatch: '^/tech/' },
    ],
    sidebar: [
      { text: '功能介绍', items: [
        { text: '在 DSH 中开始使用', link: '/guide/getting-started' },
        { text: '查看聊天记录', link: '/guide/history' },
        { text: '导出聊天与名单', link: '/guide/exports' },
        { text: '让其他插件查询群聊', link: '/guide/mcp' },
      ] },
      { text: '技术文档', items: [
        { text: '项目架构与流程图', link: '/tech/architecture' },
        { text: '读取和导出的实现', link: '/tech/implementation' },
        { text: 'MCP 接口与示例', link: '/tech/mcp' },
        { text: 'MCP 工具参考', link: '/tech/mcp-tools' },
        { text: '开发与发布', link: '/tech/development' },
      ] },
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
