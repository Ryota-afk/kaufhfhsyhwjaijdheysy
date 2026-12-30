// 対戦中の画面：準備 → 毎ターンの入力 → 記録係（Worker）で盤面と推定を更新 → 探索（Worker を並べて25秒）で上位3手。
// 対戦の記録はブラウザに保存し、ページを開き直しても記録から当て直して戻る。終えたら data/logs/ にも書く（合い鍵があれば）。
import dexJson from '../engine/data/dex.json';
import type { BattleSetup, TurnInput, StartInput, VisibleState, ReplaceInput } from '../battle/analyze.ts';
import type { Position, StatusID, MonSet } from '../engine/position.ts';
import { SearchPool } from '../search/coordinator.ts';
import { putFile } from '../party/github.ts';
import { spotSolve } from '../select/spot.ts';
import { emptyStats, solveTable, allowedRows, estimate, SIZE, type TableStats } from '../select/table.ts';
import { BenchModel } from '../infer/bench.ts';
import { pickOf, indexOf as cellIndex, TABLE_FAINT } from '../select/cell.ts';
import { partyKey, plainSet } from '../select/key.ts';
import { alignOrder, permuteCols, addStats } from '../select/remap.ts';
import { predictCell } from '../select/model.ts';
import { likelySet } from '../select/likely.ts';
import { mergePriors } from '../learn/merge.ts';
import { applyMetaPrior, type MetaPrior } from '../meta/prior.ts';
import { DEFAULT_SETTINGS, type SearchSettings } from '../learn/decide.ts';
import { top3 } from '../search/mcts.ts';
import { pickCalibration, calibrateRows, type Calibration } from '../search/calibrate.ts';
import { remapIllusion } from '../battle/illusion.ts';
import { FORMAT } from '../format.ts';

const base = import.meta.env.BASE_URL;
const app = document.getElementById('app')!;
const KEY_BATTLE = 'champions.currentBattle', KEY_PARTIES = 'champions.parties', KEY_TOKEN = 'champions.githubToken', KEY_TIME = 'champions.searchMs', KEY_SELECT_TIME = 'champions.selectMs';
const dex: any = dexJson;
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const kata = (s: string) => s.replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/[\s　]/g, '');
const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const load = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const store = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* */ } };

// ---- 日本語名 ----
let ja: any;
const lookup: Record<string, Map<string, string>> = { species: new Map(), moves: new Map(), items: new Map(), abilities: new Map() };
const jn = (kind: string, id: string) => ja?.[kind]?.[toID(id)] ?? id;
function resolve(kind: string, text: string): string { const t = text.trim(); return t ? (lookup[kind].get(kata(t)) ?? lookup[kind].get(toID(t)) ?? '') : ''; }
const STATUS_JA: Record<string, string> = { '': 'なし', brn: 'やけど', par: 'まひ', psn: 'どく', tox: 'もうどく', slp: 'ねむり', frz: 'こおり' };
const BOOST_JA: Record<string, string> = { atk: 'こうげき', def: 'ぼうぎょ', spa: 'とくこう', spd: 'とくぼう', spe: 'すばやさ' };
const WEATHER_JA: Record<string, string> = { '': 'なし', raindance: 'あめ', sunnyday: 'にほんばれ', sandstorm: 'すなあらし', snowscape: 'ゆき' };
const TERRAIN_JA: Record<string, string> = { '': 'なし', electricterrain: 'エレキ', grassyterrain: 'グラス', mistyterrain: 'ミスト', psychicterrain: 'サイコ' };
const COND_JA: Record<string, string> = { stealthrock: 'ステルスロック', spikes: 'まきびし', toxicspikes: 'どくびし', stickyweb: 'ねばねばネット', reflect: 'リフレクター', lightscreen: 'ひかりのかべ', auroraveil: 'オーロラベール', tailwind: 'おいかぜ' };
const maxhp = (set: MonSet) => dex.species[toID(set.species)].baseStats.hp + set.evs.hp + 75;

// ---- 対戦の記録 ----
// shown：そのターンに画面が予想で入れた値の移り変わり（あとで「勝手に変わった」等を調べるため。当て直しには使わない）
interface BattleDoc { id: string; format?: string; partyName: string; setup: BattleSetup; start: StartInput; turns: { input: TurnInput; visible?: VisibleState; shown?: ShownLog[] }[]; startedAt: string; recs?: RecLog[] }
/** 画面に出したおすすめ（上位3手と勝率）。step：記録の手順（turns）がいくつの時点か（その後のターン、または死に出しのおすすめ）。同じ時点で計算し直したら置き換える */
interface RecLog { step: number; turn: number; faint: boolean; top: { choice: string; label: string; winRate: number; se: number; n: number; closeToNext?: boolean }[]; iters: number; ms: number; budget: number; calibrated?: boolean; at: string }
interface ShownLog { ms: number; acts?: any; how?: any; pred: { ourHps: number[]; ourActive: number; oppActive: number; oppHpPct: number; oppHps?: Record<number, number>; first?: string } | null; fields?: { ourHps: Record<number, string>; ourActive: string; oppActive: string; oppHp: string } }
// 今のターン（または死に出し）で、画面が予想で入れた値の移り変わり。記録するときに一緒に残す（最大20件）
let shownLog: ShownLog[] = [];
let shownT0 = 0;
const noteShown = (e: Omit<ShownLog, 'ms'>) => { if (shownLog.length < 20) shownLog.push({ ms: Math.round(performance.now() - shownT0), ...e }); };
let doc: BattleDoc | null = load<BattleDoc | null>(KEY_BATTLE, null);
let view: any = null;
let result: any = null;
// 探索の設定（AIどうしの比べで採用したもの。data/learn/settings.json。読めなければ最初の設定）
let searchSettings: SearchSettings = { ...DEFAULT_SETTINGS };
// 表示の勝率の補正（data/learn/calibration.json。今の探索の方式で採用したものだけ。なければ補正しない）
let calibration: Calibration | null = null;
let searching = false;
let message = '';

// ---- Worker ----
const analysis = new Worker(new URL('../engine/browser/analysis-worker.ts', import.meta.url), { type: 'module' });
// 記録係への問い合わせは1つずつ順番に（同時に2つ送ると、返事を取り違えるため）
let askChain: Promise<unknown> = Promise.resolve();
function ask(msg: any): Promise<any> {
  const p = askChain.then(() => new Promise((res, rej) => { analysis.onmessage = ev => ev.data.type === 'error' ? rej(new Error(ev.data.message)) : res(ev.data); analysis.postMessage(msg); }));
  askChain = p.catch(() => undefined);
  return p;
}
const pool = new SearchPool(Math.max(2, navigator.hardwareConcurrency || 2), () => new Worker(new URL('../engine/browser/search-worker.ts', import.meta.url), { type: 'module' }));

// ---- 準備の画面 ----
function partyList(): any[] { return load<any[]>(KEY_PARTIES, []).filter(p => p.mons?.filter((m: any) => m.species).length === 6); }
function renderSetup() {
  document.body.classList.remove('battle-mode');
  const parties = partyList();
  app.innerHTML = `
  <section class="box"><h2>対戦の準備</h2>
    ${parties.length ? '' : '<p class="warn">保存したパーティがありません。先に<a href="party.html">パーティの入力</a>で保存してください。</p>'}
    <p><label>こちらのパーティ <select id="s-party">${parties.map((p, i) => `<option value="${i}">${esc(p.name)}</option>`).join('')}</select></label></p>
    <div id="s-ours"></div>
    <h3>相手の6匹</h3>
    <div class="row">${[0, 1, 2, 3, 4, 5].map(i => `<input class="s-opp" data-i="${i}" list="dl-species" placeholder="${i + 1}匹目" size="12">`).join(' ')}</div>
    <datalist id="dl-species">${Object.entries(ja.species).map(([, v]) => `<option value="${esc(v as string)}">`).join('')}</datalist>
    <h3>選出のおすすめ</h3>
    <div id="s-select" class="muted">（こちらのパーティと相手の6匹を入れると、読み合いで釣り合う選出を計算します）</div>
    <p class="muted"><label>その場で計算する時間 <input id="s-time" type="number" min="0" max="85" value="${Math.round(selectBudget() / 1000)}" style="width:4em">秒</label>（保存した表がない相手のとき、その場の試合で補う時間。0ならすぐに出す）</p>
    <h3>相手の先発</h3>
    <div id="s-opplead" class="row muted">（相手の6匹を入れると選べます）</div>
    <p><label>先発の特性の発動（出たとき） <select id="s-oppab"><option value="">なし</option></select></label>
       <label>先発の持ち物（ふうせん・おみとおし等で見えたとき） <input id="s-oppitem" list="dl-items" size="12"></label></p>
    <datalist id="dl-items">${Object.values(ja.items).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist>
    <p><button id="s-start" class="primary">対戦を始める</button> <span class="warn" id="s-msg"></span></p>
  </section>`;
  const renderOurs = () => {
    const p = parties[Number((document.getElementById('s-party') as HTMLSelectElement).value)];
    document.getElementById('s-ours')!.innerHTML = p ? `<h3>こちらの選出（3匹を選び、先発を1匹選ぶ）</h3><table><tr><th>選ぶ</th><th>先発</th><th>ポケモン</th></tr>${p.mons.map((m: any, i: number) =>
      `<tr><td><input type="checkbox" class="s-pick" data-i="${i}"></td><td><input type="radio" name="s-lead" value="${i}"></td><td>${esc(jn('species', m.species))}</td></tr>`).join('')}</table>` : '';
  };
  const oppIds = () => [...document.querySelectorAll<HTMLInputElement>('.s-opp')].map(x => resolve('species', x.value));
  const trySelect = () => { const p = parties[Number((document.getElementById('s-party') as HTMLSelectElement).value)]; const ids = oppIds(); if (p && ids.every(Boolean)) computeSelection(p, ids).catch(e => { const el = document.getElementById('s-select'); if (el) el.innerHTML = `<p class="warn">選出を計算できませんでした：${esc(String(e?.message ?? e))}。3匹と先発は自分で選んでください。</p>`; }); };
  (document.getElementById('s-party') as HTMLSelectElement).onchange = () => { renderOurs(); lastIds = ''; renderLead(); };
  renderOurs();
  (document.getElementById('s-time') as HTMLInputElement).onchange = e => store(KEY_SELECT_TIME, Math.max(0, Math.min(85, Number((e.target as HTMLInputElement).value))) * 1000);
  // 6匹の名前が変わったときだけ作り直す（入力欄の確定の後で押した先発のボタンが消えないように）
  let lastIds = '';
  const renderLead = () => {
    const ids = oppIds();
    if (ids.join(',') === lastIds) return;
    lastIds = ids.join(',');
    trySelect();
    document.getElementById('s-opplead')!.innerHTML = ids.every(Boolean) ? ids.map((id, i) => `<label><input type="radio" name="s-opplead" value="${i}"> ${esc(jn('species', id))}</label>`).join(' ') : '（相手の6匹を入れると選べます）';
    document.querySelectorAll<HTMLInputElement>('input[name="s-opplead"]').forEach(r => r.onchange = () => {
      const sp = dex.species[ids[Number(r.value)]];
      document.getElementById('s-oppab')!.innerHTML = '<option value="">なし</option>' + [...new Set(Object.values(sp?.abilities ?? {}))].map((a: any) => `<option value="${toID(a)}">${esc(jn('abilities', a))}</option>`).join('');
    });
  };
  document.querySelectorAll<HTMLInputElement>('.s-opp').forEach(x => x.onchange = renderLead);
  document.getElementById('s-start')!.onclick = async () => {
    const msgEl = document.getElementById('s-msg')!;
    const p = parties[Number((document.getElementById('s-party') as HTMLSelectElement).value)];
    const picks = [...document.querySelectorAll<HTMLInputElement>('.s-pick')].filter(x => x.checked).map(x => Number(x.dataset.i));
    const lead = Number((document.querySelector('input[name="s-lead"]:checked') as HTMLInputElement | null)?.value ?? -1);
    const ids = oppIds();
    const oppLead = Number((document.querySelector('input[name="s-opplead"]:checked') as HTMLInputElement | null)?.value ?? -1);
    if (!p) { msgEl.textContent = 'パーティを選んでください。'; return; }
    if (picks.length !== 3) { msgEl.textContent = 'こちらの3匹を選んでください。'; return; }
    if (!picks.includes(lead)) { msgEl.textContent = '先発は、選んだ3匹の中から選んでください。'; return; }
    if (!ids.every(Boolean)) { msgEl.textContent = `相手の${ids.findIndex(x => !x) + 1}匹目の名前が分かりません。候補から選んでください。`; return; }
    if (oppLead < 0) { msgEl.textContent = '相手の先発を選んでください。'; return; }
    const ours: MonSet[] = picks.map(i => { const m = p.mons[i]; return { species: toID(m.species), item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.filter(Boolean).map(toID) }; });
    const oppItem = resolve('items', (document.getElementById('s-oppitem') as HTMLInputElement).value);
    doc = {
      id: 'b' + new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14),
      // どの形式（レギュレーション）で戦ったか。学習で、前の形式の記録の重みを下げるのに使う（2026-12-02）
      format: FORMAT,
      partyName: p.name,
      setup: { ours, ourLead: picks.indexOf(lead), oppSpecies: ids, ourTeamJa: p.mons.map((m: any) => jn('species', m.species)) },
      start: { oppLead, oppAbility: (document.getElementById('s-oppab') as HTMLSelectElement).value || undefined, oppItem: oppItem || undefined },
      turns: [], startedAt: new Date().toISOString(),
    };
    store(KEY_BATTLE, doc);
    // 選出の計算をやめ、その Worker を片づける（対戦中の探索に計算機を回す）
    selectGen++; selectWorkers?.forEach(w => w.terminate()); selectWorkers = null;
    await refresh();
  };
}

// ---- 選出のおすすめ ----
/** その場の試合で補う時間（既定0秒＝すぐに出す。i5-5300 では45秒でも約30試合で、おすすめがほとんど変わらないため。前の既定60秒が保存されていれば0にする） */
/** 対戦中の1ターンの計算時間（既定25秒。2026-12-02 利用者の決め事。前の既定10秒が保存されていれば25秒にする） */
function searchBudget(): number { const v = load<number>(KEY_TIME, 25000); return v === 10000 ? 25000 : v; }
function selectBudget(): number { const v = load<number>(KEY_SELECT_TIME, 0); return v === 60000 ? 0 : v; }
let selectGen = 0;
let selectWorkers: Worker[] | null = null;
let selectReady: Promise<void> | null = null;
/**
 * 相手の選出の傾向（上位構築の記事から。見つけた構築の使われ方 data/meta/prior.json があれば、種族の選出に入る割合はそれから。対戦中の記録係と同じ src/infer/bench.ts）を、選出の表の列（相手の3匹＋先発）の重みにする。
 * 記事には先発が書かれていないことが多いので、先発は3匹から同じ割合と仮定する（推定）。species は表の列の並びの相手の6匹。
 */
let benchModel: Promise<{ bm: BenchModel; from: 'env' | 'meta' | 'article' } | null> | null = null;
/** 選出の傾向の出どころ（画面の言葉を変える）：env＝今の環境（data/env/prior.json）、meta＝見つけた構築、article＝記事 */
let tendencyFrom: 'env' | 'meta' | 'article' = 'article';
/** 見つけた構築の使われ方（docs/plan.md の MT-4、data/meta/prior.json）。まだなければ null */
let metaPriorP: Promise<MetaPrior | null> | null = null;
const metaPrior = () => (metaPriorP ??= fetchJson(`${base}data/meta/prior.json`));
async function tendencyWeights(species: string[], ourJa: string[]): Promise<number[] | null> {
  benchModel ??= (async () => {
    const [teams, sels, learned, meta, env] = await Promise.all([fetchJson(`${base}data/seed/teams_m7.json`), fetchJson(`${base}data/seed/selections_m7.json`), fetchJson(`${base}data/priors/learned.json`), metaPrior(), fetchJson(`${base}data/env/prior.json`)]);
    // 今の環境から作った割合があればそれを、なければ見つけた構築の割合を使う（docs/plan.md の EV-7。対戦記録14件で、今の環境のほうが当たった）
    const rates = env?.rates ?? meta?.rates;
    return teams && sels ? { bm: new BenchModel(teams, sels, learned?.bench, rates), from: env?.rates ? 'env' : meta?.rates ? 'meta' : 'article' } : null;
  })();
  const got = await benchModel;
  if (!got) return null;
  const bm = got.bm;
  tendencyFrom = got.from;
  const w = new Array(SIZE).fill(0);
  for (const [k, v] of bm.prior(species, ourJa)) { const t = k.split(',').map(Number); for (const lead of t) w[cellIndex(t, lead)] += v / 3; }
  return w;
}

async function fetchJson(url: string): Promise<any> { try { const r = await fetch(url, { cache: 'no-cache' }); return r.ok ? await r.json() : null; } catch { return null; } }
function getSelectWorkers() {
  if (!selectWorkers) {
    selectWorkers = Array.from({ length: Math.max(2, navigator.hardwareConcurrency || 2) }, () => new Worker(new URL('../engine/browser/select-worker.ts', import.meta.url), { type: 'module' }));
    selectReady = Promise.all(selectWorkers.map(w => new Promise<void>(res => { w.onmessage = ev => { if (ev.data.type === 'ready') res(); }; }))).then(() => undefined);
  }
  return { workers: selectWorkers, ready: selectReady! };
}

/** 相手の6匹が決まったら：保存した表を読む。なければ近い構築からの見積もりと、その場の試合で補う。結果を出し、確率どおりにくじを引いて準備欄に入れる。 */
async function computeSelection(p: any, ids: string[]) {
  const tStart = performance.now();
  const gen = ++selectGen;
  const el = document.getElementById('s-select');
  if (!el) return;
  el.className = '';
  el.innerHTML = '<p>選出を計算しています…</p>';
  const key = partyKey(p.mons);
  const ours = p.mons.map(plainSet);
  const index = await fetchJson(`${base}data/precomputed/index.json`);
  const sorted = [...ids].sort().join(',');
  // 同じ6匹の表が複数のシーズンにあれば、新しいシーズンのものを使う
  const seasonNo = (x: string) => Number(String(x ?? '').replace(/\D/g, '')) || 0;
  const entries = (index?.tables ?? []).filter((t: any) => t.party === p.id && t.partyKey === key && t.species.map(toID).sort().join(',') === sorted && t.games > 0)
    // 今の作り方（死に出しを探索で選ぶ）の表を先に、同じなら新しいシーズンを先に
    .sort((a: any, b: any) => Number(b.faint === TABLE_FAINT) - Number(a.faint === TABLE_FAINT) || seasonNo(b.season) - seasonNo(a.season));
  const entry = entries[0];
  const basis: string[] = [];
  let weakNote = '';
  let stats: TableStats = emptyStats(), species: string[] = ids, theirs: any[] = [];
  if (entry) {
    const saved = await fetchJson(`${base}data/precomputed/${entry.file}`);
    if (saved) {
      stats = { n: saved.n, w: saved.w }; species = saved.team.species;
      // 同じ6匹で型の違う環境の構築の表（画像から読んだ型の表など、EV-9b）があれば、試合を合わせる。相手の型はまだ分からないので、どちらの型もあり得るものとして扱う
      let games0 = saved.games;
      if (entry.season === 'env') for (const t of entries.slice(1).filter((t: any) => t.season === 'env' && t.faint === entry.faint)) {
        const more = await fetchJson(`${base}data/precomputed/${t.file}`);
        const order = more && alignOrder(more.team.species, species);
        if (order) { stats = addStats(stats, permuteCols({ n: more.n, w: more.w }, order)); games0 += more.games; }
      }
      basis.push(`保存した${(saved.ai?.faint ?? 'random') === TABLE_FAINT ? '' : '古い作り方の（死に出しが無作為の）'}表（${saved.team.season === 'meta' ? `裏の計算で見つけた構築 ${saved.team.rank}番` : saved.team.season === 'env' ? '環境を回す仕組みで集めた構築' : `${saved.team.season} ${saved.team.rank}位の構築`}、${games0}試合${saved.done ? '' : '、まだ途中'}）`);
    }
  }
  const model = await fetchJson(`${base}data/precomputed/${p.id}/model.json`);
  const prior = model && model.partyKey === key && model.tables > 0 ? (k: number) => predictCell(model, species, k) : undefined;
  if (gen !== selectGen) return;
  // こちらが選べる選び方：メガストーンを持つポケモンがちょうど1匹の組だけ（いなければ全部）
  const allowed = allowedRows(i => !!dex.items[toID(p.mons[i]?.item ?? '')]?.megaStone);
  let sol, games = 0, ms = 0;
  if (basis.length) {
    sol = solveTable(stats, prior, 0.01, allowed);
  } else {
    const priors = mergePriors(applyMetaPrior(await fetchJson(`${base}data/priors/sets.json`), await metaPrior()), await fetchJson(`${base}data/priors/learned.json`));
    theirs = ids.map(id => likelySet(priors?.species?.[id]));
    if (theirs.some(x => !x)) { el.innerHTML = `<p class="warn">型の候補がない相手がいるため、選出を計算できません：${esc(ids.filter((_, i) => !theirs[i]).map(id => jn('species', id)).join('、'))}</p>`; return; }
    basis.push(prior ? `近い構築からの見積もり（保存した${(model.faint ?? 'random') === TABLE_FAINT ? '' : '古い作り方の（死に出しが無作為の）'}表 ${model.tables}個・${model.games}試合から作った相性）` : '保存した表も近い構築の結果もありません（確率はあてになりません）');
    if (selectBudget() <= 0) { sol = solveTable(stats, prior, 0.01, allowed); }
    else {
    const { workers, ready } = getSelectWorkers();
    await ready;
    const free = [...workers];
    const waiting: ((w: Worker) => void)[] = [];
    const acquire = () => new Promise<Worker>(res => { const w = free.pop(); if (w) res(w); else waiting.push(res); });
    const release = (w: Worker) => { const f = waiting.shift(); if (f) f(w); else free.push(w); };
    const play = async (r: number, c: number, seed: number) => {
      const w = await acquire();
      try {
        return await new Promise<number>((res, rej) => { w.onmessage = ev => ev.data.type === 'game' ? res(ev.data.v) : rej(new Error(ev.data.message)); w.postMessage({ ours, theirs, r, c, iters: 100, seed }); });
      } finally { release(w); }
    };
    // 6匹を入れ終えた時点（computeSelection の始め）から数えて、決めた時間（既定45秒）の中に収める。
    // 打ちかけの試合が締め切りの後に終わる分（i5-5300 で1試合数秒の見込み）として3秒残す
    const timeMs = Math.max(3000, selectBudget() - (performance.now() - tStart) - 3000);
    el.innerHTML = `<p>選出を計算しています…（その場の試合：<span id="s-prog">0</span>、最大${Math.round(timeMs / 1000)}秒）</p>`;
    const r = await spotSolve({ stats, prior, timeMs, workers: workers.length, play, allowed, cancelled: () => gen !== selectGen,
      onProgress: g => { const pe = document.getElementById('s-prog'); if (pe && gen === selectGen) pe.textContent = String(g); } });
    sol = r.sol; games = r.games; ms = r.ms;
    if (games) basis.push(`その場の試合 ${games}（${(ms / 1000).toFixed(0)}秒）`);
    }
    if (prior) weakNote = weakSpecies(model, ids, games);
  }
  if (gen !== selectGen || !document.getElementById('s-select')) return;
  if (allowed) basis.push('こちらは、メガストーンを持つポケモンがちょうど1匹の組だけから選ぶ');
  // 相手のよくある選出（記事の傾向）に対する、各組の勝率
  const tw = await tendencyWeights(species, p.mons.map((m: any) => jn('species', m.species)));
  if (gen !== selectGen || !document.getElementById('s-select')) return;
  const A = tw ? estimate(stats, prior) : null;
  const vsTend = (k: number) => A && tw ? tw.reduce((acc, w, c) => acc + w * A[k][c], 0) : null;
  // こちらの確率の高い順。くじは確率どおりに引く
  const rows = sol.row.map((x: number, i: number) => ({ i, x })).filter((r: any) => r.x >= 0.005).sort((a: any, b: any) => b.x - a.x);
  const name = (k: number) => { const pk = pickOf(k); return pk.order.map((i, n) => esc(jn('species', p.mons[i].species)) + (n === 0 ? '（先発）' : '')).join('・'); };
  let u = Math.random() * rows.reduce((a: number, r: any) => a + r.x, 0), pick = rows[0].i;
  for (const r of rows) { u -= r.x; if (u <= 0) { pick = r.i; break; } }
  const pk = pickOf(pick);
  document.querySelectorAll<HTMLInputElement>('.s-pick').forEach(x => { x.checked = pk.trio.includes(Number(x.dataset.i)); });
  document.querySelectorAll<HTMLInputElement>('input[name="s-lead"]').forEach(x => { x.checked = Number(x.value) === pk.lead; });
  el.innerHTML = `<p><strong>くじの結果：${name(pick)}</strong>（準備欄に入れました。選び直してもかまいません）</p>
    <table><tr><th>選出（3匹）</th><th>確率</th><th>${{ env: '今の環境の傾向', meta: '見つけた構築の傾向', article: '記事の傾向' }[tendencyFrom]}に対する勝率</th></tr>${rows.map((r: any) => { const v = vsTend(r.i); return `<tr${r.i === pick ? ' class="hl"' : ''}><td>${name(r.i)}</td><td>${Math.round(r.x * 100)}%</td><td>${v === null ? '－' : `${Math.round(v * 100)}%`}</td></tr>`; }).join('')}</table>
    <p class="muted">${{ env: '今の環境の傾向に対する勝率：相手の6匹それぞれが選出に入る割合を、今の環境（ゲーム内の使用率に合わせた構築の集まり）での割合（上位構築の記事と同じ6匹のときは記事の選出）にして選出してきたときの勝率', meta: '見つけた構築の傾向に対する勝率：相手の6匹それぞれが選出に入る割合を、裏の計算で見つけた強い構築での割合（上位構築の記事と同じ6匹のときは記事の選出）にして選出してきたときの勝率', article: '記事の傾向に対する勝率：相手が上位構築の記事に多い選び方で選出してきたときの勝率' }[tendencyFrom]}（先発は3匹から同じ割合と仮定）。確率の列は、相手がこちらの確率を読んで最善に選ぶ前提の釣り合いの選び方。</p>
    ${weakNote}<p class="muted">釣り合いの勝率 ${Math.round(sol.value * 100)}%（相手がこちらの確率を読んで一番よい選出をしても、この勝率が見込める）。もとにしたもの：${basis.map(esc).join('、')}。</p>`;
}

/**
 * 相性の式（data/precomputed/<パーティ>/model.json）が見積もりに使えない、または当てにしにくい相手の種族の知らせ（EV-6b）。
 * 表に一度も出ていない種族は式の項が0（平均的な相手として扱う）。表が WEAK_TABLES 個未満の種族は見積もりが外れやすい。
 */
const WEAK_TABLES = 5;
function weakSpecies(model: any, ids: string[], games: number): string {
  const count = (id: string) => model.counts ? model.counts[id] ?? 0 : (model.W?.[id] ? WEAK_TABLES : 0);
  const none = ids.filter(id => count(id) === 0), few = ids.filter(id => count(id) > 0 && count(id) < WEAK_TABLES);
  if (!none.length && !few.length) return '';
  const nm = (id: string) => esc(jn('species', id));
  const parts: string[] = [];
  if (none.length) parts.push(`${none.map(nm).join('・')}は、保存した表に一度も出ていない種族です。見積もりでは平均的な相手として扱いました${games ? `（その場の試合 ${games} では、この種族も入れて打っています）` : '（その場の試合をしていないので、この種族の強さ・弱さは確率に入っていません）'}`);
  if (few.length) parts.push(`${few.map(id => `${nm(id)}（表${count(id)}個）`).join('・')}は、表が少ないので見積もりが外れやすいです`);
  return `<p class="warn">${parts.join('。')}。</p>`;
}

// ---- 対戦中の画面 ----
const ourSide = () => view.pos.sides[0], oppSide = () => view.pos.sides[1];
const ourActive = () => ourSide().active as number;
const oppActiveIdx = () => view.oppOrder[oppSide().active] as number;
/** 相手の6匹にイリュージョンを持てるポケモン（ゾロアーク等）がいて、倒れておらず、場のポケモンがそれ以外なら、「本当は○○だった」のボタン */
function illusionButtons(): string {
  if (!doc || !view) return '';
  const d = oppActiveIdx();
  const zs = doc.setup.oppSpecies.map((sp: string, i: number) => ({ sp, i })).filter(({ sp, i }: any) => i !== d && !view.opp[i]?.fainted &&
    Object.values(dex.species[toID(sp)]?.abilities ?? {}).includes('Illusion'));
  if (!zs.length) return '';
  return `<p class="muted">イリュージョン：${zs.map(({ sp, i }: any) => `<button class="b-illusion" data-z="${i}">場の相手は本当は${esc(jn('species', sp))}だった</button>`).join(' ')}（正体が分かったら、そのターンを記録する前に押す。場に出たときからの技・持ち物・ダメージを、そのポケモンのものとして当て直す。そのターンに化けて出てきてすぐ分かったときは押さずに、交代先をそのポケモンにして記録する）</p>`;
}
/**
 * 今の相手の場のポケモンに、タイプの相性で当たらない技か（ゴーストにかくとう技・ノーマル技、ひこうにじめん技等。Showdown のタイプ表で「効果がない」）。
 * 特性・持ち物による無効（ふゆう・ふうせん等）は見ない。こちらのきもったまは見る。
 */
function noEffect(choice: string): boolean {
  const [kind, num] = choice.split('>')[0].split(' ');
  if (kind !== 'move') return false;
  const us = ourSide(), ua = us.mons[us.active];
  const locked = ua.vol?.twoturn?.move ?? ua.vol?.lockedmove?.move;
  const mv = dex.moves[toID(locked ?? ua.set.moves[Number(num) - 1] ?? '')];
  if (!mv || mv.ignoreImmunity || (mv.category === 'Status' && toID(mv.name) !== 'thunderwave')) return false;
  const them = oppSide(), om = them.mons[them.active];
  let types: string[] | undefined = om.vol?.types;
  if (!types) {
    const st = om.mega ? dex.items[toID(om.set.item)]?.megaStone : null;
    const forme = st ? Object.entries(st).find(([k]) => toID(dex.species[toID(k)]?.baseSpecies ?? k) === toID(dex.species[toID(om.set.species)]?.baseSpecies ?? om.set.species))?.[1] as string : om.forme;
    types = dex.species[toID(forme ?? om.set.species)]?.types ?? [];
  }
  let ts: string[] = types ?? [];
  if (['scrappy', 'mindseye'].includes(toID(ua.set.ability)) && ['Normal', 'Fighting'].includes(mv.type)) ts = ts.filter(t => t !== 'Ghost');
  return ts.some(t => dex.types[t]?.[mv.type] === 3);
}
/** 画面に出す上位3手。タイプの相性で当たらない技（効果なし）は、ほかの手の後に並べる（2026-12-02。ゲンガーへのはどうだんが上に出ていた件） */
function displayTop(res: any): any[] {
  if (!res) return [];
  const allStats: any[] = res.ours ?? [];
  return calibrateRows(allStats.length ? [...top3(allStats.filter(x => !noEffect(x.choice))), ...top3(allStats.filter(x => noEffect(x.choice)))].slice(0, 3) : res.top ?? [], calibration);
}
/** 死に出しのおすすめ：探索の結果の「交代→○○」から、こちらの3匹の番号ごとの順位と勝率（倒れた場のポケモンの場面で、おすすめの表と同じ探索） */
function faintRecs(): Map<number, { rank: number; winRate: number; se: number }> {
  const out = new Map<number, { rank: number; winRate: number; se: number }>();
  if (!result || searching) return out;
  const us = ourSide(); const order = [us.active, ...[0, 1, 2].filter((x: number) => x !== us.active)];
  const sw = calibrateRows(top3((result.ours ?? []).filter((x: any) => x.choice.startsWith('switch '))), calibration);
  sw.forEach((x: any, k: number) => out.set(order[Number(x.choice.split(' ')[1]) - 1], { rank: k + 1, winRate: x.winRate, se: x.se }));
  return out;
}
function faintRecOf(i: number): string {
  const r = faintRecs().get(i);
  return r ? ` <small>${r.rank === 1 ? '<strong>おすすめ</strong> ' : ''}勝率${Math.round(r.winRate * 100)}%（±${Math.round(2 * r.se * 100)}）</small>` : '';
}
function faintRecLine(): string {
  if (searching) return '<p class="muted">交代先のおすすめを計算しています…</p>';
  const recs = [...faintRecs().entries()].sort((a, b) => a[1].rank - b[1].rank);
  if (!recs.length) return '';
  return `<p>交代先のおすすめ：${recs.map(([i, r]) => `${esc(jn('species', ourSide().mons[i].set.species))} ${Math.round(r.winRate * 100)}%`).join('／')}</p>`;
}
function choiceLabel(choice: string): string {
  const us = ourSide();
  // 交代技の手（「move 2>switch 3」）は「ボルトチェンジ→カバルドン」のように交代先もつける
  const [main, after] = choice.split('>');
  if (after) return `${choiceLabel(main)}→${jn('species', us.mons[[us.active, ...[0, 1, 2].filter((x: number) => x !== us.active)][Number(after.split(' ')[1]) - 1]].set.species)}`;
  const [kind, num, mega] = main.split(' ');
  if (kind === 'move') {
    // 技が固定されている（げきりん等・ためる技・反動）と、選べる手は「1番目の技」の1つだけになる（Showdown の要求）。名前は固定された技にする
    const v: any = us.mons[us.active].vol ?? {};
    if (v.recharge) return '反動で動けない';
    const locked = v.twoturn?.move ?? v.lockedmove?.move;
    if (locked) return jn('moves', locked);
    return `${jn('moves', us.mons[us.active].set.moves[Number(num) - 1])}${mega === 'mega' ? '（メガシンカ）' : ''}`;
  }
  const order = [us.active, ...[0, 1, 2].filter((x: number) => x !== us.active)];
  return `交代→${jn('species', us.mons[order[Number(num) - 1]].set.species)}`;
}
/** 場のポケモンの状態（アンコール・かなしばり・こだわりの固定等）を日本語で。技の名前はゲームの日本語名。 */
function volText(v?: any) {
  if (!v) return '';
  const mv = (m: string) => jn('moves', m);
  const out: string[] = [];
  if (v.encore) out.push(`アンコール（${mv(v.encore.move)}、残り${v.encore.turns}）`);
  if (v.disable) out.push(`かなしばり（${mv(v.disable.move)}、残り${v.disable.turns}）`);
  if (v.choicelock) out.push(`こだわり（${mv(v.choicelock)}）`);
  if (v.lockedmove) out.push(`${mv(v.lockedmove.move)}で固定`);
  if (v.twoturn) out.push(`${mv(v.twoturn.move)}をためている`);
  if (v.recharge) out.push('反動で次は動けない');
  if (v.taunt) out.push(`ちょうはつ（残り${v.taunt}）`);
  if (v.bound) out.push(`${mv(v.bound.move)}でしめつけ（残り${v.bound.turns}）`);
  if (v.substitute) out.push('みがわり');
  if (v.leechseed) out.push('やどりぎのタネ');
  if (v.confusion) out.push('こんらん');
  if (v.yawn) out.push('あくび');
  if (v.curse) out.push('のろい');
  if (v.focusenergy) out.push('きあいだめ');
  return out.join(' ');
}
/** 状態異常。ねむりは、残りの数えから「あと何ターン眠る見込みか」も出す（Showdown の数え。眠りの長さは乱数なので見込み）。 */
function statusText(m: any) {
  if (!m.status) return '';
  if (m.status === 'slp' && m.statusTime !== undefined) return `ねむり（あと${Math.max(0, m.statusTime - 1)}ターン眠る見込み）`;
  return STATUS_JA[m.status] ?? m.status;
}
const TURN_CONDS = ['reflect', 'lightscreen', 'auroraveil', 'tailwind'];
/** 場の状態（天気・フィールド・トリックルーム、両方の側のまきびし類・壁）と残りターン。 */
function fieldText() {
  const f = view.pos.field ?? {}, out: string[] = [];
  if (f.weather?.id) out.push(`${WEATHER_JA[f.weather.id] ?? f.weather.id}（残り${f.weather.turns}）`);
  if (f.terrain?.id) out.push(`${TERRAIN_JA[f.terrain.id] ?? f.terrain.id}フィールド（残り${f.terrain.turns}）`);
  if (f.trickroom) out.push(`トリックルーム（残り${f.trickroom}）`);
  const side = (c: any = {}) => Object.keys(COND_JA).filter(k => c[k]).map(k => TURN_CONDS.includes(k) ? `${COND_JA[k]}（残り${c[k]}）` : ['spikes', 'toxicspikes'].includes(k) ? `${COND_JA[k]}${c[k]}` : COND_JA[k]).join('・');
  const u = side(view.pos.sides[0].cond), t = side(view.pos.sides[1].cond);
  if (u) out.push(`こちらの場：${u}`);
  if (t) out.push(`相手の場：${t}`);
  return out.join(' ／ ');
}
function boostsText(b?: Record<string, number>) { return b ? Object.entries(b).filter(([, v]) => v).map(([k, v]) => `${BOOST_JA[k] ?? k}${v > 0 ? '+' : ''}${v}`).join(' ') : ''; }

/** おすすめの欄の中身（計算中・上位3手・時間）。計算の始めと終わりには、この欄だけを書き換える。
 * 3手は押せるカードにする。押すと、その手を「こちらの行動」（死に出しでは出したポケモン）として入れる（2026-12-04 利用者の承認） */
function resultHtml(): string {
  const top = displayTop(result);
  if (searching) return '<p>計算中…</p>';
  if (!top.length) return '<p class="muted">まだ計算していません。</p>';
  return `<div class="recs">${top.map((t: any, i: number) => {
      const pct = Math.round(t.winRate * 100);
      return `<button type="button" class="rec" data-choice="${esc(t.choice)}"><span class="no">${i + 1}</span><span class="mv">${esc(choiceLabel(t.choice))}${noEffect(t.choice) ? '<span class="warn">（効果なし）</span>' : ''}</span>
        <span class="wr">${pct}%<small>±${Math.round(2 * t.se * 100)}　試した回数 ${t.n}</small></span><span class="bar"><i style="width:${pct}%"></i></span><span class="chk">✓ これを選んだ</span></button>`;
    }).join('')}</div>
    <p>${top.some((t: any) => t.closeToNext) ? '<span class="warn">勝率の差が誤差より小さい手があります（どちらを選んでも大きくは変わらない見込み）。</span>' : ''}
    <span class="muted">並びは探索で試した回数の多い順（回数の多い手ほど勝率が確か）。<span id="r-time">再現 ${(result.prepMs / 1000).toFixed(1)}秒＋探索 ${(result.ms / 1000).toFixed(1)}秒（${result.iters}回）＝合計 ${(result.totalMs / 1000).toFixed(1)}秒</span></span></p>
    ${result.totalMs > result.budget + 50 ? `<p class="warn">合計が計算時間（${(result.budget / 1000).toFixed(0)}秒）を超えました。</p>` : ''}`;
}
/** おすすめの手（探索の選び方の文字列）を、入力のボタン（ラジオ）の名前と値にする。 */
function choiceToInput(choice: string): { name: string; value: string; mega?: boolean; pivot?: number } | null {
  const us = ourSide(); const order = [us.active, ...[0, 1, 2].filter((x: number) => x !== us.active)];
  const [main, after] = choice.split('>');
  const [kind, num, mega] = main.split(' ');
  if (document.querySelector('input[name="r-our"]')) return kind === 'switch' ? { name: 'r-our', value: String(order[Number(num) - 1]) } : null;
  if (kind === 'switch') return { name: 't-our', value: `switch ${order[Number(num) - 1]}` };
  if (kind === 'move') return { name: 't-our', value: `move ${Number(num) - 1}`, mega: mega === 'mega', ...(after ? { pivot: order[Number(after.split(' ')[1]) - 1] } : {}) };
  return null;
}
/** おすすめのカードの「これを選んだ」の印を、今の入力（こちらの行動）にそろえる。 */
function syncRecSel() {
  document.querySelectorAll<HTMLElement>('#result .rec').forEach(card => {
    const m = choiceToInput(card.dataset.choice ?? '');
    const el = m ? document.querySelector<HTMLInputElement>(`input[name="${m.name}"][value="${m.value}"]`) : null;
    let on = !!el?.checked;
    if (on && m!.mega !== undefined) on = !!(document.getElementById('t-ourmega') as HTMLInputElement | null)?.checked === m!.mega;
    if (on && m!.pivot !== undefined) on = !!document.querySelector<HTMLInputElement>(`input[name="t-pivot"][value="${m!.pivot}"]`)?.checked;
    card.classList.toggle('sel', on);
  });
}
/** おすすめのカードを押したとき：その手を入力に入れる（ボタンを押したのと同じ動き）。 */
function pickRec(choice: string) {
  const m = choiceToInput(choice);
  if (!m) return;
  const el = document.querySelector<HTMLInputElement>(`input[name="${m.name}"][value="${m.value}"]`);
  if (!el) return;
  const mg = document.getElementById('t-ourmega') as HTMLInputElement | null;
  if (mg && m.mega !== undefined && mg.checked !== m.mega) { mg.checked = m.mega; mg.dispatchEvent(new Event('change', { bubbles: true })); }
  el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true }));
  if (m.pivot !== undefined) { const pv = document.querySelector<HTMLInputElement>(`input[name="t-pivot"][value="${m.pivot}"]`); if (pv) { pv.checked = true; pv.dispatchEvent(new Event('change', { bubbles: true })); } }
  syncRecSel();
}
/** よく見える相手の持ち物（推定に出ていなくても、④にいつもボタンを出す）。 */
const COMMON_ITEMS = ['leftovers', 'lifeorb', 'rockyhelmet', 'focussash', 'airballoon', 'sitrusberry', 'choicescarf', 'choiceband', 'choicespecs'];
/** これまでのターン（右の列）：入れた内容を短い文にする。新しいターンが上。 */
function historyHtml(): string {
  if (!doc || !doc.turns.length) return '<p class="muted">まだありません。</p>';
  const ours = doc.setup.ours as MonSet[];
  const oName = (i: number) => jn('species', doc!.setup.oppSpecies[i]);
  const uName = (i: number) => jn('species', ours[i]?.species ?? '');
  let turnNo = 0, cur = (doc.setup as any).ourLead ?? 0;
  const rows = doc.turns.map((st: any) => {
    if (st.replace) {
      const r = st.replace as ReplaceInput;
      if (r.ourTo !== undefined) cur = r.ourTo;
      return `<div class="t"><b>交代</b>${r.ourTo !== undefined ? `こちら→${esc(uName(r.ourTo))}` : ''}${r.ourTo !== undefined && r.oppTo !== undefined ? '、' : ''}${r.oppTo !== undefined ? `相手→${esc(oName(r.oppTo))}${r.oppHpPct !== undefined ? ` ${r.oppHpPct}%` : ''}` : ''}</div>`;
    }
    turnNo++;
    const t = st.input as TurnInput;
    const ourAct = t.ours.kind === 'none' ? '動けなかった' : t.ours.kind === 'switch' ? `交代→${uName(t.ours.to)}` : jn('moves', ours[cur]?.moves?.[(t.ours as any).slot] ?? '');
    cur = t.after.ourActive;
    return `<div class="t"><b>${turnNo}</b>こちら ${esc(ourAct)} ／ 相手 ${esc(t.opp.kind === 'none' ? '動けなかった' : t.opp.kind === 'switch' ? `交代→${oName(t.opp.to)}` : jn('moves', t.opp.move))}${t.first ? `（先：${t.first === 'us' ? 'こちら' : '相手'}）` : ''}。
      後：相手 ${esc(oName(t.after.oppActive))} ${t.after.oppHpPct}%、こちら ${esc(uName(t.after.ourActive))} ${t.after.ourHp}${t.oppItem ? `。持ち物 ${esc(jn('items', t.oppItem))}` : ''}${t.oppAbility ? `。特性 ${esc(jn('abilities', t.oppAbility))}` : ''}</div>`;
  });
  return `<div class="hist-list">${rows.reverse().join('')}</div>`;
}
function renderBattle() {
  const us = ourSide(), them = oppSide();
  const ua = us.mons[us.active], oaIdx = oppActiveIdx(), oa = view.opp[oaIdx], oaMon = them.mons[them.active];
  const sum = view.summaries[oaIdx];
  const megaUsedUs = !!us.megaUsed, canMegaUs = !megaUsedUs && !!dex.items[ua.set.item]?.megaStone;
  // 相手がメガシンカしうるのは、まだメガシンカしていなくて、場のポケモンの種族にメガストーンがあるとき
  const oppSpId = toID(doc!.setup.oppSpecies[oaIdx]);
  const canMegaOpp = !them.megaUsed && !oaMon.mega && Object.values(dex.items).some((it: any) => it.megaStone && Object.keys(it.megaStone).some((k: string) => toID(k) === oppSpId || toID(k) === toID(dex.species[oppSpId]?.baseSpecies ?? '')));
  const oppAlive = view.opp.map((o: any, i: number) => ({ o, i })).filter((x: any) => !x.o.fainted);
  const pend: number[] = view.pending ?? [];
  const ourAlive = us.mons.filter((m: any) => m.hp > 0).length, oppFaintedN = view.opp.filter((o: any) => o.fainted).length;
  const ended = ourAlive === 0 || oppFaintedN >= 3;
  // 相手の技のボタン：見えた技を先に、続いて推定で多い技（合わせて最大6つ）
  const oppMoveBtns = [...new Set([...(sum?.revealed ?? []).map(toID), ...(sum?.moves ?? []).map((x: any) => toID(x.name))])].slice(0, 6);
  const revealedSet = new Set((sum?.revealed ?? []).map(toID));
  // 3列の配置（2026-12-04 利用者の承認）：左＝盤面（相手が上、こちらが下）、中央＝おすすめと入力（演出の順）、右＝これまでのターン。1920×950 で1画面に収める
  document.body.classList.add('battle-mode');
  const hpCls = (r: number) => r > 0.5 ? '' : r > 0.2 ? ' y' : ' r';
  const oppHpR = oa.hpPct / 100, ourHpR = ua.hp / maxhp(ua.set);
  const oppTags = [statusText({ ...oaMon, status: oa.status }), boostsText(oaMon.boosts), volText(oaMon.vol)].filter(Boolean);
  const ourTags = [statusText(ua), boostsText(ua.boosts), volText(ua.vol)].filter(Boolean);
  // 持ち物のボタン：推定に出ている持ち物（2%以上）と、場に出ると見えることが多い持ち物（いつも出す）
  const estItems = (sum?.items ?? []).filter((x: any) => x.name && x.p >= 0.02).slice(0, 6).map((x: any) => toID(x.name));
  const itemChips = [...new Set([...estItems, ...COMMON_ITEMS])].map(id => `<button type="button" class="chip" data-fill="t-oppitem" data-v="${esc(jn('items', id))}">${esc(jn('items', id))}${estItems.includes(id) ? '<small>推定</small>' : ''}</button>`).join('');
  const abChips = (sum?.abilities ?? []).filter((x: any) => x.name && x.p >= 0.02).slice(0, 4).map((x: any) => `<button type="button" class="chip" data-fill="t-oppab" data-v="${esc(jn('abilities', x.name))}">${esc(jn('abilities', x.name))}<small>推定</small></button>`).join('');
  app.innerHTML = `
  <div class="bt-head"><strong>ターン ${view.turn + 1}</strong><span>${esc(doc!.partyName)}</span><span class="muted">相手：${doc!.setup.oppSpecies.map((s: string) => esc(jn('species', s))).join('・')}</span><span class="grow"></span>
    <button id="b-search">計算し直す</button><button id="b-undo">1ターン取り消す</button><button id="b-end">対戦を終える（記録を保存）</button><button id="b-discard">保存せずに終える</button><a href="./">トップ</a></div>
  <div class="bt-grid">
  <div class="bt-col">
    <section class="box side"><h2>相手</h2>
      <div class="mon-line"><span class="mon-name">${esc(jn('species', view.pos.sides[1].mons[them.active].set.species))}</span><span class="mon-hp">${oa.hpPct}%</span></div>
      <div class="hpbar${hpCls(oppHpR)}"><i style="width:${Math.max(0, Math.min(100, oa.hpPct))}%"></i></div>
      ${oppTags.length ? `<div class="tags">${oppTags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
      ${sum ? `<div class="est">
        <div><b>持ち物</b>${sum.items.map((x: any) => `${esc(jn('items', x.name))} ${Math.round(x.p * 100)}%`).join('、')}</div>
        <div><b>特性</b>${sum.abilities.map((x: any) => `${esc(jn('abilities', x.name))} ${Math.round(x.p * 100)}%`).join('、')}</div>
        <div><b>技</b>${sum.moves.map((x: any) => revealedSet.has(toID(x.name)) ? `<u>${esc(jn('moves', x.name))}</u>` : `${esc(jn('moves', x.name))} ${Math.round(x.p * 100)}%`).join('、')}</div>
        ${sum.ok ? '' : '<div class="warn">どの型の候補とも合いません。入力を確かめてください。</div>'}</div>` : ''}
      <div class="bench">${doc!.setup.oppSpecies.map((s: string, i: number) => { const o = view.opp[i]; return `<span class="bm${o.fainted ? ' fnt' : o.seen ? '' : ' unk'}">${esc(jn('species', s))}${o.seen && !o.fainted ? ` ${o.hpPct}%` : ''}</span>`; }).join('')}</div>
    </section>
    <section class="box side field">場：${esc(fieldText() || 'なし')}${fieldText() ? '<br><span class="muted">壁の残りは推定の持ち物（ひかりのねんど等）で決まる。違うときは下の「今の状態を直す」で直す</span>' : ''}</section>
    <section class="box side"><h2>こちら</h2>
      <div class="mon-line"><span class="mon-name">${esc(jn('species', ua.set.species))}</span><span class="mon-hp">${ua.hp} / ${maxhp(ua.set)}</span></div>
      <div class="hpbar${hpCls(ourHpR)}"><i style="width:${Math.round(Math.max(0, Math.min(1, ourHpR)) * 100)}%"></i></div>
      ${ourTags.length ? `<div class="tags">${ourTags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
      <div class="bench">${us.mons.map((m: MonSet & any, i: number) => i === us.active ? '' : `<span class="bm${m.hp <= 0 ? ' fnt' : ''}">${esc(jn('species', m.set.species))} ${m.hp}/${maxhp(m.set)}</span>`).join('')}</div>
    </section>
    ${view.notes.length ? `<p class="warn">${view.notes.map(esc).join('<br>')}</p>` : ''}
    <details class="box side"><summary>今の状態を直す（能力ランク・天気・まきびし等。画面と違うときだけ）</summary>${stateForm()}
      <p><button id="v-apply">状態を直して計算</button></p></details>
    ${illusionButtons()}
  </div>
  <div class="bt-col">
  <section class="box"><h2>おすすめ（押すと「こちらはこれを選んだ」になります）</h2>
    <div id="result">${resultHtml()}</div>
  </section>
  ${ended ? `<section class="box"><h2>対戦が終わりました（${ourAlive === 0 ? '負け' : '勝ち'}）</h2>
    <p>${ourAlive === 0 ? 'こちらの3匹がすべて倒れました。' : '相手の3匹がすべて倒れました。'}記録を保存するか、保存せずに終えてください。</p>
    <p><button id="b-end2" class="primary big">対戦を終える（記録を保存）</button> <button id="b-discard2" class="big">保存せずに終える</button></p></section>`
  : pend.length ? `<section class="box turn"><h2>死に出し（倒れたポケモンの交代先）</h2>
    <p class="muted">おすすめ（上）は、出すポケモンごとの勝率です。出したポケモンを押してください。</p>
    ${pend.includes(0) ? `<h3>こちらが出すポケモン</h3><div id="faint-line">${faintRecLine()}</div><div class="choices">${us.mons.map((m: any, i: number) => m.hp > 0 ? `<label class="btn big"><input type="radio" name="r-our" value="${i}"> ${esc(jn('species', m.set.species))}<span class="faint-rec" data-i="${i}">${faintRecOf(i)}</span></label>` : '').join('')}</div>` : ''}
    ${pend.includes(1) ? `<h3>相手が出したポケモン</h3><div class="choices">${view.opp.map((o: any, i: number) => !o.fainted && i !== oaIdx ? `<label class="btn big"><input type="radio" name="r-opp" value="${i}"> ${esc(jn('species', doc!.setup.oppSpecies[i]))}</label>` : '').join('')}</div>` : ''}
    <div id="r-result" hidden>
      <h3>出てきた後のHP <span class="muted" id="r-predmsg"></span></h3>
      <div class="hps">
        ${pend.includes(1) ? `<div class="hp"><span id="r-oppname">相手</span><span><input id="r-opphp" class="big num" type="number" inputmode="numeric" min="0" max="100" value="100"> %</span></div>` : ''}
        ${us.mons.map((m: any, i: number) => m.hp > 0 ? `<div class="hp"><span>${esc(jn('species', m.set.species))}</span><span><input class="r-ourhp big num" data-i="${i}" type="number" inputmode="numeric" min="0" max="${maxhp(m.set)}" value="${m.hp}"> /${maxhp(m.set)}</span></div>` : '').join('')}
      </div>
      ${pend.includes(1) ? `<p>出たときに見えた相手の特性 <input id="r-oppab" list="dl-ab2" placeholder="なし"><datalist id="dl-ab2">${Object.values(ja.abilities).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist> 持ち物 <input id="r-oppitem" list="dl-items4" placeholder="なし"><datalist id="dl-items4">${Object.values(ja.items).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist> <span class="muted">（あったときだけ）</span></p>` : ''}
      <details><summary>見えただけの相手の持ち物（こちらのおみとおし等で表示されたときだけ。使っていない）</summary><p>持ち物 <input id="r-oppitemseen" list="dl-items4b" placeholder="なし"><datalist id="dl-items4b">${Object.values(ja.items).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist></p></details>
    </div>
    <p><button id="r-record" class="primary big">出して計算</button> <span class="warn" id="r-msg"></span></p></section>`
  : `<section class="box turn"><h2>このターンに起きたこと（演出を見ながら、上から順に）</h2>
    <div class="step"><div class="lb">こちらの行動<small>おすすめを押すと入る</small></div><div>
      <div class="choices small">${ua.set.moves.map((m: string, k: number) => `<label class="btn"><input type="radio" name="t-our" value="move ${k}"> ${esc(jn('moves', m))}</label>`).join('')}
        ${us.mons.map((m: any, i: number) => i !== us.active && m.hp > 0 ? `<label class="btn"><input type="radio" name="t-our" value="switch ${i}"> 交代→${esc(jn('species', m.set.species))}</label>` : '').join('')}
        <label class="btn"><input type="radio" name="t-our" value="none"> 動けなかった</label>
        ${canMegaUs ? '<label class="btn"><input type="checkbox" id="t-ourmega"> メガシンカした</label>' : ''}</div>
      <div id="row-ourrev" hidden><h3>さいきのいのりで復活させたポケモン</h3>
        <div class="choices">${us.mons.map((m: any, i: number) => m.hp <= 0 ? `<label class="btn big"><input type="radio" name="t-ourrev" value="${i}"> ${esc(jn('species', m.set.species))}</label>` : '').join('')}</div></div>
      <div id="row-pivot" hidden><h3>交代先（交代技で出したポケモン）</h3>
        <div class="choices">${us.mons.map((m: any, i: number) => i !== us.active && m.hp > 0 ? `<label class="btn big"><input type="radio" name="t-pivot" value="${i}"> ${esc(jn('species', m.set.species))}</label>` : '').join('')}</div></div>
    </div></div>
    <div class="step"><div class="lb">① 相手の行動</div><div>
      <div class="choices">${oppMoveBtns.map(m => `<label class="btn big"><input type="radio" name="t-opp" value="move ${esc(m)}"> ${esc(jn('moves', m))}${revealedSet.has(m) ? '' : '<small>（推定）</small>'}</label>`).join('')}
        <label class="btn big"><input type="radio" name="t-opp" value="other"> ほかの技</label>
        ${oppAlive.filter((x: any) => x.i !== oaIdx).map((x: any) => `<label class="btn big sw"><input type="radio" name="t-opp" value="switch ${x.i}"> 交代→${esc(jn('species', doc!.setup.oppSpecies[x.i]))}</label>`).join('')}
        <label class="btn big"><input type="radio" name="t-opp" value="none"> 動けなかった</label>
        ${canMegaOpp ? '<label class="btn"><input type="checkbox" id="t-oppmega"> 相手がメガシンカした</label>' : ''}</div>
      <p id="row-othermove" hidden><input id="t-oppmove" class="big" list="dl-oppmoves" placeholder="技の名前"><datalist id="dl-oppmoves">${Object.values(ja.moves).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist></p>
      <div id="row-opppivot" hidden><h3>相手の交代技の交代先</h3>
        <p class="muted">交代先が同じターンにドラゴンテール等で入れ替わり、ターンの終わりの場のポケモンと違うときだけ選ぶ（ふだんは③の「相手の場のポケモン」の欄だけでよい）</p>
        <div class="choices">${oppAlive.filter((x: any) => x.i !== oaIdx).map((x: any) => `<label class="btn big"><input type="radio" name="t-opppivot" value="${x.i}"> ${esc(jn('species', doc!.setup.oppSpecies[x.i]))}</label>`).join('')}</div></div>
      <div id="row-opprev" hidden><h3>さいきのいのりで復活した相手のポケモン</h3>
        <div class="choices">${view.opp.map((o: any, i: number) => o.fainted ? `<label class="btn big"><input type="radio" name="t-opprev" value="${i}"> ${esc(jn('species', doc!.setup.oppSpecies[i]))}</label>` : '').join('')}</div></div>
    </div></div>
    <div id="t-result" hidden>
    <div class="step" id="row-first" hidden><div class="lb">② 先に動いたのは<small>どちらか分からないときだけ出る</small></div><div class="choices"><label class="btn big"><input type="radio" name="t-first" value="us"> こちら</label><label class="btn big"><input type="radio" name="t-first" value="them"> 相手</label></div></div>
    <div class="step"><div class="lb">③ ターンの後のHP・状態<small>黄色は予想。違うときだけ直す</small><small id="t-predmsg"></small></div><div>
      <div class="hps">
        <div class="hp"><span>相手の場のポケモン</span><select id="t-oppactive" class="big">${oppAlive.map((x: any) => `<option value="${x.i}" ${x.i === oaIdx ? 'selected' : ''}>${esc(jn('species', doc!.setup.oppSpecies[x.i]))}</option>`).join('')}</select><span><input id="t-opphp" class="big num" type="number" inputmode="numeric" min="0" max="100" value="${oa.hpPct}"> %</span></div>
        <div class="hp" id="opp-other-wrap"></div>
        <div class="hp"><span>こちらの場のポケモン</span><select id="t-ouractive" class="big">${us.mons.map((m: any, i: number) => `<option value="${i}" ${i === us.active ? 'selected' : ''}>${esc(jn('species', m.set.species))}</option>`).join('')}</select></div>
        ${[us.active, ...us.mons.map((_: any, i: number) => i).filter((i: number) => i !== us.active)].map((i: number) => { const m = us.mons[i]; return `<div class="hp"><span class="t-ourname" data-i="${i}">${esc(jn('species', m.set.species))}</span><span><input class="t-ourhp big num" data-i="${i}" type="number" inputmode="numeric" min="0" max="${maxhp(m.set)}" value="${m.hp}"> /${maxhp(m.set)}</span></div>`; }).join('')}
        <div class="hp"><span>相手の状態</span><select id="t-oppstatus" class="big">${Object.entries(STATUS_JA).map(([k, v]) => `<option value="${k}" ${k === (oa.status || '') ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="hp"><span>こちらの状態</span><select id="t-ourstatus" class="big">${Object.entries(STATUS_JA).map(([k, v]) => `<option value="${k}" ${k === (ua.status || '') ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      </div>
      <div class="choices"><label class="btn"><input type="checkbox" id="t-oppdown"> 相手の<span id="t-oppdown-name"></span>が倒れた</label><label class="btn"><input type="checkbox" id="t-ourdown"> こちらの<span id="t-ourdown-name"></span>が倒れた</label>
        <span id="row-oppmiss" hidden><label class="btn"><input type="checkbox" id="t-oppmiss"> 相手の技が外れた</label></span><span id="row-ourmiss" hidden><label class="btn"><input type="checkbox" id="t-ourmiss"> こちらの技が外れた</label></span>
        <label class="btn"><input type="checkbox" id="t-critopp"> こちらの攻撃が急所</label><label class="btn"><input type="checkbox" id="t-critus"> 相手の攻撃が急所</label></div>
    </div></div>
    <div class="step"><div class="lb">④ 見えた相手の持ち物・特性<small>出たときだけ押す</small></div><div>
      <div class="chips">${itemChips} <input id="t-oppitem" list="dl-items2" placeholder="ほかの持ち物"><datalist id="dl-items2">${Object.values(ja.items).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist></div>
      <div class="chips">${abChips} <input id="t-oppab" list="dl-ab" placeholder="ほかの特性"><datalist id="dl-ab">${Object.values(ja.abilities).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist></div>
    </div></div>
    <details class="rare"><summary>まれなこと（追加効果の能力ダウン・かなしばり・こんらん・みがわり・しめつけ・見えただけの持ち物）</summary>
      <p><strong>追加効果で下がった能力</strong>（ムーンフォースのとくこう等）：<br>
        相手 ${Object.entries(BOOST_JA).map(([k, v]) => `<button type="button" class="chip drop" data-side="1" data-k="${k}">${v}↓</button>`).join('')}
        ／ こちら ${Object.entries(BOOST_JA).map(([k, v]) => `<button type="button" class="chip drop" data-side="0" data-k="${k}">${v}↓</button>`).join('')}</p>
      <p><strong>かなしばりにされた</strong>（のろわれボディも）：<button type="button" class="chip disabled" data-side="1">相手</button><button type="button" class="chip disabled" data-side="0">こちら</button>
        <strong>こんらんした</strong>（「つかれはてて」も）：<button type="button" class="chip confused" data-side="1">相手</button><button type="button" class="chip confused" data-side="0">こちら</button>
        <strong>みがわりが壊れた</strong>：<button type="button" class="chip subbroken" data-side="1">相手のみがわり</button><button type="button" class="chip subbroken" data-side="0">こちらのみがわり</button></p>
      ${ua.vol?.bound || oppSide().mons[oppSide().active]?.vol?.bound ? `<p><strong>しめつけが解けた</strong>（画面に「解放された」と出たときだけ）：${oppSide().mons[oppSide().active]?.vol?.bound ? '<button type="button" class="chip unbound" data-side="1">相手</button>' : ''}${ua.vol?.bound ? '<button type="button" class="chip unbound" data-side="0">こちら</button>' : ''}</p>` : ''}
      <p><strong>見えただけの相手の持ち物</strong>（こちらのおみとおし等で表示された。使っていない） <input id="t-oppitemseen" list="dl-items2" placeholder="なし"></p>
    </details>
    </div>
    <p class="go"><button id="t-record" class="primary big">記録して計算</button> <span class="warn" id="t-msg"></span></p>
  </section>`}
  </div>
  <div class="bt-col">
    <section class="box side hist"><h2>これまでのターン（入力の確かめ用）</h2>${historyHtml()}</section>
    <section class="box side"><label class="muted">計算時間 <input id="b-time" type="number" min="2" max="40" value="${Math.round(searchBudget() / 1000)}" style="width:4em">秒</label>
      <p class="muted">${esc(doc!.partyName)}、${doc!.turns.length} ターン記録済み。</p><p id="b-message">${esc(message)}</p></section>
  </div>
  </div>`;
  bindBattle();
}

function stateForm() {
  const us = ourSide(), them = oppSide();
  const boostRow = (si: number, mon: any) => Object.keys(BOOST_JA).map(k => `${BOOST_JA[k]} <select class="v-boost" data-s="${si}" data-k="${k}">${[-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6].map(v => `<option value="${v}" ${(mon.boosts?.[k] ?? 0) === v ? 'selected' : ''}>${v > 0 ? '+' : ''}${v}</option>`).join('')}</select>`).join(' ');
  const f = view.pos.field ?? {};
  const turnSel = (cls: string, attrs: string, cur: number) => `<select class="${cls}" ${attrs}>${[0, 1, 2, 3, 4, 5, 6, 7, 8].map(v => `<option value="${v}" ${cur === v ? 'selected' : ''}>${v === 0 ? 'なし' : `残り${v}`}</option>`).join('')}</select>`;
  const condRow = (si: number, c: any = {}) => Object.keys(COND_JA).map(k => TURN_CONDS.includes(k)
    ? `${COND_JA[k]} ${turnSel('v-condturns', `data-s="${si}" data-k="${k}"`, c[k] ?? 0)}`
    : ['spikes', 'toxicspikes'].includes(k)
    ? `${COND_JA[k]} <select class="v-cond" data-s="${si}" data-k="${k}">${[0, 1, 2, 3].slice(0, k === 'spikes' ? 4 : 3).map(v => `<option value="${v}" ${(c[k] ?? 0) === v ? 'selected' : ''}>${v}</option>`).join('')}</select>`
    : `<label><input type="checkbox" class="v-cond" data-s="${si}" data-k="${k}" ${c[k] ? 'checked' : ''}> ${COND_JA[k]}</label>`).join(' ');
  const volRow = (si: number, mon: any) => `<label><input type="checkbox" class="v-vol" data-s="${si}" data-k="leechseed" ${mon.vol?.leechseed ? 'checked' : ''}> やどりぎのタネ</label> <label><input type="checkbox" class="v-vol" data-s="${si}" data-k="substitute" ${mon.vol?.substitute ? 'checked' : ''}> みがわり</label> <label><input type="checkbox" class="v-vol" data-s="${si}" data-k="confusion" ${mon.vol?.confusion ? 'checked' : ''}> こんらん</label>`;
  const ua = us.mons[us.active];
  const curItem = ua.itemGone ? '' : (ua.heldItem ?? ua.set.item);
  return `<p>こちらの場の持ち物 <input id="v-ouritem" list="dl-items3" size="12" value="${esc(curItem ? jn('items', curItem) : '')}" placeholder="なし"><datalist id="dl-items3">${Object.values(ja.items).map(v => `<option value="${esc(v as string)}">`).join('')}</datalist></p>
    <p>こちらの能力ランク：${boostRow(0, us.mons[us.active])} ${volRow(0, us.mons[us.active])}</p>
    <p>相手の能力ランク：${boostRow(1, them.mons[them.active])} ${volRow(1, them.mons[them.active])}</p>
    <p>天気 <select id="v-weather">${Object.entries(WEATHER_JA).map(([k, v]) => `<option value="${k}" ${(f.weather?.id ?? '') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
       フィールド <select id="v-terrain">${Object.entries(TERRAIN_JA).map(([k, v]) => `<option value="${k}" ${(f.terrain?.id ?? '') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
       <label><input type="checkbox" id="v-tr" ${f.trickroom ? 'checked' : ''}> トリックルーム</label>
       ／ 残りターン：天気 ${turnSel('v-fturns', 'data-k="weather"', f.weather?.turns ?? 0)} フィールド ${turnSel('v-fturns', 'data-k="terrain"', f.terrain?.turns ?? 0)} トリックルーム ${turnSel('v-fturns', 'data-k="trickroom"', f.trickroom ?? 0)}</p>
    <p>こちらの場：${condRow(0, us.cond)}</p><p>相手の場：${condRow(1, them.cond)}</p>`;
}
function readVisible(): VisibleState {
  const boosts: [any, any] = [{}, {}];
  document.querySelectorAll<HTMLSelectElement>('.v-boost').forEach(s => { const v = Number(s.value); if (v) boosts[Number(s.dataset.s)][s.dataset.k!] = v; });
  const cond: [any, any] = [{}, {}];
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.v-cond').forEach(x => {
    const v = x instanceof HTMLInputElement ? (x.checked ? 1 : 0) : Number(x.value);
    if (v) cond[Number(x.dataset.s)][x.dataset.k!] = v;
  });
  // 壁・おいかぜの残りターン（0 はなし）
  const condTurns: [any, any] = [{}, {}];
  document.querySelectorAll<HTMLSelectElement>('.v-condturns').forEach(x => { const v = Number(x.value); condTurns[Number(x.dataset.s)][x.dataset.k!] = v; if (v) cond[Number(x.dataset.s)][x.dataset.k!] = 1; });
  const fieldTurns: any = {};
  document.querySelectorAll<HTMLSelectElement>('.v-fturns').forEach(x => { const v = Number(x.value); if (v) fieldTurns[x.dataset.k!] = v; });
  const vol: [any, any] = [{}, {}];
  document.querySelectorAll<HTMLInputElement>('.v-vol').forEach(x => { vol[Number(x.dataset.s)][x.dataset.k!] = x.checked; });
  const itemText = (document.getElementById('v-ouritem') as HTMLInputElement).value;
  const ourItem = itemText ? resolve('items', itemText) : '';
  return { boosts, cond, condTurns, fieldTurns, vol, ourItem: itemText && !ourItem ? undefined : ourItem, weather: (document.getElementById('v-weather') as HTMLSelectElement).value, terrain: (document.getElementById('v-terrain') as HTMLSelectElement).value, trickroom: (document.getElementById('v-tr') as HTMLInputElement).checked };
}

function bindBattle() {
  document.getElementById('b-search')!.onclick = () => runSearch();
  // おすすめのカード：押すと、その手を入力に入れる。入力を変えたら、カードの印もそろえる
  document.getElementById('result')!.onclick = ev => { const card = (ev.target as HTMLElement).closest<HTMLElement>('.rec'); if (card) pickRec(card.dataset.choice ?? ''); };
  document.querySelectorAll<HTMLInputElement>('input[name="t-our"], input[name="r-our"], input[name="t-pivot"], #t-ourmega').forEach(x => x.addEventListener('change', syncRecSel));
  (document.getElementById('b-time') as HTMLInputElement).onchange = e => store(KEY_TIME, Math.max(2, Math.min(40, Number((e.target as HTMLInputElement).value))) * 1000);
  document.getElementById('v-apply')!.onclick = async () => {
    const visible = readVisible();
    if (doc!.turns.length) doc!.turns[doc!.turns.length - 1].visible = visible;
    else (doc as any).startVisible = visible;
    store(KEY_BATTLE, doc);
    result = null; searching = true;
    (document.getElementById('result') as HTMLElement).innerHTML = '<p>直して計算中…</p>';
    try { view = (await ask({ type: 'edit', visible })).view; } finally { searching = false; }
    renderBattle(); runSearch();
  };
  // イリュージョン：場の相手は、本当はゾロアークだった。今の場に出たときからの記録をゾロアークに書き換えて、最初から当て直す
  document.querySelectorAll<HTMLButtonElement>('.b-illusion').forEach(btn => btn.onclick = async () => {
    const z = Number(btn.dataset.z), d = oppActiveIdx();
    if (!confirm(`相手の${jn('species', doc!.setup.oppSpecies[d])}は、本当は${jn('species', doc!.setup.oppSpecies[z])}（イリュージョン）でしたか？\n場に出たときからの記録を${jn('species', doc!.setup.oppSpecies[z])}に書き換えます。`)) return;
    try { remapIllusion(doc as any, d, z); } catch (e: any) { alert(e.message); return; }
    store(KEY_BATTLE, doc); await refresh();
  });
  document.getElementById('b-undo')!.onclick = async () => {
    if (!doc!.turns.length) return;
    if (!confirm('最後のターンの記録を取り消しますか？')) return;
    doc!.turns.pop(); store(KEY_BATTLE, doc); await refresh();
  };
  document.getElementById('b-discard')!.onclick = () => {
    if (!confirm('この対戦の記録を保存せずに消して、準備の画面に戻りますか？（元に戻せません）')) return;
    try { localStorage.removeItem(KEY_BATTLE); } catch { /* */ }
    doc = null; view = null; result = null; renderSetup();
    app.insertAdjacentHTML('afterbegin', '<p>対戦の記録を保存せずに終えました。</p>');
  };
  const radio = (name: string) => (document.querySelector(`input[name="${name}"]:checked`) as HTMLInputElement | null)?.value ?? '';
  if (document.getElementById('t-record')) bindTurn(radio);
  if (document.getElementById('r-record')) bindReplace(radio);
  const end2 = document.getElementById('b-end2'), discard2 = document.getElementById('b-discard2');
  if (end2) end2.onclick = () => (document.getElementById('b-end') as HTMLButtonElement).click();
  if (discard2) discard2.onclick = () => (document.getElementById('b-discard') as HTMLButtonElement).click();
  document.getElementById('b-end')!.onclick = async () => {
    if (!confirm('対戦を終えて、記録を保存しますか？（この画面の記録は消え、準備の画面に戻ります）')) return;
    const usNow = ourSide(), ourAliveNow = usNow.mons.filter((m: any) => m.hp > 0).length, oppDown = view.opp.filter((o: any) => o.fainted).length;
    const outcome = ourAliveNow === 0 ? '負け' : oppDown >= 3 ? '勝ち' : (prompt('結果を入れてください（勝ち／負け）', '') ?? '');
    const logDoc = { ...doc, endedAt: new Date().toISOString(), outcome };
    const logs = load<any[]>('champions.logs', []); logs.push(logDoc); store('champions.logs', logs);
    const token = (() => { try { return localStorage.getItem(KEY_TOKEN) ?? ''; } catch { return ''; } })();
    let saved = 'このブラウザに保存しました。';
    if (token) {
      try { await putFile(token, `data/logs/${doc!.id}.json`, JSON.stringify(logDoc, null, 1) + '\n', `対戦の記録：${doc!.partyName}`); saved = 'このブラウザとリポジトリに保存しました。'; }
      catch (e: any) { saved = `このブラウザには保存しました。リポジトリへの書き込みは失敗しました：${e.message}`; }
    }
    try { localStorage.removeItem(KEY_BATTLE); } catch { /* */ }
    doc = null; view = null; result = null; renderSetup();
    app.insertAdjacentHTML('afterbegin', `<p>${esc(saved)}</p>`);
  };
}

/** 「外れた」を押したか（欄が出ていて、押してあるときだけ true。押していなければ「分からない」として undefined）。 */
function missed(id: string, row: string): boolean | undefined {
  const r = document.getElementById(row) as HTMLElement | null;
  return r && !r.hidden && (document.getElementById(id) as HTMLInputElement | null)?.checked ? true : undefined;
}

/** さいきのいのりで復活したポケモン（ボタンの欄が出ていて、選んであるときだけ）。 */
function revived(name: string, row: string): number | undefined {
  const r = document.getElementById(row) as HTMLElement | null;
  if (!r || r.hidden) return undefined;
  const v = (document.querySelector(`input[name="${name}"]:checked`) as HTMLInputElement | null)?.value;
  return v === undefined ? undefined : Number(v);
}

/** ターンの入力の動き：行動に合わせて場のポケモンをそろえ、結果を予想して入れる。手で直した欄は上書きしない。 */
function bindTurn(radio: (n: string) => string) {
  shownLog = []; shownT0 = performance.now();
  const us = ourSide();
  const startOpp = oppActiveIdx();
  const selOur = document.getElementById('t-ouractive') as HTMLSelectElement, selOpp = document.getElementById('t-oppactive') as HTMLSelectElement;
  const oppHp = document.getElementById('t-opphp') as HTMLInputElement;
  const hpOf = (i: number) => Number((document.querySelector(`.t-ourhp[data-i="${i}"]`) as HTMLInputElement).value);
  let pred: any = null;
  const otherVals = new Map<number, { v: string; touched: boolean }>();
  const otherItems = new Map<number, string>();
  // 相手のポケモンで、ターンの後の場のポケモンではないが、そのターンに場にいたポケモン（ターンの始めの場のポケモン・交代先）の HP の欄
  const renderOppOthers = () => {
    const wrap = document.getElementById('opp-other-wrap')!;
    wrap.querySelectorAll<HTMLInputElement>('input.t-oppother').forEach(x => otherVals.set(Number(x.dataset.i), { v: x.value, touched: !!x.dataset.touched }));
    const after = Number(selOpp.value), opp = radio('t-opp');
    const ids: number[] = [];
    if (startOpp !== after) ids.push(startOpp);
    if (opp.startsWith('switch')) { const to = Number(opp.split(' ')[1]); if (to !== after && !ids.includes(to)) ids.push(to); }
    // 相手の交代技の交代先を選んだとき（交代先が同じターンに入れ替わった）
    const pv = !(document.getElementById('row-opppivot') as HTMLElement | null)?.hidden ? radio('t-opppivot') : '';
    if (pv !== '' && Number(pv) !== after && !ids.includes(Number(pv))) ids.push(Number(pv));
    wrap.querySelectorAll<HTMLInputElement>('input.t-oppotheritem').forEach(x => otherItems.set(Number(x.dataset.i), x.value));
    // 下がったポケモンの持ち物の発動（ドラゴンテールで出される前に食べたきのみ等。あったときだけ）。候補のボタンは推定の上位の持ち物
    const itemRow = (i: number) => {
      const name = esc(jn('species', doc!.setup.oppSpecies[i]));
      const chips = (view.summaries[i]?.items ?? []).filter((x: any) => x.name && x.p >= 0.02).slice(0, 4)
        .map((x: any) => `<button type="button" class="chip otheritem" data-fill="t-oppotheritem-${i}" data-v="${esc(jn('items', x.name))}">${esc(jn('items', x.name))}</button>`).join('');
      return `<span>${name}の持ち物が出た（あったときだけ）</span><span>${chips} <input id="t-oppotheritem-${i}" class="t-oppotheritem" data-i="${i}" list="dl-items2" placeholder="なし" value="${esc(otherItems.get(i) ?? '')}"></span>`;
    };
    wrap.innerHTML = ids.map(i => { const o = otherVals.get(i); const v = o?.v ?? String(pred?.oppHps?.[i] ?? view.opp[i].hpPct); return `<span>${esc(jn('species', doc!.setup.oppSpecies[i]))}（場から下がった。下がる前に見えた%。倒れたら0）</span><span><input class="t-oppother big num" data-i="${i}" type="number" inputmode="numeric" min="0" max="100" value="${esc(v)}"${o?.touched ? ' data-touched="1"' : ''}> %</span>${itemRow(i)}`; }).join('');
    wrap.querySelectorAll<HTMLInputElement>('input.t-oppother').forEach(x => x.addEventListener('input', () => { x.dataset.touched = '1'; }));
    wrap.querySelectorAll<HTMLButtonElement>('button.chip.otheritem').forEach(btn => {
      const el = document.getElementById(btn.dataset.fill!) as HTMLInputElement;
      btn.classList.toggle('on', el.value === btn.dataset.v);
      btn.addEventListener('click', () => {
        const on = el.value !== btn.dataset.v;
        el.value = on ? btn.dataset.v! : '';
        wrap.querySelectorAll<HTMLButtonElement>(`button.chip[data-fill="${btn.dataset.fill}"]`).forEach(b => b.classList.toggle('on', on && b === btn));
      });
    });
  };
  // こちらの HP の名札：（場）（控え）（倒れた）
  const labels = () => {
    const after = Number(selOur.value);
    document.querySelectorAll<HTMLElement>('.t-ourname').forEach(el => { const i = Number(el.dataset.i); el.textContent = jn('species', us.mons[i].set.species) + (hpOf(i) <= 0 ? '（倒れた）' : i === after ? '（場）' : '（控え）'); });
  };
  // 交代技（ボルトチェンジ・とんぼがえり等）を選んだら、交代先のボタンを出す（控えが残っているときだけ）
  const pivotRow = document.getElementById('row-pivot') as HTMLElement | null;
  const isRevive = (our: string) => our.startsWith('move ') && toID(us.mons[us.active].set.moves[Number(our.split(' ')[1])] ?? '') === 'revivalblessing';
  // 「さいきのいのり」はこちらも交代先を選ぶ技（selfSwitch）だが、出すのではなく復活させるので、交代先のボタンは出さない
  const isPivot = (our: string) => !isRevive(our) && our.startsWith('move ') && !!dex.moves[toID(us.mons[us.active].set.moves[Number(our.split(' ')[1])] ?? '')]?.selfSwitch;
  const update = () => {
    const our = radio('t-our'), opp = radio('t-opp');
    if (pivotRow) pivotRow.hidden = !(isPivot(our) && pivotRow.querySelector('input'));
    // 「外れた」：技を選んだときだけ出す（交代・動けなかったでは出さない）
    (document.getElementById('row-ourmiss') as HTMLElement).hidden = !our.startsWith('move ');
    (document.getElementById('row-oppmiss') as HTMLElement).hidden = !(opp.startsWith('move ') || opp === 'other');
    // さいきのいのり：倒れたポケモンがいるときだけ、復活したポケモンのボタンを出す
    const ourRevRow = document.getElementById('row-ourrev') as HTMLElement | null, oppRevRow = document.getElementById('row-opprev') as HTMLElement | null;
    if (ourRevRow) ourRevRow.hidden = !(isRevive(our) && ourRevRow.querySelector('input'));
    const oppMoveId = opp.startsWith('move ') ? opp.slice(5) : opp === 'other' ? toID(resolve('moves', (document.getElementById('t-oppmove') as HTMLInputElement).value) ?? '') : '';
    if (oppRevRow) oppRevRow.hidden = !(oppMoveId === 'revivalblessing' && oppRevRow.querySelector('input'));
    // 相手の交代技（とんぼがえり等）を選んだときだけ、交代先の選択を出す
    const oppPivotRow = document.getElementById('row-opppivot') as HTMLElement | null;
    if (oppPivotRow) {
      const show = !!oppMoveId && !!dex.moves[oppMoveId]?.selfSwitch && !!oppPivotRow.querySelector('input');
      if (!show) document.querySelectorAll<HTMLInputElement>('input[name="t-opppivot"]').forEach(x => { x.checked = false; });
      oppPivotRow.hidden = !show;
    }
    (document.getElementById('row-first') as HTMLElement).hidden = !(our.startsWith('move') && (opp.startsWith('move') || opp === 'other'));
    (document.getElementById('row-othermove') as HTMLElement).hidden = opp !== 'other';
    renderOppOthers(); labels();
  };
  // 行動を選んだら、ターンの後の場のポケモンを交代先にそろえる（手で選び直していなければ）
  const alignActives = () => {
    const our = radio('t-our'), opp = radio('t-opp');
    // 交代先のボタンで入れた場のポケモンは、交代技でない行動に選び直したら取り消す
    if (selOur.dataset.pivot && !isPivot(our)) { delete selOur.dataset.pivot; delete selOur.dataset.touched; document.querySelectorAll<HTMLInputElement>('input[name="t-pivot"]').forEach(x => { x.checked = false; }); }
    if (!selOur.dataset.touched) selOur.value = String(our.startsWith('switch') ? Number(our.split(' ')[1]) : us.active);
    if (!selOpp.dataset.touched) {
      const to = opp.startsWith('switch') ? Number(opp.split(' ')[1]) : startOpp;
      selOpp.value = String(to);
      if (!oppHp.dataset.touched) oppHp.value = String(view.opp[to].hpPct);
    }
  };
  // 手で直した欄は、予想の印（黄色）を外し、予想で上書きしない
  const touch = (el: HTMLElement) => { el.dataset.touched = '1'; el.classList.remove('pred', 'flash'); };
  document.querySelectorAll<HTMLInputElement>('.t-ourhp').forEach(x => x.addEventListener('input', () => { touch(x); update(); }));
  oppHp.addEventListener('input', () => touch(oppHp));
  // 場のポケモン・先に動いた側を直したら、その条件で予想し直す（交代技・ドラゴンテール等の交代先や、先手・後手で、どのポケモンがダメージを受けるかが変わる）
  selOur.addEventListener('change', () => { touch(selOur); delete selOur.dataset.pivot; syncPivot(); update(); void predictNow(); });
  // 交代先のボタンを押したら、こちらの場のポケモンの欄に入れて予想し直す。欄を直したら、ボタンもそろえる
  const syncPivot = () => document.querySelectorAll<HTMLInputElement>('input[name="t-pivot"]').forEach(x => { x.checked = !!selOur.dataset.touched && x.value === selOur.value; });
  document.querySelectorAll<HTMLInputElement>('input[name="t-pivot"]').forEach(x => x.addEventListener('change', () => { selOur.value = x.value; touch(selOur); selOur.dataset.pivot = '1'; update(); void predictNow(); }));
  // 相手の交代技の交代先：選んだら③に、そのポケモンの「場から下がった」HPと持ち物の欄を出す
  document.querySelectorAll<HTMLInputElement>('input[name="t-opppivot"]').forEach(x => x.addEventListener('change', () => { update(); }));
  selOpp.addEventListener('change', () => { touch(selOpp); const i = Number(selOpp.value); if (!oppHp.dataset.touched) oppHp.value = String(pred?.oppHps?.[i] ?? view.opp[i].hpPct); update(); void predictNow(); });
  for (const id of ['t-ourstatus', 't-oppstatus']) document.getElementById(id)!.addEventListener('change', e => touch(e.target as HTMLElement));
  document.querySelectorAll<HTMLInputElement>('input[name="t-first"]').forEach(x => x.addEventListener('change', () => { document.querySelectorAll<HTMLInputElement>('input[name="t-first"]').forEach(touch); void predictNow(); }));

  // 「倒れた」のボタン：押すと、そのポケモン（ターンの後の場のポケモン）の HP を0にする。外すと前の値に戻す。HP の欄を0にしても押した状態になる
  const oppDownEl = document.getElementById('t-oppdown') as HTMLInputElement, ourDownEl = document.getElementById('t-ourdown') as HTMLInputElement;
  const ourHpEl = () => document.querySelector(`.t-ourhp[data-i="${selOur.value}"]`) as HTMLInputElement;
  const syncDown = () => {
    document.getElementById('t-oppdown-name')!.textContent = jn('species', doc!.setup.oppSpecies[Number(selOpp.value)]);
    document.getElementById('t-ourdown-name')!.textContent = jn('species', us.mons[Number(selOur.value)].set.species);
    oppDownEl.checked = Number(oppHp.value) <= 0; ourDownEl.checked = Number(ourHpEl().value) <= 0;
  };
  oppDownEl.addEventListener('change', () => {
    if (oppDownEl.checked) { oppHp.dataset.prev = oppHp.value; oppHp.value = '0'; touch(oppHp); }
    else { oppHp.value = oppHp.dataset.prev && oppHp.dataset.prev !== '0' ? oppHp.dataset.prev : String(pred?.oppHps?.[Number(selOpp.value)] ?? view.opp[Number(selOpp.value)].hpPct ?? 1); }
    update(); syncDown();
  });
  ourDownEl.addEventListener('change', () => {
    const el = ourHpEl();
    if (ourDownEl.checked) { el.dataset.prev = el.value; el.value = '0'; touch(el); }
    else { const i = Number(selOur.value); el.value = el.dataset.prev && el.dataset.prev !== '0' ? el.dataset.prev : String(pred?.ourHps?.[i] > 0 ? pred.ourHps[i] : us.mons[i].hp || 1); }
    update(); syncDown();
  });
  oppHp.addEventListener('input', syncDown);
  document.querySelectorAll<HTMLInputElement>('.t-ourhp').forEach(x => x.addEventListener('input', syncDown));
  selOur.addEventListener('change', syncDown); selOpp.addEventListener('change', syncDown);
  // 追加効果で下がった能力のボタン：押すと入る（もう一度押すと外す）
  document.querySelectorAll<HTMLButtonElement>('button.chip.drop, button.chip.subbroken, button.chip.unbound, button.chip.confused, button.chip.disabled').forEach(btn => btn.addEventListener('click', () => btn.classList.toggle('on')));
  // 持ち物・特性のボタン：押すと欄に入れる（もう一度押すと外す）
  document.querySelectorAll<HTMLButtonElement>('button.chip[data-fill]').forEach(btn => btn.addEventListener('click', () => {
    const el = document.getElementById(btn.dataset.fill!) as HTMLInputElement;
    const on = el.value !== btn.dataset.v;
    el.value = on ? btn.dataset.v! : '';
    document.querySelectorAll<HTMLButtonElement>(`button.chip[data-fill="${btn.dataset.fill}"]`).forEach(b => b.classList.toggle('on', on && b === btn));
  }));
  let predGen = 0;
  const actionsNow = (): { ours: TurnInput['ours']; opp: TurnInput['opp'] } | null => {
    const our = radio('t-our'), opp = radio('t-opp');
    if (!our || !opp) return null;
    const [ok, ov] = our.split(' ');
    const ours: TurnInput['ours'] = ok === 'none' ? { kind: 'none' } : ok === 'switch' ? { kind: 'switch', to: Number(ov) } : { kind: 'move', slot: Number(ov), mega: !!(document.getElementById('t-ourmega') as HTMLInputElement | null)?.checked };
    let oppAct: TurnInput['opp'];
    if (opp === 'none') oppAct = { kind: 'none' };
    else if (opp.startsWith('switch')) oppAct = { kind: 'switch', to: Number(opp.split(' ')[1]) };
    else {
      const mv = opp === 'other' ? resolve('moves', (document.getElementById('t-oppmove') as HTMLInputElement).value) : opp.slice(5);
      if (!mv) return null;
      oppAct = { kind: 'move', move: mv, mega: !!(document.getElementById('t-oppmega') as HTMLInputElement | null)?.checked };
    }
    return { ours, opp: oppAct };
  };
  const predictNow = async () => {
    alignActives(); update();
    const acts = actionsNow();
    if (!acts) return;
    const gen = ++predGen;
    (document.getElementById('t-result') as HTMLElement).hidden = false;
    const msg = document.getElementById('t-predmsg')!;
    msg.textContent = '（予想しています…）';
    let p: any = null;
    // 手で決めた条件：ターンの後の場のポケモン（交代先）と、先に動いた側
    const firstEl = document.querySelector<HTMLInputElement>('input[name="t-first"]:checked');
    const how = {
      ourTo: selOur.dataset.touched ? Number(selOur.value) : undefined,
      oppTo: selOpp.dataset.touched ? Number(selOpp.value) : undefined,
      first: firstEl?.dataset.touched && !(document.getElementById('row-first') as HTMLElement).hidden ? firstEl.value as 'us' | 'them' : undefined,
      ourRevive: revived('t-ourrev', 'row-ourrev'), oppRevive: revived('t-opprev', 'row-opprev'),
      ourMissed: missed('t-ourmiss', 'row-ourmiss'), oppMissed: missed('t-oppmiss', 'row-oppmiss'),
    };
    try { p = (await ask({ type: 'predict', input: acts, how })).pred; } catch { p = null; }
    if (gen !== predGen || !document.getElementById('t-result')) return;
    if (!p) { msg.textContent = '（予想できませんでした。画面の数字を入れてください）'; return; }
    pred = p;
    // 予想で入れた欄は黄色にする。前に予想で入れた値から変わったときは光らせる（勝手に変わったのが分かるように）
    const setIf = (el: HTMLInputElement | HTMLSelectElement | null, v: string | number) => {
      if (!el || el.dataset.touched) return;
      const changed = el.dataset.filled === '1' && el.value !== String(v);
      el.value = String(v); el.dataset.filled = '1'; el.classList.add('pred');
      if (changed) { el.classList.remove('flash'); void (el as HTMLElement).offsetWidth; el.classList.add('flash'); }
    };
    p.ourHps.forEach((h: number, i: number) => setIf(document.querySelector(`.t-ourhp[data-i="${i}"]`), h));
    // こちら：出ていたポケモン（交代先）が倒れる予想なら、そのポケモンのまま（死に出しの画面で交代先を選ぶ）
    const ourExp = acts.ours.kind === 'switch' ? acts.ours.to : us.active;
    setIf(selOur, p.ourHps[ourExp] <= 0 ? ourExp : p.ourActive);
    // 相手：出ていたポケモンが倒れる予想なら、そのポケモンのまま（相手が出したポケモンは、死に出しの画面で選ぶ）
    const oppExp = acts.opp.kind === 'switch' ? acts.opp.to : startOpp;
    const oppDown = (p.oppHps?.[oppExp] ?? p.oppHpPct) <= 0;
    setIf(selOpp, oppDown ? oppExp : p.oppActive);
    setIf(oppHp, p.oppHps?.[Number(selOpp.value)] ?? p.oppHpPct);
    otherVals.clear();
    setIf(document.getElementById('t-ourstatus') as HTMLSelectElement, p.ourStatus || '');
    setIf(document.getElementById('t-oppstatus') as HTMLSelectElement, p.oppStatus || '');
    if (p.first) { const r = document.querySelector(`input[name="t-first"][value="${p.first}"]`) as HTMLInputElement | null; if (r && !r.dataset.touched) r.checked = true; }
    update(); syncDown();
    const ourF: Record<number, string> = {};
    document.querySelectorAll<HTMLInputElement>('.t-ourhp').forEach(x => { ourF[Number(x.dataset.i)] = x.value + (x.dataset.touched ? '（手）' : ''); });
    noteShown({ acts, how, pred: { ourHps: p.ourHps, ourActive: p.ourActive, oppActive: p.oppActive, oppHpPct: p.oppHpPct, oppHps: p.oppHps, first: p.first }, fields: { ourHps: ourF, ourActive: selOur.value, oppActive: selOpp.value, oppHp: oppHp.value } });
    msg.textContent = `（予想を入れました。相手のHPの予想の幅 ${p.oppHpRange[0]}〜${p.oppHpRange[1]}%）`;
  };
  // 復活した相手のポケモンは、同じターンに場に出てくることがある（場のポケモンが倒れた後）ので、場のポケモンの欄に足す
  document.querySelectorAll<HTMLInputElement>('input[name="t-opprev"]').forEach(x => x.addEventListener('change', () => {
    selOpp.querySelectorAll('option[data-rev]').forEach(o => o.remove());
    if (![...selOpp.options].some(o => o.value === x.value)) { const o = document.createElement('option'); o.value = x.value; o.dataset.rev = '1'; o.textContent = jn('species', doc!.setup.oppSpecies[Number(x.value)]); selOpp.appendChild(o); }
  }));
  document.querySelectorAll<HTMLInputElement>('input[name="t-our"], input[name="t-opp"], input[name="t-ourrev"], input[name="t-opprev"], #t-ourmega, #t-oppmega, #t-ourmiss, #t-oppmiss').forEach(x => x.addEventListener('change', predictNow));
  (document.getElementById('t-oppmove') as HTMLInputElement).addEventListener('change', predictNow);
  document.getElementById('t-record')!.onclick = recordTurn;
  update();
}

/** 死に出しの動き：出したポケモンを押すと、出てきた後の HP を予想して入れる。「出して計算」で記録する。 */
function bindReplace(radio: (n: string) => string) {
  shownLog = []; shownT0 = performance.now();
  const us = ourSide();
  const pend: number[] = view.pending ?? [];
  let gen = 0;
  const chosen = () => ({ ourTo: pend.includes(0) && radio('r-our') !== '' ? Number(radio('r-our')) : undefined, oppTo: pend.includes(1) && radio('r-opp') !== '' ? Number(radio('r-opp')) : undefined });
  const ready = () => { const c = chosen(); return (!pend.includes(0) || c.ourTo !== undefined) && (!pend.includes(1) || c.oppTo !== undefined); };
  document.querySelectorAll<HTMLInputElement>('.r-ourhp, #r-opphp').forEach(x => x.addEventListener('input', () => { x.dataset.touched = '1'; }));
  const preview = async () => {
    if (!ready()) return;
    const g = ++gen;
    const c = chosen();
    (document.getElementById('r-result') as HTMLElement).hidden = false;
    const name = document.getElementById('r-oppname'); if (name && c.oppTo !== undefined) name.textContent = `相手 ${jn('species', doc!.setup.oppSpecies[c.oppTo])}`;
    const msg = document.getElementById('r-predmsg')!; msg.textContent = '（予想しています…）';
    let p: any = null;
    try { p = (await ask({ type: 'replacePreview', input: c })).pred; } catch { p = null; }
    if (g !== gen || !document.getElementById('r-result')) return;
    if (!p) { msg.textContent = '（予想できませんでした。画面の数字を入れてください）'; return; }
    document.querySelectorAll<HTMLInputElement>('.r-ourhp').forEach(x => { if (!x.dataset.touched) x.value = String(p.ourHps[Number(x.dataset.i)]); });
    const oh = document.getElementById('r-opphp') as HTMLInputElement | null; if (oh && !oh.dataset.touched) oh.value = String(p.oppHpPct);
    noteShown({ acts: c, pred: { ourHps: p.ourHps, ourActive: c.ourTo ?? -1, oppActive: c.oppTo ?? -1, oppHpPct: p.oppHpPct } });
    msg.textContent = '（ステルスロック等を含めた予想を入れました。画面と違う所だけ直す）';
  };
  document.querySelectorAll<HTMLInputElement>('input[name="r-our"], input[name="r-opp"]').forEach(x => x.addEventListener('change', preview));
  document.getElementById('r-record')!.onclick = async () => {
    const msgEl = document.getElementById('r-msg')!;
    if (!ready()) { msgEl.textContent = pend.includes(0) && chosen().ourTo === undefined ? 'こちらが出すポケモンを選んでください。' : '相手が出したポケモンを選んでください。'; return; }
    const c = chosen();
    const ourHps = us.mons.map((m: any, i: number) => { const el = document.querySelector(`.r-ourhp[data-i="${i}"]`) as HTMLInputElement | null; return el ? Number(el.value) : m.hp; });
    const abText = (document.getElementById('r-oppab') as HTMLInputElement | null)?.value ?? '', itemText = (document.getElementById('r-oppitem') as HTMLInputElement | null)?.value ?? '';
    const seenText = (document.getElementById('r-oppitemseen') as HTMLInputElement | null)?.value ?? '';
    const input: ReplaceInput = { ...c, ourHps, oppHpPct: c.oppTo !== undefined ? Number((document.getElementById('r-opphp') as HTMLInputElement).value) : undefined, oppAbility: abText ? resolve('abilities', abText) || undefined : undefined, oppItem: itemText ? resolve('items', itemText) || undefined : undefined,
      ...(seenText && resolve('items', seenText) ? { oppItemSeen: resolve('items', seenText) } : {}) };
    doc!.turns.push({ replace: input, ...(shownLog.length ? { shown: shownLog } : {}) } as any);
    store(KEY_BATTLE, doc);
    const t0 = performance.now();
    result = null; searching = true;
    (document.getElementById('result') as HTMLElement).innerHTML = '<p>記録して計算中…</p>';
    try { view = (await ask({ type: 'replace', input })).view; } finally { searching = false; }
    renderBattle();
    runSearch(t0);
  };
}

async function recordTurn() {
  const msgEl = document.getElementById('t-msg')!;
  const our = (document.querySelector('input[name="t-our"]:checked') as HTMLInputElement | null)?.value;
  const opp = (document.querySelector('input[name="t-opp"]:checked') as HTMLInputElement | null)?.value;
  if (!our) { msgEl.textContent = 'こちらの行動を選んでください。'; return; }
  if (!opp) { msgEl.textContent = '相手の行動を選んでください。'; return; }
  const [ok, ov] = our.split(' ');
  const ours: TurnInput['ours'] = ok === 'none' ? { kind: 'none' } : ok === 'switch' ? { kind: 'switch', to: Number(ov) } : { kind: 'move', slot: Number(ov), mega: !!(document.getElementById('t-ourmega') as HTMLInputElement | null)?.checked };
  let oppAct: TurnInput['opp'];
  if (opp === 'none') oppAct = { kind: 'none' };
  else if (opp.startsWith('switch')) oppAct = { kind: 'switch', to: Number(opp.split(' ')[1]) };
  else {
    const mv = opp === 'other' ? resolve('moves', (document.getElementById('t-oppmove') as HTMLInputElement).value) : opp.slice(5);
    if (!mv) { msgEl.textContent = '相手の技の名前が分かりません。候補から選んでください。'; return; }
    oppAct = { kind: 'move', move: mv, mega: !!(document.getElementById('t-oppmega') as HTMLInputElement | null)?.checked };
  }
  const first = (document.querySelector('input[name="t-first"]:checked') as HTMLInputElement | null)?.value as 'us' | 'them' | undefined;
  if (ours.kind === 'move' && oppAct.kind === 'move' && !first) { msgEl.textContent = 'どちらが先に動いたかを選んでください。'; return; }
  const itemText = (document.getElementById('t-oppitem') as HTMLInputElement).value, abText = (document.getElementById('t-oppab') as HTMLInputElement).value;
  const oppItem = itemText ? resolve('items', itemText) : '', oppAbility = abText ? resolve('abilities', abText) : '';
  if (itemText && !oppItem) { msgEl.textContent = '相手の持ち物の名前が分かりません。'; return; }
  const seenText = (document.getElementById('t-oppitemseen') as HTMLInputElement | null)?.value ?? '';
  const oppItemSeen = seenText ? resolve('items', seenText) : '';
  if (seenText && !oppItemSeen) { msgEl.textContent = '見えただけの相手の持ち物の名前が分かりません。'; return; }
  if (abText && !oppAbility) { msgEl.textContent = '相手の特性の名前が分かりません。'; return; }
  // 画面の並び（場のポケモンが先頭）ではなく、欄のポケモンの番号（data-i）の順に読む
  const ourHps: number[] = [];
  document.querySelectorAll<HTMLInputElement>('.t-ourhp').forEach(x => { ourHps[Number(x.dataset.i)] = Number(x.value); });
  // ターンの後の場のポケモン（両方）と HP。こちらの場のポケモンの HP が0なら、交代先はまだ（死に出しの画面で選ぶ）
  const ourActive = Number((document.getElementById('t-ouractive') as HTMLSelectElement).value);
  const oppActive = Number((document.getElementById('t-oppactive') as HTMLSelectElement).value);
  const oppHpPct = Number((document.getElementById('t-opphp') as HTMLInputElement).value);
  const oppHps: Record<number, number> = {};
  document.querySelectorAll<HTMLInputElement>('input.t-oppother').forEach(x => { oppHps[Number(x.dataset.i)] = Number(x.value); });
  // 相手の交代技の交代先（交代先が同じターンに入れ替わったときだけ選ぶ欄）
  const pvEl = !(document.getElementById('row-opppivot') as HTMLElement | null)?.hidden ? document.querySelector<HTMLInputElement>('input[name="t-opppivot"]:checked') : null;
  const oppPivotTo = pvEl ? Number(pvEl.value) : undefined;
  // 場から下がった相手のポケモンの持ち物の発動
  const oppItems: Record<number, string> = {};
  for (const x of document.querySelectorAll<HTMLInputElement>('input.t-oppotheritem')) {
    if (!x.value) continue;
    const it = resolve('items', x.value);
    if (!it) { msgEl.textContent = `${jn('species', doc!.setup.oppSpecies[Number(x.dataset.i)])}の持ち物の名前が分かりません。`; return; }
    oppItems[Number(x.dataset.i)] = it;
  }
  // さいきのいのりで復活したポケモン。相手が倒れたときの交代先は、記録の後の死に出しの画面で選ぶ
  const ourRev = revived('t-ourrev', 'row-ourrev'), oppRev = revived('t-opprev', 'row-opprev');
  const ourStatus = (document.getElementById('t-ourstatus') as HTMLSelectElement).value as StatusID;
  const oppStatus = (document.getElementById('t-oppstatus') as HTMLSelectElement).value as StatusID;
  const critOpp = (document.getElementById('t-critopp') as HTMLInputElement).checked, critUs = (document.getElementById('t-critus') as HTMLInputElement).checked;
  if (!(document.getElementById('row-ourrev') as HTMLElement | null)?.hidden && ourRev === undefined) { msgEl.textContent = 'さいきのいのりで復活させたポケモンを選んでください。'; return; }
  if (!(document.getElementById('row-opprev') as HTMLElement | null)?.hidden && oppRev === undefined) { msgEl.textContent = 'さいきのいのりで復活した相手のポケモンを選んでください。'; return; }
  const input: TurnInput = {
    ours, opp: oppAct, first: ours.kind === 'move' && oppAct.kind === 'move' ? first : undefined,
    // 急所は、印をつけたときだけ「急所だった」。つけていなければ分からない（undefined）として計算する
    critOnOpp: critOpp ? true : undefined, critOnUs: critUs ? true : undefined,
    ...(Object.keys(oppItems).length ? { oppItems } : {}),
    ...(oppPivotTo !== undefined && oppPivotTo !== oppActive ? { oppPivotTo } : {}),
    oppItem: oppItem || undefined, oppAbility: oppAbility || undefined, ...(oppItemSeen ? { oppItemSeen } : {}),
    ourMega: !!(document.getElementById('t-ourmega') as HTMLInputElement | null)?.checked, oppMega: !!(document.getElementById('t-oppmega') as HTMLInputElement | null)?.checked,
    after: { ourActive, ourHp: ourHps[ourActive], ourStatus, oppActive, oppHpPct, oppStatus, ourHps, oppHps: Object.keys(oppHps).length ? oppHps : undefined },
    ...(ourRev !== undefined ? { ourRevived: ourRev } : {}), ...(oppRev !== undefined ? { oppRevived: oppRev } : {}),
    ...(missed('t-ourmiss', 'row-ourmiss') ? { ourMissed: true } : {}), ...(missed('t-oppmiss', 'row-oppmiss') ? { oppMissed: true } : {}),
    ...(document.querySelector('button.chip.disabled.on') ? { disabled: [0, 1].map(si => !!document.querySelector(`button.chip.disabled.on[data-side="${si}"]`)) as [boolean, boolean] } : {}),
    ...(document.querySelector('button.chip.confused.on') ? { confused: [0, 1].map(si => !!document.querySelector(`button.chip.confused.on[data-side="${si}"]`)) as [boolean, boolean] } : {}),
    ...(document.querySelector('button.chip.unbound.on') ? { boundEnded: [0, 1].map(si => !!document.querySelector(`button.chip.unbound.on[data-side="${si}"]`)) as [boolean, boolean] } : {}),
    ...(document.querySelector('button.chip.subbroken.on') ? { subBroken: [0, 1].map(si => !!document.querySelector(`button.chip.subbroken.on[data-side="${si}"]`)) as [boolean, boolean] } : {}),
    ...(document.querySelector('button.chip.drop.on') ? { drops: [0, 1].map(si => [...document.querySelectorAll<HTMLButtonElement>(`button.chip.drop.on[data-side="${si}"]`)].map(b => b.dataset.k!)) as [string[], string[]] } : {}),
  };
  doc!.turns.push({ input, ...(shownLog.length ? { shown: shownLog } : {}) });
  store(KEY_BATTLE, doc);
  // 前のターンのおすすめを、押した時点で消す（記録の途中で古いおすすめを見せない）
  // 計算時間は「記録して計算」を押した時点から数える（ターンの再現にかかった時間を、探索の時間から引く）
  const t0 = performance.now();
  result = null; searching = true;
  (document.getElementById('result') as HTMLElement).innerHTML = '<p>記録して計算中…</p>';
  try { view = (await ask({ type: 'record', input })).view; } finally { searching = false; }
  renderBattle();
  runSearch(t0);
}

/** t0 から数えて、計算時間（既定25秒）の中に収める。探索の後のまとめと表示の分として、少し残して打ち切る。 */
// おすすめの計算の番号。新しい計算を始めたら、前の計算の答えは表示しない（場のポケモンが変わった後に、前の盤面の答えを出さない）
let searchGen = 0;
/**
 * 計算の始めと終わりに、おすすめの欄・死に出しのおすすめ・知らせだけを書き換える。
 * 前は画面全体を作り直していたので、計算中に入れた①②③が消えた（2026-12-04 利用者の指摘）
 */
function updateResult() {
  const box = document.getElementById('result');
  if (!box) { renderBattle(); return; }
  box.innerHTML = resultHtml();
  syncRecSel();
  const fl = document.getElementById('faint-line'); if (fl) fl.innerHTML = faintRecLine();
  document.querySelectorAll<HTMLElement>('.faint-rec').forEach(el => { el.innerHTML = faintRecOf(Number(el.dataset.i)); });
  const msg = document.getElementById('b-message'); if (msg) msg.textContent = message;
}
async function runSearch(t0 = performance.now()) {
  if (!view) return;
  const gen = ++searchGen;
  // 決着していれば探索しない
  if (!view.pos.sides[0].mons.some((m: any) => m.hp > 0) || view.opp.filter((o: any) => o.fainted).length >= 3) { result = null; searching = false; updateResult(); return; }
  // 相手だけが死に出しの場面（相手が出したポケモンを入れるのを待つ）では、こちらの手はないので探索しない
  const pend: number[] = view.pending ?? [];
  if (pend.length && !pend.includes(0)) { result = null; searching = false; updateResult(); return; }
  searching = true; updateResult();
  try {
    const budget = searchBudget();
    const { positions } = await ask({ type: 'dets', k: searchSettings.dets, seed: Date.now() & 0xffffffff });
    const prepMs = performance.now() - t0;
    // 再現が長すぎて残りがないときも、手を出すために最低1秒は探索する
    if (gen !== searchGen) return;
    const r = await pool.run(positions as Position[], Math.max(1000, budget - prepMs - 300), { c: searchSettings.c, depth: searchSettings.depth, boost: searchSettings.boost, mode: searchSettings.mode, eps: searchSettings.eps });
    if (gen !== searchGen) return;
    result = { ...r, prepMs, totalMs: performance.now() - t0, budget };
    // 画面に出したおすすめを対戦記録に残す（2026-12-02 利用者の依頼。後で「サイトは何をすすめたか」を確かめるため）
    if (doc) {
      const rec: RecLog = { step: doc.turns.length, turn: view.turn, faint: pend.includes(0),
        top: displayTop(result).map((x: any) => ({ choice: x.choice, label: choiceLabel(x.choice) + (noEffect(x.choice) ? '（効果なし）' : ''), winRate: +x.winRate.toFixed(3), se: +x.se.toFixed(3), n: x.n, ...(x.closeToNext ? { closeToNext: true } : {}) })),
        iters: r.iters, ms: Math.round(r.ms), budget, ...(calibration ? { calibrated: true } : {}), at: new Date().toISOString() };
      doc.recs = [...(doc.recs ?? []).filter(x => x.step !== rec.step), rec];
      store(KEY_BATTLE, doc);
    }
  } catch (e: any) { if (gen !== searchGen) return; message = `計算のエラー：${e.message}`; }
  searching = false; updateResult();
}

async function refresh() {
  if (!doc) { renderSetup(); return; }
  app.innerHTML = '<p>記録から盤面を作っています…</p>';
  view = (await ask({ type: 'replay', battle: doc })).view;
  result = null;
  renderBattle();
  runSearch();
}

async function main() {
  ja = await (await fetch(`${base}data/names/ja.json`)).json();
  for (const kind of ['species', 'moves', 'items', 'abilities'] as const) {
    for (const [id, name] of Object.entries(ja[kind] as Record<string, string>)) { lookup[kind].set(id, id); lookup[kind].set(kata(name), id); }
  }
  for (const [id, al] of Object.entries(ja.speciesAliases ?? {}) as [string, string[]][]) for (const a of al) lookup.species.set(kata(a), id);
  const ls = await fetchJson(`${base}data/learn/settings.json`);
  if (ls?.settings) searchSettings = { ...DEFAULT_SETTINGS, ...ls.settings };
  calibration = pickCalibration(await fetchJson(`${base}data/learn/calibration.json`), searchSettings.mode);
  await ask({ type: 'load', priorsUrl: `${base}data/priors/sets.json`, teamsUrl: `${base}data/seed/teams_m7.json`, selectionsUrl: `${base}data/seed/selections_m7.json`, learnedUrl: `${base}data/priors/learned.json`, metaUrl: `${base}data/meta/prior.json`, envPriorUrl: `${base}data/env/prior.json` });
  await refresh();
}
(window as any).__battle = { get doc() { return doc; }, get view() { return view; }, get result() { return result; }, get searching() { return searching; } };
main().catch(e => { app.innerHTML = `<p>エラー：${esc(String(e?.message ?? e))}</p>`; });
