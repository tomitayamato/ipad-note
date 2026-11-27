// スキャンした本のリーダー：縦向き = 1ページ / 横向き = 見開き、スワイプでページ送り（漫画アプリのように）
import { db } from './db.js';
import { $, el, toast, showMenu } from './ui.js';
import { ensureBookPages, toggleBookDir } from './scan.js';
import { PAGE_W, PAGE_H, renderPage, preloadImages } from './render.js';

const viewEl = $('#reader-view');
const stageEl = $('#reader-stage');
const track = $('#reader-track');

let book = null;
let order = []; // 読む順番に並べたページ（ノートのページ：スキャンの下敷き＋書き込み、または差し込んだメモ）
let pos = 0; // 今表示している最初のページ（order の位置）
let spread = false; // 見開き表示か
let hooks = {};
let isOpen = false;
const urls = new Map(); // ページID → 画像URL（Promise）

/* ---------- 開く・閉じる ---------- */
export async function openReader(b, opts) {
  book = b;
  hooks = opts;
  order = await ensureBookPages(book);
  isOpen = true;
  $('#reader-title').textContent = book.name;
  viewEl.classList.remove('immersive');
  updateDirButton();
  spread = isLandscape();
  pos = startOf(Math.min(book.lastPage || 0, Math.max(0, order.length - 1)));
  render();
}

export function closeReader() {
  if (!isOpen) return;
  isOpen = false;
  save();
  for (const p of urls.values()) p.then((u) => u && URL.revokeObjectURL(u));
  urls.clear();
  track.innerHTML = '';
}

function save() {
  book.lastPage = pos;
  db.put('notebooks', book).catch(console.error);
}

/* ---------- 表示 ---------- */
const isLandscape = () => stageEl.clientWidth > stageEl.clientHeight;
// 見開きの組み合わせ：spreadOffset = 1 なら最初のページだけ1枚で、以降 (2,3)(4,5)… の組
const off = () => (spread ? book.spreadOffset || 0 : 0);
// p を含む表示単位（1ページ or 見開き）の先頭
function startOf(p) {
  if (!spread) return p;
  const o = off();
  if (o && p === 0) return 0;
  return p - (((p - o) % 2) + 2) % 2;
}
// s から始まる表示単位のページ数
const lenAt = (s) => (!spread || (off() && s === 0) ? 1 : 2);
const nextStart = (s) => s + lenAt(s);
const prevStart = (s) => (s <= 0 ? -1 : startOf(s - 1));
// 「次のページ」が画面のどちら側から来るか：右開き = 左側 / 左開き = 右側
const nextSide = () => (book.dir === 'rtl' ? -1 : 1);

// ページの表示用画像。書き込みのないスキャンページはスキャン画像そのまま、
// 書き込みのあるページや差し込んだメモは、ノートと同じ描き方で画像にする
function urlFor(page) {
  let p = urls.get(page.id);
  if (!p) {
    p = (async () => {
      if (page.scanId && !page.strokes.length && !(page.images || []).length) {
        const rec = await db.get('scans', page.scanId);
        if (rec) return URL.createObjectURL(rec.blob);
      }
      await preloadImages([page]);
      const c = document.createElement('canvas');
      c.width = 1240;
      c.height = Math.round((1240 * PAGE_H) / PAGE_W);
      const x = c.getContext('2d');
      x.setTransform(1240 / PAGE_W, 0, 0, 1240 / PAGE_W, 0, 0);
      renderPage(x, page);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
      return URL.createObjectURL(blob);
    })().catch(() => null);
    urls.set(page.id, p);
  }
  return p;
}

function pageImg(page) {
  const img = el('img', { alt: '', draggable: 'false' });
  urlFor(page).then((u) => {
    if (u) img.src = u;
  });
  return img;
}

// 今のページから遠い画像は解放してメモリを節約
function trimUrls() {
  const keep = new Set(order.slice(Math.max(0, pos - 4), pos + 6).map((r) => r.id));
  for (const [id, p] of urls) {
    if (!keep.has(id)) {
      p.then((u) => u && URL.revokeObjectURL(u));
      urls.delete(id);
    }
  }
}

function slideFor(p) {
  const slide = el('div', { class: 'slide' });
  if (p < 0 || p >= order.length) {
    slide.append(el('div', { class: 'reader-end', text: p < 0 ? '最初のページです' : '最後のページです' }));
    return slide;
  }
  const list = order.slice(p, p + lenAt(p));
  if (list.length === 2) {
    slide.classList.add('two');
    // 右開きは「先のページ」が右側
    const visual = book.dir === 'rtl' ? [list[1], list[0]] : list;
    for (const pg of visual) slide.append(pageImg(pg));
  } else {
    slide.append(pageImg(list[0]));
  }
  return slide;
}

function render() {
  if (!isOpen) return;
  track.style.transition = 'none';
  track.style.transform = 'translateX(0)';
  track.innerHTML = '';
  const n = nextSide();
  const cur = slideFor(pos);
  const next = slideFor(nextStart(pos));
  const prev = slideFor(prevStart(pos));
  next.style.transform = `translateX(${n * 100}%)`;
  prev.style.transform = `translateX(${-n * 100}%)`;
  track.append(prev, cur, next);
  const total = order.length;
  const last = Math.min(nextStart(pos), total);
  $('#reader-num').textContent = total ? (last - pos === 2 ? `${pos + 1}-${last}` : `${pos + 1}`) + ` / ${total}` : '0 / 0';
  trimUrls();
}

// side = -1（左側のページへ）/ +1（右側のページへ）
function go(side) {
  const target = side === nextSide() ? nextStart(pos) : prevStart(pos);
  if (target < 0 || target >= order.length) {
    toast(target < 0 ? '最初のページです' : '最後のページです');
    return animateTo(0);
  }
  animateTo(-side, () => {
    pos = target;
    save();
    render();
  });
}

function animateTo(k, done) {
  const w = stageEl.clientWidth;
  track.style.transition = 'transform .28s cubic-bezier(.25,.7,.35,1)';
  track.style.transform = `translateX(${k * w}px)`;
  setTimeout(() => {
    if (done) done();
    else track.style.transition = 'none';
  }, 290);
}

/* ---------- 指の操作：スワイプでページ送り、左右をタップでもページ送り、中央タップでツールバーの表示切替 ---------- */
let drag = null;
stageEl.addEventListener('pointerdown', (e) => {
  if (drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
  try {
    stageEl.setPointerCapture(e.pointerId);
  } catch (_) {}
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), moved: false };
  track.style.transition = 'none';
});
stageEl.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const dx = e.clientX - drag.x;
  if (Math.abs(dx) > 8) drag.moved = true;
  if (drag.moved) track.style.transform = `translateX(${dx}px)`;
});
function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag;
  drag = null;
  const dx = e.clientX - d.x;
  const dy = e.clientY - d.y;
  const dt = performance.now() - d.t;
  const w = stageEl.clientWidth;
  if (!d.moved) {
    if (e.type === 'pointercancel' || dt > 500) return;
    const x = e.clientX - stageEl.getBoundingClientRect().left;
    if (x < w * 0.3) go(-1);
    else if (x > w * 0.7) go(1);
    else viewEl.classList.toggle('immersive'); // 中央タップでツールバーを隠す／出す
    return;
  }
  const flick = dt < 300 && Math.abs(dx) > 40;
  if (e.type !== 'pointercancel' && (Math.abs(dx) > w * 0.18 || flick) && Math.abs(dx) > Math.abs(dy)) {
    go(dx > 0 ? -1 : 1); // 指を右へ動かす = 左側のページが出てくる
  } else {
    animateTo(0);
  }
}
stageEl.addEventListener('pointerup', endDrag);
stageEl.addEventListener('pointercancel', endDrag);
for (const type of ['touchstart', 'touchmove']) {
  stageEl.addEventListener(type, (e) => e.preventDefault(), { passive: false });
}

document.addEventListener('keydown', (e) => {
  if (!isOpen || !$('#dialog').classList.contains('hidden')) return;
  if (e.key === 'ArrowLeft') go(-1);
  else if (e.key === 'ArrowRight') go(1);
});

// 向き（縦・横）が変わったら 1ページ ⇔ 見開き を切り替える
new ResizeObserver(() => {
  if (!isOpen) return;
  const s = isLandscape();
  if (s !== spread) {
    spread = s;
    pos = startOf(pos);
  }
  render();
}).observe(stageEl);

/* ---------- 開き方の切り替え ---------- */
function updateDirButton() {
  $('#reader-dir').textContent = book.dir === 'rtl' ? '右開き' : '左開き';
}

$('#reader-dir').addEventListener('click', async () => {
  const current = order[pos];
  order = await toggleBookDir(book, order);
  pos = startOf(Math.max(0, order.indexOf(current)));
  updateDirButton();
  save();
  render();
  toast(book.dir === 'rtl' ? '右開き（縦書き・漫画）にしました' : '左開き（横書き）にしました');
});

$('#reader-back').addEventListener('click', () => hooks.onExit && hooks.onExit());

// 書くモードへ：今のページをノートの編集画面で開く
$('#reader-write').addEventListener('click', () => {
  save();
  if (hooks.onWrite) hooks.onWrite(book, pos);
});

// 横向き（見開き）で、組み合わせが 3｜4 のようにずれている時に直す
$('#reader-more').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.right - 260, r.bottom + 6, [
    {
      label: '見開きの組み合わせを1ページずらす',
      action: () => {
        const current = order[pos];
        book.spreadOffset = book.spreadOffset ? 0 : 1;
        pos = startOf(Math.max(0, order.indexOf(current)));
        save();
        render();
        toast(spread ? '見開きの組み合わせを変えました' : '横向きにした時の見開きの組み合わせを変えました');
      },
    },
  ]);
});
