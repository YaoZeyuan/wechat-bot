<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Select as ASelect } from '@arco-design/web-vue'
import { api, type GroupPlugin } from './api'

const props = defineProps<{ groupId: string; plugin: GroupPlugin }>()
const emit = defineEmits<{ saved: [GroupPlugin]; dirty: [boolean]; busy: [boolean] }>()
const admins = ref([...(props.plugin.admin_ids ?? [])])
const savedAdmins = ref([...(props.plugin.admin_ids ?? [])])
const members = ref<{ id: string; name: string }[]>([])
const busy = ref(false)
const loaded = ref(false)
const error = ref('')
const saved = ref(false)
const dirty = computed(() => loaded.value && JSON.stringify([...admins.value].sort()) !== JSON.stringify([...savedAdmins.value].sort()))
let disposed = false
watch(dirty, value => emit('dirty', value), { immediate: true })
watch(busy, value => emit('busy', value), { immediate: true })
onUnmounted(() => { disposed = true; emit('dirty', false); emit('busy', false) })

onMounted(async () => {
  busy.value = true
  try {
    const result = await api.groupMembers(props.groupId)
    if (disposed) return
    members.value = result
    const current = new Set(members.value.map(member => member.id))
    admins.value = admins.value.filter(id => current.has(id))
    loaded.value = true
  } catch (cause) {
    error.value = (cause as Error).message
  } finally {
    busy.value = false
  }
})

async function save() {
  if (busy.value || !dirty.value) return
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    const result = await api.saveGroupPlugin(props.groupId, props.plugin.id, props.plugin.enabled,
      undefined, undefined, undefined, undefined, admins.value)
    if (disposed) return
    savedAdmins.value = [...(result.admin_ids ?? [])]
    admins.value = [...savedAdmins.value]
    emit('saved', result)
    saved.value = true
  } catch (cause) {
    error.value = (cause as Error).message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="admins" @submit.prevent="save">
    <label for="order-admins">本群管理员</label>
    <a-select id="order-admins" v-model="admins" multiple allow-search :loading="busy" :disabled="busy || !loaded"
      placeholder="从当前群成员中选择"
      :options="members.map(member => ({ label: member.name + ' · ' + member.id, value: member.id }))" />
    <a-alert v-if="error" type="error">{{ error }}</a-alert>
    <span role="status">{{ dirty ? '管理员选择尚未保存' : saved ? '管理员已保存' : '' }}</span>
    <a-button type="primary" html-type="submit" :disabled="!loaded || !dirty" :loading="busy">保存管理员</a-button>
  </form>
</template>

<style scoped>
.admins { display: grid; gap: 10px; }
.admins button { justify-self: end; }
</style>
