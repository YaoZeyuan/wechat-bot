<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ greeting: string; outgoing?: boolean }>()
const title = computed(() => props.greeting.trim() || '微信红包')
</script>

<template>
  <div class="red-packet" :class="{ 'red-packet-out': outgoing }">
    <div class="packet-body">
      <span class="packet-envelope" aria-hidden="true"><span class="packet-coin">¥</span></span>
      <span class="packet-greeting">{{ title }}</span>
    </div>
    <span v-if="title !== '微信红包'" class="packet-label">微信红包</span>
  </div>
</template>

<style scoped>
.red-packet {
  box-sizing: border-box;
  position: relative;
  width: min(296px, calc(100% - 6px));
  margin-inline-start: 6px;
  padding: 12px 16px 10px;
  border-radius: 7px;
  background: #fa9d3b;
  color: white;
}
.red-packet::before {
  content: '';
  position: absolute;
  top: 18px;
  inset-inline-start: -6px;
  border-block: 6px solid transparent;
  border-inline-end: 6px solid #fa9d3b;
}
.red-packet-out { margin-inline: 0 6px; }
.red-packet-out::before {
  inset-inline: auto -6px;
  border-inline-end: 0;
  border-inline-start: 6px solid #fa9d3b;
}
.packet-body { display: flex; align-items: center; gap: 14px; }
.packet-envelope {
  position: relative;
  display: grid;
  place-items: center;
  flex: 0 0 42px;
  height: 53px;
  overflow: hidden;
  border-radius: 3px;
  background: #e04b48;
}
.packet-envelope::before {
  content: '';
  position: absolute;
  inset: 0 -3px 52%;
  border-radius: 0 0 50% 50%;
  background: #fa5955;
}
.packet-coin {
  position: relative;
  display: grid;
  place-items: center;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #ffd363;
  color: #c77625;
  font: 700 11px/1 sans-serif;
}
.packet-greeting { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; font-size: 16px; line-height: 1.4; }
.packet-label { display: block; margin-top: 9px; font-size: 13px; line-height: 1.4; }
</style>
