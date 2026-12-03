// A user can open a photo before its original has finished loading.
const momentDialog = document.querySelector('.image-preview-dialog');
let momentPreviewSource = null;
let momentAlbum = null;
const imageNavigation = document.createElement('div');
imageNavigation.className = 'image-preview-navigation';
imageNavigation.hidden = true;
imageNavigation.setAttribute('role', 'group');
imageNavigation.setAttribute('aria-label', '浏览相册');
imageNavigation.innerHTML = '<button class="image-preview-prev" type="button" aria-label="上一张" title="上一张"></button>' +
  '<span class="image-preview-position" aria-live="polite" aria-atomic="true"></span>' +
  '<button class="image-preview-next" type="button" aria-label="下一张" title="下一张"></button>';
momentDialog.append(imageNavigation);
const previousPhoto = imageNavigation.querySelector('.image-preview-prev');
const nextPhoto = imageNavigation.querySelector('.image-preview-next');
const photoPosition = imageNavigation.querySelector('.image-preview-position');

function albumPictures() {
  if (!momentAlbum) return momentPreviewSource ? [momentPreviewSource] : [];
  return Array.from(momentAlbum.querySelectorAll('button.media-preview img'));
}

function updatePhotoControls(pictures) {
  const index = pictures.indexOf(momentPreviewSource);
  const focused = document.activeElement;
  imageNavigation.hidden = pictures.length < 2 || index < 0;
  previousPhoto.disabled = index <= 0;
  nextPhoto.disabled = index < 0 || index >= pictures.length - 1;
  photoPosition.textContent = imageNavigation.hidden ? '' : `${index + 1} / ${pictures.length}`;
  if (imageNavigation.contains(focused) && (imageNavigation.hidden || focused.disabled)) {
    const replacement = imageNavigation.hidden ? momentDialog.querySelector('.image-preview-close')
      : previousPhoto.disabled ? nextPhoto : previousPhoto;
    replacement.focus({preventScroll: true});
  }
}

function movePhoto(offset) {
  const pictures = albumPictures();
  const index = pictures.indexOf(momentPreviewSource);
  const target = pictures[index + offset];
  if (index < 0 || !target) return;
  momentPreviewSource = target;
  target.loading = 'eager';
  const preview = momentDialog.querySelector('img');
  preview.alt = target.alt;
  preview.src = target.src;
  updatePhotoControls(pictures);
}

previousPhoto.addEventListener('click', () => movePhoto(-1));
nextPhoto.addEventListener('click', () => movePhoto(1));
momentDialog.addEventListener('keydown', event => {
  if (imageNavigation.hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    movePhoto(event.key === 'ArrowLeft' ? -1 : 1);
  }
});
document.addEventListener('click', event => {
  const trigger = event.target.closest?.('button.media-preview');
  if (!trigger) return;
  momentPreviewSource = trigger.querySelector('img');
  momentAlbum = trigger.closest('.media-grid, .comment-media');
  updatePhotoControls(albumPictures());
}, true);
momentDialog.addEventListener('close', () => {
  momentPreviewSource = null;
  momentAlbum = null;
  imageNavigation.hidden = true;
});
document.addEventListener('load', event => {
  if (event.target !== momentPreviewSource || !momentDialog?.open) return;
  const preview = momentDialog.querySelector('img');
  if (preview.src !== momentPreviewSource.src) preview.src = momentPreviewSource.src;
}, true);

document.addEventListener('error', event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || image.closest('dialog')) return;
  if (image.closest('.avatar')) { image.remove(); return; }
  if (!image.hasAttribute('data-moment-picture')) return;
  const original = image.dataset.cdn || image.getAttribute('src');
  if (image.dataset.cdn && image.dataset.cdn !== image.getAttribute('src') && !image.dataset.triedCdn) {
    image.dataset.triedCdn = '1';
    image.src = image.dataset.cdn;
    return;
  }
  if (image.dataset.thumbnail && image.dataset.thumbnail !== image.getAttribute('src')) {
    image.dataset.cdn = original;
    image.dataset.triedCdn = '1';
    image.src = image.dataset.thumbnail;
    delete image.dataset.thumbnail;
    return;
  }
  if (image === momentPreviewSource && momentDialog?.open) momentDialog.close();
  const note = document.createElement('span');
  note.className = 'missing-tile media-unavailable';
  note.textContent = image.alt ? image.alt + '未能加载' : '封面未能加载';
  const card = image.closest('.article-share');
  const tile = image.closest('.media-tile, .article-cover');
  tile?.querySelector('.poster-play, .cover-play')?.remove();
  const inAlbum = momentAlbum?.contains(image);
  (image.closest('button.media-preview') || image).replaceWith(note);
  if (inAlbum && momentDialog.open) updatePhotoControls(albumPictures());
  if (!original?.startsWith('https://')) return;
  const link = document.createElement('a');
  link.className = 'media-source-link';
  link.textContent = '查看 CDN 原图';
  link.href = original;
  link.title = original;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  if (card) card.after(link);
  else note.append(link);
}, true);
