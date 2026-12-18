// 사진 형식 맞추기: 아이폰 HEIC·HEIF, AVIF·BMP·TIFF 같은 사진을 넣으면 JPG로 바꿔서 원래 처리로 넘김.
// 파일 선택 칸과 끌어다 놓기 모두 여기서 먼저 받아 바꾼 뒤 같은 이벤트를 다시 보내므로, 각 기능 코드는 그대로 둠.
// HEIC는 PC 브라우저가 직접 못 열어서 변환기(heic2any, 약 1.3MB)를 처음 한 번만 받음.
(() => {
  'use strict';
  const KEEP = /^image\/(jpeg|png|webp|gif)$/;                 // 그대로 써도 되는 형식
  const HEIC = /^image\/hei[cf](-sequence)?$/i;
  const HEIC_EXT = /\.(heic|heif)$/i;
  const OTHER_EXT = /\.(avif|bmp|tiff?|jfif)$/i;
  let heicLib = null;

  const isHeic = f => HEIC.test(f.type) || HEIC_EXT.test(f.name);
  const needs = f => f && !KEEP.test(f.type) && (isHeic(f) || /^image\//.test(f.type) || OTHER_EXT.test(f.name));

  function loadHeic() {
    heicLib ||= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';
      s.onload = () => window.heic2any ? resolve(window.heic2any) : reject(new Error('HEIC 변환기를 불러오지 못했어요'));
      s.onerror = () => reject(new Error('HEIC 변환기를 불러오지 못했어요'));
      document.head.appendChild(s);
    }).catch(err => { heicLib = null; throw err; });
    return heicLib;
  }

  const jpgName = name => (name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';

  async function toJpeg(file) {
    if (isHeic(file)) {
      const heic2any = await loadHeic();
      const out = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
      const blob = Array.isArray(out) ? out[0] : out;    // 여러 장 묶음(라이브 포토 등)은 첫 장
      return new File([blob], jpgName(file.name), { type: 'image/jpeg', lastModified: file.lastModified });
    }
    // AVIF·BMP 등: 브라우저가 열 수 있으면 캔버스로 JPG
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0); bmp.close?.();
    const blob = await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('변환 실패')), 'image/jpeg', 0.92));
    return new File([blob], jpgName(file.name), { type: 'image/jpeg', lastModified: file.lastModified });
  }

  async function convertAll(files) {
    const list = Array.from(files || []);
    if (!list.some(needs)) return null;
    const dt = new DataTransfer(), failed = [];
    for (const f of list) {
      if (!needs(f)) { dt.items.add(f); continue; }
      try { dt.items.add(await toJpeg(f)); } catch (err) { console.warn('[IMG_NORMALIZE]', f.name, err); failed.push(f.name); }
    }
    if (failed.length) alert(`${failed.join(', ')} 사진을 열지 못했어요. JPG·PNG로 바꿔서 다시 넣어 주세요.`);
    return dt;
  }

  const busy = new WeakSet();   // 다시 보낸 이벤트는 그냥 통과

  // 파일 선택 칸: 바꾼 파일로 갈아 끼우고 change를 다시 보냄
  document.addEventListener('change', async (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'file' || busy.has(e)) return;
    if (!Array.from(input.files || []).some(needs)) return;
    e.stopImmediatePropagation();
    const dt = await convertAll(input.files);
    if (!dt) return;
    input.files = dt.files;
    const again = new Event('change', { bubbles: true });
    busy.add(again);
    input.dispatchEvent(again);
  }, true);

  // 끌어다 놓기: 바꾼 파일로 같은 자리에 drop을 다시 보냄
  document.addEventListener('drop', async (e) => {
    if (busy.has(e) || !e.dataTransfer || !Array.from(e.dataTransfer.files || []).some(needs)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const target = e.target, x = e.clientX, y = e.clientY;
    const dt = await convertAll(e.dataTransfer.files);
    if (!dt) return;
    const again = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y });
    busy.add(again);
    target.dispatchEvent(again);
  }, true);

  window.normalizeImageFile = async f => (needs(f) ? toJpeg(f) : f);
})();
