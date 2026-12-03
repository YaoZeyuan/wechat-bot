"""Virtualized message timeline for standalone HTML exports."""


OFFLINE_VIRTUAL_STYLES = """
#chat-virtual { overflow-anchor: none; }
.virtual-message { display: flow-root; }
.virtual-spacer { pointer-events: none; }
"""


OFFLINE_VIRTUAL_SCRIPT = r"""
(() => {
  const main = document.getElementById('chat-virtual');
  const data = document.getElementById('chat-page-data');
  if (!main || !data) return;
  const {rows, days} = JSON.parse(data.textContent);
  if (!rows.length) return;

  let limit = 500;
  try {
    const config = JSON.parse(document.getElementById('chat-export-config')?.textContent || '{}');
    if (Number.isSafeInteger(config?.visibleMessages) && config.visibleMessages > 0) limit = config.visibleMessages;
  } catch {}
  const estimatedHeight = 80;
  const overscan = Math.min(12, Math.floor((limit - 1) / 4));
  const heights = new Float64Array(rows.length);
  // A Fenwick tree stores measured differences from the estimate. Both offsets
  // and row lookup stay logarithmic when a picture or wrapped message resizes.
  const differences = new Float64Array(rows.length + 1);
  const largestStep = 2 ** Math.floor(Math.log2(rows.length));
  const mounted = new Map();
  const before = document.createElement('div');
  const after = document.createElement('div');
  const content = document.createElement('div');
  for (const spacer of [before, after]) {
    spacer.className = 'virtual-spacer';
    spacer.setAttribute('aria-hidden', 'true');
  }
  main.replaceChildren(before, content, after);

  function rowTop(index) {
    let offset = index * estimatedHeight;
    for (let i = index; i; i -= i & -i) offset += differences[i];
    return offset;
  }

  function rowAt(offset) {
    let index = 0;
    for (let step = largestStep; step; step = Math.floor(step / 2)) {
      const next = index + step;
      if (next <= rows.length && step * estimatedHeight + differences[next] <= offset) {
        index = next;
        offset -= step * estimatedHeight + differences[next];
      }
    }
    return Math.min(index, rows.length - 1);
  }

  function rememberHeight(index, height) {
    const delta = height - (heights[index] || estimatedHeight);
    if (!height || Math.abs(delta) < 0.25) return false;
    heights[index] = height;
    for (let i = index + 1; i < differences.length; i += i & -i) differences[i] += delta;
    return true;
  }

  const header = document.querySelector('.chat-title');
  const headerHeight = () => header?.getBoundingClientRect().height || 0;
  const timelineOffset = () => headerHeight() - before.getBoundingClientRect().top;
  let firstMounted = 0;
  let pastMounted = 0;
  let animation = 0;
  let followEnd = false;
  let dateMarker = null;
  let lastScrollTop = window.scrollY;

  function scrollTo(top) {
    window.scrollTo({top, behavior: 'instant'});
    lastScrollTop = window.scrollY;
  }

  function alignDateMarker(marker) {
    const clearance = headerHeight() + 12;
    // Native fragment navigation applies this offset after an initial page load too.
    marker.style.scrollMarginTop = `${clearance}px`;
    scrollTo(window.scrollY + marker.getBoundingClientRect().top - clearance);
  }

  function setSpacers() {
    before.style.height = `${rowTop(firstMounted)}px`;
    after.style.height = `${rowTop(rows.length) - rowTop(pastMounted)}px`;
  }

  function queueRender() {
    if (animation) return;
    animation = requestAnimationFrame(() => {
      animation = 0;
      const top = timelineOffset();
      let first = rowAt(top);
      const last = rowAt(top + Math.max(1, window.innerHeight - headerHeight()) - 1);
      if (last === rows.length - 1 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1) {
        first = Math.max(first, rows.length - limit);
      }
      renderWindow(first, last);
    });
  }

  const observer = new ResizeObserver(entries => {
    const top = timelineOffset();
    const anchor = rowAt(top);
    const previous = rowTop(anchor);
    let changed = false;
    for (const entry of entries) {
      const index = Number(entry.target.dataset.virtualRow);
      if (mounted.get(index) !== entry.target) continue;
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
      if (rememberHeight(index, height)) changed = true;
    }
    if (!changed) return;
    setSpacers();
    const delta = rowTop(anchor) - previous;
    if (followEnd) scrollTo(document.documentElement.scrollHeight);
    else if (dateMarker?.isConnected) alignDateMarker(dateMarker);
    else if (top >= 0 && delta) scrollTo(window.scrollY + delta);
    queueRender();
  });

  function renderWindow(first, last) {
    let start = Math.max(0, first - overscan);
    if (last + 1 - start > limit) start = first;
    const end = Math.min(rows.length, start + limit, Math.max(first + 1, last + overscan + 1));
    if (start === firstMounted && end === pastMounted) return;
    firstMounted = start;
    pastMounted = end;
    for (const [index, element] of mounted) {
      if (index >= start && index < end) continue;
      observer.unobserve(element);
      element.remove();
      mounted.delete(index);
    }
    let nextElement = content.firstChild;
    for (let index = start; index < end; index++) {
      let element = mounted.get(index);
      if (!element) {
        element = document.createElement('div');
        element.className = 'virtual-message';
        element.dataset.virtualRow = index;
        // Entries consist of text escaped and markup generated by the exporter.
        element.innerHTML = rows[index];
        mounted.set(index, element);
        content.insertBefore(element, nextElement);
        observer.observe(element, {box: 'border-box'});
      } else if (element === nextElement) {
        nextElement = element.nextSibling;
      }
    }
    setSpacers();
  }

  let width = main.clientWidth;
  window.addEventListener('resize', () => {
    if (width !== main.clientWidth) {
      const top = timelineOffset();
      const anchor = rowAt(top);
      const previous = rowTop(anchor);
      width = main.clientWidth;
      heights.fill(0);
      differences.fill(0);
      for (const [index, element] of mounted) rememberHeight(index, element.getBoundingClientRect().height);
      setSpacers();
      if (followEnd) scrollTo(document.documentElement.scrollHeight);
      else if (dateMarker?.isConnected) alignDateMarker(dateMarker);
      else if (top >= 0) scrollTo(window.scrollY + rowTop(anchor) - previous);
    }
    queueRender();
  });
  window.addEventListener('scroll', () => {
    if (window.scrollY < lastScrollTop - 1) followEnd = false;
    if (Math.abs(window.scrollY - lastScrollTop) > 1) dateMarker = null;
    lastScrollTop = window.scrollY;
    queueRender();
  }, {passive: true});

  const form = document.getElementById('date-navigation');
  const input = document.getElementById('chat-jump-date');
  const feedback = document.getElementById('chat-jump-result');
  function jumpToDate(requested, reported = requested) {
    followEnd = false;
    let low = 0;
    let high = days.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (days[middle][0] < requested) low = middle + 1;
      else high = middle;
    }
    const [day, index] = days[Math.min(low, days.length - 1)];
    if (input && feedback) {
      input.value = day;
      feedback.textContent = day === reported ? `已跳至 ${day}。`
        : `${reported} 没有消息，已跳至${day < reported ? '最后一天' : '下一个有消息的日期'} ${day}。`;
    }
    const ahead = rowAt(rowTop(index) + Math.max(1, window.innerHeight - headerHeight()));
    renderWindow(index, ahead);
    const marker = document.getElementById(`day-${day}`) || mounted.get(index);
    marker.tabIndex = -1;
    marker.focus({preventScroll: true});
    dateMarker = marker;
    alignDateMarker(marker);
    return day;
  }

  if (form && input && feedback && days.length) {
    input.min = days[0][0];
    input.max = days[days.length - 1][0];
    input.value = input.min;
    form.hidden = false;
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!input.value) {
        feedback.textContent = '请选择日期。';
        input.focus();
        return;
      }
      const day = jumpToDate(input.value);
      history.replaceState(null, '', `#day-${day}`);
    });
  }

  function openHash() {
    const date = /^#day-(\d{4}-\d{2}-\d{2})$/.exec(location.hash);
    const requested = new URLSearchParams(location.search).get('requested');
    if (date && days.length) jumpToDate(date[1], /^\d{4}-\d{2}-\d{2}$/.test(requested || '') ? requested : date[1]);
    else if (location.hash === '#latest') {
      dateMarker = null;
      followEnd = true;
      const last = rows.length - 1;
      renderWindow(Math.max(rows.length - limit, rowAt(rowTop(last) - window.innerHeight)), last);
      scrollTo(document.documentElement.scrollHeight);
    }
    queueRender();
  }
  window.addEventListener('hashchange', openHash);
  openHash();
})();
"""
