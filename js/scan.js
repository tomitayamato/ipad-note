// スキャンしたPDF（Adobe Scan など）を読み込み、本として保存する
import { db, uid } from './db.js';

// PDFの読み込みには Mozilla の pdf.js を使う（初回だけネットから取得し、以後はオフライン用に保存される）
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/';
let pdfjsPromise = null;

// 通信が止まったままにならないよう、一定時間で打ち切る
const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = withTimeout(
      (async () => {
        const lib = await import(PDFJS + 'pdf.min.mjs');
        // 別サイトのファイルから直接 Worker は作れないため、中身を取得して Blob から起動する
        const src = await (await fetch(PDFJS + 'pdf.worker.min.mjs')).text();
        const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        lib.GlobalWorkerOptions.workerPort = new Worker(url, { type: 'module' });
        return lib;
      })(),
      40000,
    ).catch((e) => {
      pdfjsPromise = null; // 失敗したら次回やり直せるように
      throw e;
    });
  }
  return pdfjsPromise;
}

const toBlob = (canvas, q = 0.85) => new Promise((r) => canvas.toBlob(r, 'image/jpeg', q));

// 見開きの綴じ目（中央付近でいちばん暗い縦のライン）を探す。見つからなければ真ん中
function findGutter(src) {
  const w = 240;
  const h = Math.max(1, Math.round((src.height * w) / src.width));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(src, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data;
  const cols = [];
  for (let i = Math.round(w * 0.42); i <= Math.round(w * 0.58); i++) {
    let sum = 0;
    for (let y = Math.round(h * 0.1); y < h * 0.9; y++) {
      const k = (y * w + i) * 4;
      sum += d[k] + d[k + 1] + d[k + 2];
    }
    cols.push([i, sum]);
  }
  const avg = cols.reduce((a, c2) => a + c2[1], 0) / cols.length;
  const bv = Math.min(...cols.map((c2) => c2[1]));
  if (bv >= avg * 0.93) return 0.5;
  // いちばん暗い帯（綴じ目の影）の真ん中で分ける
  const dark = cols.filter((c2) => c2[1] <= bv + (avg - bv) * 0.2).map((c2) => c2[0]);
  return (Math.min(...dark) + Math.max(...dark)) / 2 / w;
}

function crop(src, sx, sw) {
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = src.height;
  c.getContext('2d').drawImage(src, sx, 0, sw, src.height, 0, 0, sw, src.height);
  return c;
}

// 本棚の表紙用の小さな画像
export async function thumbnail(blobOrFile, max = 480) {
  const url = URL.createObjectURL(blobOrFile);
  try {
    const im = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(im.naturalWidth * k);
    c.height = Math.round(im.naturalHeight * k);
    const x = c.getContext('2d');
    x.fillStyle = '#fff';
    x.fillRect(0, 0, c.width, c.height);
    x.drawImage(im, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.8);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 読む順番：見開きは 右開き = 右→左 / 左開き = 左→右
export function readingOrder(recs, dir) {
  const sorted = recs.slice().sort((a, b) => a.seq - b.seq);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const next = sorted[i + 1];
    if (r.half === 'L' && next && next.src === r.src && next.half === 'R') {
      if (dir === 'rtl') out.push(next, r);
      else out.push(r, next);
      i++;
    } else {
      out.push(r);
    }
  }
  return out;
}

/**
 * PDF を読み込んで本として保存する
 * opts: { name, dir: 'rtl' | 'ltr', shelfId, order }
 */
export async function importPdf(file, opts, onProgress) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await withTimeout(pdfjs.getDocument({ data, isEvalSupported: false }).promise, 60000);
  const now = Date.now();
  const book = {
    id: uid(),
    kind: 'scan',
    name: opts.name,
    color: '#5d4037',
    dir: opts.dir,
    shelfId: opts.shelfId,
    order: opts.order,
    createdAt: now,
    updatedAt: now,
    lastPage: 0,
    pageIds: [],
    pageCount: 0,
    coverImage: null,
  };
  const recs = [];
  let seq = 0;
  const canvas = document.createElement('canvas');
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      // 長い辺がおよそ2400pxになる大きさで描く（文字が読める解像度）
      const scale = Math.min(4, 2400 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale });
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      page.cleanup();

      const parts = [];
      if (canvas.width > canvas.height * 1.15) {
        // 横長 = 見開き → 綴じ目で左右に分ける
        const gx = Math.round(canvas.width * findGutter(canvas));
        parts.push(['L', crop(canvas, 0, gx)], ['R', crop(canvas, gx, canvas.width - gx)]);
      } else {
        parts.push(['F', canvas]);
      }
      for (const [half, c] of parts) {
        const rec = { id: uid(), bookId: book.id, seq: seq++, src: n, half, w: c.width, h: c.height, blob: await toBlob(c) };
        await db.put('scans', rec);
        recs.push(rec);
      }
      onProgress && onProgress(n, doc.numPages);
    }
  } catch (e) {
    // 途中で失敗したら、保存した分を片付ける
    await db.deleteNotebook(book).catch(() => {});
    throw e;
  } finally {
    doc.destroy();
  }
  book.pageCount = recs.length;
  const first = readingOrder(recs, book.dir)[0];
  if (first) book.coverImage = await thumbnail(first.blob);
  await db.put('notebooks', book);
  return book;
}
