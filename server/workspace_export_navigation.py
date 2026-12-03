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

ARCHIVE_NAVIGATION_STYLES = """
.archive-pagination { display: flex; justify-content: center; flex-wrap: wrap; gap: 12px; padding: 8px 14px; }
.archive-pagination a, .archive-directory a { color: #21664e; }
.archive-directory { max-width: 52rem; margin-inline: auto; padding-block: 24px; }
.archive-directory ul { padding-inline-start: 1.4em; }
.archive-directory li { margin-block: 8px; }
.archive-directory li span { margin-inline-start: 8px; color: #535c57; }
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


ARCHIVE_NAVIGATION_SCRIPT = """
(() => {
  const days = JSON.parse(document.getElementById('chat-archive-dates').textContent);
  if (!days.length) return;
  const form = document.getElementById('date-navigation');
  const input = document.getElementById('chat-jump-date');
  const feedback = document.getElementById('chat-jump-result');
  input.min = days[0][0];
  input.max = days[days.length - 1][0];
  input.value = input.min;
  form.hidden = false;
  form.addEventListener('submit', event => {
    event.preventDefault();
    const requested = input.value;
    if (!requested) {
      feedback.textContent = '请选择日期。';
      input.focus();
      return;
    }
    let low = 0;
    let high = days.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (days[mid][0] < requested) low = mid + 1;
      else high = mid;
    }
    const [day, page] = days[Math.min(low, days.length - 1)];
    const query = requested === day ? '' : '?requested=' + encodeURIComponent(requested);
    location.assign(page + query + '#day-' + day);
  });
})();
"""
