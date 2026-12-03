{
  const dialog = document.querySelector('.image-preview-dialog');
  const preview = dialog.querySelector('img');
  let opener = null;
  document.querySelector('main').addEventListener('click', event => {
    const trigger = event.target.closest('button.media-preview');
    if (!trigger) return;
    const thumbnail = trigger.querySelector('img');
    preview.alt = thumbnail.alt;
    preview.src = thumbnail.getAttribute('src');
    opener = trigger;
    dialog.showModal();
  });
  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    preview.removeAttribute('src');
    opener?.focus({preventScroll: true});
    opener = null;
  });
}
