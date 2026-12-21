(() => {
  const dialog = document.querySelector('.forwarded-dialog');
  const title = dialog.querySelector('#forwarded-heading');
  const date = dialog.querySelector('#forwarded-date');
  const back = dialog.querySelector('.forwarded-back');
  const stack = [];

  function show(frame) {
    title.title = title.textContent = frame.trigger.querySelector('.forwarded-title').textContent;
    date.textContent = frame.page.dataset.date;
    frame.page.hidden = false;
    frame.page.scrollTop = frame.top;
  }

  // Delegation also handles rows remounted when scrolling through a long chapter.
  document.querySelector('main').addEventListener('click', event => {
    const trigger = event.target.closest('button.forwarded-card');
    if (!trigger) return;
    const template = trigger.nextElementSibling;
    const page = template.content.firstElementChild;
    if (!page) return;
    const previous = stack.at(-1);
    if (previous) {
      previous.top = previous.page.scrollTop;
      previous.page.hidden = true;
    }
    // Move the inert page instead of copying each of its nested templates.
    const frame = { trigger, template, page, top: 0 };
    stack.push(frame);
    dialog.append(page);
    show(frame);
    if (!dialog.open) dialog.showModal();
    back.focus({ preventScroll: true });
  });

  function pop() {
    const frame = stack.pop();
    frame.template.content.append(frame.page);
    return frame.trigger;
  }

  function goBack() {
    if (stack.length < 2) return dialog.close();
    const trigger = pop();
    show(stack.at(-1));
    trigger.focus({ preventScroll: true });
  }

  back.addEventListener('click', goBack);
  dialog.querySelector('.forwarded-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    goBack();
  });
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    while (stack.length) pop();
  });

  // A partial extraction may have lost files that existed at export time.
  document.querySelector('main').addEventListener('error', event => {
    const image = event.target;
    if (image.matches('.forwarded-avatar img, .forwarded-link img, .official-article img')) image.remove();
    if (image.matches('.forwarded-page .media-preview img')) {
      const notice = document.createElement('span');
      notice.className = 'forwarded-missing';
      notice.textContent = '图片暂不可用';
      image.parentElement.replaceWith(notice);
    }
  }, true);
})();
