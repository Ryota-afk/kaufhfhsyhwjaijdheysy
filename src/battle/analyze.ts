// 対戦の記録係：入力されたターンから今の盤面を作り、相手の型の推定に手がかりを渡し、探索用の仮の盤面を作る。
// - ターンは、記録の出る Showdown（速さの層なし）で、相手の型を「今いちばんありそうな型」にして何通りか打ち直し、
//   見えた結果（どちらが先、HP、急所、場のポケモン、状態異常）にいちばん合う展開を選ぶ。能力ランク・天気・まきびし等はその展開から取る。
//   見えた数字（HP、状態異常、場のポケモン）は入力の値で上書きする。
// - 相手のHPは割合（%）で持ち、仮の盤面を作るときに、その型の最大HPで実数に直す。
import { makeRunner } from '../engine/runner.ts';
import type { Position, PosMon, PosSide, MonSet, StatusID, Action } from '../engine/position.ts';
import { expandPrior, OpponentSet, clueItem, clueNotItem, clueAbility, type PriorEntry, type SetCand } from '../infer/sets.ts';
void clueAbility;
import { makeCalc, shownPercent, type Residual } from '../infer/calc.ts';
import { BenchModel } from '../infer/bench.ts';
import { mergePriors, type Learned } from '../learn/merge.ts';
import { applyMetaPrior, type MetaPrior } from '../meta/prior.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface BattleSetup {
  ours: MonSet[];          // こちらの選出3匹（並びはこの順。番号はこの並び）
  ourLead: number;
  oppSpecies: string[];    // 相手の6匹（英語名。番号はこの並び）
  ourTeamJa: string[];     // こちらの6匹の日本語名（選出の出し分けの照合用）
}
/** 2つの行動が同じか（技の番号とメガシンカの有無、または交代先）。mega の印がないことと false は同じに扱う。 */
export const sameAction = (x: Action, y: Action) => x.kind === y.kind && (x.kind === 'switch' ? x.to === (y as any).to : x.slot === (y as any).slot && !!x.mega === !!(y as any).mega);
/** 結果の予想（predict の戻り値）。HP は乱数ごとの中央値、場のポケモン・状態異常はいちばん多いもの。 */
export interface Prediction {
  first: 'us' | 'them' | undefined; firstSure: number;
  ourHps: number[]; ourActive: number; ourStatus: string;
  oppActive: number; oppHpPct: number; oppStatus: string; oppHpRange: [number, number]; n: number;
  oppHps: Record<number, number>;
}
export type OppAction = { kind: 'move'; move: string; mega?: boolean } | { kind: 'switch'; to: number } | { kind: 'none' };
export type OurAction = Action | { kind: 'none' };
export interface TurnInput {
  ours: OurAction;
  opp: OppAction;
  first?: 'us' | 'them';           // 両方が技を出したとき、どちらが先だったか
  critOnOpp?: boolean;             // こちらの攻撃が急所だった（入れていなければ undefined＝分からない）
  critOnUs?: boolean;              // 相手の攻撃が急所だった（同上）
  oppItem?: string;                // 相手の持ち物の発動（英語名）
  oppItemSeen?: string;            // 見えただけの相手の場のポケモンの持ち物（こちらのおみとおし等。使っていない。英語名。2026-12-02 利用者の依頼）
  oppItems?: Record<number, string>; // そのターンに場から下がった相手のポケモンの持ち物の発動（相手の6匹の番号 → 英語名）。ドラゴンテールで出される前に食べたきのみ等
  oppAbility?: string;             // 相手の特性の発動（英語名）
  ourMega?: boolean;               // こちらがこのターンにメガシンカした（技を出せなくてもメガシンカは起きる）
  oppMega?: boolean;               // 相手がこのターンにメガシンカした
  oppRevived?: number;             // 相手のさいきのいのりで復活したポケモン（6匹の番号）。HP は半分
  oppPivotTo?: number;             // 相手の交代技（とんぼがえり等）の交代先（6匹の番号）。交代先が同じターンにドラゴンテール等で入れ替わり、ターンの終わりの場のポケモンと違うときに入れる
  drops?: [string[], string[]];    // 追加効果で下がった能力（[こちら, 相手]。例：[[], ['spa']] は相手のとくこうが1段階下がった）
  subBroken?: [boolean, boolean];  // みがわりが壊れた（[こちら, 相手]。画面に「みがわりは壊れてしまった」と出る）
  confused?: [boolean, boolean];   // こんらんした（[こちら, 相手]。画面に「こんらんした」と出る。げきりん等の終わりの「つかれはてて」も含む）
  disabled?: [boolean, boolean];   // かなしばりにされた（[こちら, 相手]。かなしばり・のろわれボディ。画面に出る）
  boundEnded?: [boolean, boolean]; // うずしお・まとわりつく等のしめつけが解けた（[こちら, 相手]。画面に「○○から解放された」と出る）
  ourMissed?: boolean;             // こちらの技が外れた（画面の「外れた」）
  oppMissed?: boolean;             // 相手の技が外れた
  ourRevived?: number;             // こちらのさいきのいのりで復活したポケモン（盤面の並び）
  // ourActive の HP が0なら、そのポケモンは倒れて交代先がまだ（死に出しの場面）。oppActive も同じ（相手の HP% が0で、両方倒れたとき）
  // oppHps：ターンの後の場のポケモン以外の相手のポケモンの HP%（6匹の番号 → %）。場から下がったポケモン（とんぼがえり・ドラゴンテール・倒れた等）の値
  after: { ourActive: number; ourHp: number; ourStatus: StatusID; oppActive: number; oppHpPct: number; oppStatus: StatusID; ourHps?: number[]; oppHps?: Record<number, number> };
  visible?: VisibleState;
}
/** 画面に見える状態（「今の状態」欄で確かめ・直したもの）。入っていれば、再現の値を上書きする。 */
export interface VisibleState {
  boosts?: [Partial<Record<string, number>>, Partial<Record<string, number>>];   // こちらの場のポケモン、相手の場のポケモン
  weather?: string; terrain?: string; trickroom?: boolean;                        // '' はなし
  cond?: [Record<string, number>, Record<string, number>];                        // まきびし等（層の数か、ある=1）
  condTurns?: [Record<string, number>, Record<string, number>];                   // 壁・おいかぜの残りターン（入れたときだけ）
  fieldTurns?: { weather?: number; terrain?: number; trickroom?: number };        // 天気・フィールド・トリックルームの残りターン（入れたときだけ）
  vol?: [{ leechseed?: boolean; substitute?: boolean; confusion?: boolean }, { leechseed?: boolean; substitute?: boolean; confusion?: boolean }];  // 場のポケモンのやどりぎのタネ・みがわり・こんらん
  ourItem?: string;   // こちらの場のポケモンが今持っている持ち物（id、'' はなし）。トリック等で変わったとき用
}
export interface StartInput { oppLead: number; oppAbility?: string; oppItem?: string }
/** 死に出し：倒れたポケモンに代わって出したポケモンと、出てきた後の HP（ステルスロック等の後）。ourTo はこちらの3匹の番号、oppTo は相手の6匹の番号。 */
export interface ReplaceInput { ourTo?: number; oppTo?: number; ourHps?: number[]; oppHpPct?: number; oppAbility?: string; oppItem?: string; oppItemSeen?: string }

interface OppMonState { seen: boolean; hpPct: number; status: StatusID; fainted: boolean }

/** learned：対戦記録から数えた型の割合と選出の傾向（data/priors/learned.json）。あれば最初の確率に混ぜる。 */
/** meta：見つけた構築の使われ方（docs/plan.md の MT-4、data/meta/prior.json）。あれば型の割合と選出に入る割合をそれに寄せる（対戦記録の数えはその上に混ぜる）。 */
/** envRates：今の環境から作った、種族の選出に入る割合（docs/plan.md の EV-7、data/env/prior.json の rates）。あれば、見つけた構築の割合の代わりに控えの予想に使う。 */
export function makeAnalyzer(PS: any, FORMAT: string, basePriors: { species: Record<string, PriorEntry> }, teams: any[], selections: any[], learned?: Learned | null, meta?: MetaPrior | null, envRates?: Record<string, number> | null) {
  const priors = mergePriors(applyMetaPrior(basePriors, meta), learned);
  const Runner = makeRunner(PS, FORMAT);
  const dex = PS.Dex.forFormat(FORMAT);
  const calc = makeCalc(PS, FORMAT);
  const bench = new BenchModel(teams, selections, learned?.bench, envRates ?? meta?.rates);
  /** 今の特性：メガシンカしていればメガシンカ後の姿の特性（Showdown のメガストーンの megaStone から姿を引く）。 */
  const abilityNow = (m: { set: MonSet; mega?: boolean }): string => {
    if (!m.mega) return m.set.ability;
    const st: any = dex.items.get(m.set.item).megaStone;
    const forme = st ? (typeof st === 'string' ? st : st[dex.species.get(m.set.species).name] ?? Object.values(st)[0]) : null;
    return forme ? dex.species.get(forme).abilities['0'] : m.set.ability;
  };
  const maxhpOf = (set: MonSet) => dex.species.get(set.species).baseStats.hp + set.evs.hp + 75;

  // 使った側のHPがそのターンのうちに動く技（回復・吸い取り・反動・やどりぎのタネ・みがわり等）
  const SELF_HP = new Set(['synthesis', 'moonlight', 'morningsun', 'shoreup', 'strengthsap', 'rest', 'painsplit', 'wish', 'leechseed', 'ingrain', 'aquaring',
    'substitute', 'bellydrum', 'filletaway', 'clangoroussoul', 'curse', 'steelbeam', 'mindblown', 'chloroblast', 'healingwish', 'lunardance', 'memento', 'finalgambit',
    'explosion', 'selfdestruct', 'mistyexplosion', 'highjumpkick', 'jumpkick', 'shedtail', 'junglehealing', 'lifedew', 'swallow', 'milkdrink', 'softboiled', 'recover', 'slackoff', 'roost']);
  type FieldKind = 'weather' | 'terrain' | 'reflect' | 'lightscreen' | 'auroraveil';
  const SCREENS: FieldKind[] = ['reflect', 'lightscreen', 'auroraveil'];
  const FIELD_KINDS: FieldKind[] = ['weather', 'terrain', ...SCREENS];
  /** 使い切りの持ち物（発動が見えたら、その持ち物はなくなる）。ふうせんは出てきたときに表示されるだけなので含めない（割れたかは再現で決める）。 */
  const consumable = (item: string) => { const it = dex.items.get(item); return it.isBerry || ['focussash', 'whiteherb', 'mentalherb', 'powerherb', 'redcard', 'ejectbutton', 'ejectpack', 'weaknesspolicy', 'boosterenergy', 'roomservice', 'throatspray', 'adrenalineorb', 'blunderpolicy', 'mirrorherb', 'cellbattery', 'absorbbulb', 'snowball', 'luminousmoss'].includes(it.id); };
  // 自分の最大HPの決まった割合を回復する技（じこさいせい・はねやすめ等。Showdown の move.heal を持ち、自分が対象）
  const selfHeal = (m: string) => { const mv = dex.moves.get(m); return !!mv.heal && mv.target === 'self'; };
  // 再現の記録で、who（'p1a' か 'p2a'）の技 moveName が相手にダメージを与えたか（効果なし・外れ・失敗・ためるターン・まもる等なら false）。
  // 回復の技と同じターンは、HPが増えて終わることがあり「HPが減った」で当たったかを見分けられないので、こちらで見る
  const moveDamaged = (log: string[], who: 'p1a' | 'p2a', moveName: string) => {
    const other = who === 'p1a' ? 'p2a' : 'p1a';
    const i = log.findIndex(l => l.startsWith(`|move|${who}: `) && l.split('|')[3] === moveName && !l.includes('[from]'));
    if (i < 0) return false;
    for (let k = i + 1; k < log.length && !/^\|(move|turn|upkeep)\|?/.test(log[k]); k++) if (log[k].startsWith(`|-damage|${other}: `) && !log[k].includes('[from]')) return true;
    return false;
  };
  // ダメージが、打つ側の今のHPや前に受けたダメージ（Showdown の damageCallback）、行動の順やこのターン・前のターンの出来事（basePowerCallback が
  // queue・hurtBy 等を見る）で決まる技。ダメージの手がかりは盤面だけで計算するので、これらは型の手がかりにしない
  // （しっぺがえしは、計算では「相手がもう動いた」扱いになり、いつも2倍で数えていた。2026-12-01 種24で見つかった）
  // 画面の HP%（切り捨て。shownPercent）から HP に戻す：画面でその割合と表示される HP の範囲の真ん中（偶数個なら上の方）。
  // 前は「最大HP×割合÷100 を四捨五入」で、その割合と表示されない HP になることがあった（157 の 64% → 100 は 63% と表示される）。
  // さいせいりょくの回復を足すと2ずれた（2026-12-03 flow-e2e 試合3、ドヒドイデ）
  const hpOfPct = (pct: number, mx: number): number => {
    if (pct <= 0) return 0;
    const hs: number[] = [];
    for (let h = 1; h <= mx; h++) if (shownPercent(h, mx) === pct) hs.push(h);
    return hs.length ? hs[Math.floor(hs.length / 2)] : Math.max(1, Math.round(mx * pct / 100));
  };
  const STATE_DAMAGE = new Set(['finalgambit', 'endeavor', 'counter', 'mirrorcoat', 'metalburst', 'comeuppance', 'bide',
    'payback', 'avalanche', 'revenge', 'assurance', 'ragefist', 'stompingtantrum', 'temperflare', 'round', 'spitup', 'beatup', 'boltbeak', 'fishiousrend', 'retaliate', 'lashout']);
  // HP で威力が変わる技。相手の HP は割合でしか分からず、1つずれると威力が変わって本当の型が消える（2026-12-02 M-D の確かめ、相手のふんか）。
  // 使う側の HP（ふんか等）は相手が使ったとき、受ける側の HP（にぎりつぶす等）はこちらが使ったときだけ、相手の HP が満タンでなければ使わない
  const ATTACKER_HP_MOVES = ['eruption', 'waterspout', 'dragonenergy', 'flail', 'reversal'];
  const TARGET_HP_MOVES = ['crushgrip', 'wringout', 'hardpress'];
  // ターンの途中で天気・フィールドが変わった（交代で出たポケモンのすなおこし等）か。ターンの終わりにすなあらし等のダメージ・回復が入る
  const fieldMoved = (a: Position, b: Position) => (a.field?.weather?.id ?? '') !== (b.field?.weather?.id ?? '') || (a.field?.terrain?.id ?? '') !== (b.field?.terrain?.id ?? '');
  // そのターンの記録に、天気・フィールドの終わり（|-weather|none、|-fieldend|）があったか（終わった後に死に出しで起こし直すと、始めと終わりの天気が同じに見える）
  const fieldEnded = (log: string[]) => log.some(l => l.startsWith('|-weather|none') || l.startsWith('|-fieldend|'));
  // そのターンに、どちらかの姿が変わったか（バトルスイッチ等。|-formechange|・|detailschange|）。姿で能力が変わるので、ダメージの手がかりにしない
  const formeChanged = (log: string[]) => log.some(l => l.startsWith('|-formechange|') || l.startsWith('|detailschange|'));
  // who の持ち物が、技（はたきおとす・どろぼう・むしくい等）でなくなったか、回復できなくなる状態（サイコノイズ等）になったか（そのターンの記録で）
  const itemTakenByMove = (log: string[], who: 'p1a' | 'p2a') => log.some(l => l.startsWith(`|-enditem|${who}: `) && l.includes('[from] move:'));
  const healBlockedNow = (log: string[], who: 'p1a' | 'p2a') => log.some(l => l.startsWith(`|-start|${who}: `) && l.includes('Heal Block'));
  // 回復できなくなる状態（サイコノイズ等）が、このターンに始まった・終わった（終わるとすぐオボンのみを食べる等、順が計算と違ってくるので使わない）
  const healBlockMoved = (log: string[], who: 'p1a' | 'p2a') => log.some(l => (l.startsWith(`|-start|${who}: `) || l.startsWith(`|-end|${who}: `)) && l.includes('Heal Block'));
  // who のふうせんがこのターンに割れた（地面に着くので、グラスフィールドで回復する）
  // 天気・フィールドが起きた行（そのターンの記録）。メガシンカのひでり等
  const fieldStarted = (log: string[]) => log.some(l => (l.startsWith('|-weather|') && !l.includes('[upkeep]')) || l.startsWith('|-fieldstart|'));
  // 技（attacker の |move|）より前に、能力ランクが変わった行があるか（メガシンカのいかく等）
  const boostBefore = (log: string[], attacker: 'p1a' | 'p2a') => {
    const i = log.findIndex(l => l.startsWith(`|move|${attacker}: `) && !l.includes('[from]'));
    return i > 0 && log.slice(0, i).some(l => /^\|-(boost|unboost|setboost|clearboost|clearallboost)\|/.test(l));
  };
  // 相手→こちらのダメージの手がかりで、見えても使える相手の持ち物（こちらの HP に関係しない。ゴツゴツメットは計算に入れる）
  const OPP_ITEMS_SAFE = ['leftovers', 'sitrusberry', 'lifeorb', 'choiceband', 'choicespecs', 'choicescarf', 'focussash', 'expertbelt', 'rockyhelmet', 'shellbell'];
  const balloonPopped = (log: string[], who: 'p1a' | 'p2a') => log.some(l => l.startsWith(`|-enditem|${who}: `) && l.includes('Air Balloon'));
  // 技（attacker の |move|）より前に、攻撃した側か受けた側の状態異常が変わった（やけど・たたりめ・からげんき等でダメージが変わる）
  const statusBefore = (log: string[], attacker: 'p1a' | 'p2a') => {
    const i = log.findIndex(l => l.startsWith(`|move|${attacker}: `) && !l.includes('[from]'));
    return i > 0 && log.slice(0, i).some(l => l.startsWith('|-status|') || l.startsWith('|-curestatus|'));
  };
  // 受けた側（'p1a' か 'p2a'）の HP が、技のダメージ以外でも動いたターンか：こんらんしていた（自分を攻撃することがある）、
  // または再現の記録で受けた側に [from] つきのダメージ・回復（こんらんの自分への攻撃等）か HP の書き換えがある
  // modeled：計算に入れた増減（たべのこし・オボンのみ・すなあらし・グラスフィールド・どく・やけど）の [from] は除く
  const MODELED_FROM = ['[from] item: Leftovers', '[from] item: Sitrus Berry', '[from] Sandstorm', '[from] Grassy Terrain', '[from] psn', '[from] brn'];
  const otherHpChange = (log: string[], who: 'p1a' | 'p2a', confused: boolean, modeled = false) => confused ||
    log.some(l => (l.startsWith(`|-damage|${who}: `) || l.startsWith(`|-heal|${who}: `)) && l.includes('[from]') && !(modeled && MODELED_FROM.some(f => l.includes(f)))) || log.some(l => l.startsWith(`|-sethp|${who}: `)) ||
    // みらいよち・はめつのねがいが、このターンの終わりに当たった（記録の行に [from] がつかず、技のダメージに混ざる。2026-12-02 M-D のラティオスで見つけた）
    log.some(l => l.startsWith(`|-end|${who}: `) && /move: (Future Sight|Doom Desire)/.test(l));
  // 天気・フィールド・状態異常で、ターンの終わりの HP の増減が計算と違ってくる特性（あめうけざら・かんそうはだ・アイスボディ・サンパワー・ポイズンヒール・うるおいボディ・だっぴ）
  const RESIDUAL_ABILITIES = ['raindish', 'dryskin', 'icebody', 'solarpower', 'poisonheal', 'hydration', 'shedskin'];
  const SAND_IMMUNE_AB = ['overcoat', 'sandveil', 'sandrush', 'sandforce', 'magicguard'];
  const typesNow = (m: PosMon, ability?: string): string[] => {
    if (m.vol?.types) return m.vol.types;
    const st: any = m.mega ? dex.items.get(m.set.item).megaStone : null;
    const forme = st ? Object.entries(st).find(([k]) => dex.species.get(k).baseSpecies === dex.species.get(m.set.species).baseSpecies)?.[1] as string : null;
    return dex.species.get(forme ?? m.forme ?? m.set.species).types;
  };
  /** ポケモン m（持ち物 item・特性 ability）の、ダメージの後のターンの終わりまでの HP の増減。計算できないときは null */
  // who が、other の技より前に動こうとした（技を出した、またはねむり・まひ・ひるみ等で動けなかった）か。
  // きょけんとつげきの「受けるダメージ2倍」は、使ったポケモンが次に動こうとした時点で切れる（Showdown：onBeforeMovePriority 100 で、ねむり等の判定より先）。
  // 前は「技を出して先に動いた」ときだけ切っていて、ねむりで動けなかったターンも2倍のままで計算し、本当の型が消えた（2026-12-03、M-8 のセグレイブで見つけた）
  const triedBefore = (log: string[], who: 'p1a' | 'p2a', other: 'p1a' | 'p2a') => {
    const a = log.findIndex(l => (l.startsWith(`|move|${who}: `) && !l.includes('[from]')) || l.startsWith(`|cant|${who}: `));
    const b = log.findIndex(l => l.startsWith(`|move|${other}: `) && !l.includes('[from]'));
    return a >= 0 && (b < 0 || a < b);
  };
  const roostedNow = (log: string[], who: 'p1a' | 'p2a') => log.some(l => l.startsWith(`|-singleturn|${who}: `) && l.includes('move: Roost'));
  // roosted：そのターンにはねやすめを出した（ターンの終わりまでひこうタイプがなくなり、グラスフィールドで回復する。Showdown の roost。2026-12-03 M-8 のボーマンダで見つけた）
  const residualOf = (m: PosMon, item: string, ability: string, itemGone: boolean, endStatus: string, startStatus: string, statusTime: number | undefined, field: Position['field'], end: boolean, roosted = false): Residual | null => {
    const W = field?.weather?.id ?? '', TR = field?.terrain?.id ?? '';
    if (W && !['sunnyday', 'raindance', 'sandstorm', 'snowscape'].includes(W)) return null;
    if (TR && !['electricterrain', 'grassyterrain', 'mistyterrain', 'psychicterrain'].includes(TR)) return null;
    const ab = toID(ability), it = itemGone ? '' : toID(item);
    if (RESIDUAL_ABILITIES.includes(ab) && (W || ['psn', 'tox', 'brn'].includes(endStatus))) return null;
    const types = roosted ? typesNow(m, ab).filter(x => x !== 'Flying') : typesNow(m, ab);
    const sand = W === 'sandstorm' && !types.some(x => ['Rock', 'Ground', 'Steel'].includes(x)) && !SAND_IMMUNE_AB.includes(ab) && it !== 'safetygoggles';
    const grassy = TR === 'grassyterrain' && !types.includes('Flying') && ab !== 'levitate' && it !== 'airballoon';
    const st = ab === 'magicguard' ? '' : (['psn', 'tox', 'brn'].includes(endStatus) ? endStatus as 'psn' | 'tox' | 'brn' : '');
    return { sitrus: it === 'sitrusberry', end, sand, grassy, leftovers: it === 'leftovers', status: st, toxStage: startStatus === 'tox' ? (statusTime ?? 0) : 0 };
  };
  // 出たときに天気・フィールドを変える特性（ひでり・すなおこし等。Showdown の onStart で setWeather・setTerrain を呼ぶもの）
  const FIELD_SETTERS = new Set(dex.abilities.all().filter((a: any) => /setWeather|setTerrain/.test(String(a.onStart ?? ''))).map((a: any) => a.id));
  // その持ち物でメガシンカした姿の特性（メガストーンでなければ ''）
  const megaAbility = (species: string, item: string) => {
    const st: any = dex.items.get(item).megaStone; if (!st) return '';
    const base = dex.species.get(species).baseSpecies;
    const forme = Object.entries(st).find(([k]) => dex.species.get(k).baseSpecies === base)?.[1] as string | undefined;
    return forme ? toID(dex.species.get(forme).abilities[0]) : '';
  };
  // 再現の記録で、先に動いた側（first）の技から、後に動いた側（second）の技までの間に、ダメージの計算に関わる変化がなかったか：
  // 間の行が、先の技の印（効果ばつぐん・いまひとつ・急所・外れ・連続技の数・失敗・効果なし）と、受けた側（target）への [from] のないダメージだけなら true。
  // 能力ランク・状態異常・場の状態・持ち物・特性の変化や、ほかの HP の増減（ゴツゴツメット・いのちのたま・吸い取り等）があれば false
  const quietBetween = (log: string[], first: 'p1a' | 'p2a', second: 'p1a' | 'p2a', target: 'p1a' | 'p2a') => {
    const i = log.findIndex(l => l.startsWith(`|move|${first}: `) && !l.includes('[from]'));
    if (i < 0) return false;
    const j = log.findIndex((l, k) => k > i && l.startsWith(`|move|${second}: `) && !l.includes('[from]'));
    if (j < 0) return false;
    const ok = (l: string) => l === '|' || l.startsWith('|split|') || /^\|-(supereffective|resisted|crit|miss|hitcount|fail|immune)\|/.test(l) ||
      (l.startsWith(`|-damage|${target}: `) && l.split('|').length === 4);
    return log.slice(i + 1, j).every(ok);
  };
  const selfHpMove = (m: string) => { const mv = dex.moves.get(m); return !!(mv.drain || mv.recoil || mv.heal || mv.selfdestruct || mv.hasCrashDamage || mv.mindBlownRecoil || SELF_HP.has(mv.id)); };

  return class Analyzer {
    setup: BattleSetup;
    opp: OppMonState[];
    sets: OpponentSet[];               // 相手の6匹それぞれの型の推定
    benchDist: Map<string, number>;
    pos!: Position;                    // 今の盤面（相手の型は「いちばんありそうな型」で置いたもの）
    oppOrder: number[] = [];           // pos.sides[1].mons の各ポケモンが、相手の6匹の何番か
    turn = 0;
    /** みらいよち・はめつのねがいが当たるターン（[こちらの場に当たる, 相手の場に当たる]）。場所の状態で盤面の形に入らないので、再現の記録にも出ない（2026-12-02） */
    futureLand: [number[], number[]] = [[], []];
    notes: string[] = [];              // 直近のターンの再現についての注意
    itemChanged: boolean[] = [false, false, false, false, false, false]; // トリック等で持ち物が入れ替わったかもしれないポケモン
    itemGone: boolean[] = [false, false, false, false, false, false];    // 持ち物がなくなったのが画面で見えたポケモン（使い切りの持ち物の発動、はたきおとす）
    constructor(setup: BattleSetup) {
      this.setup = setup;
      this.opp = setup.oppSpecies.map(() => ({ seen: false, hpPct: 100, status: '', fainted: false }));
      this.sets = setup.oppSpecies.map(sp => new OpponentSet(expandPrior(priors.species[toID(sp)] ?? priors.species[toID(dex.species.get(sp).baseSpecies)])));
      this.applyTeamMatch();
      this.benchDist = bench.prior(setup.oppSpecies, setup.ourTeamJa);
    }

    /**
     * 相手のポケモン i の持ち物が見えた。同じ持ち物は1チーム1つまで（Item Clause）なので、ほかの相手のポケモンはその持ち物を持てない。
     */
    revealItem(i: number, item: string) {
      this.revealedItem[i] = toID(item);
      this.sets[i].add(clueItem(item));
      // イリュージョンを持てるポケモン（ゾロアーク等）には使わない：見えた持ち物は、ほかのポケモンに化けたゾロアークのものかもしれない
      // （化けの皮がはがれないまま下がると、書き換えられず、ゾロアークの本当の持ち物が消えた。2026-12-03、M-8 のゾロアーク（ヒスイのすがた）で見つけた）
      this.sets.forEach((s, j) => { if (j !== i && !Object.values(dex.species.get(this.setup.oppSpecies[j]).abilities).includes('Illusion')) s.add(clueNotItem(item)); });
    }

    /** 相手のポケモン i の、今いちばんありそうな型（見えた技を必ず含める）。 */
    mapSet(i: number, mustMove?: string, extra?: (c: SetCand) => number): MonSet {
      const s = this.sets[i];
      let post = s.posterior() ?? s.cands.map(c => c.prior);
      // extra：今のターンだけの手がかり（予想で決めた行動順など）。全部の候補が0になるときは使わない
      if (extra) { const w = post.map((p, k) => p * extra(s.cands[k])); if (w.some(x => x > 0)) post = w; }
      let best = 0; post.forEach((p, k) => { if (p > post[best]) best = k; });
      return this.candSet(i, best, mustMove);
    }
    /** 相手のポケモン i の候補 k の型（見えた技を必ず含める）。 */
    candSet(i: number, k: number, mustMove?: string): MonSet {
      const s = this.sets[i];
      const c = s.cands[k];
      let moves = c.generic ? [...s.moves] : [...c.moves];
      if (c.generic) { const probs = [...s.moveProbabilities().keys()]; for (const m of probs) if (moves.length < 4 && !moves.includes(m)) moves.push(m); }
      for (const m of [...s.moves, ...(mustMove ? [mustMove] : [])]) if (!moves.some(x => toID(x) === toID(m))) { if (moves.length >= 4) moves.pop(); moves.unshift(m); }
      return { species: this.setup.oppSpecies[i], item: toID(c.item), ability: toID(c.ability), nature: c.nature, evs: c.evs, moves: moves.slice(0, 4).map(toID) };
    }

    /** 相手の選出の3匹（見えたポケモン＋ありそうなポケモン）。 */
    oppTrio(): number[] {
      const seen = this.opp.map((o, i) => o.seen ? i : -1).filter(i => i >= 0);
      const inc = BenchModel.inclusion(this.benchDist, seen);
      const rest = [0, 1, 2, 3, 4, 5].filter(i => !seen.includes(i)).sort((a, b) => inc[b] - inc[a]);
      return [...seen, ...rest].slice(0, 3);
    }

    /** 対戦の始まり：先発を出した直後の盤面を作る（特性の効果も入る）。 */
    /** 相手のポケモン i の種族（とそのメガシンカ）が持てる特性。 */
    possibleAbilities(i: number): Set<string> {
      const owner = dex.species.get(this.setup.oppSpecies[i]);
      const out = new Set<string>([...Object.values(owner.abilities).map((a: any) => toID(a))]);
      for (const it of dex.items.all()) if (it.megaStone) for (const [from, f] of Object.entries(it.megaStone) as [string, string][]) if (dex.species.get(from).baseSpecies === owner.baseSpecies) out.add(toID(dex.species.get(f).abilities['0']));
      return out;
    }

    start(s: StartInput) {
      this.opp[s.oppLead].seen = true;
      this.updateTeamItems();
      // その種族（とメガシンカ）が持てない特性は、トレース等で写したものなので、手がかりにしない（record と同じ）
      if (s.oppAbility && this.possibleAbilities(s.oppLead).has(toID(s.oppAbility))) this.sets[s.oppLead].add(clueAbility(s.oppAbility));
      if (s.oppItem) this.revealItem(s.oppLead, s.oppItem);
      const trio = this.oppTrio().filter(i => i !== s.oppLead);
      this.oppOrder = [s.oppLead, ...trio].slice(0, 3);
      const pos: Position = {
        sides: [
          { mons: this.setup.ours.map(set => ({ set, hp: maxhpOf(set), status: '' as StatusID })), active: this.setup.ourLead },
          { mons: this.oppOrder.map(i => ({ set: this.mapSet(i), hp: 0, status: '' as StatusID })), active: 0 },
        ],
      };
      for (const m of pos.sides[1].mons) m.hp = maxhpOf(m.set);
      const r = new Runner(pos, 1, true);
      this.pos = r.toPosition();
      this.trackWeather(this.pos, r.battle.log, this.oppOrder, false, false);
    }

    /** pos の相手側を、今の推定（いちばんありそうな型）と見えている HP% で作り直す。order は相手の6匹の番号。 */
    private oppSide(order: number[], from: Position, sets: (i: number) => MonSet): PosSide {
      const old = from.sides[1];
      const byIdx = new Map(this.oppOrder.map((oi, k) => [oi, old.mons[k]]));
      const mons: PosMon[] = order.map(i => {
        let set = sets(i);
        const prev = byIdx.get(i);
        // メガシンカ済みなのに、型の持ち物がその種族のメガストーンでない（見えた技がどの候補とも合わず、最初の確率に戻ったとき等）は、メガストーンにする
        if (prev?.mega && !dex.items.get(set.item).megaStone) {
          const stone = dex.items.all().find((it: any) => it.megaStone && Object.keys(it.megaStone).some((k: string) => dex.species.get(k).baseSpecies === dex.species.get(set.species).baseSpecies));
          if (stone) set = { ...set, item: stone.id };
        }
        const o = this.opp[i];
        const hp = o.fainted ? 0 : hpOfPct(o.hpPct, maxhpOf(set));
        const m: PosMon = { set, hp, status: o.fainted ? '' : o.status };
        if (this.itemGone[i]) m.itemGone = true;
        // トリック等で持ち物が入れ替わったポケモンは、再現で決まった持ち物（こちらから渡ったもの等）を引き継ぐ。
        // 前は毎ターン型の持ち物に戻していたので、2回目のトリックや、渡したこだわりの固定がずれた
        if (prev && this.itemChanged[i]) {
          if (prev.itemGone) m.itemGone = true;
          else { const it = prev.heldItem ?? toID(prev.set.item); if (it !== toID(set.item)) m.heldItem = it; }
        }
        if (prev) {
          if (prev.boosts) m.boosts = prev.boosts; if (prev.vol) m.vol = prev.vol;
          // へんげんじざい・リベロでのタイプの変化は、その特性の型だけに引き継ぐ（特性が違う型では起きていない）
          // トレースで写した特性は、トレースの型だけに引き継ぐ（作り直しで使った型がトレースで、今の型が違う特性なら、写していない）
          if (prev.vol?.ability && toID(prev.set.ability) === 'trace' && toID(set.ability) !== 'trace' && !dex.items.get(set.item).megaStone) { const v: any = { ...(m.vol ?? prev.vol) }; delete v.ability; if (Object.keys(v).length) m.vol = v; else delete m.vol; }
          if (prev.vol?.proteanUsed && !['protean', 'libero'].includes(toID(set.ability))) { const v: any = { ...(m.vol ?? {}) }; delete v.proteanUsed; delete v.types; if (Object.keys(v).length) m.vol = v; else delete m.vol; } if (prev.mega) m.mega = true; if (prev.forme) m.forme = prev.forme; if (prev.statusTime !== undefined) m.statusTime = prev.statusTime;
          // 最後に出した技・場に出てからの技の回数とターン数（アンコール・かなしばり・ねこだまし等に使う）
          if (prev.lastMove) m.lastMove = prev.lastMove; if (prev.moveActions !== undefined) m.moveActions = prev.moveActions; if (prev.activeTurns !== undefined) m.activeTurns = prev.activeTurns;
        }
        // こだわりの固定は、型の持ち物に合わせる：こだわり系なら最後に出した技に固定、そうでなければ固定なし
        // （再現に使った型と、探索で抜き出した型で持ち物が違うことがあるため。前は再現の型の固定をそのまま使っていた）
        // 持ち物が入れ替わったポケモンは、受け取った後に技を出したかで決まるので、再現の固定をそのまま使う
        if (prev && i === this.oppOrder[old.active] && !this.itemChanged[i]) {
          const choice = !m.itemGone && ['choiceband', 'choicespecs', 'choicescarf'].includes(toID(set.item));
          const vol: any = { ...(m.vol ?? {}) };
          if (choice && m.lastMove) vol.choicelock = toID(m.lastMove); else delete vol.choicelock;
          if (Object.keys(vol).length) m.vol = vol; else delete m.vol;
        }
        return m;
      });
      const activeIdx = this.oppOrder[old.active];
      return { mons, active: Math.max(0, order.indexOf(activeIdx)), megaUsed: old.megaUsed, cond: old.cond };
    }

    /** 1ターンを記録する。 */
    record(t: TurnInput) {
      this.turn++;
      this.notes = [];
      const start = this.pos;
      // このターンの終わりに、みらいよち等が当たるか。当たる側のダメージの手がかりは使わない（技のダメージに混ざる）
      const futureOnUs = this.futureLand[0].includes(this.turn), futureOnOpp = this.futureLand[1].includes(this.turn);
      {
        const FUTURE = ['futuresight', 'doomdesire'];
        if (t.ours.kind === 'move' && !t.ourMissed && FUTURE.includes(toID(this.ourMoveName(start, t.ours.slot)))) this.futureLand[1].push(this.turn + 2);
        if (t.opp.kind === 'move' && !t.oppMissed && FUTURE.includes(toID(t.opp.move))) this.futureLand[0].push(this.turn + 2);
      }
      // ターンの始めに、相手の持ち物がなくなっていたか（記録係が追っている印。盤面の印は再現に使った候補の持ち物のもの）
      const itemGoneAtStart = [...this.itemGone];
      const oppActiveIdx = this.oppOrder[start.sides[1].active];
      const beforePct = this.opp[oppActiveIdx].hpPct;
      // みがわりの有無の見込み（残りHPは画面に出ないので、あるかどうかだけ）：
      //  前からあって「壊れた」が押されていなければ残る。みがわりを張って HP が25%前後減ったら、ある（HP が足りず失敗したときは減らない）
      const subExpect = ((): [boolean | null, boolean | null] => {
        const us0 = start.sides[0].mons[start.sides[0].active], th0 = start.sides[1].mons[start.sides[1].active];
        const ourMv = t.ours.kind === 'move' ? toID(this.ourMoveName(start, t.ours.slot)) : '';
        const ourStay = t.ours.kind !== 'switch' && t.after.ourActive === start.sides[0].active && t.after.ourHp > 0;
        const oppStay = t.opp.kind !== 'switch' && t.after.oppActive === oppActiveIdx && t.after.oppHpPct > 0;
        // 張った HP の減り：1/4（その後のたべのこし等の回復1回分（1/16）は引く）
        const ourMx = maxhpOf(us0.set);
        const ourTried = ourMv === 'substitute', oppTried = t.opp.kind === 'move' && toID(t.opp.move) === 'substitute';
        const ourMade = ourTried && us0.hp - t.after.ourHp >= Math.floor(ourMx / 4) - Math.floor(ourMx / 16) - 1;
        const oppMade = oppTried && beforePct - t.after.oppHpPct >= 25 - 7;
        // 張った側より先に相手の攻撃が当たると、HP の減りが攻撃のぶんか、みがわりのぶんか分からない（失敗もありうる）。そのときは決めない
        const ourDamagingFoe = t.opp.kind === 'move' && dex.moves.get(t.opp.move).category !== 'Status';
        const oppDamagingFoe = t.ours.kind === 'move' && dex.moves.get(this.ourMoveName(start, t.ours.slot)).category !== 'Status';
        const ourUnclear = ourTried && ourDamagingFoe && t.first !== 'us';
        const oppUnclear = oppTried && oppDamagingFoe && t.first !== 'them';
        // 壊れた後に張り直した：張る側が後に動き（相手の攻撃で壊れてから張った）、HP が 1/4 減った
        const decide = (stay: boolean, broken: boolean | undefined, had: boolean, tried: boolean, made: boolean, unclear: boolean, movedSecond: boolean): boolean | null =>
          !stay ? null : broken ? (tried && made && movedSecond ? true : false) : had ? true : !tried ? false : unclear ? null : made;
        return [
          decide(ourStay, t.subBroken?.[0], !!us0.vol?.substitute, ourTried, ourMade, ourUnclear, t.first === 'them'),
          decide(oppStay, t.subBroken?.[1], !!th0.vol?.substitute, oppTried, oppMade, oppUnclear, t.first === 'us'),
        ];
      })();
      const subOf = (p: Position, si: 0 | 1) => !!p.sides[si].mons[p.sides[si].active]?.vol?.substitute;
      const subPenalty = (p: Position) => ([0, 1] as const).reduce<number>((acc, si) => acc + (subExpect[si] !== null && subOf(p, si) !== subExpect[si] ? 1 : 0), 0);
      // 交代先が新しく見えたポケモンなら、相手の3匹に入れる
      const newOpp = [t.opp.kind === 'switch' ? t.opp.to : -1, t.oppPivotTo ?? -1, t.after.oppActive].filter(i => i >= 0);
      for (const i of newOpp) this.opp[i].seen = true;
      const trio = this.oppTrio();
      const order = [oppActiveIdx, ...trio.filter(i => i !== oppActiveIdx)].slice(0, 3);
      // 手がかり（再現の前に、行動の順番・技・持ち物・特性）
      const oppMove = t.opp.kind === 'move' ? t.opp.move : undefined;
      const os = this.sets[oppActiveIdx];
      const oppSp = dex.species.get(this.setup.oppSpecies[oppActiveIdx]);
      // メタモン（へんしん）は、こちらの技を使うので、技・順番・ダメージの手がかりにしない
      const transformer = oppSp.baseSpecies === 'Ditto';
      // こちらのメタモン（かわりもので場に出るとへんしんする）は、能力が相手の写しになり、盤面の形では表せないので、順番・ダメージの手がかりにしない
      // （前は元のメタモンの能力で計算して、本当の型を消していた）
      const oppStartMon0 = () => start.sides[1].mons[start.sides[1].active];
      const oppFaintedBefore = this.opp.filter(o => o.fainted).length;
      const ourTransformer = dex.species.get(start.sides[0].mons[start.sides[0].active].set.species).baseSpecies === 'Ditto';
      // へんげんじざい・リベロでタイプが変わる（盤面の形がタイプの変化を持たない）ので、ダメージの手がかりにしない
      // メガシンカ後の姿の特性も見る（きずなへんげのゲッコウガ自体はへんげんじざいを持たないが、メガゲッコウガはへんげんじざい。2026-12-02 M-D）
      const megaFormeAbilities = dex.items.all().filter((it: any) => it.megaStone).flatMap((it: any) => Object.entries(it.megaStone).filter(([k]) => dex.species.get(k).baseSpecies === oppSp.baseSpecies).map(([, f]) => dex.species.get(f as string).abilities[0]));
      const typeShifter = [...Object.values(oppSp.abilities), ...megaFormeAbilities].some((a: any) => ['protean', 'libero'].includes(toID(a)));
      if (oppMove && !transformer && toID(oppMove) !== 'struggle') os.revealMove(oppMove);
      // トリック・すりかえ等で持ち物が入れ替わると、見える持ち物ももとの持ち物ではなくなり、素早さ・ダメージも変わるので、
      // そのポケモンについては、以後、持ち物・順番・ダメージの手がかりを使わない
      const SWAP = ['trick', 'switcheroo', 'thief', 'covet', 'bestow'];
      const ourMoveId = t.ours.kind === 'move' ? this.ourMoveName(start, t.ours.slot) : '';
      const swapNow = (oppMove && SWAP.includes(toID(oppMove))) || SWAP.includes(toID(ourMoveId ?? ''));
      const itemFrozen = this.itemChanged[oppActiveIdx] || swapNow;
      // 入れ替えが起きた相手：相手が交代していれば交代先（交代は技より先）。前はターンの始めの場のポケモンにしていて、
      // 交代先がトリックで受け取った持ち物を、交代先の元の持ち物として扱っていた
      // 相手が先にとんぼがえり・ボルトチェンジ等で入れ替わったターンの、こちらのトリック等は、出てきたポケモンに当たる
      // （前はターンの始めの場のポケモンにしていて、受け取った持ち物をそのポケモンの持ち物にしていた。2026-12-03、M-D の構築のウォッシュロトム→ファイアローで見つけた）
      const pivotedFirst = !!oppMove && !SWAP.includes(toID(oppMove)) && t.first === 'them' && !!dex.moves.get(oppMove).selfSwitch && t.after.oppActive !== oppActiveIdx;
      const swapTarget = t.opp.kind === 'switch' ? t.opp.to : pivotedFirst && SWAP.includes(toID(ourMoveId ?? '')) ? t.after.oppActive : oppActiveIdx;
      // このターンに使い切った・投げた持ち物は、ターンの終わりになくなる。このターンの作り直しと手がかりは持っている状態で計算するので、
      // 記録の最後に反映する（前はすぐに反映して、くろいてっきゅうの素早さやきあいのタスキを計算に入れていなかった）
      const goneAtEnd: number[] = [];
      this.pendingSwap = null;
      if (swapNow) {
        const us0 = start.sides[0].mons[start.sides[0].active];
        this.pendingSwap = { target: swapTarget, before: us0.itemGone ? '' : toID(us0.heldItem ?? us0.set.item), wasChanged: this.itemChanged[swapTarget], ourActive: start.sides[0].active };
        this.itemChanged[swapTarget] = true;
      }
      // 入れ替えのあったターンに見えた相手の持ち物は、受け取った持ち物かもしれないので手がかりにしない
      if (t.oppItem && !swapNow && !this.itemChanged[t.after.oppActive] && !(t.after.oppActive === oppActiveIdx && itemFrozen)) this.revealItem(t.after.oppActive, t.oppItem);
      // 使い切りの持ち物の発動が見えたら、そのポケモンの持ち物はなくなった（トリック等で受け取った持ち物が表示されたときは除く）
      // ふうせんは出てきたときに表示されるだけで、割れるまでは持っている（割れたかは下の再現で決める）
      if (t.oppItem && !swapNow && !this.itemChanged[t.after.oppActive] && !(t.after.oppActive === oppActiveIdx && itemFrozen)) {
        if (consumable(t.oppItem)) goneAtEnd.push(t.after.oppActive);
      }
      // 見えただけの持ち物（おみとおし等）：持ち物の手がかりにするが、使い切ったことにはしない
      if (t.oppItemSeen && !swapNow && !this.itemChanged[t.after.oppActive]) this.revealItem(t.after.oppActive, t.oppItemSeen);
      // 場から下がった相手のポケモンの持ち物（ターンの終わりの場のポケモン以外）
      if (!swapNow) for (const [is, item] of Object.entries(t.oppItems ?? {})) {
        const i = Number(is);
        if (i === t.after.oppActive || this.itemChanged[i]) continue;
        this.revealItem(i, item);
        if (consumable(item)) goneAtEnd.push(i);
      }
      // なげつけるを出した（外れても投げた持ち物はなくなる。Showdown の fling は技を出した時点で持ち物を使う）
      if (oppMove && toID(oppMove) === 'fling' && t.after.oppActive === oppActiveIdx) goneAtEnd.push(oppActiveIdx);
      // へんげんじざい・リベロが働くはずの技（今のタイプが技のタイプだけでない）を当てたのに、タイプが変わった表示がなければ、その特性ではない
      // （入れ忘れもありうるので、0 にはせず強く下げる）
      if (oppMove && !transformer && t.opp.kind === 'move' && !oppStartMon0().vol?.proteanUsed && !oppStartMon0().mega &&
          !(t.oppAbility && ['protean', 'libero'].includes(toID(t.oppAbility))) && !t.oppMissed) {
        const om = dex.moves.get(oppMove);
        // へんげんじざいは、技を出せば当たる前に働く（外れても・こちらが回復しても）。出す前に失敗しうる技（ふいうち等、Showdown の onTry）は除く
        const curTypes: string[] = oppStartMon0().vol?.types ?? dex.species.get(oppStartMon0().forme ?? oppSp.name).types;
        // へんげんじざいは「今のタイプが技のタイプだけ」でなければ働く（Showdown：source.getTypes().join() !== type）。くさ・あくのくさ技でも、くさ単タイプに変わる
        if (om.category !== 'Status' && !(om as any).onTry && om.type && curTypes.join() !== om.type) os.add({ label: `${om.name}（${om.type}）でタイプが変わらなかった（へんげんじざい・リベロではない）`, like: c => ['protean', 'libero'].includes(toID(c.ability)) ? 0.05 : 1 });
      }
      // 交代せずに前のターンと違う技を出したら、こだわり系の持ち物ではない（持ち物が変わった・なくなったときは使わない）
      const oppStart = start.sides[1].mons[start.sides[1].active];
      const prevMove = oppStart.lastMove;
      const NOT_LOCK = ['struggle', 'sleeptalk'];
      if (oppMove && prevMove && !itemFrozen && !this.itemGone[oppActiveIdx] && !oppStart.itemGone && !transformer &&
          toID(oppMove) !== toID(prevMove) && !NOT_LOCK.includes(toID(oppMove)) && !NOT_LOCK.includes(toID(prevMove))) {
        const CHOICE = ['choiceband', 'choicespecs', 'choicescarf'];
        os.add({ label: '違う技を続けて出した（こだわり系ではない）', like: c => CHOICE.includes(toID(c.item)) ? 0 : 1 });
      }
      // 変化技を出したら、とつげきチョッキではない（Showdown の assaultvest：さきどり以外の変化技を選べなくする。ぶきようなら働かない）。
      // M-C では禁止の持ち物で、M-D で使えるようになり、手がかりがなかった（2026-12-03、M-8 の構築のブラッキーで見つけた）。持ち物が変わった・なくなったときは使わない
      if (oppMove && !itemFrozen && !this.itemGone[oppActiveIdx] && !oppStart.itemGone && !transformer) {
        const sm = dex.moves.get(oppMove);
        if (sm.exists && sm.category === 'Status' && sm.id !== 'mefirst')
          os.add({ label: `変化技（${sm.name}）を出した（とつげきチョッキではない）`, like: c => toID(c.item) === 'assaultvest' && toID(c.ability) !== 'klutz' ? 0 : 1 });
      }
      const possibleAb = this.possibleAbilities(t.after.oppActive);
      // その種族（とメガシンカ）が持てない特性が見えたときは、トレース等で写したものなので、手がかりにしない
      if (t.oppAbility && possibleAb.has(toID(t.oppAbility))) {
        // メガシンカした後の特性も見えるので、メガストーンを持つ候補はメガシンカ後の特性とも比べる
        const ab = toID(t.oppAbility);
        this.sets[t.after.oppActive].add({ label: `特性が ${t.oppAbility}`, like: c => {
          if (toID(c.ability) === ab) return 1;
          const it = dex.items.get(c.item);
          return it.megaStone && Object.values(it.megaStone).some((f: any) => toID(dex.species.get(f).abilities['0']) === ab) ? 1 : 0;
        } });
      }
      const oppMega = t.oppMega || (t.opp.kind === 'move' && !!t.opp.mega);
      const ourMega = t.ourMega || (t.ours.kind === 'move' && !!(t.ours as any).mega);
      if (oppMega) {
        const stones = dex.items.all().filter((it: any) => it.megaStone && Object.keys(it.megaStone).some((k: string) => toID(k) === toID(this.setup.oppSpecies[oppActiveIdx])));
        // メガストーンが2つある種族（リザードン等）も、どちらかを持つことは分かる
        if (stones.length === 1) this.revealItem(oppActiveIdx, stones[0].name);
        else if (stones.length > 1) { const ids = stones.map((it: any) => it.id); os.add({ label: `持ち物が ${stones.map((it: any) => it.name).join('・')} のどれか`, like: c => ids.includes(toID(c.item)) ? 1 : 0 }); }
      }
      // はたきおとす：当たって HP が減ったポケモンの持ち物はなくなる。相手が交代した・とんぼがえり等で先に入れ替わったターンは、入ってきたポケモンに当たる
      // （前は、ターンの始めの場のポケモンだけを見ていて、とんぼがえりで出てきたポケモンの持ち物（とつげきチョッキ）がなくなったことを知らず、
      // 変化技を出したので本当の型が消えた。2026-12-03、M-D の構築のプテラで見つけた）
      if (toID(ourMoveId ?? '') === 'knockoff') {
        const tgt = t.after.oppActive;
        if (tgt === oppActiveIdx ? t.after.oppHpPct < beforePct : (t.opp.kind === 'switch' || t.first === 'them') && t.after.oppHpPct < this.opp[tgt].hpPct) this.knockedPending = tgt;
      }
      const startPos: Position = { ...start, sides: [start.sides[0], this.oppSide(order, start, i => this.mapSet(i, i === oppActiveIdx ? oppMove : undefined))] };
      // メガシンカは技より先に起きるので、順番とダメージの手がかりはメガシンカした後の姿で計算する
      const clueStart: Position = JSON.parse(JSON.stringify(startPos));
      if (oppMega) { const s1 = clueStart.sides[1]; s1.mons[s1.active].mega = true; s1.megaUsed = true; }
      if (ourMega) { const s0 = clueStart.sides[0]; s0.mons[s0.active].mega = true; s0.megaUsed = true; }
      if (t.ours.kind === 'move' && t.opp.kind === 'move' && t.first) {
        const ourMove = this.ourMoveName(startPos, t.ours.slot);
        // こちらのアンコールが先に当たると、相手の技が差し替わるので、順番の手がかりにしない
        // このターンのメガシンカで天気・フィールドが変わると（メガリザードンYのひでり等）、技より先に変わって素早さ（すなかき等）が変わる。
        // 順番の計算はターンの始めの天気なので、その場合は手がかりにしない（相手は、その姿になる持ち物の型だけ除く。2026-12-01 種39で見つかった）
        const ourSetNow = start.sides[0].mons[start.sides[0].active].set;
        const ourMegaField = ourMega && FIELD_SETTERS.has(megaAbility(ourSetNow.species, ourSetNow.item));
        const oppSpecies = this.setup.oppSpecies[oppActiveIdx];
        if (ourMove && !ourMegaField && !transformer && !ourTransformer && !itemFrozen && !(toID(ourMove) === 'encore' && t.first === 'us')) {
          const co = calc.clueOrder(clueStart, 0, oppSpecies, ourMove, t.opp.move, t.first === 'them');
          os.add(oppMega ? { label: co.label, like: c => FIELD_SETTERS.has(megaAbility(oppSpecies, c.item)) ? 1 : co.like(c) } : co);
        }
        // こちらのアンコールが先に当たったとき：画面の相手の技が優先度0以下なら、こちらが先に動いたことは確か（相手が選んだ技は分からないが、
        // 優先度の高い技なら先に動いている）。相手が優先度の低い技（ドラゴンテール等）を選んでいた可能性もあるので、0 にはせず強く下げる
        else if (ourMove && !ourMegaField && !oppMega && toID(ourMove) === 'encore' && t.first === 'us' && !transformer && !ourTransformer && !itemFrozen && dex.moves.get(t.opp.move).priority <= 0) {
          const c0 = calc.clueOrder(clueStart, 0, this.setup.oppSpecies[oppActiveIdx], ourMove, t.opp.move, false);
          os.add({ label: `${c0.label}（アンコール）`, like: c => 0.1 + 0.9 * c0.like(c) });
        }
      }
      // 素早さの手がかり（2026-12-02）：先に動いて相手を倒し、相手が動けなかったターンは「こちらが先」（逆も同じ）。相手が選んでいた技は分からないので、
      // 優先度0の技（たいあたり）を選んでいたとして計算し、優先度の低い技を選んでいた見込みのために弱くする（0 にはせず 0.15 を残す）
      if (!transformer && !ourTransformer && !itemFrozen) {
        const oppS = start.sides[1].mons[start.sides[1].active], usS = start.sides[0].mons[start.sides[0].active];
        const canMove = (m: PosMon) => !['slp', 'frz'].includes(m.status) && !m.vol?.recharge && !m.vol?.twoturn;
        const oppGoneNow = t.after.oppActive === oppActiveIdx ? t.after.oppHpPct <= 0 : (t.after.oppHps?.[oppActiveIdx] ?? 100) <= 0;
        const usGoneNow = t.after.ourActive === start.sides[0].active ? t.after.ourHp <= 0 : (t.after.ourHps?.[start.sides[0].active] ?? 1) <= 0;
        const ourMvO = t.ours.kind === 'move' ? this.ourMoveName(startPos, t.ours.slot) : '';
        const soft = (co: any, label: string) => ({ label, like: (c: SetCand) => 0.15 + 0.85 * co.like(c) });
        if (ourMvO && dex.moves.get(ourMvO).category !== 'Status' && t.opp.kind === 'none' && oppGoneNow && canMove(oppS)) {
          const co = calc.clueOrder(clueStart, 0, this.setup.oppSpecies[oppActiveIdx], ourMvO, 'Tackle', false);
          os.add(soft(co, `こちらが先に倒した（${ourMvO}。相手は優先度0の技を選んでいたとして）`));
        }
        if (t.opp.kind === 'move' && dex.moves.get(t.opp.move).category !== 'Status' && t.ours.kind === 'none' && usGoneNow && canMove(usS)) {
          const co = calc.clueOrder(clueStart, 0, this.setup.oppSpecies[oppActiveIdx], 'Tackle', t.opp.move, true);
          os.add(soft(co, `相手が先に倒した（${t.opp.move}。こちらは優先度0の技を選んでいたとして）`));
        }
      }
      // 再現：相手の型をもう一度「いちばんありそうな型」にして、何通りか打ち直す
      // oppSide は今の並び（this.oppOrder）でターンの始めの盤面を読むので、並びを更新する前の並びで作る
      const startOrder = [...this.oppOrder];
      const buildReplayPos = (activeSet?: MonSet): Position => {
        const cur = this.oppOrder; this.oppOrder = startOrder;
        try { return { ...start, sides: [start.sides[0], this.oppSide(order, start, i => i === oppActiveIdx && activeSet ? activeSet : this.mapSet(i, i === oppActiveIdx ? oppMove : undefined))] }; }
        finally { this.oppOrder = cur; }
      };
      const replayPos: Position = buildReplayPos();
      // ねむりの残りは乱数で分からないが、入力で技を出した（ねごと・いびき以外）ならこのターンに起きた、動けなかったならまだ眠っている。
      // 作り直しの前に、ねむりの数えをそれに合わせる（Showdown の slp：技を出そうとするたびに数えが1減り、0で起きる）
      // tried：技を出そうとした（技を出した＝move、眠っていて出せなかった＝none）。交代したときは数えが減らないので変えない
      const fitSleep = (side: PosSide, acted: boolean, moveId: string, tried: boolean): PosSide => {
        const m = side.mons[side.active];
        if (!m || (m.status !== 'slp' && m.status !== 'frz') || !tried) return side;
        // こおり（チャンピオンズ：凍ると数え3、技を出そうとするたびに1減り、0か1/4の確率でとける。とかす技（フレアドライブ等）なら数えを減らさずに出す）も同じように合わせる。
        // 前はこおりを合わせず、数えが1のままだと、動けなかったターンも必ずとける再現になり、出していない技を「最後に出した技」にしていた（2026-12-01 種55で見つかった）
        if (m.status === 'frz' && acted && dex.moves.get(moveId).flags?.defrost) return side;
        const sleepMove = m.status === 'slp' && ['sleeptalk', 'snore'].includes(toID(moveId));
        const time = acted && !sleepMove ? 1 : Math.max(2, m.statusTime ?? 2);
        if (time === m.statusTime) return side;
        const mons = side.mons.map((x, k) => k === side.active ? { ...x, statusTime: time } : x);
        return { ...side, mons };
      };
      const fitBoth = (rp: Position) => { rp.sides = [
        fitSleep(rp.sides[0], t.ours.kind === 'move', t.ours.kind === 'move' ? this.ourMoveName(start, t.ours.slot) : '', t.ours.kind !== 'switch'),
        fitSleep(rp.sides[1], t.opp.kind === 'move', oppMove ?? '', t.opp.kind !== 'switch'),
      ]; };
      fitBoth(replayPos);
      this.oppOrder = order;
      const oppAct = (rp: Position): Action | null => {
        if (t.opp.kind === 'none') return null;
        if (t.opp.kind === 'switch') return { kind: 'switch', to: order.indexOf(t.opp.to) };
        const set = rp.sides[1].mons[rp.sides[1].active].set;
        let k = set.moves.findIndex(m => toID(m) === toID((t.opp as any).move));
        // こちらのアンコールが先に当たったとき、画面に出た相手の技は「アンコールされた技」で、相手が選んだ技ではない。
        // その技が優先度の高い技（まもる等）なら、選んだのは別の技（そうでないと、アンコールより先に動く）。
        // 優先度0以下の別の技を選んだことにする（Showdown がアンコールされた技に差し替える）
        const ourMv = t.ours.kind === 'move' ? this.ourMoveName(start, t.ours.slot) : '';
        if (toID(ourMv ?? '') === 'encore' && t.first === 'us' && dex.moves.get((t.opp as any).move).priority > 0) {
          const alt = set.moves.findIndex(m => toID(m) !== toID((t.opp as any).move) && dex.moves.get(m).priority <= 0);
          if (alt >= 0) k = alt;
        }
        // メガシンカは、行動の印（opp.mega）か画面の「相手がメガシンカした」（oppMega）のどちらか
        return { kind: 'move', slot: Math.max(0, k), mega: !!(t.opp.mega || t.oppMega) };
      };
      const runReplays = (rp: Position, seeds: number) => {
      // turnLog：そのターンの行だけ（盤面の組み立ての行を除く）
      let best: { score: number; pos: Position; log: string[]; turnLog: string[] } | null = null;
      for (let seed = 1; seed <= seeds; seed++) {
        let r;
        try { r = new Runner(rp, seed); } catch (e: any) { this.notes.push(`再現できない：${e.message}`); break; }
        const ours = t.ours.kind === 'none' ? null : t.ours as Action;
        // 「動けなかった」側は、本当に動けないようにする
        // （相手のふいうち等で、こちらが動く前に倒れたターンも同じ。こちらは攻撃技を選んでいた）
        const oppMvNow = t.opp.kind === 'move' ? toID(t.opp.move) : '';
        const ourStartGone = t.after.ourActive === start.sides[0].active ? t.after.ourHp <= 0 : (t.after.ourHps?.[start.sides[0].active] ?? 0) <= 0;
        const ourChoseAttack = t.ours.kind === 'none' && ['suckerpunch', 'thunderclap'].includes(oppMvNow) && ourStartGone;
        if (t.ours.kind === 'none' && !ourChoseAttack) r.stall(0);
        // ただし、こちらのふいうち等（相手が攻撃技を選んだときだけ成功する）で相手が動く前に倒れたターンは、相手は攻撃技を選んでいた。
        // 止めると、ふいうちが失敗して倒れず、へんげんじざい・リベロのタイプの変化等も起きない再現になる（2026-12-01 種54で見つかった）
        const ourMvNow = t.ours.kind === 'move' ? toID(this.ourMoveName(start, t.ours.slot)) : '';
        const oppStartGone = t.after.oppActive === oppActiveIdx ? t.after.oppHpPct <= 0 : (t.after.oppHps?.[oppActiveIdx] ?? 0) <= 0;
        const oppChoseAttack = t.opp.kind === 'none' && ['suckerpunch', 'thunderclap'].includes(ourMvNow) && oppStartGone;
        // 場にいるポケモン（と見えていたもの）への交代：化けていたゾロアークが、化けた先のポケモンに交代した。再現の対戦では選べないので、
        // 前はかわりに技を1つ出させ、その技が「前のターンの技」として残り、こだわり系の型が消えた（2026-12-02 種5）。動かないことにする
        const oppSelfSwitch = t.opp.kind === 'switch' && (t.opp as any).to === oppActiveIdx;
        if ((t.opp.kind === 'none' || oppSelfSwitch) && !oppChoseAttack) r.stall(1);
        const legal0 = r.legalActions(0), legal1 = r.legalActions(1);
        // 選べる行動の中から、入力と同じ行動（技の番号・メガシンカの有無、または交代先）を探す。
        // 形で比べる（文字列で比べると、画面の入力の「mega: false」の印があるだけで一致しなくなり、いつも1番目の技で作り直していた）
        const ourMoves = rp.sides[0].mons[rp.sides[0].active].set.moves;
        // ねむり・こおりで動けなかった側が選んでいた技は分からない。相手のふいうち等の成否はそれで変わるので、乱数の種ごとに攻撃技と変化技を交互に選ばせ、
        // 入力と合う再現を選ぶ（前はいつも1番目の技で、ふいうちの成否が本当と違う再現になることがあった。2026-12-02）
        const pickBySeed = (legal: Action[], moves: string[]) => legal.find(x => x.kind === 'move' && (dex.moves.get(moves[x.slot]).category === 'Status') === (seed % 2 === 0)) ?? legal[0] ?? null;
        const sleepyNone = (si: 0 | 1, foeMove: string) => (si === 0 ? t.ours.kind : t.opp.kind) === 'none' && ['suckerpunch', 'thunderclap'].includes(foeMove) && ['slp', 'frz'].includes(rp.sides[si].mons[rp.sides[si].active].status);
        const a0 = ourChoseAttack ? legal0.find(x => x.kind === 'move' && dex.moves.get(ourMoves[x.slot]).category !== 'Status') ?? legal0[0] ?? null :
          sleepyNone(0, oppMvNow) ? pickBySeed(legal0, ourMoves) :
          ours ? legal0.find(x => sameAction(x, ours)) ?? legal0[0] ?? null : (legal0[0] ?? null);
        const want1 = oppAct(rp);
        const oppMoves = rp.sides[1].mons[rp.sides[1].active].set.moves;
        const a1 = oppChoseAttack ? legal1.find(x => x.kind === 'move' && dex.moves.get(oppMoves[x.slot]).category !== 'Status') ?? legal1[0] ?? null :
          sleepyNone(1, ourMvNow) ? pickBySeed(legal1, oppMoves) :
          want1 ? legal1.find(x => sameAction(x, want1)) ?? legal1.find(x => x.kind === 'move' && want1.kind === 'move' && x.slot === want1.slot) ?? legal1[0] ?? null : (legal1[0] ?? null);
        // 相手の交代技の交代先を入れたときは、その交代先を出す（その後のドラゴンテール等で戻されたポケモンは、乱数で決まり、入力と比べて選ぶ）
        try { r.play(a0, a1, 6, [t.after.ourActive, order.indexOf(t.oppPivotTo ?? t.after.oppActive)], [t.ourRevived ?? null, t.oppRevived !== undefined ? order.indexOf(t.oppRevived) : null], [t.after.ourHp <= 0, t.after.oppHpPct <= 0]); } catch { continue; }
        const log: string[] = r.battle.log;
        const p = r.toPosition();
        // こんらんしたか（画面に出る）が入力と違う作り直しには罰点（押していなければ「しなかった」）
        const confPenalty = ([0, 1] as const).reduce<number>((acc, si) => acc + ((log.some(l => l.startsWith(`|-start|p${si + 1}a: `) && l.includes('|confusion')) !== !!t.confused?.[si]) ? 1 : 0)
          // かなしばりにされたか（のろわれボディの30%等）も同じ
          + ((log.some(l => l.startsWith(`|-start|p${si + 1}a: `) && l.includes('|Disable|')) !== !!t.disabled?.[si]) ? 1 : 0), 0);
        // 入力の相手の技が、再現に使った型では選べなかった（こだわり系で別の技に固定・とつげきチョッキで変化技を選べない等）ときは、
        // かわりに別の技を出した再現になるので罰点を足し、次にありそうな型でも作り直させる（2026-12-03、M-8 の構築のブラッキーで、
        // ねがいごとの代わりにイカサマを出した再現を使い、ねがいごとの回復が再現から抜けて本当の型が消えた）
        const oppK = t.opp.kind === 'move' ? oppMoves.findIndex(m => toID(m) === toID((t.opp as any).move)) : -1;
        const wrongOpp = want1?.kind === 'move' && oppK >= 0 && !oppChoseAttack && !sleepyNone(1, ourMvNow) && !(a1?.kind === 'move' && a1.slot === want1.slot) ? 1 : 0;
        const score = this.mismatch(t, p, log, order) + subPenalty(p) + confPenalty + wrongOpp;
        if (!best || score < best.score) best = { score, pos: p, log, turnLog: log.slice(r.logStart) };
        if (score === 0) break;
      }
      return best;
      };
      let best = runReplays(replayPos, 48);
      // 合う再現がないときは、相手の場のポケモンを次にありそうな型（3つまで）でも作り直し、いちばん合うものを使う
      // （いちばんありそうな型の持ち物（いのちのたまの反動等）で、本当と違う展開になることがあるため）
      if (best && best.score >= 1 && t.opp.kind !== 'switch') {
        const st = this.sets[oppActiveIdx];
        const post = st.posterior() ?? st.cands.map(c => c.prior);
        const ranked = post.map((p, k) => [p, k] as const).filter(([p]) => p > 0).sort((a, b) => b[0] - a[0]).map(([, k]) => k).slice(1, 4);
        for (const k of ranked) {
          const rp = buildReplayPos(this.candSet(oppActiveIdx, k, oppMove));
          fitBoth(rp);
          const b2 = runReplays(rp, 16);
          if (b2 && b2.score < best.score - 0.5) best = b2;
          if (best.score < 1) break;
        }
      }
      if (!best) { this.notes.push('このターンを Showdown で再現できませんでした。盤面は入力の値だけで作ります。'); best = { score: 99, pos: replayPos, log: [], turnLog: [] }; }
      // HP の少しの違いは、相手の型を推定で置いているので起きる。場のポケモン・状態異常・順番・急所が合わないときだけ知らせる
      if (best.score >= 1) this.notes.push(`入力と合う再現が見つかりませんでした（ずれの点数 ${best.score.toFixed(2)}）。能力ランクや場の状態を確かめてください。`);
      // 見えた値で上書き
      const pos = best.pos;
      const us = pos.sides[0];
      // 入力の場のポケモンが再現と違う（再現では倒れなかったので死に出しがなかった等）：出てきたポケモンのもうどくの数えは0
      // （Showdown の tox の onSwitchIn。前は控えにいたときの数えが残った。2026-12-03 M-D 種14で見つかった）
      const ourCameIn = us.active !== t.after.ourActive;
      us.active = t.after.ourActive;
      if (t.after.ourHps) t.after.ourHps.forEach((hp, k) => { us.mons[k].hp = hp; if (hp <= 0) us.mons[k].status = ''; });
      const ua = us.mons[us.active]; ua.hp = t.after.ourHp; ua.status = t.after.ourStatus;
      // 前のポケモンが倒れて出てきた（ターンの終わりの後）なら0、ターンの途中で出てきた（交代・とんぼがえり等）ならターンの終わりで1
      if (ourCameIn && us.mons[us.active]?.status === 'tox') us.mons[us.active].statusTime = (t.after.ourHps?.[start.sides[0].active] ?? us.mons[start.sides[0].active]?.hp) <= 0 ? 0 : 1;
      // こちらが技を出したのに、選んだ作り直しでは出ていない（合う作り直しがなかった等）ときは、その技の PP を入力どおりに減らす
      // （相手がプレッシャーなら2。前は減らなかったので、PP 切れの技を選べると思っていた）
      // 入力では動けなかったのに、選んだ作り直しでは技を出していた（合う作り直しがなかった等）：PP と最後に出した技をターンの始めに戻す
      if (t.ours.kind === 'none' && t.after.ourActive === start.sides[0].active && best.log.some(l => l.startsWith('|move|p1a: ') && !l.includes('[from]'))) {
        const us0 = start.sides[0].mons[start.sides[0].active];
        if (us0.pp) ua.pp = [...us0.pp];
        if (us0.lastMove) ua.lastMove = us0.lastMove; else delete ua.lastMove;
        if (us0.moveActions !== undefined) ua.moveActions = us0.moveActions; else delete ua.moveActions;
      }
      // 技が固定されている（ためた技・げきりん等・反動）ターンは、選べる手が「1番目の技」だけになり、技の番号が本当の技を指さないので行わない
      const lockedStart = (v?: any) => !!(v?.twoturn || v?.lockedmove || v?.recharge);
      if (t.ours.kind === 'move' && t.after.ourActive === start.sides[0].active && !lockedStart(start.sides[0].mons[start.sides[0].active].vol)) {
        const us0 = start.sides[0].mons[start.sides[0].active];
        const mvName = dex.moves.get(us0.set.moves[t.ours.slot] ?? '').name;
        // 作り直しで技が出ていない、または作り直しでは倒れた（入力では生きている）ときは、作り直しの PP・最後の技・固定を使えない
        const shown = best.log.some(l => l.startsWith('|move|p1a: ') && l.split('|')[3] === mvName && !l.includes('[from]')) && !(t.after.ourHp > 0 && best.log.some(l => l.startsWith('|faint|p1a: ')));
        if (!shown && us0.pp?.[t.ours.slot] !== undefined && !best.log.some(l => l.startsWith('|move|p1a: ') && l.split('|')[3] === mvName && !l.includes('[from]'))) {
          const pressure = toID(this.mapSet(oppActiveIdx).ability) === 'pressure' ? 2 : 1;
          const pp = [...(ua.pp ?? us0.pp)];
          pp[t.ours.slot] = Math.max(0, us0.pp[t.ours.slot] - pressure);
          ua.pp = pp;
        }
        // 最後に出した技と、こだわりの固定も入力どおりにする（こちらの持ち物は分かっている）
        if (!shown && mvName) {
          const id = toID(mvName);
          ua.lastMove = id;
          ua.moveActions = (us0.moveActions ?? 0) + 1;
          const held = ua.itemGone ? '' : toID(ua.heldItem ?? ua.set.item);
          if (['choiceband', 'choicespecs', 'choicescarf'].includes(held) && !ua.vol?.choicelock) ua.vol = { ...(ua.vol ?? {}), choicelock: id };
        }
      }
      const oa = this.opp[t.after.oppActive];
      oa.hpPct = t.after.oppHpPct; oa.status = t.after.oppStatus; oa.fainted = t.after.oppHpPct <= 0;
      // 相手が倒れたポケモン
      // 再現で倒れたことにするのは、そのターンに場にいたポケモン（ターンの始めの場・交代先）だけ。控えにいたポケモンは、このターンに倒れない
      const onFieldThisTurn = new Set([oppActiveIdx, ...(t.opp.kind === 'switch' ? [t.opp.to] : []), ...(t.oppPivotTo !== undefined ? [t.oppPivotTo] : [])]);
      for (const [k, i] of order.entries()) if (pos.sides[1].mons[k].hp <= 0 && i !== t.after.oppActive && onFieldThisTurn.has(i)) { this.opp[i].fainted = true; this.opp[i].hpPct = 0; }
      // 死に出しの場面では、再現が交代先を勝手に選んで出している（ステルスロック等を受けている）ので、ほかのポケモンの HP は再現から取らない
      const pendingSwitch = t.after.ourHp <= 0 || t.after.oppHpPct <= 0;
      // 控えにいたポケモンの HP は変わらないので、取り直すのはターンの始めに場にいたポケモンだけ（%→実数→% の行き来で1ずつ減っていくのを防ぐ）
      // 入力にないポケモンは、入力から見てそのターンに場にいたポケモン（ターンの始めの場のポケモン・交代先）で、再現で HP が動いたときだけ再現の値を使う
      // （再現が本当と違う展開を選ぶと、場に出ていないポケモンの HP が動くことがあるため）
      const onFieldIdx = new Set<number>([oppActiveIdx, ...(t.opp.kind === 'switch' ? [t.opp.to] : []), ...(t.oppPivotTo !== undefined ? [t.oppPivotTo] : [])]);
      if (!pendingSwitch) for (const [k, i] of order.entries()) {
        if (i === t.after.oppActive || this.opp[i].fainted || !this.opp[i].seen || !onFieldIdx.has(i)) continue;
        const before = replayPos.sides[1].mons[k], after = pos.sides[1].mons[k];
        // 場から下がったポケモンの状態異常（入力の欄は、ターンの終わりの場のポケモンのものだけ）は、再現の値を使う
        if (after && after.hp > 0 && after.status !== (before?.status ?? '')) this.opp[i].status = after.status;
        if (t.after.oppHps?.[i] !== undefined) continue;
        if (before && after && before.hp !== after.hp) this.opp[i].hpPct = shownPercent(after.hp, maxhpOf(after.set));
      }
      // さいきのいのりで復活した相手のポケモン：倒れていない、HP は再現の値（最大 HP の半分）
      if (t.oppRevived !== undefined) {
        const o = this.opp[t.oppRevived]; const k = order.indexOf(t.oppRevived);
        o.fainted = false; o.seen = true;
        const m = k >= 0 ? pos.sides[1].mons[k] : null;
        if (m && m.hp <= 0) m.hp = Math.floor(maxhpOf(m.set) / 2);
        o.hpPct = m ? shownPercent(m.hp, maxhpOf(m.set)) : 50;
      }
      // 画面で見えた相手のポケモンごとの HP%（場から下がったポケモンの、下がる前に見えた値）。
      // 推定の特性がさいせいりょくなら、下がったときの回復（最大HPの1/3）を足す（画面には出ないため）
      for (const [is, seenPct] of Object.entries(t.after.oppHps ?? {})) { const i = Number(is); if (i === t.after.oppActive) continue;
        let pct = seenPct;
        // メガシンカした後の特性（メガドラミドロのさいせいりょく等）で見る
        if (pct > 0) { const ms = this.mapSet(i); const pm = pos.sides[1].mons[order.indexOf(i)]; if (toID(abilityNow(pm ?? { set: ms, hp: 1, status: '' })) === 'regenerator') { const mx = maxhpOf(ms); pct = shownPercent(Math.min(mx, hpOfPct(pct, mx) + Math.floor(mx / 3)), mx); } }
        this.opp[i].seen = true; this.opp[i].hpPct = pct; this.opp[i].fainted = pct <= 0; const k = order.indexOf(i); if (k >= 0) { const m = pos.sides[1].mons[k]; m.hp = pct <= 0 ? 0 : hpOfPct(pct, maxhpOf(m.set)); if (pct <= 0) m.status = ''; } }
      const oppCameIn = pos.sides[1].active !== Math.max(0, order.indexOf(t.after.oppActive));
      pos.sides[1].active = Math.max(0, order.indexOf(t.after.oppActive));
      if (oppCameIn && pos.sides[1].mons[pos.sides[1].active]?.status === 'tox') pos.sides[1].mons[pos.sides[1].active].statusTime = this.opp[oppActiveIdx].fainted ? 0 : 1;
      // ターンの始めと終わりで相手の場のポケモンが同じでも、途中で場から出されたかもしれないターン（こちらのドラゴンテール・ほえる等、
      // こちらのレッドカード、相手のだっしゅつボタン・だっしゅつパック）は、最後に出した技とこだわりの固定を消す。
      // Showdown では場から下がると両方消える（Pokemon.clearVolatile）。出されたポケモンが倒れて同じポケモンが戻ってきたのに、再現が
      // 戻ってこない展開を選ぶと最後の技が残り、次のターンに違う技を出したとき、こだわり系の本当の型を消していた（2026-12-07 sim-check 種167）。
      // 本当に下がったかは確かめられないので、いつも消す（こだわりの手がかりを1回使わないだけで、本当の型は消さない）
      if (t.after.oppActive === oppActiveIdx) {
        const us0 = start.sides[0].mons[start.sides[0].active];
        const ourHeld = us0.itemGone ? '' : toID(us0.heldItem ?? us0.set.item);
        const phaze = t.ours.kind === 'move' && !!(dex.moves.get(this.ourMoveName(start, t.ours.slot)) as any).forceSwitch;
        const maybeOut = phaze || ourHeld === 'redcard' || ['ejectbutton', 'ejectpack'].includes(toID(t.oppItem ?? ''));
        const om = pos.sides[1].mons[pos.sides[1].active];
        if (maybeOut && om) {
          delete om.lastMove;
          if (om.vol?.choicelock) { const v: any = { ...om.vol }; delete v.choicelock; if (Object.keys(v).length) om.vol = v; else delete om.vol; }
        }
      }
      pos.sides[1].mons[pos.sides[1].active].status = t.after.oppStatus;
      // 見えた持ち物が、入力に合う再現でなくなった（ふうせんが割れた等）なら、なくなったことにする。
      // 再現の型の持ち物が見えた持ち物と同じときだけ（違う持ち物の型での再現は、持ち物の結果を使えない）
      for (const [k, i] of order.entries()) {
        const m = pos.sides[1].mons[k];
        if (onFieldThisTurn.has(i) && m?.itemGone && !this.itemChanged[i] && this.revealedItem[i] && toID(m.set.item) === this.revealedItem[i]) this.itemGone[i] = true;
      }
      // このターンに場にいて、終わりには場にいない相手（ドラゴンテールで引きずり出された等）が、再現で持ち物を使い切った（オボンのみを食べた等）なら、
      // なくなったことにする。そのポケモンの HP は再現から取っている（食べて回復した後の HP）ので、持ち物も同じ再現に合わせる。
      // 前は HP だけ再現から取り、持ち物は次のターンに型の持ち物に戻していた。後でそのポケモンが戻ってきたとき、
      // 「半分を切ればオボンのみで回復するはず」と計算して、本当の型（オボンのみ）を消していた（2026-12-15 照合の通し 種184 試合6 のガブリアス）。
      // 画面の入力の持ち物の欄は、終わりに場にいる相手の分しかないので、出された相手の持ち物の発動は入力から分からない
      for (const [k, i] of order.entries()) {
        const m = pos.sides[1].mons[k];
        if (i === t.after.oppActive || !onFieldThisTurn.has(i) || !m?.itemGone || this.itemChanged[i] || this.itemGone[i]) continue;
        const name = dex.species.get(m.set.species).name;
        if (best.turnLog.some(l => l.startsWith(`|-enditem|p2a: ${name}|`) && !/\[from\] move:/.test(l))) this.itemGone[i] = true;
      }
      // こんらん・げきりん等の固定：固定が続くターン数（2か3）は乱数。新しく固定したときは長いほうにしておき、
      // 「こんらんした」（つかれはてて）が出たら固定を終わらせる。こんらんは入力どおりにする（残りの数えは分からないので 3）
      for (const si of [0, 1] as const) {
        const sd = pos.sides[si], m = sd.mons[sd.active], m0 = start.sides[si].mons[start.sides[si].active];
        if (!m || m.hp <= 0) continue;
        // 同じポケモンが場にいるか：相手は6匹の番号で比べる（ターンの始めの盤面と再現の盤面では、相手の3匹の並びが違うことがある。
        // 前は場の位置で比べていて、並びが違うとこんらん・げきりん等の固定が消えていた。2026-12-01 種37で見つかった）
        const sameMon = si === 0 ? sd.active === start.sides[0].active : order[sd.active] === oppActiveIdx;
        const v: any = { ...(m.vol ?? {}) };
        if (v.lockedmove && (!sameMon || !m0?.vol?.lockedmove) && !t.confused?.[si]) v.lockedmove = { ...v.lockedmove, trueDuration: Math.max(v.lockedmove.trueDuration, 2) };
        if (t.confused?.[si]) { if (!v.confusion) v.confusion = 3; if (sameMon && m0?.vol?.lockedmove) delete v.lockedmove; }
        else if (v.confusion && !(sameMon && m0?.vol?.confusion)) delete v.confusion;
        // かなしばり：入力どおり。作り直しになければ、最後に出した技を、残り3ターン（5ターンから、そのターンと終わりの数えで2減る）
        if (t.disabled?.[si]) { if (!v.disable && m.lastMove) v.disable = { move: m.lastMove, turns: 3 }; }
        else if (v.disable && !(sameMon && m0?.vol?.disable)) delete v.disable;
        if (Object.keys(v).length) m.vol = v; else delete m.vol;
      }
      // もうどくの数え：場に出ている間、ターンの終わりごとに1増える（Showdown の tox。出てきたときに0に戻る）。
      // ターンの始めからもうどくで、同じポケモンが場に残り、ターンの終わりの数えがあったなら、始めの数え＋1（合う再現がなかったターンでもずれない）
      // ターンの終わりの数えがあったか：入力で両方にまだ戦えるポケモンがいれば、決着していないのであった（再現が勝手に決着させることがある）
      // ターンの終わりの砂あらし等で決着したときも、数えは起きている（再現の記録にターンの終わりの印がある）
      const residualHappened = (pos.sides[0].mons.some(m => m.hp > 0) && this.opp.filter(o => o.fainted).length < 3) || best.log.some(l => l === '|upkeep' || l.includes('[upkeep]'));
      if (residualHappened) for (const si of [0, 1] as const) {
        const sd = pos.sides[si], m = sd.mons[sd.active], m0 = start.sides[si].mons[start.sides[si].active];
        const same = (si === 0 ? sd.active === start.sides[0].active : order[sd.active] === oppActiveIdx) && (si === 0 ? t.ours.kind !== 'switch' : t.opp.kind !== 'switch');
        if (same && m && m0 && m.hp > 0 && m.status === 'tox' && m0.status === 'tox') m.statusTime = Math.min(15, (m0.statusTime ?? 0) + 1);
      }
      // しめつけ（うずしお等）：続くターン数は乱数（Showdown の partiallytrapped は 5 か 6、ねばりのかぎづめなら 8）。
      // 新しくしめつけたときは長いほうにしておき、画面に「解放された」と出たら（boundEnded）消す。
      // 前は作り直しの乱数のターン数のままで、本当より早く解けた・遅く解けたことになっていた
      for (const si of [0, 1] as const) {
        const sd = pos.sides[si], m = sd.mons[sd.active], m0 = start.sides[si].mons[start.sides[si].active];
        if (!m?.vol?.bound) continue;
        if (t.boundEnded?.[si]) { const v = { ...m.vol }; delete v.bound; if (Object.keys(v).length) m.vol = v; else delete m.vol; continue; }
        const isNew = !m0?.vol?.bound || !(si === 0 ? sd.active === start.sides[0].active : order[sd.active] === oppActiveIdx);
        const trapper = pos.sides[1 - si].mons[pos.sides[1 - si].active];
        const longest = (trapper && !trapper.itemGone && toID(trapper.heldItem ?? trapper.set.item) === 'gripclaw') ? 7 : 5;
        if (isNew && m.vol.bound.turns < longest) m.vol = { ...m.vol, bound: { ...m.vol.bound, turns: longest } };
      }
      // メガシンカは画面に出るので、入力どおりにする
      if (ourMega) { const m = pos.sides[0].mons[start.sides[0].active]; m.mega = true; pos.sides[0].megaUsed = true; }
      if (oppMega) { const k = order.indexOf(oppActiveIdx); if (k >= 0) { pos.sides[1].mons[k].mega = true; pos.sides[1].megaUsed = true; } }
      // 作り直しが本当と合わず、入力の技が出なかった（相手が先に倒れた等）のに、入力では生きているとき：
      // 自分の能力を変える変化技（からをやぶる・つるぎのまい等）なら、その能力変化を足す（画面には能力ランクが出ているため）
      const selfBoost = (si: 0 | 1, moveName: string | undefined, alive: boolean) => {
        if (!moveName || !alive) return;
        const mv = dex.moves.get(moveName);
        if (!mv.exists || mv.category !== 'Status' || mv.target !== 'self' || !mv.boosts) return;
        const who = si === 0 ? 'p1a' : 'p2a';
        if (best!.log.some(l => l.startsWith(`|move|${who}`) && l.split('|')[3] === mv.name)) return;
        const m = pos.sides[si].mons[pos.sides[si].active];
        const b2: Record<string, number> = { ...(m.boosts ?? {}) };
        for (const [k2, v2] of Object.entries(mv.boosts as Record<string, number>)) b2[k2] = Math.max(-6, Math.min(6, (b2[k2] ?? 0) + v2));
        m.boosts = b2;
        this.notes.push(`作り直しで ${mv.name} が出なかったので、その能力変化を足しました`);
      };
      if (t.opp.kind === 'move' && t.after.oppActive === oppActiveIdx) selfBoost(1, oppMove, t.after.oppHpPct > 0);
      // みがわりの有無が見込みと違えば、盤面を直す（新しく張ったときは最大HPの1/4、前からあったときは前の残り）
      ([0, 1] as const).forEach(si => {
        const want = subExpect[si]; if (want === null) return;
        const sd = pos.sides[si], m = sd.mons[sd.active]; if (!m) return;
        if (!!m.vol?.substitute === want) return;
        const prev = start.sides[si].mons[start.sides[si].active]?.vol?.substitute;
        const vol: any = { ...(m.vol ?? {}) };
        if (want) vol.substitute = prev || Math.floor(maxhpOf(m.set) / 4); else delete vol.substitute;
        if (Object.keys(vol).length) m.vol = vol; else delete m.vol;
      });
      // 画面で入れた「追加効果で下がった能力」が、選んだ再現に入っていなければ、場のポケモンの能力ランクから1段階下げる
      t.drops?.forEach((ks, si) => {
        const sd = pos.sides[si], m = sd.mons[sd.active];
        if (!m || m.hp <= 0) return;
        for (const k of ks) {
          if (best!.log.some(l => l.startsWith(`|-unboost|p${si + 1}a`) && l.split('|')[3] === k)) continue;
          m.boosts = { ...(m.boosts ?? {}), [k]: Math.max(-6, ((m.boosts as any)?.[k] ?? 0) - 1) };
        }
      });
      if (t.ours.kind === 'move' && t.after.ourActive === start.sides[0].active) selfBoost(0, this.ourMoveName(start, t.ours.slot), t.after.ourHp > 0);
      // ターンの終わりの数え（天気の残りが減る）は、決着したターンにはない。作り直しの記録の |upkeep で見る
      // このターンにどちらかのポケモンが倒れたら、ターンの終わりの後に死に出しがある（交代で出てすぐ倒れたポケモンも含む）
      const faintedNow = this.opp.filter(o => o.fainted).length > oppFaintedBefore || pos.sides[0].mons.some((m, k) => m.hp <= 0 && start.sides[0].mons[k].hp > 0);
      // 天気等の起き始めは、そのターンの行だけで見る（前は最初の |turn| の後で区切っていたが、メガシンカの姿にする組み立ては |turn| の後で、
      // ひでり等の行がそのターンに起きたように見えていた。2026-12-01 種38で見つかった）
      // 入力と合う再現が見つからなかったターン（ずれの点数1以上）は、作り直しの道（倒れたのか引きずり出されたのか等）が本当と違うことがあるので、
      // 倒れたターンと同じく、天気等の長さを数え違えるおそれがあるものとして扱う（2026-12-15 照合の通し 種183 試合7）
      this.trackWeather(pos, best.turnLog, order, residualHappened, false, faintedNow || best.score >= 1);
      if (t.visible) this.applyVisible(pos, t.visible);
      this.pos = pos;
      // ダメージの手がかり（相手の%）：相手がそのターンに自分のHPを動かすことがない、と言えるときだけ
      // 相手が先に動いた技（おにび・リフレクター等）で状態が変わってから当たることがあるので、こちらが先に動いたか、相手が動かなかったときだけ使う
      { const om0 = t.ours.kind === 'move' ? dex.moves.get(this.ourMoveName(startPos, t.ours.slot)) : null;
        if (om0 && om0.category !== 'Status' && !t.ourMissed && t.after.oppActive === oppActiveIdx && t.opp.kind !== 'switch' && moveDamaged(best.turnLog, 'p1a', om0.name)) this.clueCount.toOpp.hit++; }
      { const tm0 = t.opp.kind === 'move' ? dex.moves.get(t.opp.move) : null;
        if (tm0 && tm0.category !== 'Status' && !t.oppMissed && t.ours.kind !== 'switch' && t.after.ourActive === start.sides[0].active && moveDamaged(best.turnLog, 'p2a', tm0.name)) this.clueCount.fromOpp.hit++; }
      // 相手が先に動いても、再現の記録で相手の技からこちらの技までの間にこちらへのダメージしかなければ使う（2026-12-02。前は捨てていた）
      // ただし、こちらの HP で強さが変わるもの（もうか等の特性・ふんか等の技・ピンチで働くきのみ）があれば使わない（相手の技でこちらの HP が減った後に打つため。2026-12-02）
      const us0q = start.sides[0].mons[start.sides[0].active];
      const ourHpDependent = ['blaze', 'torrent', 'overgrow', 'swarm', 'defeatist'].includes(toID(abilityNow(us0q))) ||
        (t.ours.kind === 'move' && ['eruption', 'waterspout', 'dragonenergy', 'flail', 'reversal', 'hardpress'].includes(toID(this.ourMoveName(startPos, t.ours.slot)))) ||
        (!us0q.itemGone && ['liechiberry', 'ganlonberry', 'salacberry', 'petayaberry', 'apicotberry', 'starfberry', 'micleberry', 'custapberry', 'lansatberry'].includes(toID(us0q.heldItem ?? us0q.set.item)));
      // 相手の技の当たり外れは、再現と入力が合っているときだけ（再現で外れて、本当は当たっていると、間の能力ランクの変化等が見えない。2026-12-02）
      const oppHitAgrees = t.opp.kind === 'move' && (dex.moves.get(t.opp.move).category === 'Status' || (t.oppMissed ? !moveDamaged(best.turnLog, 'p2a', dex.moves.get(t.opp.move).name) : moveDamaged(best.turnLog, 'p2a', dex.moves.get(t.opp.move).name)));
      const oppFirstQuiet = t.first === 'them' && t.opp.kind === 'move' && oppHitAgrees && !ourHpDependent && quietBetween(best.turnLog, 'p2a', 'p1a', 'p1a');
      if (t.ours.kind === 'move' && !t.ourMissed && t.after.oppActive === oppActiveIdx && t.opp.kind !== 'switch' && (t.first === 'us' || t.opp.kind === 'none' || oppFirstQuiet)) {
        const ourSet = startPos.sides[0].mons[startPos.sides[0].active].set;
        const mv = dex.moves.get(this.ourMoveName(startPos, t.ours.slot));
        const before = beforePct;
        const ourA = startPos.sides[0].mons[startPos.sides[0].active].set;
        const contact = oppMove ? !!dex.moves.get(oppMove).flags?.contact : false;
        const ourStartMon = start.sides[0].mons[start.sides[0].active];
        // メガシンカした（ひでり等で天気が変わる）、またはターンの終わりの天気・フィールドが始めと違うときも使わない
        const megaOkTo = (!oppMega && !ourMega) || (!fieldMoved(start, pos) && !fieldStarted(best.turnLog) && !boostBefore(best.turnLog, 'p1a'));
        const fieldChanged = !megaOkTo || (t.visible?.weather !== undefined && (t.visible.weather || '') !== (start.field?.weather?.id ?? '')) || (t.visible?.terrain !== undefined && (t.visible.terrain || '') !== (start.field?.terrain?.id ?? ''));
        // ターンの終わりの相手の HP の増減（すなあらし・グラスフィールド・たべのこし・オボンのみ・どく・やけど）は、候補ごとの持ち物・特性で計算に入れる（2026-12-02）。
        // 見えた持ち物はたべのこし・オボンのみだけ計算に入れられる。相手の特性の候補に、天気・状態異常で増減が変わる特性があれば使わない
        const oppItemId = t.oppItem ? toID(t.oppItem) : '';
        const oppStartMon0 = start.sides[1].mons[start.sides[1].active];
        const oppAbs = [...this.possibleAbilities(oppActiveIdx)];
        const oppResidualOk = (!oppItemId || ['leftovers', 'sitrusberry'].includes(oppItemId)) &&
          ['', 'sunnyday', 'raindance', 'sandstorm', 'snowscape'].includes(start.field?.weather?.id ?? '') && ['', 'electricterrain', 'grassyterrain', 'mistyterrain', 'psychicterrain'].includes(start.field?.terrain?.id ?? '') &&
          !((start.field?.weather || ['psn', 'tox', 'brn'].includes(t.after.oppStatus)) && oppAbs.some(a => RESIDUAL_ABILITIES.includes(toID(a))));
        const quiet = !fieldChanged && !ourStartMon.vol?.leechseed && !(contact && (ourA.item === 'rockyhelmet' || ['roughskin', 'ironbarbs'].includes(ourA.ability))) && oppResidualOk && !start.sides[1].mons[start.sides[1].active].vol?.leechseed &&
          !(oppMove && selfHpMove(oppMove) && !selfHeal(oppMove));
        // 持ち物があるかは、ターンの始めの記録係の印で見る（このターンにオボンのみを食べると、今の印はもう「なくなった」になっている。
        // 盤面の印は、再現に使った候補の持ち物（割れたふうせん等）のものなので使わない）
        const oppGone = !!itemGoneAtStart[oppActiveIdx];
        const oppHealBlocked = !!oppStartMon0.vol?.healblock || healBlockedNow(best.turnLog, 'p2a');
        // このターンにメガシンカしたら、ターンの終わりはメガシンカ後の姿（タイプ・特性）で数える（すなあらし等。2026-12-03、M-8 のメガグソクムシャで見つけた）
        const oppEndMon = oppMega ? { ...oppStartMon0, mega: true } : oppStartMon0;
        const oppResFor = (c: SetCand): Residual => {
          const ab = oppEndMon.mega ? (megaAbility(this.setup.oppSpecies[oppActiveIdx], c.item) || c.ability) : c.ability;
          const popped = balloonPopped(best.turnLog, 'p2a') && toID(c.item) === 'airballoon';
          const r = residualOf({ ...oppEndMon, set: { ...oppStartMon0.set, item: toID(c.item), ability: toID(c.ability) } }, popped ? '' : c.item, ab, oppGone || itemTakenByMove(best.turnLog, 'p2a'), t.after.oppStatus, this.opp[oppActiveIdx].status ? oppStartMon0.status : '', oppStartMon0.statusTime, start.field, residualHappened, roostedNow(best.turnLog, 'p2a')) ??
            { end: residualHappened };
          // 回復できなくなる状態（サイコノイズ等）のときは、たべのこし・オボンのみ・グラスフィールドで回復しない
          return oppHealBlocked ? { ...r, sitrus: false, leftovers: false, grassy: false } : r;
        };
        const oppStartMon = start.sides[1].mons[start.sides[1].active];
        // みがわりがあるとき、ばけのかわ・アイスフェイスがはがれていないときは、HPの減り方が技のダメージにならない
        const shielded = !!oppStartMon.vol?.substitute || (['Mimikyu', 'Eiscue'].includes(dex.species.get(this.setup.oppSpecies[oppActiveIdx]).baseSpecies) && !oppStartMon.forme);
        // しめつける技（まとわりつく等）は、そのターンの終わりにしめつけのダメージも入るので使わない。しめつけられている間も同じ
        // のろい（ゴースト）も、ターンの終わりに最大HPの1/4が減る
        const binding = mv.volatileStatus === 'partiallytrapped' || !!oppStartMon.vol?.bound || !!oppStartMon.vol?.curse ||
          // 相手がとんぼがえり等で下がった・こちらのドラゴンテール等で入れ替えた・ほかの相手が場に出たターンは、同じポケモンが戻ってステルスロック等を受けていることがある
          (!!oppMove && !!dex.moves.get(oppMove).selfSwitch) || !!mv.forceSwitch || Object.keys(t.after.oppHps ?? {}).length > 0;
        // 相手が後から回復した（じこさいせい等）ときは、HPが増えて終わることもある
        const oppConfused = !!oppStartMon.vol?.confusion || !!t.confused?.[1] || !!pos.sides[1].mons[pos.sides[1].active]?.vol?.confusion;
        // 再現の記録で、こちらが実際に出した技が入れた技と違う（PP が切れてわるあがき等）か、技を出していない（ひるみ等）なら使わない
        const ourUsed = best.turnLog.find(l => l.startsWith('|move|p1a: ') && !l.includes('[from]'))?.split('|')[3];
        // おやこあい（メガガルーラ）等で技が2回以上当たったターン（再現の記録に |-hitcount| がある）は使わない（1回分のダメージで計算するため。2026-12-02）
        const hitTwiceOpp = best.turnLog.some(l => l.startsWith('|-hitcount|p2a: '));
        if (quiet && !futureOnOpp && !hitTwiceOpp && ourUsed === mv.name && !fieldMoved(start, pos) && !fieldEnded(best.turnLog) && !formeChanged(best.turnLog) && !healBlockMoved(best.turnLog, 'p2a') && !statusBefore(best.turnLog, 'p1a') && !otherHpChange(best.turnLog, 'p2a', oppConfused, true) && !STATE_DAMAGE.has(mv.id) && !(TARGET_HP_MOVES.includes(mv.id) && beforePct !== 100) && !shielded && !binding && !transformer && !ourTransformer && !typeShifter && !itemFrozen && mv.category !== 'Status' && !mv.multihit && moveDamaged(best.turnLog, 'p1a', mv.name)) {
          this.clueCount.toOpp.used++;
          // 相手が先に動いたときは、相手のきょけんとつげきの「受けるダメージ2倍」は切れている
          let csTo = clueStart;
          const om2 = clueStart.sides[1].mons[clueStart.sides[1].active];
          if ((oppFirstQuiet || triedBefore(best.turnLog, 'p2a', 'p1a')) && om2.vol?.glaiverush) { csTo = JSON.parse(JSON.stringify(clueStart)); const m2 = csTo.sides[1].mons[csTo.sides[1].active]; const v: any = { ...m2.vol }; delete v.glaiverush; if (Object.keys(v).length) m2.vol = v; else delete m2.vol; }
          os.add(calc.clueDamageToOpp(csTo, 0, this.setup.oppSpecies[oppActiveIdx], mv.name, before, t.after.oppHpPct, t.critOnOpp, oppMove && selfHeal(oppMove) && !oppFirstQuiet ? dex.moves.get(oppMove).heal as [number, number] : undefined, oppResFor,
            // 相手がこの後に動くか（両方が技なら先後で決まる。分からなければ null）
            t.first === 'us' ? true : t.first === 'them' ? false : null));
        }
      }
      // ダメージの手がかり（こちらの実数）：相手の技でこちらの HP が減った。こちらの HP を相手の技のダメージ以外で動かすものがないときだけ。
      // こちらが先に動くと、こちらの技で相手の状態が変わってから当たることがあるので、相手が先か、こちらが動かなかったときだけ使う
      // こちらが先に動いても、再現の記録でこちらの技から相手の技までの間に相手へのダメージしかなく、相手の技の後に相手の HP が動いていなければ使う
      // （相手の HP は、こちらの技の後の値＝ターンの終わりの値にして計算する。げきりゅう等の HP で強さが変わる特性のため）（2026-12-02）
      // （相手の技の後の相手の HP の増減（たべのこし等）は、相手の技の強さに関係しないので見ない。2026-12-02）
      const ourMvQ = t.ours.kind === 'move' ? dex.moves.get(this.ourMoveName(startPos, t.ours.slot)) : null;
      const ourHitAgrees = !!ourMvQ && (ourMvQ.category === 'Status' || (t.ourMissed ? !moveDamaged(best.turnLog, 'p1a', ourMvQ.name) : moveDamaged(best.turnLog, 'p1a', ourMvQ.name)));
      const usFirstQuiet = t.first === 'us' && t.ours.kind === 'move' && ourHitAgrees && quietBetween(best.turnLog, 'p1a', 'p2a', 'p2a') && t.after.oppActive === oppActiveIdx && t.after.oppHpPct > 0;
      // 相手の技を出したときの相手の HP%：再現の記録で、こちらの技のダメージの後に見える値（なければターンの終わりの値）
      const oppPctAtAttack = (() => {
        const i = best.turnLog.findIndex(l => l.startsWith('|move|p1a: ') && !l.includes('[from]'));
        const j = best.turnLog.findIndex(l => l.startsWith('|move|p2a: ') && !l.includes('[from]'));
        const seen = i >= 0 && j > i ? best.turnLog.slice(i, j).filter(l => /^\|-damage\|p2a: [^|]*\|\d+\/100/.test(l)).pop() : undefined;
        return seen ? Number(/\|(\d+)\/100/.exec(seen)![1]) : t.after.oppHpPct;
      })();
      if (t.opp.kind === 'move' && !t.oppMissed && t.ours.kind !== 'switch' && t.after.ourActive === start.sides[0].active && (t.first === 'them' || t.ours.kind === 'none' || usFirstQuiet)) {
        const om = dex.moves.get(t.opp.move);
        const us0 = start.sides[0].mons[start.sides[0].active];
        const ourBefore = us0.hp, ourAfter = t.after.ourHp;
        const ourItem = us0.itemGone ? '' : toID(us0.heldItem ?? us0.set.item);
        const HP_ITEMS = ['leftovers', 'blacksludge', 'shellbell', 'lifeorb', 'sitrusberry', 'oranberry', 'figyberry', 'wikiberry', 'magoberry', 'aguavberry', 'iapapaberry', 'enigmaberry', 'berryjuice'];
        const ourMoveName = t.ours.kind === 'move' ? this.ourMoveName(start, t.ours.slot) || undefined : undefined;
        const ourMv = ourMoveName ? dex.moves.get(ourMoveName) : null;
        // まひ・ねむり・こおりは HP を動かさないので、どく・もうどく・やけどのときだけ使わない
        const hpStatus = (s?: string) => ['psn', 'tox', 'brn'].includes(s ?? '');
        // メガシンカしたターンも、天気・フィールドが変わらず、相手の技より前に能力ランクが変わっていなければ使う（姿は手がかりの盤面に入れてある）
        const megaOkUs = (!oppMega && !ourMega) || (!fieldMoved(start, pos) && !fieldStarted(best.turnLog) && !boostBefore(best.turnLog, 'p2a'));
        // ターンの終わりのこちらの HP の増減（すなあらし・グラスフィールド・たべのこし・オボンのみ・どく・やけど）は計算に入れる（2026-12-02）
        const usEnd = ourMega ? { ...us0, mega: true } : us0;
        const ourRes0 = residualOf(usEnd, us0.heldItem ?? us0.set.item, abilityNow(usEnd), !!us0.itemGone || itemTakenByMove(best.turnLog, 'p1a') || balloonPopped(best.turnLog, 'p1a'), t.after.ourStatus, us0.status, us0.statusTime, start.field, residualHappened, roostedNow(best.turnLog, 'p1a'));
        const ourRes = ourRes0 && (us0.vol?.healblock || healBlockedNow(best.turnLog, 'p1a')) ? { ...ourRes0, sitrus: false, leftovers: false, grassy: false } : ourRes0;
        const quietUs = megaOkUs && !!ourRes && (!hpStatus(us0.status) || hpStatus(t.after.ourStatus)) &&
          !us0.vol?.leechseed && !us0.vol?.substitute && !(HP_ITEMS.includes(ourItem) && !['leftovers', 'sitrusberry'].includes(ourItem) && !(ourItem === 'lifeorb' && t.first === 'them')) &&
          // 相手にやどりぎのタネを植えていると、ターンの終わりにこちらが回復する
          !start.sides[1].mons[start.sides[1].active].vol?.leechseed &&
          // こちらの接触技は、相手が先に動いたとき（相手の技の後に当てた）だけ、相手のゴツゴツメット・さめはだ等を候補ごとに計算に入れる（2026-12-02）
          !(ourMv && ((selfHpMove(ourMv.id) && !selfHeal(ourMv.id)) || (ourMv.flags?.contact && t.first !== 'them'))) &&
          // 相手の持ち物が見えても、こちらの HP に関係しないもの（たべのこし・いのちのたま・こだわり系等）なら使う。ゴツゴツメットは計算に入れる
          (!t.oppItem || OPP_ITEMS_SAFE.includes(toID(t.oppItem)));
        // こちらのばけのかわ・アイスフェイスがはがれていないときは、HP の減りが技のダメージにならない（はがれると最大HPの1/8）
        const shieldedUs = ['Mimikyu', 'Eiscue'].includes(dex.species.get(us0.set.species).baseSpecies) && !us0.forme;
        // こちらが後から回復した（じこさいせい等）ときは、HPが増えて終わることもある。満タンのままなら回復は失敗で、ダメージがなかったことになるので使わない
        // こちらが先に動いたターン（回復の技は相手の技より前に出て、失敗している）は、回復を後から足さない
        const ourHeal = ourMv && selfHeal(ourMv.id) && !(usFirstQuiet && t.first === 'us') ? ourMv.heal as [number, number] : undefined;
        // 相手が先に動いたとき、こちらが後から当てた技で、相手の技の後にこちらの HP が動く分（候補ごと）：接触技に相手のゴツゴツメット（最大HPの1/6）・さめはだ・てつのトゲ（1/8）、
        // こちらのいのちのたま（1/10）。こちらがマジックガードなら受けない。ぼうごパットなら接触の分は受けない。ちからずくは、いのちのたまの反動がない技があるので使わない
        const ourAb = toID(abilityNow(us0));
        const ourHitAfter = t.first === 'them' && !!ourMv && ourMv.category !== 'Status' && moveDamaged(best.turnLog, 'p1a', ourMv.name);
        const contactAfter = ourHitAfter && !!ourMv?.flags?.contact && ourItem !== 'protectivepads';
        // このターンにこちらの持ち物がなくなった（相手のはたきおとす等）ときは、いのちのたまの反動はない
        const lifeOrbAfter = ourHitAfter && ourItem === 'lifeorb' && !best.turnLog.some(l => l.startsWith('|-enditem|p1a: '));
        const sheerLifeOrb = lifeOrbAfter && ourAb === 'sheerforce';
        const oppStartMonH = start.sides[1].mons[start.sides[1].active];
        const ourAfterHit = (contactAfter || lifeOrbAfter) && ourAb !== 'magicguard' ? (c: SetCand, x: number, max: number) => {
          if (x <= 0) return x;
          let y = x;
          if (contactAfter) {
            const ab = toID(oppStartMonH.mega ? (megaAbility(this.setup.oppSpecies[oppActiveIdx], c.item) || c.ability) : c.ability);
            if (toID(c.item) === 'rockyhelmet' && !itemGoneAtStart[oppActiveIdx]) y -= Math.max(1, Math.floor(max / 6));
            if (['roughskin', 'ironbarbs'].includes(ab)) y -= Math.max(1, Math.floor(max / 8));
          }
          if (lifeOrbAfter && y > 0) y -= Math.max(1, Math.floor(max / 10));
          return Math.max(0, y);
        } : undefined;
        const usConfused = !!us0.vol?.confusion || !!t.confused?.[0] || !!pos.sides[0].mons[pos.sides[0].active]?.vol?.confusion;
        const hitTwiceUs = best.turnLog.some(l => l.startsWith('|-hitcount|p1a: '));
        // 相手が交代技で先に下がったときは、こちらの接触技は交代先に当たる（交代先のゴツゴツメット・さめはだは分からない）ので使わない
        const contactOnNewcomer = contactAfter && !!dex.moves.get(t.opp.move).selfSwitch;
        // 再現ではこちらの技が当たっていないのに、入力では外れていない（当たったかもしれない）ときは、接触・いのちのたまの分が分からないので使わない
        const hitUnsure = t.first === 'them' && !!ourMv && ourMv.category !== 'Status' && t.ours.kind === 'move' && !t.ourMissed && !ourHitAfter &&
          (!!ourMv.flags?.contact || ourItem === 'lifeorb');
        if (quietUs && !futureOnUs && !sheerLifeOrb && !contactOnNewcomer && !hitUnsure && !hitTwiceUs && !fieldMoved(start, pos) && !fieldEnded(best.turnLog) && !formeChanged(best.turnLog) && !healBlockMoved(best.turnLog, 'p1a') && !statusBefore(best.turnLog, 'p2a') && !otherHpChange(best.turnLog, 'p1a', usConfused, true) && !STATE_DAMAGE.has(om.id) && !(ATTACKER_HP_MOVES.includes(om.id) && (t.first === 'us' ? oppPctAtAttack : beforePct) !== 100) && !shieldedUs && om.volatileStatus !== 'partiallytrapped' && !us0.vol?.bound && !us0.vol?.curse && !transformer && !ourTransformer && !typeShifter && !itemFrozen && om.category !== 'Status' && !om.multihit && moveDamaged(best.turnLog, 'p2a', om.name)) {
          this.clueCount.fromOpp.used++;
          // こちらが先に動いたときは、相手の HP をこちらの技の後の値にする
          let cs = clueStart;
          // （こちらのきょけんとつげきの「受けるダメージ2倍」も、こちらが動いた時点で切れている）
          if (usFirstQuiet && t.first === 'us') {
            cs = JSON.parse(JSON.stringify(clueStart)); const s1 = cs.sides[1], om1 = s1.mons[s1.active]; om1.hp = Math.max(1, hpOfPct(oppPctAtAttack, maxhpOf(om1.set)));
            const s0 = cs.sides[0], m0 = s0.mons[s0.active];
            if (m0.vol?.glaiverush) { const v: any = { ...m0.vol }; delete v.glaiverush; if (Object.keys(v).length) m0.vol = v; else delete m0.vol; }
          } else if (cs.sides[0].mons[cs.sides[0].active].vol?.glaiverush && triedBefore(best.turnLog, 'p1a', 'p2a')) {
            // こちらがねむり等で動けなかったときも、動こうとした時点で切れている
            cs = JSON.parse(JSON.stringify(clueStart)); const m0 = cs.sides[0].mons[cs.sides[0].active];
            const v: any = { ...m0.vol }; delete v.glaiverush; if (Object.keys(v).length) m0.vol = v; else delete m0.vol;
          }
          os.add(calc.clueDamageFromOpp(cs, 0, this.setup.oppSpecies[oppActiveIdx], om.name, ourBefore, ourAfter, t.critOnUs, ourHeal, ourRes ?? undefined, ourAfterHit,
            t.first === 'them' ? true : t.first === 'us' ? false : null));
        }
      }
      if (this.knockedPending !== null) { this.itemGone[this.knockedPending] = true; this.knockedPending = null; }
      for (const i of goneAtEnd) this.itemGone[i] = true;
      this.updateTeamItems();
      return { notes: this.notes, score: best.score };
    }
    knockedPending: number | null = null;
    /**
     * パーティの並び（2026-12-02 利用者の依頼「パーティ単位で相手の配分を考えて」）：相手の6匹が、上位構築のパーティと4匹以上同じ種族なら、
     * そのパーティをまねた見込みがあるので、そのパーティにいた型（持ち物・性格・能力ポイント・技・特性が同じ候補）の最初の確率を重くする（4匹：2倍、5匹：4倍、6匹：8倍）。
     */
    applyTeamMatch() {
      const base = (sp: string) => toID(dex.species.get(sp).baseSpecies);
      const opp = this.setup.oppSpecies.map(base);
      const MULT: Record<number, number> = { 4: 2, 5: 4, 6: 8 };
      const mult = this.sets.map(s => s.cands.map(() => 1));
      for (const t of teams) {
        const k = t.mons.filter((m: any) => opp.includes(base(m.species))).length;
        if (!MULT[k]) continue;
        for (const m of t.mons) {
          const i = opp.indexOf(base(m.species)); if (i < 0) continue;
          const mv = [...m.moves].map(toID).sort().join();
          this.sets[i].cands.forEach((c, k2) => {
            if (c.generic || toID(c.item) !== toID(m.item) || c.nature !== m.nature || JSON.stringify(c.evs) !== JSON.stringify(m.evs)) return;
            if (m.ability && toID(c.ability) !== toID(m.ability)) return;
            if ([...c.moves].map(toID).sort().join() !== mv) return;
            mult[i][k2] = Math.max(mult[i][k2], MULT[k]);
          });
        }
      }
      this.sets.forEach((s, i) => {
        if (!mult[i].some(x => x > 1)) return;
        s.cands.forEach((c, k) => { c.prior *= mult[i][k]; });
        const tot = s.cands.reduce((a, c) => a + c.prior, 0);
        s.cands.forEach(c => { c.prior /= tot; });
      });
    }
    /**
     * パーティ単位の持ち物（2026-12-02 利用者の依頼「イダイトウがいるからガブリアスはおそらくスカーフではない」）：同じ持ち物は1チーム1つまで（Item Clause）。
     * 相手のポケモン i の持ち物 x の重みに、ほかの5匹が x を持っていない確率（1 − 仲間の x の確率）を掛ける。仲間の確率は、パーティ単位の重みを入れない推定から取る
     * （まだ見えていないポケモンは最初の確率。見えた持ち物は 1 なので、ほかの5匹のその持ち物は 0 になる）。
     */
    updateTeamItems() {
      const m = this.sets.map(s => s.itemMarginalBase());
      this.sets.forEach((s, i) => {
        const f = new Map<string, number>();
        // イリュージョンを持てるポケモンには、見えた持ち物による 0 を使わない（revealItem と同じ理由。見えていない仲間の確率による重みは使う）
        const illusion = Object.values(dex.species.get(this.setup.oppSpecies[i]).abilities).includes('Illusion');
        for (const x of m[i].keys()) {
          if (!x) continue;
          let v = 1;
          // 仲間の確率は、持ち物が見えたときだけ 1。見えていなければ最大 0.95（最初の確率で、ある持ち物の候補しかない種族もあるため）
          m.forEach((mj, j) => { if (j !== i) v *= 1 - (this.revealedItem[j] === x && !illusion ? 1 : Math.min(0.95, mj.get(x) ?? 0)); });
          if (v < 1) f.set(x, v);
        }
        s.setItemFactor(f);
      });
    }
    /** ダメージの手がかりの数え（確かめ用）：ダメージのある技が当たった回数（hit）と、手がかりに使った回数（used）。toOpp はこちら→相手、fromOpp は相手→こちら */
    clueCount = { toOpp: { hit: 0, used: 0 }, fromOpp: { hit: 0, used: 0 } };
    /**
     * こちらが出した技（ターンの始めの盤面 pos と、入力の技の番号 slot から）。げきりん等・ためた技で固定されているときは、
     * 選べる手が「1番目の技」だけになり、番号が本当の技を指さないので、固定された技にする（反動で動けないときは ''）。
     */
    ourMoveName(pos: Position, slot: number): string {
      const m = pos.sides[0].mons[pos.sides[0].active];
      const v = m?.vol;
      if (v?.recharge) return '';
      return v?.twoturn?.move ?? v?.lockedmove?.move ?? m?.set.moves[slot] ?? '';
    }
    /**
     * 今の天気・フィールドと、それを起こしたポケモン（相手の6匹の番号、'us' はこちら、null は分からない）、起きてから過ぎたターンの終わりの数（used）。
     * 天気は5ターン、起こしたポケモンが「いわ」系の持ち物（しめったいわ等）なら8ターン。フィールドは5ターン、グランドコートなら8ターン
     * （Showdown の各天気・フィールドの durationCallback）。5ターンを過ぎても続けば持っている、ちょうど5ターンで終われば持っていない、という手がかりにする。
     */
    fieldInfo: Record<FieldKind, { id: string; setter: number | 'us' | null; used: number; told?: boolean; unsure?: boolean } | null> = { weather: null, terrain: null, reflect: null, lightscreen: null, auroraveil: null };
    get weatherInfo() { return this.fieldInfo.weather; }
    static ROCK: Record<string, string> = { raindance: 'damprock', sunnyday: 'heatrock', sandstorm: 'smoothrock', snowscape: 'icyrock' };
    /** 長くする持ち物（天気ならいわ系、フィールドならグランドコート）。 */
    extender(kind: FieldKind, id: string): string | undefined {
      if (kind === 'weather') return (this.constructor as any).ROCK[id];
      if (SCREENS.includes(kind)) return 'lightclay';   // 壁（相手の側）：ひかりのねんどで8ターン
      return ['electricterrain', 'grassyterrain', 'mistyterrain', 'psychicterrain'].includes(id) ? 'terrainextender' : undefined;
    }
    /** 長さ（起こしたポケモンの持ち物から）。setItem は相手の型の持ち物（探索で引いた型など）。 */
    fieldTotal(kind: FieldKind, id: string, setter: number | 'us' | null, setItem?: string): number | null {
      const ext = this.extender(kind, id);
      if (!ext || setter === null) return null;
      if (setter === 'us') return null;   // こちらが起こしたものは、作り直しの残りターンがそのまま正しい
      // 長さは起こした時点の持ち物で決まる（後ではたきおとされても変わらない）ので、型の持ち物で見る
      const item = setItem ?? toID(this.mapSet(setter).item);
      return toID(item) === ext ? 8 : 5;
    }
    weatherTotal(id: string, setter: number | 'us' | null, setItem?: string) { return this.fieldTotal('weather', id, setter, setItem); }
    /** 作り直しの記録の行から、新しく起きた天気・フィールドと起こしたポケモンを覚える。residual：このターンの終わりの数えがあったか。 */
    private trackWeather(pos: Position, fullLog: string[], order: number[], residual: boolean, built = true, faintSwitch = false) {
      for (const kind of FIELD_KINDS) this.trackField(kind, pos, fullLog, order, residual, built, faintSwitch);
    }
    private trackField(kind: FieldKind, pos: Position, fullLog: string[], order: number[], residual: boolean, built: boolean, faintSwitch: boolean) {
      // 作り直しの対戦は、組み立てるときに先頭のポケモンを出す（すなおこし等の行が出る）。そのターンの行は、組み立ての後（最初の |turn| の後）だけ
      const first = built ? fullLog.findIndex(l => l.startsWith('|turn|')) : -1;
      const log = fullLog.slice(first + 1);
      // 壁は相手の側の場の状態（pos.sides[1].cond）。こちらの壁はこちらの持ち物が分かっているので作り直しの値のまま
      const screen = SCREENS.includes(kind);
      const cond: any = pos.sides[1].cond ?? {};
      const w = screen ? (cond[kind] ? kind : '') : ((kind === 'weather' ? pos.field?.weather?.id : pos.field?.terrain?.id) ?? '');
      const turns = screen ? cond[kind] : kind === 'weather' ? pos.field?.weather?.turns : pos.field?.terrain?.turns;
      const info = this.fieldInfo[kind];
      // 起き始めの行（天気：|-weather|天気 で [upkeep] でないもの。フィールド：|-fieldstart|move: ○○ Terrain）
      const screenName: Record<string, string> = { reflect: 'Reflect', lightscreen: 'Light Screen', auroraveil: 'Aurora Veil' };
      const isStart = (l: string) => screen ? l.startsWith('|-sidestart|p2') && l.endsWith(`move: ${screenName[kind]}`) :
        kind === 'weather' ? l.startsWith('|-weather|') && !l.includes('[upkeep]') && !l.startsWith('|-weather|none') : l.startsWith('|-fieldstart|') && l.includes('Terrain');
      // 起き始めの行の天気・フィールドが、今の天気・フィールドと同じものだけを見る（ひでりの後にあめふらしで上書きされた等）
      const startId = (l: string) => screen ? kind : toID((l.split('|')[2] ?? '').replace(/^move: /, ''));
      let startIdx = -1;
      log.forEach((l, k) => { if (isStart(l) && startId(l) === w) startIdx = k; });
      // 起き始めの行があれば新しいもの（同じものが続いている間は起こし直せないので、同じものでも一度終わってから起き直したもの）
      if (w && startIdx >= 0) {
        const l = log[startIdx];
        let who = /\[of\] (p[12])a: ([^|]*)/.exec(l);
        if (!who) { for (let k = startIdx - 1; k >= 0; k--) { const m = /^\|move\|(p[12])a: ([^|]*)\|/.exec(log[k]); if (m) { who = m; break; } } }
        let setter: number | 'us' | null = null;
        if (who?.[1] === 'p1') setter = 'us';
        else if (who) { const base = dex.species.get(who[2]).baseSpecies; const i = this.setup.oppSpecies.findIndex(n => dex.species.get(n).baseSpecies === base); if (i >= 0) setter = i; }
        // 作り直しで使った型の持ち物から長さを決め、残りターンから過ぎた数を出す
        const ext = this.extender(kind, w);
        let total = 5;
        if (setter === 'us') { const k = this.setup.ours.findIndex(o => dex.species.get(o.species).baseSpecies === dex.species.get(who![2]).baseSpecies); const m = pos.sides[0].mons[k]; if (m && !m.itemGone && toID(m.heldItem ?? m.set.item) === ext) total = 8; }
        else if (typeof setter === 'number') { const m = pos.sides[1].mons[order.indexOf(setter)]; if (m && !m.itemGone && toID(m.heldItem ?? m.set.item) === ext) total = 8; }
        // 起こしたときに、起こした相手の持ち物がなくなっていたのが見えていた（はたきおとす等）なら、長さの手がかりにしない
        // （持ち物なしで起こしたので5ターンで終わるのは当たり前。2026-12-03 M-D 種14で見つかった）
        const noItem = typeof setter === 'number' && (this.itemGone[setter] || !!pos.sides[1].mons[order.indexOf(setter)]?.itemGone);
        // 同じターンにポケモンが倒れたとき（または再現が入力と合わなかったとき）は、起こしたポケモンが死に出しで
        // （ターンの終わりの数えの後に）出たのか、ターンの途中で出たのかを、作り直しから決められない。作り直しが入力と違う道
        // （倒れずにドラゴンテールで引きずり出された等）を通ると、ターンの終わりの数えを1回多く数え、すなおこしの砂が
        // 5ターンを過ぎても続いたように見えていた（2026-12-15 照合の通し 種183 試合7 のカバルドン）。そのときは長さの手がかりにしない
        const midTurnFaint = faintSwitch && residual && !screen;
        this.fieldInfo[kind] = { id: w, setter, used: Math.max(0, total - (turns ?? total)), ...(noItem || midTurnFaint ? { unsure: true } : {}) };
        return;
      }
      if (info && residual) info.used++;
      // ちょうど5ターン目の終わりに死に出しがあると、5ターンで終わって出てきたポケモンが起こし直したのか、続いているのか見分けられない
      // （壁は技でしか張れないので、死に出しで張り直されることはない）
      if (info && info.used === 5 && faintSwitch && !screen) info.unsure = true;
      // 作り直しでは終わった（その型の長さで終わった）が、本当はまだ続いているかもしれないので、「今の状態」を見るまで覚えておく
      if (info && w && info.id !== w) this.fieldInfo[kind] = null;
    }
    /** 「今の状態」の天気・フィールドから手がかりを入れ、残りターンを決める。 */
    private visibleField(kind: FieldKind, f: any, shown: string, entered: number | undefined) {
      const info = this.fieldInfo[kind];
      const name = kind === 'weather' ? '天気' : kind === 'terrain' ? 'フィールド' : '壁';
      if (info && info.id === shown && typeof info.setter === 'number') {
        // 5ターンを過ぎても続いている：起こした相手は長くする持ち物を持っている（1回だけ手がかりにする）
        const ext = this.extender(kind, info.id);
        if (ext && info.used >= 5 && !info.told && !info.unsure) { this.sets[info.setter].add({ label: `${name}が5ターンを過ぎても続いた（${ext}）`, like: c => toID(c.item) === ext ? 1 : 0 }); info.told = true; }
      }
      if (info && shown !== info.id) {
        // ちょうど5ターンで終わった：起こした相手は長くする持ち物を持っていない
        const ext = this.extender(kind, info.id);
        if (ext && !shown && info.used === 5 && typeof info.setter === 'number' && !info.told && !info.unsure) this.sets[info.setter].add({ label: `${name}が5ターンで終わった（${ext}ではない）`, like: c => toID(c.item) === ext ? 0 : 1 });
        this.fieldInfo[kind] = null;
      }
      // 残りターン：入れたときはその値。起こした相手が分かっていれば「その持ち物の長さ − 過ぎた数」、そうでなければ今の値（なければ5）
      const cur = this.fieldInfo[kind] && this.fieldInfo[kind]!.id === shown ? this.fieldInfo[kind] : null;
      const total = cur ? this.fieldTotal(kind, cur.id, cur.setter) : null;
      if (SCREENS.includes(kind)) {
        // 壁：f は相手の側の場の状態（cond）。残りターンだけを決める
        const est = total !== null && cur ? Math.max(1, total - cur.used) : (f[kind] || 5);
        if (shown) f[kind] = entered || est; else delete f[kind];
        return;
      }
      const est = total !== null && cur ? Math.max(1, total - cur.used) : (f[kind]?.id === shown ? f[kind].turns : 5);
      f[kind] = shown ? { id: shown, turns: entered || est } : undefined;
    }
    revealedItem: (string | undefined)[] = [];
    /** このターンに持ち物の入れ替え（トリック等）があった：相手、こちらの入れ替え前の持ち物、相手の持ち物がそれより前に入れ替わっていたか。 */
    pendingSwap: { target: number; before: string; wasChanged: boolean; ourActive: number } | null = null;   // 画面で見えた相手の持ち物（ポケモンごと）

    /**
     * このターンの結果の予想（入力の欄に先に入れるため）。記録係の今の盤面から、相手の型を「いちばんありそうな型」にして、
     * 両者の行動で seeds 通りの乱数で打ち、HP は真ん中の値、場のポケモン・状態異常・先に動いた側はいちばん多いものを返す。
     * 反動・さめはだ・ゴツゴツメット・ステルスロック・いのちのたま・たべのこし等は Showdown が計算する。推定の状態は変えない。
     */
    /**
     * 結果の予想。how：画面で決めた（または直した）条件。
     *  - ourTo / oppTo：ターンの後の場のポケモン（こちらは盤面の並び、相手は6匹の番号）。交代技（ボルトチェンジ・とんぼがえり等）や
     *    ドラゴンテール等でターンの途中に入れ替わるとき、そのポケモンを出す（決めなければ番号の若いポケモン）
     *  - first：先に動いた側。決めたときは、その順になった乱数だけを使う（交代技を先に打てば、相手の攻撃は出てきたポケモンが受ける）
     */
    predict(t: { ours: TurnInput['ours']; opp: TurnInput['opp'] }, seeds = 24, how: { ourTo?: number; oppTo?: number; first?: 'us' | 'them'; anyMove?: boolean; ourRevive?: number; oppRevive?: number; ourMissed?: boolean; oppMissed?: boolean; anyActive?: boolean } = {}): Prediction | null {
      const start = this.pos;
      const oppActiveIdx = this.oppOrder[start.sides[1].active];
      const oppMove = t.opp.kind === 'move' ? t.opp.move : undefined;
      const sw = t.opp.kind === 'switch' ? t.opp.to : -1;
      const to = how.oppTo !== undefined && how.oppTo !== oppActiveIdx && how.oppTo !== sw && !this.opp[how.oppTo]?.fainted ? how.oppTo : -1;
      const order = [oppActiveIdx, ...(sw >= 0 ? [sw] : []), ...(to >= 0 ? [to] : []), ...this.oppTrio().filter(i => i !== oppActiveIdx && i !== sw && i !== to)].slice(0, 3);
      // まだ見えていないポケモンへ交代するときも、そのポケモンの盤面を作れるように一時的に見えたことにする（終わったら戻す）
      const tmpSeen = [sw, to].filter(i => i >= 0 && !this.opp[i].seen);
      for (const i of tmpSeen) this.opp[i].seen = true;
      try {
        // 先に動いた側を決めたときは、場の相手の型を、その順になる型の中からいちばんありそうなものにする（記録の手がかりと同じ計算）
        let orderLike: ((c: SetCand) => number) | undefined;
        if (how.first && t.ours.kind === 'move' && oppMove) {
          const ourMove = this.ourMoveName(start, t.ours.slot);
          if (ourMove) {
            const base: Position = { ...start, sides: [start.sides[0], this.oppSide(order, start, i => this.mapSet(i, i === oppActiveIdx ? oppMove : undefined))] };
            const cp: Position = JSON.parse(JSON.stringify(base));
            if (t.opp.kind === 'move' && t.opp.mega) { const s1 = cp.sides[1]; s1.mons[s1.active].mega = true; s1.megaUsed = true; }
            if (t.ours.mega) { const s0 = cp.sides[0]; s0.mons[s0.active].mega = true; s0.megaUsed = true; }
            const clue = calc.clueOrder(cp, 0, this.setup.oppSpecies[oppActiveIdx], ourMove, oppMove, how.first === 'them');
            orderLike = c => clue.like(c);
          }
        }
        // 交代せずに前のターンと違う技を出す予想なら、こだわり系の持ち物ではない（記録の手がかりと同じ。こだわりの型のままだと、入れた技を出せず前の技が出る予想になる）
        const oppStartMon = start.sides[1].mons[start.sides[1].active];
        const NOT_LOCK = ['struggle', 'sleeptalk'];
        const unlocked = !!oppMove && !!oppStartMon?.lastMove && toID(oppMove) !== toID(oppStartMon.lastMove) && !this.itemGone[oppActiveIdx] && !oppStartMon.itemGone &&
          !NOT_LOCK.includes(toID(oppMove)) && !NOT_LOCK.includes(toID(oppStartMon.lastMove));
        const CHOICE = ['choiceband', 'choicespecs', 'choicescarf'];
        const nowLike = orderLike || unlocked ? (c: SetCand) => (orderLike ? orderLike(c) : 1) * (unlocked && CHOICE.includes(toID(c.item)) ? 0 : 1) : undefined;
        const pos: Position = { ...start, sides: [start.sides[0], this.oppSide(order, start, i => this.mapSet(i, i === oppActiveIdx ? oppMove : undefined, i === oppActiveIdx ? nowLike : undefined))] };
        const firsts: string[] = [], ourActs: number[] = [], oppActs: number[] = [], ourSt: string[] = [], oppSt: string[] = [];
        const ourHps: number[][] = start.sides[0].mons.map(() => []), oppPcts: number[] = [];
        const oppPctsBy = new Map<number, number[]>();   // 相手の6匹の番号 → 各乱数での HP%
        // 条件（外れた・先に動いた側）をつけたときは、条件に合う乱数が seeds 通り集まるまで、最大8倍まで試す
        const maxSeeds = how.ourMissed || how.oppMissed || how.first || how.ourTo !== undefined || how.oppTo !== undefined ? seeds * 8 : seeds;
        for (let seed = 1; seed <= maxSeeds && oppPcts.length < seeds; seed++) {
          let r;
          try { r = new Runner(pos, seed); } catch { break; }
          // 「動けなかった」側は、本当に動けないようにする（代わりの技を渡すと、本当は起きないダメージや反動が入る）
          if (t.ours.kind === 'none') r.stall(0);
          if (t.opp.kind === 'none') r.stall(1);
          const legal0 = r.legalActions(0), legal1 = r.legalActions(1);
          const same = (x: any, y: any) => x.kind === y.kind && (x.kind === 'switch' ? x.to === y.to : x.slot === y.slot && !!x.mega === !!y.mega);
          // 「動けなかった」（ねむり・ひるみ・先に倒された等）や、選べない行動のときは、記録と同じく選べる行動の最初を渡す
          // （何も渡さないと Showdown がその側の選択を待ち、ターンが進まない＝何も起きない予想になる）
          const a0 = (t.ours.kind === 'none' ? null : legal0.find((x: any) => same(x, t.ours))) ?? legal0[0] ?? null;
          let a1: Action | null = null;
          if (t.opp.kind === 'switch') a1 = legal1.find((x: any) => x.kind === 'switch' && x.to === order.indexOf(sw)) ?? null;
          else if (t.opp.kind === 'move') {
            const set = pos.sides[1].mons[pos.sides[1].active].set;
            const k = set.moves.findIndex(m => toID(m) === toID((t.opp as any).move));
            a1 = legal1.find((x: any) => x.kind === 'move' && x.slot === Math.max(0, k) && !!x.mega === !!(t.opp as any).mega) ?? legal1.find((x: any) => x.kind === 'move' && x.slot === Math.max(0, k)) ?? null;
          }
          a1 ??= legal1[0] ?? null;
          const prefer: [number | null, number | null] = [how.ourTo ?? null, how.oppTo !== undefined && order.includes(how.oppTo) ? order.indexOf(how.oppTo) : null];
          // ターンの途中の交代（交代技・ドラゴンテール）は決めた交代先を出す。倒れた後の交代は（こちらも相手も）、
          // 死に出しの画面で選ぶので出さない（出すと、出てきたポケモンにステルスロック等のダメージが入った予想になる）
          try {
            r.play(a0, a1, 0);
            const b = r.battle;
            for (let step = 0; step < 6 && !b.ended && b.requestState === 'switch'; step++) {
              let chose = false;
              for (const si of [0, 1] as const) {
                const side = b.sides[si];
                if (!side.activeRequest || side.activeRequest.wait || !side.activeRequest.forceSwitch) continue;
                // 倒れた後の交代は、ふつうは死に出しの画面で選ぶので、予想では出さない。
                // ただし相手の交代先を③の「相手の場のポケモン」で選んだとき（how.oppTo）は、その交代先を出す（ステルスロック等が入る）
                if (side.active[0]?.fainted && !(si === 1 && how.oppTo !== undefined && order.includes(how.oppTo))) continue;
                const opts = r.legalActions(si).filter((x: Action) => x.kind === 'switch') as { kind: 'switch'; to: number }[];
                // さいきのいのりの要求なら、決めた復活先を選ぶ
                const reviving = !!side.slotConditions[side.active[0]?.position]?.revivalblessing;
                const want = reviving ? (si === 0 ? how.ourRevive ?? null : how.oppRevive !== undefined ? order.indexOf(how.oppRevive) : null) : prefer[si];
                opts.sort((x, y) => (x.to === want ? -1 : 0) - (y.to === want ? -1 : 0) || x.to - y.to);
                b.choose(side.id, opts.length ? r.choiceString(si, opts[0]) : 'pass'); chose = true;
              }
              if (!chose) break;
            }
          } catch { continue; }
          const log: string[] = r.battle.log;
          const f = log.find(l => /^\|move\|p[12]a:/.test(l) && !l.includes('[from]'));
          const fs = f ? (f.startsWith('|move|p2a') ? 'them' : 'us') : undefined;
          if (fs) firsts.push(fs);
          // 先に動いた側を決めたときは、その順の乱数だけを使う（両方が技を出した乱数で、順が違うものは除く）
          if (how.first && fs && log.filter(l => /^\|move\|p[12]a:/.test(l) && !l.includes('[from]')).length >= 2 && fs !== how.first) continue;
          // 「動けなかった」側が技を出した乱数は使わない（代わりに渡した技が出ると、本当は起きないダメージや反動が入る）
          if (!how.anyMove && ((t.ours.kind === 'none' && log.some(l => l.startsWith('|move|p1a') && !l.includes('[from]'))) || (t.opp.kind === 'none' && log.some(l => l.startsWith('|move|p2a') && !l.includes('[from]'))))) continue;
          // 「外れた」を押したときは、その側の技が外れた乱数だけを使う（Showdown の記録：|-miss|技を出した側|受けた側）
          if (how.ourMissed && !log.some(l => l.startsWith('|-miss|p1a'))) continue;
          if (how.oppMissed && !log.some(l => l.startsWith('|-miss|p2a'))) continue;
          const p = r.toPosition();
          // ターンの後の場のポケモンを決めたとき（ふきとばし・ドラゴンテール・レッドカード等で出されたポケモンは乱数で決まる）は、
          // その場のポケモンになった乱数だけを使う（出されたポケモンにステルスロック等が入る）
          if (!how.anyActive && how.ourTo !== undefined && p.sides[0].active !== how.ourTo) continue;
          if (!how.anyActive && how.oppTo !== undefined && order[p.sides[1].active] !== how.oppTo) continue;
          ourActs.push(p.sides[0].active); oppActs.push(order[p.sides[1].active]);
          p.sides[0].mons.forEach((m, k) => ourHps[k].push(m.hp));
          ourSt.push(p.sides[0].mons[p.sides[0].active].status || '');
          const om = p.sides[1].mons[p.sides[1].active];
          oppPcts.push(shownPercent(om.hp, maxhpOf(om.set))); oppSt.push(om.status || '');
          // 場から下がった相手のポケモンは、画面で見える「下がる前の HP%」にする（さいせいりょくの回復の前。回復は記録のときに足す）
          const finalOpp = order[p.sides[1].active];
          p.sides[1].mons.forEach((m, k) => {
            const i = order[k]; if (!oppPctsBy.has(i)) oppPctsBy.set(i, []);
            let hp = m.hp;
            const left = i !== finalOpp && hp > 0 && (i === oppActiveIdx || i === sw || i === to);
            if (left && toID(abilityNow(m)) === 'regenerator') hp = Math.max(1, hp - Math.floor(maxhpOf(m.set) / 3));
            oppPctsBy.get(i)!.push(shownPercent(hp, maxhpOf(m.set)));
          });
        }
        // 決めた順になる乱数がひとつもなかった（仮に決めた相手の型では、その順にならない）ときは、順を決めずに予想する
        if (!oppPcts.length && how.first) return this.predict(t, seeds, { ...how, first: undefined });
        // 決めた場のポケモンになる乱数がひとつもなかったときは、その条件を外して予想する
        if (!oppPcts.length && !how.anyActive && (how.ourTo !== undefined || how.oppTo !== undefined)) return this.predict(t, seeds, { ...how, anyActive: true });
        // 外れる乱数がひとつもなかった（必中の技等）ときは、外れの条件を外して予想する
        if (!oppPcts.length && (how.ourMissed || how.oppMissed)) return this.predict(t, seeds, { ...how, ourMissed: undefined, oppMissed: undefined });
        // 動けなかった側が、どの乱数でも技を出した（ねむりが覚める等）ときは、その条件を外して予想する
        if (!oppPcts.length && !how.anyMove && (t.ours.kind === 'none' || t.opp.kind === 'none')) return this.predict(t, seeds, { ...how, anyMove: true });
        if (!oppPcts.length) return null;
        const median = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
        const mode = <T,>(xs: T[]): T => { const c = new Map<T, number>(); for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1); return [...c].sort((a, b) => b[1] - a[1])[0][0]; };
        const firstUs = firsts.filter(x => x === 'us').length;
        return {
          first: firsts.length ? (firstUs * 2 >= firsts.length ? 'us' : 'them') as 'us' | 'them' : undefined,
          firstSure: firsts.length ? Math.max(firstUs, firsts.length - firstUs) / firsts.length : 0,
          ourHps: ourHps.map(median), ourActive: mode(ourActs), ourStatus: mode(ourSt), oppActive: mode(oppActs), oppHpPct: median(oppPcts), oppStatus: mode(oppSt),
          oppHpRange: [Math.min(...oppPcts), Math.max(...oppPcts)] as [number, number], n: oppPcts.length,
          oppHps: Object.fromEntries([...oppPctsBy].map(([i, xs]) => [i, median(xs)])) as Record<number, number>,
        };
      } finally {
        for (const i of tmpSeen) this.opp[i].seen = false;
      }
    }

    /** 死に出しの場面か：倒れた場のポケモンがあり、控えが残っている側（0 こちら、1 相手）。 */
    pendingSides(): (0 | 1)[] {
      const out: (0 | 1)[] = [];
      const us = this.pos.sides[0];
      // 決着していれば（こちらが全員倒れた、または相手が3匹倒れた）死に出しはない
      if (!us.mons.some(m => m.hp > 0) || this.opp.filter(o => o.fainted).length >= 3) return out;
      if (us.mons[us.active].hp <= 0 && us.mons.some(m => m.hp > 0)) out.push(0);
      const oi = this.oppOrder[this.pos.sides[1].active];
      const fainted = this.opp.filter(o => o.fainted).length;
      if (this.opp[oi]?.fainted && fainted < 3) out.push(1);
      return out;
    }

    /**
     * 死に出しを記録する（dryRun なら、出てきた後の HP の予想だけを返し、推定の状態は変えない）。
     * 交代先を Showdown で出して（ステルスロック・いかく等が起きる）、画面の HP で上書きする。
     */
    replace(r: ReplaceInput, dryRun = false) {
      const start = this.pos;
      const oppActiveIdx = this.oppOrder[start.sides[1].active];
      const seenBefore = r.oppTo !== undefined ? this.opp[r.oppTo].seen : true;
      if (r.oppTo !== undefined) this.opp[r.oppTo].seen = true;
      const order = [oppActiveIdx, ...(r.oppTo !== undefined ? [r.oppTo] : []), ...this.oppTrio().filter(i => i !== oppActiveIdx && i !== r.oppTo)].slice(0, 3);
      try {
        const pos: Position = { ...start, sides: [start.sides[0], this.oppSide(order, start, i => this.mapSet(i))] };
        // 盤面の状態（まきびし類・天気・能力ランク・こだわりの固定等）を当てた対戦で交代させる。倒れた場のポケモンは交代先を選ぶ要求になる
        // （前は状態を当てない対戦で交代させていたので、死に出しの後に、まきびし類・天気・能力ランク等が消えていた）
        const run = new Runner(pos, 1);
        const a0: Action | null = r.ourTo !== undefined ? { kind: 'switch', to: r.ourTo } : null;
        const a1: Action | null = r.oppTo !== undefined ? { kind: 'switch', to: order.indexOf(r.oppTo) } : null;
        const legal0 = run.legalActions(0), legal1 = run.legalActions(1);
        run.play(a0 && legal0.some((x: any) => x.kind === 'switch' && x.to === (a0 as any).to) ? a0 : null, a1 && legal1.some((x: any) => x.kind === 'switch' && x.to === (a1 as any).to) ? a1 : null);
        const p = run.toPosition();
        if (r.ourTo !== undefined) p.sides[0].active = r.ourTo;
        if (r.oppTo !== undefined) p.sides[1].active = order.indexOf(r.oppTo);
        // 出てきたポケモンのもうどくの数えは0（Showdown の tox の onSwitchIn）。再現で交代できなかった（再現では倒れていなかった等）ときも合わせる
        // （前は控えにいたときの数えが残り、ターンの終わりのダメージを多く数えた。2026-12-03 M-D 種14で見つかった）
        for (const [si, to] of [[0, r.ourTo], [1, r.oppTo]] as const) if (to !== undefined) { const m = p.sides[si].mons[p.sides[si].active]; if (m?.status === 'tox') m.statusTime = 0; }
        const om = p.sides[1].mons[p.sides[1].active];
        const pred = { ourHps: p.sides[0].mons.map(m => m.hp), oppHpPct: shownPercent(om.hp, maxhpOf(om.set)) };
        if (dryRun) return pred;
        // 画面の値で上書き
        if (r.ourHps) r.ourHps.forEach((hp, k) => { p.sides[0].mons[k].hp = hp; if (hp <= 0) p.sides[0].mons[k].status = ''; });
        if (r.oppTo !== undefined) {
          const pct = r.oppHpPct ?? pred.oppHpPct;
          this.opp[r.oppTo].hpPct = pct; this.opp[r.oppTo].fainted = pct <= 0;
          om.hp = pct <= 0 ? 0 : hpOfPct(pct, maxhpOf(om.set));
          if (r.oppAbility) this.sets[r.oppTo].add(clueAbility(r.oppAbility));
          if (r.oppItem) {
            this.revealItem(r.oppTo, r.oppItem);
            // 出てすぐ使い切った持ち物（ステルスロックで半分を切ってオボンのみを食べた等）は、なくなった
            if (consumable(r.oppItem)) { this.itemGone[r.oppTo] = true; om.itemGone = true; }
          }
        }
        this.oppOrder = order;
        // 見えただけの持ち物（死に出しで出したこちらのポケモンのおみとおし等）：相手の場のポケモンの持ち物。使い切ったことにはしない
        if (r.oppItemSeen) { const ai = order[p.sides[1].active]; if (ai !== undefined && !this.itemChanged[ai]) this.revealItem(ai, r.oppItemSeen); }
        this.trackWeather(p, run.battle.log.slice(run.logStart), order, false, false, true);
        this.pos = p;
        this.updateTeamItems();
        return pred;
      } finally {
        if (dryRun && r.oppTo !== undefined) this.opp[r.oppTo].seen = seenBefore;
      }
    }

    /** 画面に見える状態で上書きする（残りターンは分からないので、同じものが続いていれば再現の値、新しければ5）。 */
    applyVisible(pos: Position, v: VisibleState) {
      if (v.boosts) v.boosts.forEach((b, si) => { const sd = pos.sides[si]; const m = sd.mons[sd.active]; const nb: any = {}; for (const [k, x] of Object.entries(b)) if (x) nb[k] = x; if (Object.keys(nb).length) m.boosts = nb; else delete m.boosts; });
      const f: any = pos.field ?? (pos.field = {});
      // 残りターンを入れたときはその値、入れていなければ今の値（なければ5）
      const ft = v.fieldTurns ?? {};
      if (v.weather !== undefined) this.visibleField('weather', f, v.weather, ft.weather);
      if (v.terrain !== undefined) this.visibleField('terrain', f, v.terrain, ft.terrain);
      if (v.trickroom !== undefined) f.trickroom = v.trickroom ? (ft.trickroom || f.trickroom || 5) : undefined;
      if (v.ourItem !== undefined) {
        // 入れ替えでこちらが受け取った持ち物は、相手の元の持ち物（相手の持ち物がそれより前に入れ替わっていなければ）
        const sw = this.pendingSwap;
        // 「今の状態」の持ち物は、ターンの終わりの場のポケモンのもの。入れ替えたポケモンが場に残っているときだけ使う
        if (sw && pos.sides[0].active === sw.ourActive && pos.sides[0].mons[sw.ourActive]?.hp > 0 && toID(v.ourItem) && toID(v.ourItem) !== sw.before && !sw.wasChanged) this.revealItem(sw.target, v.ourItem);
        this.pendingSwap = null;
        const m = pos.sides[0].mons[pos.sides[0].active];
        const hadItem = !m.itemGone && !!toID(m.heldItem ?? m.set.item);
        delete m.heldItem; delete m.itemGone;
        if (!v.ourItem) m.itemGone = true; else if (toID(v.ourItem) !== toID(m.set.item)) m.heldItem = toID(v.ourItem);
        // かるわざ：持ち物がなくなったのを「今の状態」で入れた（再現では残っていた）ときも、素早さ2倍の状態にする
        // （Showdown の unburden は持ち物を使った・取られたときに付き、場から下がるまで残る。2026-12-03 M-D 種7で見つかった）
        if (hadItem && !v.ourItem && toID(m.vol?.ability ?? m.set.ability) === 'unburden' && !m.vol?.unburden) m.vol = { ...(m.vol ?? {}), unburden: true };
      }
      if (v.vol) v.vol.forEach((x, si) => {
        const sd = pos.sides[si]; const m = sd.mons[sd.active]; const vol: any = { ...(m.vol ?? {}) };
        if (x.leechseed !== undefined) { if (x.leechseed) vol.leechseed = true; else delete vol.leechseed; }
        // こんらん：残りの数えは分からないので、新しく入れたときは 3（「こんらんした」を押したときと同じ）
        if (x.confusion !== undefined) { if (x.confusion) vol.confusion = vol.confusion || 3; else delete vol.confusion; }
        if (x.substitute !== undefined) { if (x.substitute) vol.substitute = vol.substitute || Math.floor(maxhpOf(m.set) / 4); else delete vol.substitute; }
        if (Object.keys(vol).length) m.vol = vol; else delete m.vol;
      });
      if (v.cond) v.cond.forEach((c, si) => {
        const old: any = pos.sides[si].cond ?? {}, nc: any = {};
        // 壁・おいかぜは、残りターンを入れたときはその値（condTurns）、入れていなければ今の値（なければ5）
        for (const [k, x] of Object.entries(c)) if (x) nc[k] = ['stealthrock', 'stickyweb'].includes(k) ? true : ['spikes', 'toxicspikes'].includes(k) ? x : (v.condTurns?.[si]?.[k] || old[k] || 5);
        // ねがいごとは「今の状態」の欄にないので、再現の値を残す
        if (old.wish) nc.wish = old.wish;
        // 相手の壁：起こした相手の持ち物（ひかりのねんど）の手がかりと、残りターン
        if (si === 1) for (const k of SCREENS) { nc[k] = old[k]; this.visibleField(k, nc, c[k] ? k : '', v.condTurns?.[1]?.[k]); }
        if (old.healingwish) nc.healingwish = true;
        pos.sides[si].cond = nc;
      });
    }

    /** 再現の結果と入力のずれ（0 なら完全に合う）。 */
    private mismatch(t: TurnInput, p: Position, log: string[], order: number[]): number {
      let s = 0;
      const us = p.sides[0], them = p.sides[1];
      // 倒れて交代先がまだの側は、再現が交代先を出しているので場のポケモンを比べない（倒れたことは HP で比べる）
      if (t.after.ourHp > 0 && us.active !== t.after.ourActive) s += 3;
      if (t.after.oppHpPct > 0 && order[them.active] !== t.after.oppActive) s += 3;
      const ua = us.mons[t.after.ourActive];
      s += Math.abs(ua.hp - t.after.ourHp) / maxhpOf(ua.set);
      // 倒れたかどうかが入力と違う再現（HP の差は小さくても、倒れると能力ランク等が消えるので、別の展開）
      if ((ua.hp <= 0) !== (t.after.ourHp <= 0)) s += 3;
      if ((ua.status || '') !== t.after.ourStatus) s += 1;
      const k = order.indexOf(t.after.oppActive);
      if (k >= 0) {
        const om = them.mons[k];
        s += Math.abs(shownPercent(om.hp, maxhpOf(om.set)) - t.after.oppHpPct) / 100;
        if ((om.hp <= 0) !== (t.after.oppHpPct <= 0)) s += 3;
        if ((om.status || '') !== t.after.oppStatus) s += 1;
      }
      if (t.first) {
        const f = log.find(l => /^\|move\|p[12]a:/.test(l) && !l.includes('[from]'));
        if (f && (f.startsWith('|move|p2a') ? 'them' : 'us') !== t.first) s += 2;
      }
      // 確率で起きる追加効果の能力の上げ下げ（ムーンフォースの30%でとくこう−1 等）が入った再現には、小さな罰点。
      // 入力には能力の上げ下げの欄がないので、何も入れなければ「起きなかった」再現を選ぶ（起きたときは「今の状態」で直す）
      let lastMv: any = null;
      const told = (l: string) => { const f = l.split('|'); const si = f[2]?.startsWith('p1') ? 0 : 1; return l.startsWith('|-unboost|') && !!t.drops?.[si]?.includes(f[3]); };
      for (const l of log) {
        if (l.startsWith('|move|')) { lastMv = dex.moves.get(l.split('|')[3]); continue; }
        if (!lastMv || !(l.startsWith('|-boost|') || l.startsWith('|-unboost|'))) continue;
        const chanceBoost = [lastMv.secondary, ...(lastMv.secondaries ?? [])].some((sec: any) => sec && (sec.chance ?? 100) < 100 && (sec.boosts || sec.self?.boosts));
        if (chanceBoost && !lastMv.boosts && !lastMv.self?.boosts && !told(l)) s += 0.3;
      }
      // 画面で入れた「追加効果で下がった能力」が起きていない再現には罰点
      t.drops?.forEach((ks, si) => { for (const k of ks) if (!log.some(l => l.startsWith(`|-unboost|p${si + 1}a`) && l.split('|')[3] === k)) s += 1; });
      // 「外れた」と入れた側の技が外れていない再現、外れていないと分かる側の技が外れた再現は、本当と違う
      if (t.ourMissed !== undefined && t.ourMissed !== log.some(l => l.startsWith('|-miss|p1a'))) s += 2;
      if (t.oppMissed !== undefined && t.oppMissed !== log.some(l => l.startsWith('|-miss|p2a'))) s += 2;
      // 「動けなかった」側が技を出した再現（ねむりが覚めた等）は、本当と違う
      const moved = (pre: string) => log.some(l => l.startsWith(`|move|${pre}`) && !l.includes('[from]'));
      if (t.ours.kind === 'none' && moved('p1a')) s += 2;
      if (t.opp.kind === 'none' && moved('p2a')) s += 2;
      // 逆に、入力では技を出したのに再現では出ていない（まひ・ひるみ・こんらんで動けなかった等）のも、本当と違う
      // （倒れて出せなかったときは、どの再現でも出ないので差がつかない）
      if (t.ours.kind === 'move' && !moved('p1a')) s += 2;
      if (t.opp.kind === 'move' && !moved('p2a')) s += 2;
      // 入力では倒れていない相手のポケモンが、再現で倒れている（場のポケモン以外）
      for (const [kk, i] of order.entries()) {
        if (i === t.after.oppActive || them.mons[kk].hp > 0 || this.opp[i].fainted) continue;
        if (t.after.oppHps?.[i] !== undefined && t.after.oppHps[i] <= 0) continue;
        s += 3;
      }
      const critOnOpp = log.some(l => l.startsWith('|-crit|p2a')), critOnUs = log.some(l => l.startsWith('|-crit|p1a'));
      // 急所を入れていない（undefined）ときは比べない
      if (t.critOnOpp !== undefined && t.critOnOpp !== critOnOpp) s += 1;
      if (t.critOnUs !== undefined && t.critOnUs !== critOnUs) s += 1;
      return s;
    }

    /** 探索用の仮の盤面を k 個作る（相手の控えと型を、今の推定から抜き出す）。 */
    determinizations(k: number, rand: () => number): Position[] {
      const out: Position[] = [];
      const seen = this.opp.map((o, i) => o.seen ? i : -1).filter(i => i >= 0);
      const activeIdx = this.oppOrder[this.pos.sides[1].active];
      for (let n = 0; n < k; n++) {
        // 控え：見えたポケモンを含む3匹の組を、選出の推定から抜き出す
        let trio: number[] = [];
        const cands = [...this.benchDist.entries()].filter(([key]) => seen.every(i => key.split(',').map(Number).includes(i)));
        const total = cands.reduce((a, [, v]) => a + v, 0);
        let r = rand() * total;
        for (const [key, v] of cands) { r -= v; if (r <= 0) { trio = key.split(',').map(Number); break; } }
        if (trio.length !== 3) trio = this.oppTrio();
        const order = [activeIdx, ...trio.filter(i => i !== activeIdx)].slice(0, 3);
        const side = this.oppSide(order, this.pos, i => {
          // メガシンカ済みのポケモンは、メガストーンを持つ型だけにする（持たない型が抜き出されたら、いちばんありそうな型にする）
          const m = this.pos.sides[1].mons[this.oppOrder.indexOf(i)];
          let s = this.sets[i].sample(rand);
          if (s && m?.mega && !dex.items.get(s.item).megaStone) s = null;
          return s ? { species: this.setup.oppSpecies[i], item: toID(s.item), ability: toID(s.ability), nature: s.nature, evs: s.evs, moves: s.moves.map(toID) } : this.mapSet(i);
        });
        // 天気・フィールドの残りターンを、引いた型の持ち物に合わせる（起こした相手が長くする持ち物を持つ型なら8ターン、そうでなければ5ターンから過ぎた数を引く）
        let field: any = this.pos.field;
        for (const kind of FIELD_KINDS) {
          const wi = this.fieldInfo[kind];
          if (!wi || typeof wi.setter !== 'number') continue;
          if (SCREENS.includes(kind)) {
            if (!(side.cond as any)?.[kind]) continue;
            const k = order.indexOf(wi.setter); const m = k >= 0 ? side.mons[k] : null; if (!m) continue;
            const total = this.fieldTotal(kind, wi.id, wi.setter, toID(m.set.item));
            if (total !== null) side.cond = { ...(side.cond ?? {}), [kind]: Math.max(1, total - wi.used) };
            continue;
          }
          if (field?.[kind]?.id !== wi.id) continue;
          const k = order.indexOf(wi.setter);
          const m = k >= 0 ? side.mons[k] : null;
          if (!m) continue;
          const total = this.fieldTotal(kind, wi.id, wi.setter, toID(m.set.item));
          if (total !== null) field = { ...field, [kind]: { id: wi.id, turns: Math.max(1, total - wi.used) } };
        }
        out.push({ ...this.pos, field, sides: [this.pos.sides[0], side] });
      }
      return out;
    }

    /** 相手のポケモン i の推定のまとめ（上位の持ち物・特性・技）。 */
    summary(i: number) {
      const s = this.sets[i];
      const top = (m: Map<string, number>, n: number) => [...m.entries()].slice(0, n).map(([k, v]) => ({ name: k, p: v }));
      return { items: top(s.marginal(c => c.item), 4), abilities: top(s.marginal(c => c.ability), 3), moves: top(s.moveProbabilities(), 8), revealed: [...s.moves], ok: !!s.posterior() };
    }

    /**
     * こちらの選び方の文字列（探索の結果）を、表示用の行動にする。仮の盤面の並び：場のポケモン、残り（番号順）。
     * 交代技の手（「move 2>switch 3」）は、技の後の交代先（盤面の並びの番号）を pivotTo に入れる。
     */
    describe(choice: string): { kind: 'move'; slot: number; mega: boolean; pivotTo?: number } | { kind: 'switch'; to: number } {
      const us = this.pos.sides[0];
      const order = [us.active, ...[0, 1, 2].filter(x => x !== us.active)];
      const [main, after] = choice.split('>');
      const [kind, num, mega] = main.split(' ');
      if (kind === 'move') return { kind: 'move', slot: Number(num) - 1, mega: mega === 'mega', ...(after ? { pivotTo: order[Number(after.split(' ')[1]) - 1] } : {}) };
      return { kind: 'switch', to: order[Number(num) - 1] };
    }
  };
}
export type Analyzer = InstanceType<ReturnType<typeof makeAnalyzer>>;
