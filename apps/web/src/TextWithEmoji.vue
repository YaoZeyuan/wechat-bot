<script lang="ts">
import { shallowRef } from 'vue'
import { readerImageUrl } from './api'

const labels = shallowRef<ReadonlySet<string>>(new Set())
let requested = false
async function loadLabels() {
  if (requested || typeof window === 'undefined') return
  requested = true
  try {
    const response = await fetch(readerImageUrl('/api/reader/text-emoji'))
    if (!response.ok) return
    const data = await response.json()
    if (Array.isArray(data.labels)) labels.value = new Set(data.labels.filter((item: unknown) => typeof item === 'string'))
  } catch { /* The text remains readable when the local catalog is unavailable. */ }
}
</script>

<script setup lang="ts">
import { computed, reactive, watch } from 'vue'

const props = defineProps<{ text: string }>()
const failed = reactive(new Set<string>())
const parts = computed(() => props.text.split(/(\[[^[\]\r\n]+\])/))
watch(parts, value => { if (value.length > 1) void loadLabels() }, { immediate: true })
</script>

<template>
  <template v-for="(part, index) in parts" :key="index">
    <img v-if="index % 2 && labels.has(part.slice(1, -1)) && !failed.has(part)" class="inline-emoji"
      :src="readerImageUrl('/api/reader/text-emoji/' + encodeURIComponent(part.slice(1, -1)) + '.png')"
      :alt="part" :title="part" loading="lazy" @error="failed.add(part)" />
    <template v-else>{{ part }}</template>
  </template>
</template>

<style scoped>
.inline-emoji { display: inline-block; width: 1.3em; height: 1.3em; object-fit: contain; vertical-align: -.23em; }
</style>
