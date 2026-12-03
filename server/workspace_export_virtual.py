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
  const nearestDay = main.dataset.calendar === 'nearest';
  const dayAtRow = nearestDay ? new Map(days.map(([day, index]) => [index, day])) : null;
  let openingDay = nearestDay && /^#day-\d{4}-\d{2}-\d{2}$/.test(location.hash) ? location.hash : null;
  if (openingDay) history.scrollRestoration = 'manual';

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
  // A short last post still needs room below it to align under the sticky header.
  const jumpTail = nearestDay ? main.appendChild(document.createElement('div')) : null;
  const readerEnd = nearestDay ? document.querySelector('.reader-end') : null;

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
  let momentTarget = null;

  function releaseMomentTarget() {
    if (momentTarget === null) return;
    momentTarget = null;
    dateMarker = null;
    delete main.dataset.jumpRow;
  }

  function scrollTo(top) {
    window.scrollTo({top, behavior: 'instant'});
    lastScrollTop = window.scrollY;
  }

  function alignDateMarker(marker) {
    const clearance = headerHeight() + 12;
    if (jumpTail) {
      const contentBelow = (readerEnd || main).getBoundingClientRect().bottom
        - marker.getBoundingClientRect().top - jumpTail.offsetHeight;
      const extra = Math.max(0, Math.ceil(window.innerHeight - clearance - contentBelow));
      jumpTail.style.height = extra + 'px';
    }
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
      // Before ResizeObserver measures a newly mounted group, estimated offsets
      // can put the viewport dozens of posts past the actual destination.
      if (momentTarget !== null) {
        renderWindow(momentTarget, rowAt(rowTop(momentTarget) + Math.max(1, innerHeight - headerHeight())));
        alignDateMarker(dateMarker);
        return;
      }
      if (jumpTail?.offsetHeight && window.scrollY + innerHeight < document.documentElement.scrollHeight - jumpTail.offsetHeight) {
        jumpTail.style.height = '0';
      }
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
    if (momentTarget === null && followEnd) scrollTo(document.documentElement.scrollHeight);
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
        if (dayAtRow?.has(index)) element.id = 'day-' + dayAtRow.get(index);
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
      if (momentTarget === null && followEnd) scrollTo(document.documentElement.scrollHeight);
      else if (dateMarker?.isConnected) alignDateMarker(dateMarker);
      else if (top >= 0) scrollTo(window.scrollY + rowTop(anchor) - previous);
    }
    queueRender();
  });
  if (nearestDay) {
    // Scroll input releases the jump even when the jump was to the document's end.
    // Scrolling a separate navigation pane must not move the reading position.
    function manualScroll() {
      openingDay = null;
      releaseMomentTarget();
    }
    for (const name of ['wheel', 'touchmove']) document.addEventListener(name, event => {
      if (!event.target.closest?.('.month-rail, .reader-tools, dialog')) manualScroll();
    }, {passive: true});
    document.addEventListener('keydown', event => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
          && !event.target.closest?.('input, button, summary, dialog, .month-rail')) manualScroll();
    });
    document.addEventListener('pointerdown', event => {
      if (event.clientX >= document.documentElement.clientWidth) manualScroll();
    });
  }
  window.addEventListener('scroll', () => {
    if (window.scrollY > lastScrollTop + 1) {
      followEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    } else if (window.scrollY < lastScrollTop - 1) followEnd = false;
    if (Math.abs(window.scrollY - lastScrollTop) > 1) {
      // Shrinking a spacer can clamp the browser scroll position before rows
      // have been measured. Only deliberate movement should cancel that jump.
      const clamped = momentTarget !== null && lastScrollTop > window.scrollY
        && window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
      if (!clamped && !openingDay) {
        releaseMomentTarget();
        dateMarker = null;
      }
    }
    lastScrollTop = window.scrollY;
    queueRender();
  }, {passive: true});

  const form = document.getElementById('date-navigation');
  const input = document.getElementById('chat-jump-date');
  const feedback = document.getElementById('chat-jump-result');
  function focusRow(index, markerId) {
    followEnd = false;
    const ahead = rowAt(rowTop(index) + Math.max(1, window.innerHeight - headerHeight()));
    renderWindow(index, ahead);
    const marker = (markerId && document.getElementById(markerId)) || mounted.get(index);
    marker.tabIndex = -1;
    marker.focus({preventScroll: true});
    dateMarker = marker;
    if (nearestDay) {
      momentTarget = index;
      main.dataset.jumpRow = index;
      main.dispatchEvent(new Event('timeline-jump'));
    }
    alignDateMarker(marker);
  }
  function jumpToDate(requested, reported = requested) {
    followEnd = false;
    let low = 0;
    let high = days.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (days[middle][0] < requested) low = middle + 1;
      else high = middle;
    }
    let position = Math.min(low, days.length - 1);
    if (nearestDay && position > 0 && Date.parse(requested) - Date.parse(days[position - 1][0])
        <= Date.parse(days[position][0]) - Date.parse(requested)) position--;
    const [day, index] = days[position];
    if (input && feedback) {
      input.value = day;
      if (day === reported) feedback.textContent = `已跳至 ${day}。`;
      else if (nearestDay) feedback.textContent = `${reported} 没有动态，已跳至 ${day}。`;
      else feedback.textContent = `${reported} 没有消息，已跳至${day < reported ? '最后一天' : '下一个有消息的日期'} ${day}。`;
    }
    focusRow(index, `day-${day}`);
    return day;
  }

  if (form && input && feedback && days.length) {
    input.min = days[0][0];
    input.max = days[days.length - 1][0];
    input.value = nearestDay ? input.max : input.min;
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

  const search = document.getElementById('export-search');
  if (search) {
    let previousQuery = '';
    let previousIndex = -1;
    const template = document.createElement('template');
    search.addEventListener('submit', event => {
      event.preventDefault();
      const query = search.elements.query.value.trim().toLocaleLowerCase();
      if (!query) return;
      if (query !== previousQuery) previousIndex = -1;
      previousQuery = query;
      // Template contents are inert. Searching unmounted posts does not load their images.
      for (let step = 1; step <= rows.length; step++) {
        const index = (previousIndex + step) % rows.length;
        template.innerHTML = rows[index];
        if (template.content.textContent.toLocaleLowerCase().includes(query)) {
          previousIndex = index;
          search.querySelector('output').textContent = `已定位到第 ${index + 1} 条动态。`;
          focusRow(index);
          return;
        }
      }
      search.querySelector('output').textContent = '没有匹配的动态。';
    });
  }

  function openHash() {
    const date = /^#day-(\d{4}-\d{2}-\d{2})$/.exec(location.hash);
    const requested = new URLSearchParams(location.search).get('requested');
    if (date && days.length) jumpToDate(date[1], /^\d{4}-\d{2}-\d{2}$/.test(requested || '') ? requested : date[1]);
    else if (location.hash === '#latest') {
      releaseMomentTarget();
      dateMarker = null;
      followEnd = true;
      const last = rows.length - 1;
      renderWindow(Math.max(rows.length - limit, rowAt(rowTop(last) - window.innerHeight)), last);
      scrollTo(document.documentElement.scrollHeight);
    }
    queueRender();
  }
  window.addEventListener('hashchange', openHash);
  if (openingDay) window.addEventListener('pageshow', () => requestAnimationFrame(() => {
    // Fragment scrolling and native restoration run after the first layout
    // on refresh or direct file:/// navigation.
    if (openingDay && location.hash === openingDay) openHash();
    openingDay = null;
  }), {once: true});
  openHash();
})();
"""
