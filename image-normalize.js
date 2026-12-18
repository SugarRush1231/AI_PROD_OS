// 사진 형식 맞추기: 아이폰 HEIC·HEIF, AVIF·BMP·TIFF 같은 사진을 넣으면 JPG로 바꿔서 원래 처리로 넘김.
// 파일 선택 칸과 끌어다 놓기 모두 여기서 먼저 받아 바꾼 뒤 같은 이벤트를 다시 보내므로, 각 기능 코드는 그대로 둠.
// HEIC는 PC 브라우저가 직접 못 열어서 변환기(heic-to, 약 3MB)를 처음 한 번만 받음.
(() => {
  'use strict';
  const KEEP = /^image\/(jpeg|png|webp|gif)$/;                 // 그대로 써도 되는 형식
  const HEIC = /^image\/hei[cf](-sequence)?$/i;
  const HEIC_EXT = /\.(heic|heif)$/i;
  const OTHER_EXT = /\.(avif|bmp|tiff?|jfif)$/i;
  let heicLib = null;

  const isHeic = f => HEIC.test(f.type) || HEIC_EXT.test(f.name);
  const needs = f => f && !KEEP.test(f.type) && (isHeic(f) || /^image\//.test(f.type) || OTHER_EXT.test(f.name));

  // 이름(확장자)이 아니라 파일 안의 실제 형식을 봄: 인스타그램 등에서 받은 '.heic'가 실제로는 JPG·AVIF인 경우가 많음
  async function sniff(file) {
    const b = new Uint8Array(await file.slice(0, 32).arrayBuffer());
    const ascii = (from, to) => String.fromCharCode(...b.slice(from, to));
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
    if (ascii(0, 3) === 'GIF') return 'image/gif';
    if (ascii(0, 2) === 'BM') return 'image/bmp';
    if (ascii(4, 8) === 'ftyp') {
      const brands = ascii(8, 32);   // 대표 브랜드 + 호환 브랜드
      if (/avi[fs]/.test(brands)) return 'image/avif';
      if (/hei[cxms]|hev[cxms]|mif1|msf1/.test(brands)) return 'image/heic';
    }
    return file.type || '';
  }

  // heic-to의 CSP용 빌드: eval을 안 써서 사이트 보안 설정(unsafe-eval 금지)에서도 돎
  const HEIC_LIB = 'https://cdn.jsdelivr.net/npm/heic-to@1.6.7/dist/csp/heic-to.js';
  function loadHeic() {
    heicLib ||= import(HEIC_LIB).then(m => {
      if (typeof m.heicTo !== 'function') throw new Error('HEIC 변환기를 불러오지 못했어요');
      return m.heicTo;
    }).catch(err => { heicLib = null; throw err; });
    return heicLib;
  }

  const jpgName = name => (name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';

  async function toJpeg(file) {
    const real = await sniff(file);
    if (KEEP.test(real)) {   // 이름만 다르고 안은 JPG·PNG·WEBP·GIF: 바꿀 필요 없이 형식 이름만 바로잡음
      const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[real];
      return new File([file], (file.name || 'photo').replace(/\.[^.]+$/, '') + ext, { type: real, lastModified: file.lastModified });
    }
    if (real === 'image/heic') {
      const heicTo = await loadHeic();
      const blob = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.92 });   // 여러 장 묶음(라이브 포토 등)은 대표 사진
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
      try { dt.items.add(await toJpeg(f)); } catch (err) {
        console.warn('[IMG_NORMALIZE]', f.name, err);
        failed.push(`${f.name} (${await sniff(f).catch(() => '?') || '알 수 없는 형식'}: ${String(err?.message || err).slice(0, 80)})`);
      }
    }
    if (failed.length) alert(`사진을 열지 못했어요. JPG·PNG로 바꿔서 다시 넣어 주세요.\n${failed.join('\n')}`);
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
