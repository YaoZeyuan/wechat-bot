<script setup lang="ts">
import { computed, ref } from 'vue'

// A two-message excerpt from tests/workspace_53_fixture.py.
const messages = [
  { id: 'message_0:6', member: 'one', text: '[语音消息:7.5秒]' },
  { id: 'message_0:7', member: 'two', text: '生成回执' },
]
const member = ref('')
const visible = computed(() => messages.filter(message => !member.value || message.member === member.value))
</script>

<template>
  <section class="member-example" aria-label="合成群聊的两条示例消息">
    <header>
      <strong>合成群聊</strong>
      <label>发言者 ID
        <select v-model="member">
          <option value="">全部成员</option>
          <option value="one">one</option>
          <option value="two">two</option>
        </select>
      </label>
    </header>
    <ul aria-live="polite" aria-relevant="additions removals">
      <li v-for="message in visible" :key="message.id">
        <code>{{ message.member }}</code>
        <span>{{ message.text }}</span>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.member-example {
  margin: 20px 0 28px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  overflow: hidden;
}
.member-example header, .member-example label, .member-example li {
  display: flex;
  align-items: center;
  gap: 12px;
}
.member-example header {
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 14px 20px;
  background: var(--vp-c-bg-soft);
}
.member-example label {
  font-size: 14px;
  color: var(--vp-c-text-2);
}
.member-example select {
  appearance: auto;
  padding: 4px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 4px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
}
.member-example select:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}
.member-example ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
.member-example li {
  margin: 0;
  padding: 12px 20px;
  border-top: 1px solid var(--vp-c-divider);
}
</style>
