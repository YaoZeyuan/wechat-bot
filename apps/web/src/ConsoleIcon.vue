<script setup lang="ts">
defineProps<{ name: string }>()
const paths: Record<string, string> = {
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'm6 6 12 12M6 18 18 6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  refresh: 'M20 10a8 8 0 0 0-14-4L3 9m0-6v6h6m-5 5a8 8 0 0 0 14 4l3-3m0 6v-6h-6',
  more: 'M4 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0Zm7 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0Zm7 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z',
  filter: 'M3 5h18l-7 8v5l-4 2v-7L3 5Z',
  robot: 'M12 3v3M5 8h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Zm3 5h1m6 0h1M2 12v3m20-3v3m-12 1h4',
  back: 'm14 5-7 7 7 7',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 5 2c-1 1-2 1.5-2 3m0 3h.01',
  external: 'M9 6H5v14h14v-4M13 4h7v7m0-7-9 9',
  chat: 'M4 4h16v12H9l-5 4V4Zm4 5h8M8 12h5',
  letter: 'M3 5h18v14H3zM3 6l9 7 9-7M3 18l6-7m12 7-6-7',
  moments: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM14.4 2.3l4.9 8.5m2.3 4.1H12m3.2 6.6-4.8-8.3m-1.7 8.2-4.9-8.5m-1.4-4H12m-3.2-6.6 4.8 8.3',
  photo: 'M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M16 8h.01',
  heart: 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z',
  pin: 'M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Zm-4.5 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  groups: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  account: 'M20 21v-2a6 6 0 0 0-6-6h-4a6 6 0 0 0-6 6v2M16 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  settings: 'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6',
  plugins: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  send: 'm22 2-7 20-4-9L2 9 22 2Zm0 0L11 13',
  logs: 'M5 3h14v18H5zM8 7h8M8 11h8M8 15h5',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  book: 'M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 3-2 7-2 10-1V4c-3-1-7-1-10 1Zm0 0v15',
  device: 'M7 2h10v20H7zM11 18h2',
  arrow: 'm9 5 7 7-7 7',
}
</script>
<template><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="paths[name] || paths.chat" /></svg></template>
