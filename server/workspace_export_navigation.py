"""Date navigation for a standalone, chronologically ordered chat export."""


DATE_NAVIGATION_STYLES = """
.chat-title { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; }
.chat-title h1 { flex: 1 1 12rem; min-width: 0; }
.date-navigation { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center;
  column-gap: 7px; max-width: 100%; margin: 0; padding: 8px clamp(14px, 2.1vw, 30px); }
.date-navigation[hidden] { display: none; }
.date-navigation label, .date-navigation output { color: #535c57; font-size: 13px; }
.date-navigation input, .date-navigation button { min-height: 34px; min-width: 0; border: 1px solid #bac6be;
  border-radius: 5px; padding: 4px 8px; color: #202b25; background: #fff; font: inherit; font-size: 14px; }
.date-navigation button { border-color: #286348; background: #286348; color: #fff; cursor: pointer; }
.date-navigation :is(input, button):focus-visible { outline: 2px solid #237055; outline-offset: 2px; }
.date-navigation output { grid-column: 1 / -1; max-width: 24em; text-align: end; overflow-wrap: anywhere; }
.date-navigation output:not(:empty) { margin-top: 3px; }
@media (max-width: 600px) {
  .chat-title h1 { flex-basis: 100%; }
  .date-navigation { padding-top: 0; }
  .date-navigation output { text-align: start; }
}
@media print { .date-navigation { display: none; } }
"""


DATE_NAVIGATION_SCRIPT = """
(() => {
  function initialize() {
    const form = document.getElementById('date-navigation');
    if (!form) return;
    const markers = document.querySelectorAll('.time-marker[id^="day-"]');
    if (!markers.length) return;
    const days = Array.from(markers, marker => marker.id.slice(4));
    const input = document.getElementById('chat-jump-date');
    const feedback = document.getElementById('chat-jump-result');
    input.min = days[0];
    input.max = days[days.length - 1];
    input.value = days[0];
    form.hidden = false;

    form.addEventListener('submit', event => {
      event.preventDefault();
      const requested = input.value;
      if (!requested) {
        feedback.textContent = '请选择日期。';
        input.focus();
        return;
      }
      // ISO dates and markers are both in Beijing calendar order.
      let low = 0;
      let high = days.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (days[mid] < requested) low = mid + 1;
        else high = mid;
      }
      const index = Math.min(low, days.length - 1);
      const day = days[index];
      feedback.textContent = day === requested ? '已跳至 ' + day + '。'
        : requested + ' 没有消息，已跳至' + (low === days.length ? '最后一天 ' : '下一个有消息的日期 ') + day + '。';
      const marker = markers[index];
      marker.tabIndex = -1;
      marker.focus({ preventScroll: true });
      const header = form.closest('header');
      const offset = header ? header.getBoundingClientRect().height : 0;
      window.scrollTo({ top: window.scrollY + marker.getBoundingClientRect().top - offset - 12 });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
  else initialize();
})();
"""


def render_date_navigation():
    """The controls become available only when the file contains at least one dated message."""
    return (
        '<form id="date-navigation" class="date-navigation" aria-label="按日期跳转" hidden novalidate>'
        '<label for="chat-jump-date">跳至日期</label>'
        '<input type="date" id="chat-jump-date" required>'
        '<button type="submit">跳转</button>'
        '<output id="chat-jump-result" aria-live="polite" aria-atomic="true"></output></form>'
    )
