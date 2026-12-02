<script setup lang="ts">
import { ref } from 'vue'
import zhangAvatar from './avatars/zhang-san.webp'
import liAvatar from './avatars/li-si.webp'
import wangAvatar from './avatars/wang-wu.webp'

const tabs = [
  { id: 'chat', label: '聊天' },
  { id: 'export', label: '导出' },
  { id: 'mcp', label: 'MCP' },
] as const
const active = ref<(typeof tabs)[number]['id']>('chat')
const group = '周末骑行搭子'
const date = '2026-11-27'
const self = '王五'
const avatars = { 张三: zhangAvatar, 李四: liAvatar, 王五: wangAvatar }
const messages = [
  { id: 'message_0:21', time: '20:16:08', name: '张三', text: '明早几点走？我多定个闹钟😂' },
  { id: 'message_0:22', time: '20:16:41', name: '李四', text: '九点吧，东门那棵银杏树下见。' },
  { id: 'message_0:23', time: '20:17:03', name: '王五', text: '行，我带打气筒。东门见！' },
] as const
const latest = messages[messages.length - 1]
const transcript = messages.map(message =>
  `### ${message.name} · ${date} ${message.time}\n\n${message.text}`
).join('\n\n')

function focusTab(index: number) {
  const tab = tabs[(index + tabs.length) % tabs.length]
  active.value = tab.id
  document.getElementById(`preview-tab-${tab.id}`)?.focus()
}
</script>

<template>
  <section class="work-preview" aria-label="示例工作区">
    <header class="preview-toolbar">
      <strong><span class="workspace-mark" aria-hidden="true"></span>示例工作区</strong>
      <div class="preview-tabs" role="tablist" aria-label="切换预览内容">
        <button
          v-for="(tab, index) in tabs" :id="`preview-tab-${tab.id}`" :key="tab.id"
          type="button" role="tab" :aria-selected="active === tab.id"
          :aria-controls="`preview-panel-${tab.id}`" :tabindex="active === tab.id ? 0 : -1"
          @click="active = tab.id"
          @keydown.left.prevent="focusTab(index - 1)" @keydown.right.prevent="focusTab(index + 1)"
          @keydown.home.prevent="focusTab(0)" @keydown.end.prevent="focusTab(tabs.length - 1)"
        >{{ tab.label }}</button>
      </div>
    </header>

    <div class="panels">
      <section id="preview-panel-chat" class="panel chat-panel" role="tabpanel"
        :inert="active !== 'chat'" aria-labelledby="preview-tab-chat" tabindex="0">
        <h3 class="group-heading">{{ group }}<span>（{{ Object.keys(avatars).length }}）</span></h3>
        <time class="chat-time" :datetime="`${date}T${messages[0].time}+08:00`">
          周五 {{ messages[0].time.slice(0, 5) }}
        </time>
        <ul class="messages">
          <li v-for="message in messages" :key="message.id" :class="{ outgoing: message.name === self }">
            <img class="avatar" :src="avatars[message.name]" width="38" height="38" alt="">
            <div class="speech">
              <span class="speaker">{{ message.name }}</span>
              <p class="bubble">{{ message.text }}</p>
            </div>
          </li>
        </ul>
      </section>

      <section id="preview-panel-export" class="panel detail-panel" role="tabpanel"
        :inert="active !== 'export'" aria-labelledby="preview-tab-export" tabindex="0">
        <h3>{{ group }}</h3>
        <p class="description">TXT 导出节选</p>
        <pre class="transcript">{{ transcript }}</pre>
      </section>

      <section id="preview-panel-mcp" class="panel detail-panel" role="tabpanel"
        :inert="active !== 'mcp'" aria-labelledby="preview-tab-mcp" tabindex="0">
        <h3>{{ group }}</h3>
        <p class="description">查询最近一条发言 · 返回字段节选</p>
        <div class="tool-result">
          <code class="tool-name">query_group_history</code>
          <dl>
            <dt>messageId</dt><dd>{{ latest.id }}</dd>
            <dt>sender.display_name</dt><dd>{{ latest.name }}</dd>
            <dt>text</dt><dd>{{ latest.text }}</dd>
          </dl>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
.work-preview {
  --ink: #20332b;
  --muted: #5b6c63;
  --line: #d8dfd9;
  --chat-bg: #f0f1ed;
  --paper: #fff;
  --outgoing: #a7e77e;
  container-type: inline-size;
  width: 100%;
  min-width: 0;
  overflow: hidden;
  border: 1px solid #cbdad0;
  border-radius: 16px;
  background: var(--paper);
  box-shadow: 0 18px 38px -16px #092d27a8;
  color: var(--ink);
  text-align: left;
  font-family: var(--vp-font-family-base);
}
.preview-toolbar, .preview-toolbar strong, .preview-tabs { display: flex; align-items: center; }
.preview-toolbar {
  justify-content: space-between;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--line);
}
.preview-toolbar strong { gap: 8px; font-size: 14px; font-weight: 680; white-space: nowrap; }
.workspace-mark {
  width: 17px;
  height: 15px;
  border: 1.6px solid currentColor;
  border-radius: 4px;
  background: linear-gradient(90deg, #c9e7d9 33%, currentColor 34% 40%, transparent 41%);
}
.preview-tabs { padding: 3px; border-radius: 8px; background: var(--chat-bg); }
.preview-tabs button {
  padding: 3px 10px;
  border-radius: 5px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 21px;
}
.preview-tabs button:hover { color: var(--ink); }
.preview-tabs button[aria-selected="true"] {
  background: var(--paper);
  color: var(--ink);
  box-shadow: 0 1px 4px #173a2927;
}
.work-preview :focus-visible { outline: 2px solid #248063; outline-offset: -2px; }
/* Overlap the views so switching tabs preserves the height of the longest one. */
.panels { display: grid; }
.panel { grid-area: 1 / 1; min-width: 0; }
.panel[inert] { visibility: hidden; }
.panel h3 { margin: 0; font-size: 16px; line-height: 1.4; font-weight: 670; }
.chat-panel { background: var(--chat-bg); }
.group-heading { padding: 11px 14px; border-bottom: 1px solid var(--line); text-align: center; }
.group-heading span { font-weight: 450; color: var(--muted); }
.chat-time { display: block; margin-top: 11px; text-align: center; color: var(--muted); font-size: 11px; }
.messages { display: grid; gap: 12px; margin: 9px 0 0; padding: 0 16px 18px; list-style: none; }
.messages li { display: flex; align-items: flex-start; gap: 9px; }
.avatar { flex: none; width: 38px; height: 38px; border-radius: 6px; object-fit: cover; }
.speech { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; max-width: 79%; }
.speaker { margin-bottom: 2px; color: var(--muted); font-size: 11px; line-height: 1.35; }
.bubble {
  position: relative;
  margin: 0;
  padding: 7px 11px;
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-size: 14px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.bubble::before {
  content: '';
  position: absolute;
  width: 7px;
  height: 7px;
  top: 12px;
  left: -3px;
  background: inherit;
  transform: rotate(45deg);
}
.messages .outgoing { flex-direction: row-reverse; }
.outgoing .speech { align-items: flex-end; }
.outgoing .bubble { background: var(--outgoing); color: #173020; }
.outgoing .bubble::before { right: -3px; left: auto; }
.detail-panel { padding: 17px 20px; }
.description { margin: 4px 0 12px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.transcript, .tool-result {
  margin: 0;
  padding: 13px 14px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--chat-bg);
  font: 12px/1.45 var(--vp-font-family-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.tool-name { color: var(--ink); font-size: 13px; font-weight: 650; }
.tool-result dl { display: grid; gap: 8px 12px; grid-template-columns: max-content 1fr; margin: 12px 0 0; white-space: normal; }
.tool-result dt { color: var(--muted); }
.tool-result dd { min-width: 0; margin: 0; }
.dark .work-preview {
  --ink: #e4efe6;
  --muted: #b5c6b9;
  --line: #35463c;
  --chat-bg: #202923;
  --paper: #304036;
  --outgoing: #85bb72;
  border-color: #577364;
}
.dark .work-preview :focus-visible { outline-color: #a4dfb6; }
@container (max-width: 330px) {
  .preview-toolbar { gap: 6px; padding: 9px; }
  .preview-toolbar strong { gap: 5px; font-size: 12px; }
  .preview-tabs button { padding-inline: 6px; }
  .messages { padding-inline: 10px; }
  .avatar { width: 34px; height: 34px; }
  .detail-panel { padding: 14px 12px; }
  .tool-result dl { grid-template-columns: 1fr; gap: 2px; }
  .tool-result dd + dt { margin-top: 6px; }
}
</style>
