<script setup lang="ts">
import { withBase } from 'vitepress'
import HomeWorkspacePreview from './HomeWorkspacePreview.vue'

const guides = [
  { kind: 'trace', title: '查看聊天记录', description: '按日期查找单聊和群聊，选择群成员，查看这个人在群里的发言。', page: '/guide/history' },
  { kind: 'archive', title: '导出聊天与名单', description: '用 TXT 保存文字，用离线网页保留图文，或把联系人和群成员导出为 CSV。', page: '/guide/exports' },
  { kind: 'moments', title: '我的朋友圈', description: '按日期回看自己发布的动态，保存 Markdown 文本或带图片的离线网页。', page: '/guide/moments' },
  { kind: 'group', title: '配置群机器人', description: '指定机器人账号，按群启用自由对话，调整读取间隔，排查 @ 后没有回复的原因。', page: '/guide/group-bot' },
  { kind: 'agent', title: '调试 Agent 与 Skill', description: '模拟一次群友提问，对照模型输入与查询原文，导出本轮 JSONL 日志。', page: '/guide/agent' },
  { kind: 'sender', title: '手机发送与演练', description: '连接 Android 手机，检查 TalkBack，先做演练，再核对实际发送结果。', page: '/guide/sender' },
]
</script>

<template>
  <main class="handbook">
    <section class="cover" aria-labelledby="handbook-title">
      <div class="cover-copy">
        <p class="edition"><span class="book-spine" aria-hidden="true"></span>DeepSeek Harness 插件</p>
        <h1 id="handbook-title">微信<span>工作台</span></h1>
        <p class="cover-summary">在 DSH 中查阅聊天和朋友圈，保存离线副本，<br class="wide-break">让群机器人根据聊天记录回答问题。</p>
        <div class="cover-actions">
          <a class="primary" :href="withBase('/guide/getting-started')">开始使用 <span aria-hidden="true">→</span></a>
          <a class="secondary" :href="withBase('/guide/features')">功能索引 <span aria-hidden="true">›</span></a>
        </div>
      </div>
      <div class="cover-visual">
        <HomeWorkspacePreview />
      </div>
    </section>

    <section class="guide-section" aria-labelledby="guides-title">
      <div class="guide-heading">
        <h2 id="guides-title">操作指南</h2>
        <a :href="withBase('/guide/mcp')">通过 MCP 查询群聊 <span aria-hidden="true">→</span></a>
      </div>
      <div class="guide-grid">
        <a v-for="guide in guides" :key="guide.kind" :class="['guide', guide.kind]" :href="withBase(guide.page)">
          <div class="guide-top" aria-hidden="true">
            <span class="guide-icon">
              <i v-if="guide.kind === 'archive'" class="folder"></i>
              <i v-else-if="guide.kind === 'agent'" class="terminal">›_</i>
              <i v-else-if="guide.kind === 'trace'" class="trace-line"><b></b><b></b><b></b></i>
              <svg v-else width="34" height="34" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round">
                <g v-if="guide.kind === 'moments'">
                  <rect x="3" y="4" width="26" height="24" rx="4" />
                  <circle cx="11" cy="12" r="3" />
                  <path d="m4 23 6-5 5 4 7-9 7 8" />
                </g>
                <g v-else-if="guide.kind === 'group'">
                  <path d="M7 5h18a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H14l-7 5v-5a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4Z" />
                  <path d="M10 13v3m6-3v3m6-3v3" />
                </g>
                <g v-else>
                  <rect x="7" y="2" width="18" height="28" rx="4" />
                  <path d="m12 15 3 3 5-6m-6 13h4" />
                </g>
              </svg>
            </span>
            <span class="guide-arrow">↗</span>
          </div>
          <h3>{{ guide.title }}</h3>
          <p>{{ guide.description }}</p>
        </a>
      </div>
    </section>

  </main>
</template>

<style scoped>
.handbook {
  --page-ink: #182c29;
  --page-muted: #455b53;
  width: min(calc(100% - 64px), 1240px);
  margin: 32px auto 84px;
  color: var(--page-ink);
}
.cover {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template-columns: minmax(0, .96fr) minmax(0, 1fr);
  align-items: center;
  gap: clamp(36px, 5vw, 90px);
  overflow: hidden;
  padding: clamp(42px, 4.5vw, 72px);
  border: 1px solid #234d43;
  border-radius: 24px;
  background:
    radial-gradient(ellipse at 91% 12%, #457d61 0%, transparent 49%),
    linear-gradient(115deg, #102d2a 16%, #174139 64%, #204e42);
  color: #f7f9f2;
}
.cover::before, .cover::after { content: ''; position: absolute; inset: 0; z-index: -1; pointer-events: none; }
.cover::before {
  background-image: radial-gradient(#caefd04d .85px, transparent 1.15px);
  background-size: 16px 16px;
  mask-image: linear-gradient(105deg, transparent 22%, #000 86%);
}
.cover::after {
  background: repeating-radial-gradient(ellipse at 100% 125%, transparent 0 43px, #bcf5bd19 44px, transparent 46px 68px);
  mask-image: linear-gradient(140deg, transparent 38%, #000 85%);
}
.edition { display: flex; align-items: center; gap: 9px; color: #c2e5d2; font-size: 14px; font-weight: 600; }
.book-spine { position: relative; width: 17px; height: 19px; border: 1.5px solid currentColor; border-radius: 3px; }
.book-spine::before { content: ''; position: absolute; top: 0; bottom: 0; left: 3px; border-left: 1px solid currentColor; }
.book-spine::after { content: ''; position: absolute; top: 4px; left: 6px; right: 3px; height: 2px; background: currentColor; }
.cover h1 {
  margin: 18px 0 16px;
  font-size: clamp(58px, 5.6vw, 87px);
  font-weight: 780;
  line-height: 1.04;
  letter-spacing: -.055em;
}
.cover h1 span { display: block; color: #a3e7bd; }
.cover-summary { color: #d7e7de; font-size: clamp(16px, 1.3vw, 19px); line-height: 1.75; }
.cover-actions { display: flex; align-items: center; gap: 19px; flex-wrap: wrap; margin-top: 25px; }
.cover-actions a { display: inline-flex; align-items: center; gap: 12px; font-size: 14px; font-weight: 650; }
.primary { padding: 11px 17px; border-radius: 8px; color: #102c23; background: #b9f2ca; box-shadow: 0 2px 0 #0002; }
.primary:hover { background: #d3ffdf; }
.secondary { color: #ecf9ef; padding: 9px 0; }
.secondary:hover { text-decoration: underline; text-underline-offset: 4px; }
.cover-visual { position: relative; isolation: isolate; width: min(100%, 510px); justify-self: end; }
.cover-visual::before {
  content: ''; position: absolute; inset: -4px 6px 5px -5px; z-index: -1;
  border: 1px solid #b8e2c46e; background: #79a98e55; border-radius: 16px;
  transform: rotate(-3.25deg);
}
.guide-section { margin-top: clamp(40px, 4.7vw, 68px); }
.guide-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.guide-heading a { font-size: 14px; color: var(--vp-c-brand-1); font-weight: 600; }
.guide-heading a:hover { text-decoration: underline; text-underline-offset: 4px; }
.handbook h2 { font-size: clamp(24px, 2.1vw, 34px); font-weight: 730; line-height: 1.32; letter-spacing: -.04em; }
.guide-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin-top: 20px; }
.guide {
  --accent: #23614a; --tint: #e8f2e8; --edge: #c9dbcd;
  display: block; border: 1px solid var(--edge); border-radius: 14px;
  padding: 20px 23px 23px; background: var(--tint); color: var(--page-ink);
  transition: transform .18s ease, box-shadow .18s ease;
}
.agent, .moments { --accent: #554d91; --tint: #efedf8; --edge: #dbd7eb; }
.trace, .sender { --accent: #88582c; --tint: #f8efe2; --edge: #e9dac5; }
.guide-top { display: flex; align-items: flex-start; justify-content: space-between; color: var(--accent); }
.guide-icon { display: grid; place-items: center; width: 39px; height: 36px; }
.guide-arrow { font-size: 23px; line-height: 1.25; }
.folder { width: 31px; height: 21px; margin-top: 5px; border: 2px solid; border-radius: 3px; position: relative; transform: rotate(-6deg); }
.folder::before { content: ''; position: absolute; top: -6px; left: -2px; width: 14px; height: 5px; border: 2px solid; border-bottom: 0; border-radius: 3px 3px 0 0; }
.folder::after { content: ''; position: absolute; right: 4px; bottom: 5px; width: 10px; height: 2px; background: currentColor; }
.terminal { display: grid; align-items: center; width: 33px; height: 25px; padding-left: 4px; border: 2px solid; border-radius: 4px; font: 650 18px/1 var(--vp-font-family-mono); }
.trace-line { position: relative; display: flex; flex-direction: column; justify-content: space-between; width: 26px; height: 27px; border-left: 2px solid; }
.trace-line b { margin-left: -4px; position: relative; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.trace-line b::after { content: ''; position: absolute; left: 11px; top: 2px; width: 17px; height: 2px; background: currentColor; }
.trace-line b:nth-child(2)::after { width: 10px; }
.guide h3 { font-size: 20px; font-weight: 700; line-height: 1.4; }
.guide h3 { margin: 16px 0 5px; }
.guide p { color: var(--page-muted); font-size: 15px; line-height: 1.75; }
.handbook a:focus-visible { outline: 3px solid var(--vp-c-brand-1); outline-offset: 4px; }
.cover a:focus-visible { outline-color: #ecffdc; }
.dark .handbook { --page-ink: #e6eee7; --page-muted: #bdcdc3; }
.dark .guide { --accent: #9dd6b6; --tint: #20342d; --edge: #344d42; }
.dark .agent, .dark .moments { --accent: #c5b8ee; --tint: #302d40; --edge: #484156; }
.dark .trace, .dark .sender { --accent: #e9bd8f; --tint: #392f27; --edge: #534437; }
@media (hover: hover) {
  .guide:hover { transform: translateY(-3px); box-shadow: 0 6px 16px #182e250d; }
}
@media (prefers-reduced-motion: reduce) {
  .guide { transition: none; }
  .guide:hover { transform: none; }
}
@media (max-width: 890px) {
  .handbook { width: calc(100% - 40px); margin-top: 20px; }
  .cover { padding: 34px 26px; gap: 28px; grid-template-columns: minmax(0,.82fr) minmax(0,1fr); }
  .cover h1 { font-size: 56px; }
  .wide-break { display: none; }
  .guide { padding: 17px; }
}
@media (max-width: 700px) {
  .handbook { width: calc(100% - 32px); margin: 14px auto 48px; }
  .cover { grid-template-columns: 1fr; padding: 27px 21px 24px; gap: 28px; border-radius: 18px; }
  .cover h1 { font-size: clamp(38px, 9.8vw, 55px); line-height: 1.12; margin: 13px 0; }
  .cover h1 span { display: inline; }
  .edition { font-size: 12px; }
  .cover-actions { margin-top: 18px; gap: 14px; }
  .cover-visual { justify-self: center; }
  .guide-grid { grid-template-columns: 1fr; gap: 12px; }
  .guide { display: grid; grid-template-columns: 38px minmax(0,1fr) 16px; gap: 4px 14px; padding: 17px; }
  .guide-top { display: contents; }
  .guide-icon { grid-column: 1; grid-row: 1 / 3; }
  .guide-arrow { grid-column: 3; grid-row: 1; font-size: 18px; }
  .guide h3, .guide p { grid-column: 2; }
  .guide h3 { grid-row: 1; margin: 0; font-size: 18px; }
  .guide p { grid-column-end: 4; font-size: 14px; }
}
@media (max-width: 370px) {
  .handbook { width: calc(100% - 24px); }
  .cover { padding: 23px 15px; }
  .cover-actions a { gap: 5px; font-size: 13px; }
}
</style>
