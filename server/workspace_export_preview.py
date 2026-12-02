"""In-page image preview for an extracted, offline chat archive."""

IMAGE_PREVIEW_STYLES = """
.media-preview { appearance: none; padding: 0; border: 0; background: transparent; cursor: zoom-in; }
.media-preview:focus-visible, .image-preview-close:focus-visible { outline: 2px solid #237055; outline-offset: 3px; }
.image-preview-dialog { max-width: calc(100vw - 2rem); max-height: calc(100vh - 2rem); max-height: calc(100dvh - 2rem);
  padding: 0; border: 0; overflow: visible; background: transparent; }
.image-preview-dialog::backdrop { background: #101915d9; }
.image-preview-dialog img { display: block; max-width: calc(100vw - 2rem);
  max-height: calc(100vh - 2rem); max-height: calc(100dvh - 2rem); width: auto; height: auto; border-radius: 6px; }
.image-preview-close { position: absolute; inset: 8px 8px auto auto; display: grid; place-items: center;
  width: 34px; height: 34px; padding: 0; border: 0; border-radius: 50%; background: #1b2725e8; color: #fff;
  font: 24px/1 system-ui, sans-serif; cursor: pointer; }
html:has(.image-preview-dialog[open]) { overflow: hidden; }
"""

IMAGE_PREVIEW_HTML = """
<dialog class="image-preview-dialog" aria-label="图片预览">
  <button type="button" class="image-preview-close" aria-label="关闭图片预览" autofocus>×</button>
  <img alt="">
</dialog>
"""

IMAGE_PREVIEW_SCRIPT = """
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
"""
