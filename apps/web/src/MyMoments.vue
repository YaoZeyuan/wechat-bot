<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type Directive,
} from "vue";
import { Tooltip } from "@arco-design/web-vue";
import { api, ApiRequestError, requestIdOf, type MomentPost } from "./api";
import {
  localReaderAvatar,
  selectedReaderAccount,
  readerContextLoaded,
  readerContextError,
  refreshReaderContext,
} from "./readerContext";
import ConsoleIcon from "./ConsoleIcon.vue";
import MomentCard from "./MomentPost.vue";
import TroubleshootingLink from "./TroubleshootingLink.vue";
import WorkspaceExport from "./WorkspaceExport.vue";
import WorkspaceExportTasks from "./WorkspaceExportTasks.vue";

const momentsHelp = "展示已在客户端中能打开的朋友圈记录。若想全部浏览，可在本地微信打开自己朋友圈，不断向下翻页直到结束";
const account = selectedReaderAccount;
const reference = computed(() =>
  readerContextError.value ? "" : (account.value?.account_ref ?? ""),
);
const author = computed(
  () =>
    account.value?.nickname ||
    account.value?.wechat_id ||
    account.value?.account ||
    "我",
);
const avatar = computed(() => localReaderAvatar(account.value));
const exportDialog = ref<"submit" | "tasks">();
const selectedJob = ref<string>();
const moreMenu = ref<HTMLDetailsElement>();

function closeMoreMenu(restoreFocus = false) {
  const menu = moreMenu.value;
  if (!menu?.open) return;
  menu.open = false;
  if (restoreFocus) menu.querySelector("summary")?.focus();
}

function dismissOutside(target: EventTarget | null) {
  if (target instanceof Node && !moreMenu.value?.contains(target)) closeMoreMenu();
}

function onPagePointerDown(event: PointerEvent) {
  dismissOutside(event.target);
}

function jumpToDate(date: string) {
  closeMoreMenu(true);
  restart(date);
}

function showExportTasks(id?: string) {
  closeMoreMenu(true);
  selectedJob.value = id;
  exportDialog.value = "tasks";
}
const posts = shallowRef<MomentPost[]>([]);
const selectedDate = ref("");
const beijingDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
});
const firstDay = computed(() =>
  posts.value[0]?.created_at
    ? beijingDate.format(posts.value[0].created_at * 1000)
    : "",
);
const cursor = ref<string | null>(null);
const warnings = ref<string[]>([]);
const phase = ref<"idle" | "refresh" | "older">("idle");
const error = ref("");
const retryOlder = ref(false);
const requestId = ref<string>();
const viewer = ref<HTMLDialogElement>();
const previewSource = ref("");
let previewFallback = "";
let activeRequest: AbortController | undefined;
const viewport = ref<HTMLElement>();
const viewportHeight = ref(0);
const scrollTop = ref(0);
const measurementVersion = ref(0);
const rowHeights = new Map<number, number>();
const offsets = [0];
const overscan = 4;
const remainingBeforeLoad = 50;
let viewportWidth = 0;
let prefetchFrame = 0;
let pinnedToEnd = false;

// Offsets are stable until a row changes height. Appending a page only extends the index.
function rowTop(index: number) {
  while (offsets.length <= index) {
    const i = offsets.length - 1;
    offsets.push(offsets[i]! + (rowHeights.get(i) ?? 180));
  }
  return offsets[index]!;
}
function rowAt(pixel: number) {
  let low = 0;
  let high = posts.value.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (rowTop(middle + 1) <= pixel) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, Math.max(0, posts.value.length - 1));
}
const windowRows = computed(() => {
  measurementVersion.value;
  const start = Math.max(0, rowAt(scrollTop.value) - overscan);
  const end = Math.min(
    posts.value.length,
    rowAt(scrollTop.value + viewportHeight.value) + 1 + overscan,
  );
  return {
    start,
    before: rowTop(start),
    height: rowTop(posts.value.length),
    items: posts.value.slice(start, end),
  };
});
const sizeObserver = new ResizeObserver((entries) => {
  const element = viewport.value;
  if (!element) return;
  const top = element.scrollTop;
  const anchor = rowAt(top);
  const oldOffset = rowTop(anchor);
  let affected = posts.value.length;
  function measure(row: HTMLElement, height: number) {
    const index = Number(row.dataset.postIndex);
    if (
      !height ||
      !Number.isInteger(index) ||
      posts.value[index]?.id !== row.dataset.postId ||
      !row.isConnected
    )
      return;
    if (Math.abs(height - (rowHeights.get(index) ?? 180)) < 0.25) return;
    rowHeights.set(index, height);
    affected = Math.min(affected, index);
  }
  if (viewportWidth !== element.clientWidth) {
    viewportWidth = element.clientWidth;
    rowHeights.clear();
    affected = 0;
    for (const row of element.querySelectorAll<HTMLElement>(
      "[data-post-index]",
    ))
      measure(row, row.getBoundingClientRect().height);
  } else {
    for (const entry of entries) {
      if (entry.target !== element)
        measure(
          entry.target as HTMLElement,
          entry.borderBoxSize[0]?.blockSize ??
            entry.target.getBoundingClientRect().height,
        );
    }
  }
  viewportHeight.value = element.clientHeight;
  if (affected >= posts.value.length) return;
  offsets.length = Math.min(offsets.length, affected + 1);
  measurementVersion.value++;
  // Keep the same post at the same screen position when media above it finishes loading.
  const correction = rowTop(anchor) - oldOffset;
  if (correction || pinnedToEnd)
    void nextTick(() => {
      if (
        element === viewport.value &&
        Math.abs(element.scrollTop - top) <= 1
      ) {
        element.scrollTop = pinnedToEnd
          ? element.scrollHeight
          : top + correction;
        scrollTop.value = element.scrollTop;
        if (pinnedToEnd) queuePrefetch();
      }
    });
});
const vMeasure: Directive<HTMLElement> = {
  mounted: (el) => sizeObserver.observe(el, { box: "border-box" }),
  unmounted: (el) => sizeObserver.unobserve(el),
};
watch(
  viewport,
  (element, previous) => {
    if (previous) sizeObserver.unobserve(previous);
    if (element) {
      sizeObserver.observe(element);
      viewportHeight.value = element.clientHeight;
    }
  },
  { flush: "post" },
);
function onScroll() {
  const element = viewport.value;
  if (!element) return;
  const down = element.scrollTop > scrollTop.value;
  if (element.scrollTop !== scrollTop.value) {
    pinnedToEnd =
      element.scrollTop > 0 &&
      element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
  }
  scrollTop.value = element.scrollTop;
  if (down) queuePrefetch();
}
function queuePrefetch() {
  const element = viewport.value;
  if (
    !element ||
    prefetchFrame ||
    !cursor.value ||
    error.value ||
    phase.value !== "idle"
  )
    return;
  prefetchFrame = requestAnimationFrame(() => {
    prefetchFrame = 0;
    if (
      element !== viewport.value ||
      !cursor.value ||
      error.value ||
      phase.value !== "idle"
    )
      return;
    if (
      posts.value.length <= remainingBeforeLoad &&
      element.scrollTop + element.clientHeight < element.scrollHeight - 1
    )
      return;
    const top = element.getBoundingClientRect().top + element.clientTop;
    const bottom = top + element.clientHeight;
    // Overscan rows are mounted too. Only a row actually touching the viewport counts.
    for (const row of element.querySelectorAll<HTMLElement>(
      "[data-post-index]",
    )) {
      const index = Number(row.dataset.postIndex);
      if (posts.value.length - index - 1 > remainingBeforeLoad) continue;
      const bounds = row.getBoundingClientRect();
      if (bounds.top < bottom && bounds.bottom > top) {
        void load(true);
        return;
      }
    }
  });
}

async function load(older = false) {
  const refAtStart = reference.value;
  if (!refAtStart || phase.value !== "idle" || (older && !cursor.value)) return;
  const request = new AbortController();
  activeRequest = request;
  phase.value = older ? "older" : "refresh";
  error.value = "";
  try {
    const page = await api.ownMoments(
      refAtStart,
      older ? cursor.value : null,
      request.signal,
      selectedDate.value,
    );
    if (request !== activeRequest || reference.value !== refAtStart) return;
    pinnedToEnd = false;
    posts.value = older ? [...posts.value, ...page.items] : page.items;
    cursor.value = page.next_cursor;
    warnings.value = [
      ...new Set([...(older ? warnings.value : []), ...(page.warnings ?? [])]),
    ];
  } catch (cause) {
    if (request !== activeRequest || request.signal.aborted) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
    requestId.value = requestIdOf(cause);
    retryOlder.value = older;
    if (cause instanceof ApiRequestError && cause.status === 409) {
      posts.value = [];
      cursor.value = null;
      retryOlder.value = false;
      viewer.value?.close();
      await refreshReaderContext(true).catch(() => undefined);
    }
  } finally {
    if (request === activeRequest) {
      activeRequest = undefined;
      phase.value = "idle";
    }
  }
}
function restart(date = selectedDate.value) {
  activeRequest?.abort();
  activeRequest = undefined;
  if (prefetchFrame) cancelAnimationFrame(prefetchFrame);
  prefetchFrame = 0;
  pinnedToEnd = false;
  if (viewport.value) viewport.value.scrollTop = 0;
  scrollTop.value = 0;
  rowHeights.clear();
  offsets.length = 1;
  selectedDate.value = date;
  phase.value = "idle";
  posts.value = [];
  cursor.value = null;
  error.value = "";
  warnings.value = [];
  viewer.value?.close();
  void load();
}
watch(reference, () => {
  closeMoreMenu();
  exportDialog.value = undefined;
  selectedJob.value = undefined;
  restart("");
}, { immediate: true, flush: "sync" });
onMounted(() => document.addEventListener("pointerdown", onPagePointerDown));
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onPagePointerDown);
  activeRequest?.abort();
  activeRequest = undefined;
  sizeObserver.disconnect();
  cancelAnimationFrame(prefetchFrame);
});
async function openImage(source: string, fallback?: string) {
  previewSource.value = source;
  previewFallback = fallback && fallback !== source ? fallback : "";
  await nextTick();
  if (!viewer.value?.open) viewer.value?.showModal();
}
function previewFailed() {
  previewSource.value = previewFallback;
  previewFallback = "";
}
async function retryContext() {
  await refreshReaderContext(true).catch(() => undefined);
}
</script>

<template>
  <main class="console-page moments-page">
    <header class="console-page-heading">
      <div class="moments-title">
        <h1>我的朋友圈</h1>
        <Tooltip :content="momentsHelp" :trigger="['hover', 'focus']" position="bottom"
          :content-style="{ maxWidth: 'min(320px, calc(100vw - 32px))' }">
          <button type="button" class="workspace-help-trigger" aria-label="朋友圈记录说明" :aria-description="momentsHelp">
            <ConsoleIcon name="help" />
          </button>
        </Tooltip>
      </div>
      <div v-if="reference" class="moment-actions">
        <button
          type="button"
          class="ghost refresh"
          :disabled="phase === 'refresh'"
          :aria-label="phase === 'refresh' ? '正在读取' : '刷新动态'"
          title="刷新动态"
          @click="restart()"
        >
          <ConsoleIcon name="refresh" /><span>{{ phase === "refresh" ? "正在读取" : "刷新动态" }}</span>
        </button>
        <button type="button" class="primary export-moments" @click="exportDialog = 'submit'">导出朋友圈</button>
        <details ref="moreMenu" class="more-actions"
          @focusout="dismissOutside($event.relatedTarget)" @keydown.esc.stop.prevent="closeMoreMenu(true)"
        >
          <summary class="more-trigger" aria-label="更多朋友圈操作" title="更多朋友圈操作"><ConsoleIcon name="more" /></summary>
          <div class="date-tools">
            <label for="moments-date">跳转日期</label>
            <input id="moments-date" type="date" :value="selectedDate"
              @change="jumpToDate(($event.target as HTMLInputElement).value)" />
            <button v-if="selectedDate" type="button" @click="jumpToDate('')">返回最新</button>
            <button type="button" class="tasks" @click="showExportTasks()">导出任务</button>
          </div>
        </details>
      </div>
    </header>
    <div class="stream">
      <div v-if="readerContextError" class="notice" role="alert">
        <h2>无法确认当前账号</h2>
        <p>{{ readerContextError }}</p>
        <button type="button" class="ghost" @click="retryContext">重试</button>
        <TroubleshootingLink area="reader-check" :detail="readerContextError" />
      </div>
      <div v-else-if="!readerContextLoaded" class="notice" role="status">
        正在确认读取账号…
      </div>
      <div v-else-if="!reference" class="notice">
        <ConsoleIcon name="account" />
        <h2>选择读取账号</h2>
        <p>选择账号后，即可查看本机保存的本人动态。</p>
        <RouterLink to="/setup">前往账号与读取 →</RouterLink>
      </div>
      <template v-else>
        <ul v-if="warnings.length" class="warnings" aria-label="本地记录提示">
          <li v-for="warning in warnings" :key="warning">{{ warning }}</li>
        </ul>
        <p
          v-if="selectedDate && firstDay"
          class="date-result"
          role="status"
        >
          {{ firstDay === selectedDate ? "已定位到" : "该日没有动态，已跳至" }} {{ firstDay }}。
        </p>
        <div v-if="error && !retryOlder" class="notice" role="alert">
          <h2>读取朋友圈失败</h2>
          <p>{{ error }}</p>
          <button type="button" class="ghost" @click="restart()">
            重新读取
          </button>
          <TroubleshootingLink
            area="moments"
            :detail="error"
            :request-id="requestId"
          />
        </div>
        <div v-if="error && retryOlder" class="notice older-error" role="alert">
          <div>
            <h2>更早的动态读取失败</h2>
            <p>{{ error }}</p>
          </div>
          <button type="button" class="ghost" @click="load(true)">重试</button>
          <TroubleshootingLink
            area="moments"
            :detail="error"
            :request-id="requestId"
          />
        </div>
        <div
          v-if="!posts.length && phase === 'refresh'"
          class="notice"
          role="status"
        >
          正在读取本地动态…
        </div>
        <div v-else-if="!posts.length && !error" class="notice">
          <ConsoleIcon name="moments" />
          <h2>
            {{
              cursor || warnings.length
                ? "暂未读到可展示的动态"
                : selectedDate
                  ? "本机暂无可按日期定位的动态"
                  : "本机暂无本人发布的动态"
            }}
          </h2>
          <p v-if="cursor">可继续查看更早的记录。</p>
          <p v-else-if="!selectedDate">
            当前账号的本地记录里还没有可展示的朋友圈。
          </p>
        </div>
        <section
          v-if="posts.length || cursor"
          ref="viewport"
          class="moments-viewport"
          aria-label="朋友圈动态"
          tabindex="0"
          @scroll.passive="onScroll"
        >
          <div
            class="moment-track"
            :style="{ height: windowRows.height + 'px' }"
          >
            <div
              class="moment-window"
              :style="{ top: windowRows.before + 'px' }"
            >
              <MomentCard
                v-for="(post, offset) in windowRows.items"
                :key="reference + '/' + post.id"
                v-measure
                :data-post-index="windowRows.start + offset"
                :data-post-id="post.id"
                :post="post"
                :author="post.author_display || author"
                :avatar="avatar"
                @preview="openImage"
              />
            </div>
          </div>
          <footer v-if="!(error && retryOlder)" class="stream-footer">
            <button
              v-if="cursor"
              type="button"
              class="ghost"
              :disabled="phase !== 'idle'"
              @click="load(true)"
            >
              {{ phase === "older" ? "正在读取…" : "加载更早的动态" }}
            </button>
            <span v-else>已到本地记录末尾</span>
          </footer>
        </section>
      </template>
    </div>
    <WorkspaceExport v-if="reference && exportDialog === 'submit'" kind="moments" :account-ref="reference"
      :session-name="author" @close="exportDialog = undefined" @tasks="showExportTasks" />
    <WorkspaceExportTasks v-if="reference && exportDialog === 'tasks'" :key="reference" :account-ref="reference"
      :job-id="selectedJob" area="moments-export" @close="exportDialog = undefined" />
    <dialog
      ref="viewer"
      aria-label="朋友圈图片预览"
      @close="previewSource = ''"
      @click.self="viewer?.close()"
    >
      <button
        type="button"
        class="close-preview"
        aria-label="关闭图片预览"
        autofocus
        @click="viewer?.close()"
      >
        <ConsoleIcon name="close" />
      </button>
      <img
        v-if="previewSource"
        :src="previewSource"
        alt="朋友圈大图"
        @error="previewFailed"
      />
      <p v-else class="preview-error">这张图片暂时无法打开</p>
    </dialog>
  </main>
</template>

<style scoped>
.moments-page {
  display: flex;
  flex-direction: column;
  max-width: none;
  height: calc(100dvh - var(--workspace-header-height, 0px));
  padding: 26px 22px 0;
  background: #fafafa;
}
.console-page-heading,
.stream > :not(.moments-viewport),
.moment-window,
.stream-footer {
  width: min(100%, 512px);
  margin-inline: auto;
}
.stream {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.moments-viewport {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.moments-viewport:focus-visible {
  outline-offset: -2px;
}
.moment-track {
  position: relative;
  overflow: clip;
}
.moment-window {
  position: absolute;
  inset-inline: 0;
}
.console-page-heading {
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 0;
  padding-bottom: 14px;
  border-bottom-color: #e6e6e6;
}
.console-page-heading h1 {
  margin: 0;
  white-space: nowrap;
  font-size: 21px;
  font-weight: 600;
  color: #242426;
}
.moments-title { display: flex; align-items: center; gap: 6px; }
.refresh {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
}
.refresh svg {
  width: 15px;
  height: 15px;
}
.moment-actions { display: flex; align-items: center; gap: 6px; }
.export-moments { font-size: 13px; }
.more-actions { position: relative; flex: none; }
.more-trigger {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 6px;
  color: var(--console-muted);
  list-style: none;
  cursor: pointer;
}
.more-trigger::-webkit-details-marker { display: none; }
.more-trigger:hover, .more-actions[open] .more-trigger { background: #e9f1ed; color: var(--console-accent); }
.more-trigger:focus-visible { outline: 2px solid var(--console-accent); }
.date-tools {
  position: absolute;
  inset: calc(100% + 6px) 0 auto auto;
  z-index: 3;
  display: grid;
  gap: 6px;
  width: min(204px, calc(100vw - 28px));
  padding: 12px;
  border: 1px solid var(--console-border);
  border-radius: 8px;
  background: white;
  box-shadow: 0 6px 22px #17332d1c;
  font-size: 13px;
  color: var(--console-muted);
}
.date-tools input[type="date"] {
  width: 100%;
  min-width: 0;
  margin: 0;
  padding: 4px 7px;
}
.date-tools button {
  border: 0;
  background: transparent;
  color: var(--console-ink);
  padding: 7px 6px;
  font-size: inherit;
  text-align: left;
}
.date-tools button:hover, .date-tools button:focus-visible { background: #edf3ef; }
.date-tools .tasks { border-top: 1px solid var(--console-border); border-radius: 0; }
.date-result {
  margin-block: 7px 0;
  color: var(--console-muted);
  font-size: 13px;
}
.notice {
  min-width: 0;
  margin-top: 16px;
  padding: 32px 16px;
  border-radius: 6px;
  text-align: center;
  color: var(--console-muted);
  overflow-wrap: anywhere;
}
.notice > svg {
  width: 34px;
  height: 34px;
  margin-bottom: 10px;
  color: #749285;
}
.notice h2 {
  margin: 0;
  color: var(--console-ink);
}
.notice p {
  margin: 6px 0 14px;
}
.notice[role="alert"],
.warnings {
  border: 1px solid #e0c6a1;
  color: #795323;
  background: #fffbf2;
}
.older-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  margin-block: 6px;
  padding: 8px 12px;
  text-align: left;
}
.older-error div {
  flex: 1 1 auto;
}
.older-error h2 {
  font-size: 14px;
}
.older-error p {
  margin: 0;
  font-size: 12px;
}
.warnings {
  max-height: 23vh;
  overflow: auto;
  margin: 12px 0 0;
  padding: 10px 16px;
  border-radius: 6px;
  list-style: none;
  overflow-wrap: anywhere;
}
.stream-footer {
  border-top: 1px solid #e6e6e6;
  padding: 18px 0;
  color: var(--console-muted);
  font-size: 12px;
  text-align: center;
}
.stream-footer button {
  font-size: 13px;
}
dialog {
  width: fit-content;
  max-width: 94vw;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
}
dialog::backdrop {
  background: #0d1916d9;
}
dialog img {
  display: block;
  max-width: 92vw;
  max-height: 87dvh;
  object-fit: contain;
}
.preview-error {
  margin: 0;
  padding: 52px 30px 28px;
  border-radius: 8px;
  background: white;
}
.close-preview {
  position: absolute;
  top: 6px;
  right: 6px;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border-radius: 50%;
  background: #17332de8;
  color: white;
}
@media (max-width: 450px) {
  .moments-page {
    padding: 16px 12px 0;
  }
  .refresh {
    width: 34px;
    height: 34px;
    justify-content: center;
    padding: 0;
  }
  .refresh span { display: none; }
}
</style>
