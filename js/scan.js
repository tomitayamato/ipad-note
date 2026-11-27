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

// 見開きの綴じ目（中央付近でいちばん暗い縦のライン）を探す
// 戻り値：{ ratio: 分ける位置（0〜1）, found: 綴じ目らしい影があるか }
function findGutter(src) {
  const w = 240;
  const h = Math.max(1, Math.round((src.height * w) / src.width));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(src, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data;
  const lum = (i, y) => {
    const k = (y * w + i) * 4;
    return d[k] + d[k + 1] + d[k + 2];
  };
  // ページ全体の明るさの中央値（紙の色）
  const sample = [];
  for (let y = 0; y < h; y += 4) for (let i = 0; i < w; i += 4) sample.push(lum(i, y));
  sample.sort((a, b) => a - b);
  const paper = sample[Math.floor(sample.length / 2)];

  const y0 = Math.round(h * 0.1);
  const y1 = Math.round(h * 0.9);
  const cols = [];
  for (let i = Math.round(w * 0.42); i <= Math.round(w * 0.58); i++) {
    let sum = 0;
    let darkRows = 0;
    for (let y = y0; y < y1; y++) {
      const v = lum(i, y);
      sum += v;
      if (v < paper * 0.92) darkRows++;
    }
    cols.push({ i, sum, cont: darkRows / (y1 - y0) });
  }
  const avg = cols.reduce((a, c2) => a + c2.sum, 0) / cols.length;
  const bv = Math.min(...cols.map((c2) => c2.sum));
  const dark = cols.filter((c2) => c2.sum <= bv + (avg - bv) * 0.2);
  const ratio = (Math.min(...dark.map((c2) => c2.i)) + Math.max(...dark.map((c2) => c2.i))) / 2 / w;
  // 綴じ目の影は上から下まで途切れずに続く（文字の行は途切れ途切れ）
  const cont = Math.max(...dark.map((c2) => c2.cont));
  const found = bv < avg * 0.93 && cont > 0.75;
  return { ratio: found ? ratio : 0.5, found };
}

// 90°単位で回転したキャンバスを返す（deg：90 = 右回り、-90 = 左回り、180）
export function rotateCanvas(src, deg) {
  const d = ((deg % 360) + 360) % 360;
  if (!d) return src;
  const c = document.createElement('canvas');
  const swap = d === 90 || d === 270;
  c.width = swap ? src.height : src.width;
  c.height = swap ? src.width : src.height;
  const x = c.getContext('2d');
  x.translate(c.width / 2, c.height / 2);
  x.rotate((d * Math.PI) / 180);
  x.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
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

// PDFを開く
export async function openPdf(file) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  return withTimeout(pdfjs.getDocument({ data, isEvalSupported: false }).promise, 60000);
}

// PDFの1ページを画像（キャンバス）にする。longSide = 長い辺のピクセル数
export async function renderPdfPage(doc, n, longSide = 2400) {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(4, longSide / Math.max(base.width, base.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  page.cleanup();
  return canvas;
}

// 最初のページから、向きと「見開きかどうか」の初期値を推測する
//  横長＋綴じ目あり → 見開き（左右に分ける）
//  横長＋綴じ目なし → 本の1ページが横向きに入っている（左に90°回して1ページずつ）
export function guessLayout(canvas) {
  if (canvas.width <= canvas.height * 1.15) return { rotate: 0, split: false };
  return findGutter(canvas).found ? { rotate: 0, split: true } : { rotate: -90, split: false };
}

/**
 * 開いたPDFを本として保存する
 * opts: { name, dir: 'rtl' | 'ltr', shelfId, order, rotate: 0 | 90 | -90 | 180, split: boolean }
 */
export async function importPdf(doc, opts, onProgress) {
  const now = Date.now();
  const book = {
    id: uid(),
    kind: 'scan',
    name: opts.name,
    color: '#5d4037',
    dir: opts.dir,
    spreadOffset: 0,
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
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const canvas = rotateCanvas(await renderPdfPage(doc, n), opts.rotate || 0);
      const parts = [];
      if (opts.split && canvas.width > canvas.height) {
        const gx = Math.round(canvas.width * findGutter(canvas).ratio);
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
    await db.deleteNotebook(book).catch(() => {}); // 途中で失敗したら保存した分を片付ける
    throw e;
  } finally {
    doc.destroy();
  }
  const first = readingOrder(recs, book.dir)[0];
  if (first) book.coverImage = await thumbnail(first.blob);
  await createPagesForScans(book, recs); // 本を保存（各ページ＝スキャンを下敷きにしたノートのページ）
  return book;
}

/* ---------- 本のページ＝「スキャン画像を下敷きにしたノートのページ」 ---------- */
// こうしておくと、ノートの道具（ペン・消しゴム・図形・写真・ページの差し込み）がそのまま使える

async function createPagesForScans(book, recs) {
  const now = Date.now();
  const pages = readingOrder(recs, book.dir).map((r) => ({
    id: uid(),
    notebookId: book.id,
    paper: 'blank',
    strokes: [],
    images: [],
    scanId: r.id,
    scanSrc: r.src,
    scanHalf: r.half,
    createdAt: now,
  }));
  for (const p of pages) await db.put('pages', p);
  book.pageIds = pages.map((p) => p.id);
  book.pageCount = pages.length;
  await db.put('notebooks', book);
  return pages;
}

// 本のページ一覧を返す。以前の形式（ページ情報なし）の本は、ここで自動的に変換する
export async function ensureBookPages(book) {
  if (!book.pageIds || !book.pageIds.length) {
    const recs = await db.scansOf(book.id);
    return createPagesForScans(book, recs);
  }
  const list = await db.pagesOf(book.id);
  const byId = new Map(list.map((p) => [p.id, p]));
  return book.pageIds.map((id) => byId.get(id)).filter(Boolean);
}

// 開き方（右開き⇔左開き）を切り替える：同じ見開きから分けた左右のページの順番を入れ替える
export async function toggleBookDir(book, pages) {
  book.dir = book.dir === 'rtl' ? 'ltr' : 'rtl';
  const out = pages.slice();
  for (let i = 0; i < out.length - 1; i++) {
    const a = out[i];
    const b = out[i + 1];
    if (a.scanId && b.scanId && a.scanSrc === b.scanSrc && a.scanHalf !== 'F' && b.scanHalf !== 'F' && a.scanHalf !== b.scanHalf) {
      out[i] = b;
      out[i + 1] = a;
      i++;
    }
  }
  book.pageIds = out.map((p) => p.id);
  await db.put('notebooks', book);
  return out;
}
