// アイコンの登録の画面（docs/plan.md の EV-9）。ランクバトルの画面のスクリーンショット（チームの欄に6匹のアイコン）を選び、
// 6匹の名前を左から順に入れ、6匹のアイコンの真ん中を左から順に押す。
// 保存すると、6匹のアイコンの切り抜き（64×64）と、押した場所（画像の幅・高さに対する割合）を data/env/icons/<id>.json に書く。
// 裏の計算（tools/env/icons.py）が、これを見本にして Bluesky の画像のアイコンを照合する。画像そのものは保存しない。
import { putFile } from '../party/github.ts';

const base = import.meta.env.BASE_URL;
const app = document.getElementById('app')!;
const KEY_TOKEN = 'champions.githubToken';
const SIZE = 64;
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const kata = (s: string) => s.replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/[\s　]/g, '');
function esc(s: string) { return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!)); }
function getToken(): string { try { return localStorage.getItem(KEY_TOKEN) ?? ''; } catch { return ''; } }

let jaNames: { species: Record<string, string>; speciesAliases?: Record<string, string[]> };
const species = new Map<string, string>();   // id → 英語名
const look = new Map<string, string>();      // 入力 → id
let img: HTMLImageElement | null = null;
let taps: { x: number; y: number }[] = [];   // 画像の画素の位置
let message = '';
let names: string[] = ['', '', '', '', '', ''];

/** 押した位置の間の平均の幅から、切り抜く大きさ（正方形の一辺、画素）を決める。隣どうしの間の0.9倍 */
export function cropSide(t: { x: number; y: number }[]): number {
  let d = 0; for (let i = 1; i < t.length; i++) d += Math.hypot(t[i].x - t[i - 1].x, t[i].y - t[i - 1].y);
  return 0.9 * d / Math.max(1, t.length - 1);
}

function render() {
  const token = getToken();
  app.innerHTML = `
  <section class="box">
    <p>ランクバトルの画面（チームの欄に6匹のアイコンが並ぶ画面）のスクリーンショットを選び、6匹の名前を左から順に入れて、画像の上で6匹のアイコンの真ん中を左から順に押してください。</p>
    <p class="muted">保存するのは、6匹のアイコンの切り抜き（${SIZE}×${SIZE}）と押した場所だけです。画像そのものは保存しません。集まったアイコンを見本にして、Bluesky の画像の6匹を読みます。</p>
    <p>${token ? 'リポジトリにも保存します。' : '<span class="warn">合い鍵がありません。パーティの入力の画面で合い鍵を設定してください。</span>'}</p>
  </section>
  <section class="box">
    <p><input type="file" id="file" accept="image/*"></p>
    <p class="row">${names.map((n, i) => `<label>${i + 1}匹目 <input class="f-name" data-i="${i}" list="dl-species" value="${esc(n)}" size="12"></label>`).join(' ')}</p>
    <p>押した数：${taps.length} / 6 <button id="undo" ${taps.length ? '' : 'disabled'}>1つ戻す</button></p>
    <div style="overflow:auto"><canvas id="cv" style="max-width:100%;cursor:crosshair"></canvas></div>
    <div id="crops" class="row"></div>
    <p><button id="save" class="primary" ${taps.length === 6 && img ? '' : 'disabled'}>保存</button> <span id="msg">${esc(message)}</span></p>
  </section>
  <datalist id="dl-species">${[...species.keys()].map(id => `<option value="${esc(jaNames.species[id] ?? id)}">`).join('')}</datalist>`;
  for (const inp of document.querySelectorAll<HTMLInputElement>('.f-name')) inp.oninput = () => { names[Number(inp.dataset.i)] = inp.value; };
  (document.getElementById('file') as HTMLInputElement).onchange = ev => {
    const f = (ev.target as HTMLInputElement).files?.[0]; if (!f) return;
    const im = new Image();
    im.onload = () => { img = im; taps = []; message = ''; render(); };
    im.src = URL.createObjectURL(f);
  };
  document.getElementById('undo')!.onclick = () => { taps.pop(); render(); };
  document.getElementById('save')!.onclick = () => { save().catch(e => { message = `エラー：${e?.message ?? e}`; render(); }); };
  draw();
}

function draw() {
  const cv = document.getElementById('cv') as HTMLCanvasElement;
  if (!img) { cv.width = 0; cv.height = 0; return; }
  cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  const g = cv.getContext('2d')!;
  g.drawImage(img, 0, 0);
  const side = taps.length >= 2 ? cropSide(taps) : 0;
  g.lineWidth = Math.max(2, img.naturalWidth / 400); g.strokeStyle = '#e11d48'; g.fillStyle = '#e11d48';
  g.font = `${Math.max(14, img.naturalWidth / 50)}px sans-serif`;
  taps.forEach((t, i) => {
    g.beginPath(); g.arc(t.x, t.y, g.lineWidth * 2, 0, Math.PI * 2); g.fill();
    g.fillText(String(i + 1), t.x + 6, t.y - 6);
    if (side) g.strokeRect(t.x - side / 2, t.y - side / 2, side, side);
  });
  cv.onclick = ev => {
    if (taps.length >= 6) return;
    const r = cv.getBoundingClientRect();
    taps.push({ x: (ev.clientX - r.left) * cv.width / r.width, y: (ev.clientY - r.top) * cv.height / r.height });
    render();
  };
  const crops = document.getElementById('crops')!;
  crops.innerHTML = '';
  if (taps.length >= 2) for (const u of cutAll()) { const im = new Image(); im.src = u; im.width = SIZE; im.height = SIZE; crops.appendChild(im); }
}

/** 押した場所ごとに、正方形に切り抜いて SIZE×SIZE にした PNG（data URL） */
function cutAll(): string[] {
  const side = cropSide(taps);
  return taps.map(t => {
    const c = document.createElement('canvas'); c.width = SIZE; c.height = SIZE;
    c.getContext('2d')!.drawImage(img!, t.x - side / 2, t.y - side / 2, side, side, 0, 0, SIZE, SIZE);
    return c.toDataURL('image/png');
  });
}

async function save() {
  const ids = names.map(n => look.get(kata(n.trim())) ?? look.get(toID(n)) ?? '');
  const bad = names.map((n, i) => ids[i] ? '' : `${i + 1}匹目「${n || '（空）'}」`).filter(Boolean);
  if (bad.length) { message = `名前が分かりません：${bad.join('、')}`; document.getElementById('msg')!.textContent = message; return; }
  if (new Set(ids).size !== 6) { message = '同じポケモンが2匹います'; document.getElementById('msg')!.textContent = message; return; }
  const token = getToken();
  if (!token) { message = '合い鍵がないので保存できません。'; render(); return; }
  const W = img!.naturalWidth, H = img!.naturalHeight;
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  const id = `i${now.toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const pngs = cutAll();
  const doc = {
    id, date: now.toISOString().slice(0, 10), width: W, height: H,
    // 押した場所（幅・高さに対する割合）と切り抜きの一辺（幅に対する割合）。裏の計算が、同じ縦横の比の画像で同じ場所を切り抜くのに使う
    taps: taps.map(t => [Number((t.x / W).toFixed(4)), Number((t.y / H).toFixed(4))]), side: Number((cropSide(taps) / W).toFixed(4)),
    mons: ids.map((sp, i) => ({ species: species.get(sp)!, png: pngs[i].replace(/^data:image\/png;base64,/, '') })),
  };
  message = 'リポジトリに書き込み中…'; render();
  await putFile(token, `data/env/icons/${id}.json`, JSON.stringify(doc) + '\n', `アイコンの登録：${ids.map(x => jaNames.species[x] ?? x).join('・')}`);
  message = `保存しました（${ids.map(x => jaNames.species[x] ?? x).join('・')}）。続けて次の画像を選べます。`;
  img = null; taps = []; names = ['', '', '', '', '', ''];
  render();
}

async function main() {
  const [n, pool] = await Promise.all([
    fetch(`${base}data/names/ja.json`).then(r => r.json()),
    fetch(`${base}data/meta/pool.json`).then(r => r.json()),
  ]);
  jaNames = n;
  for (const s of pool.sets as { species: string }[]) species.set(toID(s.species), s.species);
  for (const id of species.keys()) {
    look.set(id, id);
    const j = jaNames.species[id]; if (j) look.set(kata(j), id);
    for (const a of jaNames.speciesAliases?.[id] ?? []) look.set(kata(a), id);
  }
  render();
}
main().catch(e => { app.innerHTML = `<p>エラー：${esc(String(e?.message ?? e))}</p>`; });
