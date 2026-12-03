(() => {
  const actions = document.getElementById('reader-actions');
  if (actions) {
    const trigger = actions.querySelector('summary');
    if (document.getElementById('date-navigation').hidden && document.getElementById('export-search')) {
      trigger.textContent = '全文搜索';
    }
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && actions.open && !document.querySelector('dialog[open]')) {
        actions.open = false;
        trigger.focus({preventScroll: true});
      }
    });
    document.addEventListener('pointerdown', event => {
      if (actions.open && !actions.contains(event.target)) actions.open = false;
    });
  }
  const menu = document.getElementById('month-menu');
  if (!menu) return;
  const main = document.getElementById('chat-virtual');
  const input = document.getElementById('chat-jump-date');
  const header = document.querySelector('.chat-title');
  const links = [...menu.querySelectorAll('a[data-index]')];
  let current = null;

  function sizeHeader() {
    document.documentElement.style.setProperty('--header-height', header.offsetHeight + 'px');
  }
  function markVisibleMonth() {
    let index = Number(main.dataset.jumpRow);
    if (!Number.isInteger(index)) {
      const edge = header.getBoundingClientRect().bottom + 12;
      const first = [...main.querySelectorAll('[data-virtual-row]')].find(row => row.getBoundingClientRect().bottom > edge + 1);
      if (!first) return;
      index = Number(first.dataset.virtualRow);
    }
    const active = links.findLast(link => Number(link.dataset.index) <= index);
    if (current !== active) {
      current?.removeAttribute('aria-current');
      active?.setAttribute('aria-current', 'date');
      current = active;
    }
  }
  let frame = 0;
  function scheduleMark() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; markVisibleMonth(); });
  }

  sizeHeader();
  new ResizeObserver(sizeHeader).observe(header);
  main.addEventListener('timeline-jump', markVisibleMonth);
  menu.addEventListener('click', event => {
    const link = event.target.closest('a[data-index]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    input.value = link.hash.slice('#day-'.length);
    input.form.requestSubmit();
    scheduleMark();
  });
  addEventListener('scroll', scheduleMark, {passive: true});
  addEventListener('resize', scheduleMark);
  scheduleMark();
})();
