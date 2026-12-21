interface WechatGroupChatFooterProps {
  wide: boolean
}

interface WechatGroupChatSlots {
  inject(name: 'sidebar.footer.action', register: () => () => void): void
  register(
    options: { name: 'sidebar.footer.action'; id: string },
    component: (props: WechatGroupChatFooterProps) => unknown,
  ): () => void
}

interface WechatGroupChatWorkspace {
  openSession(sessionId: string): void
}

interface WechatGroupChatSessions {
  list: {
    getSnapshot(): { phase: string; byId: Record<string, unknown> }
    subscribe(listener: () => void): () => void
  }
}

interface WechatGroupChatClientContext {
  slots: WechatGroupChatSlots
  uiWorkspace: WechatGroupChatWorkspace
  sessions: WechatGroupChatSessions
  effect(setup: () => () => void): void
}

interface WechatGroupChatLoader {
  load(entry: {
    id: string
    factory(require: (id: 'react') => unknown): {
      inject: string[]
      apply(context: WechatGroupChatClientContext): void
    }
  }): void
}

interface WechatGroupChatReact {
  createElement(
    type: 'a',
    props: { href: string; title: string; 'aria-label': string },
    text: string,
  ): unknown
}

function openWechatGroupChatSession(context: WechatGroupChatClientContext) {
  const { uiWorkspace, sessions } = context
  const url = new URL(window.location.href)
  if (url.pathname !== '/') return
  const sessionId = url.searchParams.get('groupChatSession')
  if (!sessionId || !/^group-chat-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sessionId)) return

  context.effect(() => {
    const select = () => {
      const snapshot = sessions.list.getSnapshot()
      if (snapshot.phase !== 'ready') return
      stop()
      if (Object.hasOwn(snapshot.byId, sessionId)) uiWorkspace.openSession(sessionId)

      url.searchParams.delete('groupChatSession')
      window.history.replaceState(window.history.state, '', url)
    }

    const stop = sessions.list.subscribe(select)
    select()
    return stop
  })
}

// DSH loads the browser entry as a script and resolves React from the client runtime.
;(() => {
  const wechatGroupChatLoader = (window as Window & { __ModuleLoader__?: WechatGroupChatLoader }).__ModuleLoader__
  if (!wechatGroupChatLoader) throw new Error('群聊入口需要在 DSH 客户端内加载。')

  wechatGroupChatLoader.load({
    id: 'dsh-wechat-group-chat-desktop',
    factory(require) {
      const { createElement } = require('react') as WechatGroupChatReact
      const label = '群聊 Agent 验证'

      function GroupChatLink({ wide }: WechatGroupChatFooterProps) {
        // Same-window navigation lets DSH Desktop authenticate the existing plugin route.
        return createElement('a', {
          href: '/group-chat/dialogue',
          title: label,
          'aria-label': label,
        }, wide ? label : '群聊')
      }

      return {
        inject: ['slots', 'uiWorkspace', 'sessions'],
        apply(context) {
          const { slots } = context
          slots.inject('sidebar.footer.action', () => slots.register({
            name: 'sidebar.footer.action',
            id: 'wechat-group-chat',
          }, GroupChatLink))
          openWechatGroupChatSession(context)
        },
      }
    },
  })
})()
