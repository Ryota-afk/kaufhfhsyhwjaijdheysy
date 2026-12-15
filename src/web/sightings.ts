// 環境の入力の画面（docs/plan.md の EV-10）。SNS などで見かけた構築（6匹）か、流行っているポケモン1匹（分かれば持ち物・技も）を入れる。
// 保存すると、ブラウザ（localStorage）と、合い鍵があればリポジトリ（data/env/sightings/<id>.json）の両方に書く。
// 毎日の裏の計算（env.yml）が、構築の集まりに足し、種族の使われ方を上げる（src/env/sightings.ts）。
import { putFile } from '../party/github.ts';
import { checkSighting, SIGHT_DAYS, MON_RANK, TEAM_RANK, MON_TEAMS, type Sighting, type SightingMon } from '../env/sightings.ts';

const base = import.meta.env.BASE_URL;
const app = document.getElementById('app')!;
const KEY_TOKEN = 'champions.githubToken';
const KEY_LIST = 'champions.sightings';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const kata = (s: string) => s.replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/[\s　]/g, '');
function esc(s: string) { return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!)); }
function getToken(): string { try { return localStorage.getItem(KEY_TOKEN) ?? ''; } catch { return ''; } }
type Saved = Sighting & { repo: boolean };
function loadList(): Saved[] { try { return JSON.parse(localStorage.getItem(KEY_LIST) ?? '[]'); } catch { return []; } }
function storeList(l: Saved[]) { try { localStorage.setItem(KEY_LIST, JSON.stringify(l)); } catch { /* 保存できない環境 */ } }

// 名前：種族は構築の集まりで使える種族（data/meta/pool.json）だけ。持ち物・技は名前の表（data/names/ja.json）から
let jaNames: { species: Record<string, string>; moves: Record<string, string>; items: Record<string, string>; speciesAliases?: Record<string, string[]> };
const species = new Map<string, string>();   // id → 英語名
const look = { species: new Map<string, string>(), items: new Map<string, string>(), moves: new Map<string, string>() };   // 入力（カタカナ・id）→ id
const jaOf = (kind: 'species' | 'items' | 'moves', id: string) => jaNames[kind]?.[id] ?? id;
function find(kind: 'species' | 'items' | 'moves', text: string): string {
  const t = text.trim(); if (!t) return '';
  return look[kind].get(kata(t)) ?? look[kind].get(toID(t)) ?? '';
}

let kind: 'team' | 'mon' = 'mon';
let message = '';

function monRow(i: number, withDetails: boolean) {
  return `<div class="box mon" data-i="${i}">
    <p><label>${kind === 'team' ? `${i + 1}匹目` : 'ポケモン'} <input class="f-species" list="dl-species"></label></p>
    ${withDetails ? `<p><label>持ち物（分かれば） <input class="f-item" list="dl-items"></label></p>
    <p>技（分かれば）${[0, 1, 2, 3].map(k => `<input class="f-move" data-k="${k}" list="dl-moves" size="10">`).join(' ')}</p>` : ''}
  </div>`;
}

function render() {
  const list = loadList().slice().reverse();
  const token = getToken();
  app.innerHTML = `
  <section class="box">
    <p>SNS などで見かけた構築か、流行っているポケモンを入れると、毎日の裏の計算（日本時間 7:41）で、環境の見積もりに足します。</p>
    <ul class="muted">
      <li>ポケモン1匹：そのポケモンを含む構築を${MON_TEAMS}個作って集まりに足し、そのポケモンの使われ方を少なくとも使用率${MON_RANK}位の割合まで上げます。</li>
      <li>構築（6匹）：その6匹を集まりに足し、6匹の使われ方を少なくとも使用率${TEAM_RANK}位の割合まで上げます。</li>
      <li>使われ方を上げるのは、入れた日から${SIGHT_DAYS}日だけです。</li>
    </ul>
    <p>${token ? 'リポジトリにも保存します（合い鍵はパーティの入力の画面で設定したもの）。' : '<span class="warn">合い鍵がないので、このブラウザの中だけに保存します。裏の計算に届けるには、パーティの入力の画面で合い鍵を設定してください。</span>'}</p>
  </section>
  <section class="box">
    <p class="row">
      <label class="btn"><input type="radio" name="kind" value="mon" ${kind === 'mon' ? 'checked' : ''}> 流行っているポケモン1匹</label>
      <label class="btn"><input type="radio" name="kind" value="team" ${kind === 'team' ? 'checked' : ''}> 構築（6匹）</label>
    </p>
    <div class="mons">${kind === 'mon' ? monRow(0, true) : [0, 1, 2, 3, 4, 5].map(i => monRow(i, true)).join('')}</div>
    <p><label>見かけた場所の URL（あれば。文章は貼らないでください） <input id="f-url" type="url" size="40"></label></p>
    <p><button id="save" class="primary">保存</button> <span id="msg">${esc(message)}</span></p>
  </section>
  <section class="box">
    <h2>このブラウザで入れたもの</h2>
    ${list.length ? `<table><thead><tr><th>日付</th><th>種類</th><th>ポケモン</th><th>保存先</th></tr></thead><tbody>${list.map(s => `<tr>
      <td>${esc(s.date)}</td><td>${s.kind === 'mon' ? '1匹' : '構築'}</td>
      <td>${s.mons.map(m => esc(jaOf('species', toID(m.species))) + (m.item ? `（${esc(jaOf('items', toID(m.item)))}）` : '')).join('・')}</td>
      <td>${s.repo ? 'リポジトリ' : 'このブラウザだけ'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">まだありません。</p>'}
  </section>
  <datalist id="dl-species">${[...species.keys()].map(id => `<option value="${esc(jaOf('species', id))}">`).join('')}</datalist>
  <datalist id="dl-items">${Object.values(jaNames.items).map(n => `<option value="${esc(n)}">`).join('')}</datalist>
  <datalist id="dl-moves">${Object.values(jaNames.moves).map(n => `<option value="${esc(n)}">`).join('')}</datalist>`;
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=kind]')) r.onchange = () => { kind = r.value as 'team' | 'mon'; message = ''; render(); };
  document.getElementById('save')!.onclick = () => { save().catch(e => { message = `エラー：${e?.message ?? e}`; render(); }); };
}

/** 入力欄から Sighting を作る。分からない名前があれば、理由の一覧を返す */
function readForm(): { s: Sighting | null; problems: string[] } {
  const problems: string[] = [];
  const mons: SightingMon[] = [];
  for (const box of document.querySelectorAll<HTMLElement>('.mon')) {
    const n = Number(box.dataset.i) + 1;
    const label = kind === 'team' ? `${n}匹目：` : '';
    const spText = box.querySelector<HTMLInputElement>('.f-species')!.value;
    const sp = find('species', spText);
    if (!spText.trim()) { problems.push(`${label}ポケモンが入っていません`); continue; }
    if (!sp) { problems.push(`${label}ポケモン「${spText}」が分かりません（今の形式で使えるポケモンだけ入れられます）`); continue; }
    const m: SightingMon = { species: species.get(sp)! };
    const itText = box.querySelector<HTMLInputElement>('.f-item')?.value ?? '';
    if (itText.trim()) { const it = find('items', itText); if (it) m.item = it; else problems.push(`${label}持ち物「${itText}」が分かりません`); }
    const mv: string[] = [];
    for (const inp of box.querySelectorAll<HTMLInputElement>('.f-move')) {
      if (!inp.value.trim()) continue;
      const id = find('moves', inp.value);
      if (id) mv.push(id); else problems.push(`${label}技「${inp.value}」が分かりません`);
    }
    if (mv.length) m.moves = mv;
    mons.push(m);
  }
  if (problems.length) return { s: null, problems };
  const now = new Date(Date.now() + 9 * 3600 * 1000);   // 日本時間
  const date = now.toISOString().slice(0, 10);
  const id = `s${now.toISOString().replace(/\D/g, '').slice(0, 14)}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
  const url = (document.getElementById('f-url') as HTMLInputElement).value.trim();
  const s: Sighting = { id, date, kind, mons, ...(url ? { url } : {}) };
  const why = checkSighting(s);
  return why ? { s: null, problems: [why] } : { s, problems: [] };
}

async function save() {
  const { s, problems } = readForm();
  if (!s) { message = problems.join('／'); document.getElementById('msg')!.textContent = message; return; }
  const list = loadList();
  const saved: Saved = { ...s, repo: false };
  list.push(saved); storeList(list);
  const token = getToken();
  if (!token) { message = 'このブラウザに保存しました（合い鍵がないので、リポジトリには書き込んでいません）。'; render(); return; }
  message = 'このブラウザに保存しました。リポジトリに書き込み中…'; render();
  try {
    await putFile(token, `data/env/sightings/${s.id}.json`, JSON.stringify(s, null, 1) + '\n', `環境の入力：${s.mons.map(m => jaOf('species', toID(m.species))).join('・')}`);
    saved.repo = true; storeList(list);
    message = 'このブラウザとリポジトリに保存しました。次の裏の計算から使います。';
  } catch (e: any) {
    message = `このブラウザには保存しました。リポジトリへの書き込みは失敗しました：${e.message}`;
  }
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
    look.species.set(id, id);
    const j = jaNames.species[id]; if (j) look.species.set(kata(j), id);
    for (const a of jaNames.speciesAliases?.[id] ?? []) look.species.set(kata(a), id);
  }
  for (const k of ['items', 'moves'] as const) for (const [id, j] of Object.entries(jaNames[k])) { look[k].set(id, id); look[k].set(kata(j), id); }
  render();
}
main().catch(e => { app.innerHTML = `<p>エラー：${esc(String(e?.message ?? e))}</p>`; });
