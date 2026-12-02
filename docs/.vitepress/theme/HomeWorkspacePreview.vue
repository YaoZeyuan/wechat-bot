<script setup lang="ts">
import { ref } from 'vue'

const tabs = [
  { id: 'chat', label: '聊天' },
  { id: 'export', label: '导出' },
  { id: 'mcp', label: 'MCP' },
] as const
const active = ref<(typeof tabs)[number]['id']>('chat')
const waveform = [5, 9, 16, 10, 20, 13, 7, 17, 11, 6, 15, 22, 13, 8, 17, 11, 5]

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

    <section v-show="active === 'chat'" id="preview-panel-chat" class="preview-panel"
      role="tabpanel" aria-labelledby="preview-tab-chat" tabindex="0">
      <div class="panel-heading">
        <span class="group-symbol" aria-hidden="true"><i></i><i></i></span>
        <div><strong>合成群聊</strong><small>2 位成员</small></div>
      </div>
      <div class="chat-lines">
        <div class="message-row">
          <span class="avatar avatar-one" aria-hidden="true">O</span>
          <div class="speaker"><small>one</small>
            <div class="bubble voice"><span class="wave" aria-hidden="true">
              <i v-for="(height, index) in waveform" :key="index" :style="{ height: height + 'px' }"></i>
            </span><span>7.5 秒<span class="sr-only">语音</span></span></div>
          </div>
        </div>
        <div class="message-row reply">
          <span class="avatar avatar-two" aria-hidden="true">T</span>
          <div class="speaker"><small>two</small><div class="bubble">生成回执</div></div>
        </div>
      </div>
      <div class="panel-footer"><span>最新消息 ID</span><code>message_0:7</code></div>
    </section>

    <section v-show="active === 'export'" id="preview-panel-export" class="preview-panel"
      role="tabpanel" aria-labelledby="preview-tab-export" tabindex="0">
      <div class="panel-heading"><span class="file-symbol" aria-hidden="true">↧</span>
        <div><strong>合成群聊</strong><small>离线 HTML 导出目录</small></div>
      </div>
      <div class="file-tree" aria-label="导出目录内容">
        <div><code>index.html</code><span>聊天记录</span></div>
        <div><code>resource/</code><span>随附资源</span></div>
        <div class="branch"><code>img/</code><span>图片</span></div>
        <div class="branch"><code>file/</code><span>附件</span></div>
      </div>
      <div class="panel-footer"><span>本机打开</span><code>index.html</code></div>
    </section>

    <section v-show="active === 'mcp'" id="preview-panel-mcp" class="preview-panel"
      role="tabpanel" aria-labelledby="preview-tab-mcp" tabindex="0">
      <div class="panel-heading"><span class="tool-symbol" aria-hidden="true">{ }</span>
        <div><strong>查询群聊工具</strong><small>读取最近 1 条发言</small></div>
      </div>
      <div class="tool-result">
        <code class="tool-name">query_group_history</code>
        <dl><dt>messageId</dt><dd>message_0:7</dd><dt>text</dt><dd>生成回执</dd></dl>
      </div>
      <div class="panel-footer"><span>查询的群</span><code>fixture@chatroom</code></div>
    </section>
  </section>
</template>

<style scoped>
.work-preview {
  --ink: #1e3934;
  --muted: #536b60;
  --line: #d7e1d8;
  container-type: inline-size;
  min-width: 0;
  width: 100%;
  color-scheme: light;
  color: var(--ink);
  background: #fafbf6;
  border: 1px solid #cbdad0;
  border-radius: 16px;
  box-shadow: 0 18px 38px -16px #092d27a8;
  overflow: hidden;
  text-align: left;
  font-family: var(--vp-font-family-base);
}
.preview-toolbar, .preview-toolbar strong, .preview-tabs, .panel-heading, .message-row,
.bubble, .wave, .panel-footer, .file-tree > div { display: flex; align-items: center; }
.preview-toolbar {
  padding: 12px 17px;
  gap: 12px;
  justify-content: space-between;
  background: #fffefa;
  border-bottom: 1px solid var(--line);
}
.preview-toolbar strong { gap: 9px; font-size: 14px; font-weight: 680; white-space: nowrap; }
.workspace-mark {
  width: 17px;
  height: 15px;
  border: 1.6px solid currentColor;
  border-radius: 4px;
  background: linear-gradient(90deg, #c9e7d9 33%, currentColor 34% 40%, transparent 41%);
}
.preview-tabs { padding: 3px; background: #edf1e9; border-radius: 8px; }
.preview-tabs button {
  color: var(--muted);
  border-radius: 5px;
  padding: 3px 10px;
  font-size: 12px;
  font-weight: 600;
  line-height: 21px;
}
.preview-tabs button:hover { color: var(--ink); }
.preview-tabs button[aria-selected="true"] {
  background: white;
  color: #14664d;
  box-shadow: 0 1px 4px #173a2927;
}
.work-preview :focus-visible { outline: 2px solid #207759; outline-offset: -2px; }
.preview-panel { display: flex; flex-direction: column; min-height: 258px; }
.panel-heading { gap: 11px; padding: 17px 21px 0; }
.panel-heading strong { display: block; font-size: 16px; line-height: 1.45; }
.panel-heading small, .speaker small {
  display: block;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
}
.group-symbol, .file-symbol, .tool-symbol {
  position: relative;
  display: grid;
  place-items: center;
  width: 35px;
  height: 35px;
  flex-shrink: 0;
  border-radius: 10px;
  color: #17634e;
  background: #daebe1;
  font: 700 18px/1 var(--vp-font-family-mono);
}
.group-symbol i { position: absolute; width: 14px; height: 11px; border: 1.5px solid; border-radius: 4px 4px 4px 1px; }
.group-symbol i:first-child { top: 8px; left: 6px; }
.group-symbol i:last-child { top: 15px; left: 15px; background: #daebe1; }
.file-symbol { background: #f8e3c5; color: #89551e; }
.tool-symbol { background: #dfebf8; color: #375773; }
.chat-lines, .file-tree, .tool-result { flex: 1; margin: 13px 21px 16px; }
.chat-lines { display: flex; flex-direction: column; justify-content: center; gap: 9px; }
.message-row { align-items: flex-start; gap: 8px; }
.avatar {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 9px;
  font: 650 13px/1 var(--vp-font-family-mono);
}
.avatar-one { color: #78452e; background: #efd6be; }
.avatar-two { color: #215b4b; background: #c3decb; }
.speaker small { margin-bottom: 3px; font-family: var(--vp-font-family-mono); }
.bubble { width: fit-content; gap: 14px; padding: 6px 12px; border-radius: 2px 11px 11px; background: #eaf0e7; font-size: 14px; line-height: 22px; }
.voice { border: 1px solid #dce5d9; color: #3b6551; font-size: 12px; }
.wave { height: 22px; gap: 2px; }
.wave i { width: 2px; background: currentColor; border-radius: 1px; }
.reply { flex-direction: row-reverse; }
.reply small { text-align: right; }
.reply .bubble { background: #cdebd7; border-radius: 11px 2px 11px 11px; }
.panel-footer { justify-content: space-between; gap: 7px; background: #f0f4ec; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; line-height: 18px; padding: 6px 17px; }
.work-preview code { color: inherit; font-family: var(--vp-font-family-mono); font-size: inherit; background: transparent; padding: 0; }
.file-tree, .tool-result { align-self: stretch; align-content: center; }
.file-tree > div { gap: 12px; line-height: 25px; }
.file-tree code { font-size: 13px; min-width: 80px; color: #654a29; }
.file-tree span { font-size: 12px; color: var(--muted); }
.file-tree .branch { position: relative; padding-left: 20px; }
.branch::before { content: ''; position: absolute; left: 4px; top: 0; height: 13px; width: 8px; border-left: 1px solid var(--line); border-bottom: 1px solid var(--line); }
.tool-result { background: #eef3ee; border-radius: 9px; padding: 10px 14px; }
.work-preview .tool-name { font-size: 13px; color: #215e4a; font-weight: 650; }
.tool-result dl { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin: 6px 0 0; font: 12px/1.6 var(--vp-font-family-mono); }
.tool-result dt { color: var(--muted); }
.tool-result dd { margin: 0; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.dark .work-preview {
  --ink: #e3f2e7;
  --muted: #adc2b7;
  --line: #3a5146;
  color-scheme: dark;
  background: #1d3029;
  border-color: #577364;
}
.dark .preview-toolbar { background: #25382f; }
.dark .preview-tabs, .dark .panel-footer, .dark .tool-result { background: #17271f; }
.dark .preview-tabs button[aria-selected="true"] { background: #365342; color: #c7f4d3; }
.dark .bubble { background: #30463a; color: #d6eddd; border-color: var(--line); }
.dark .reply .bubble { background: #365e46; }
.dark .file-tree code { color: #eac49b; }
.dark .work-preview .tool-name { color: #a9d9bb; }
.dark .work-preview :focus-visible { outline-color: #a4dfb6; }
@container (max-width: 330px) {
  .preview-toolbar { padding: 10px; gap: 6px; }
  .preview-toolbar strong { gap: 5px; font-size: 12px; }
  .preview-tabs button { padding-inline: 6px; }
  .panel-heading { padding: 14px 14px 0; }
  .chat-lines, .file-tree, .tool-result { margin-inline: 14px; }
  .panel-footer { padding-inline: 12px; }
}
</style>
