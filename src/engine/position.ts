// 盤面の共通の書き方。照合（Showdown と専用エンジン）と、のちの探索で使う。
// 名前はすべて Showdown の id（小文字英数字）で持つ。

export type StatID = 'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe';
export type BoostID = 'atk' | 'def' | 'spa' | 'spd' | 'spe' | 'accuracy' | 'evasion';
export type StatusID = '' | 'brn' | 'par' | 'psn' | 'tox' | 'slp' | 'frz';

export interface MonSet {
  species: string; item: string; ability: string; nature: string;
  evs: Record<StatID, number>; moves: string[];
}

/** 盤面の1匹。 */
export interface PosMon {
  set: MonSet;
  hp: number;                 // 今のHP（実数）
  status: StatusID;
  statusTime?: number;        // ねむり・こおり：残りの数え（Showdown の statusState.time）。もうどく：段階（stage）
  boosts?: Partial<Record<BoostID, number>>;
  itemGone?: boolean;         // 持ち物を失っている
  heldItem?: string;          // トリック等で、もとの持ち物と違う持ち物を持っている（id）
  mega?: boolean;             // すでにメガシンカしている
  forme?: string;             // メガシンカ以外で姿が変わっている（例：Mimikyu-Busted、Aegislash-Blade）
  pp?: number[];              // 技ごとの残りPP（省略時は最大）
  // 場に出ているときだけ意味がある（2026-11-29 に足した。前は残しておらず、作り直した対戦では
  // アンコール・かなしばりが「最後に出した技なし」で失敗し、ねこだまし・であいがしらは何ターン目でも成功していた）
  lastMove?: string;          // 最後に出した技
  moveActions?: number;       // 場に出てから技を出した回数（Showdown の activeMoveActions）
  activeTurns?: number;       // 場に出てからのターン数
  vol?: PosVolatiles;         // 場に出ているときだけ意味がある
}

export interface PosVolatiles {
  substitute?: number;        // みがわりの残りHP
  confusion?: number;         // こんらんの残りの数え
  leechseed?: boolean;
  taunt?: number;             // ちょうはつの残りターン
  choicelock?: string;        // こだわりで固定された技
  yawn?: number;              // あくびの残り
  focusenergy?: boolean;
  curse?: boolean;
  // 2026-11-29 に足した（前は盤面に残らず、次のターンに消えていた）。turns は Showdown の残りの数え（duration）
  encore?: { move: string; turns: number };          // アンコール：その技しか出せない
  disable?: { move: string; turns: number };         // かなしばり：その技が出せない
  lockedmove?: { move: string; turns: number; trueDuration: number };   // げきりん等で技が固定されている
  bound?: { move: string; turns: number; divisor: number };            // まとわりつく・うずしお等のしめつけ（交代できない・毎ターンのダメージ）
  stall?: { counter: number; turns: number };        // まもる等を続けたときの失敗しやすさ
  // 2026-11-30 に足した（監査で、盤面に残らず次のターンに消えていたもの）
  healblock?: number;         // かいふくふうじ（サイコノイズ等）の残りターン
  perishsong?: number;        // ほろびのうたの残りの数え（0 になったターンの終わりに倒れる）
  flashfire?: boolean;        // もらいびでほのお技が強くなっている
  twoturn?: { move: string; turns: number };   // ためる技（エレクトロビーム・ソーラービーム等）をためている：次のターンはその技しか出せない
  recharge?: number;          // はかいこうせん等の反動：次のターンは動けない（残りの数え）
  types?: string[];           // タイプが変わっている（へんげんじざい・リベロ・みずびたし等）。場から下がると戻る
  ability?: string;           // 特性が変わっている（トレースで写した・スキルスワップ等）。場から下がると戻る
  transformInto?: string;     // へんしんしている（へんしんした相手の種族名。メタモンのへんしん・かわりもの）。場から下がると戻る
  proteanUsed?: boolean;      // へんげんじざい・リベロを、場に出てから使った（第9世代は場に出て1回だけ）
  unburden?: boolean;         // かるわざが発動した（持ち物がなくなって素早さ2倍）
  fallen?: number;            // そうだいしょう：場に出たときに倒れていた味方の数（技の威力が上がる）
  slowStart?: number;         // スロースタートの残りターン（0＝終わった）。Showdown では特性の状態の counter。なければ作り直したときの「出たばかり」のまま（2026-12-02 M-D のレジギガス）
  glaiverush?: boolean;       // 直前にきょけんとつげきを使った：次に技を出すまで、受けるダメージが2倍・必ず当たる
}

export interface PosSide {
  mons: PosMon[];             // 選出した3匹（並びは固定。番号で呼ぶ）
  active: number;             // 場に出ている番号
  megaUsed?: boolean;
  cond?: {
    stealthrock?: boolean; spikes?: number; toxicspikes?: number; stickyweb?: boolean;
    reflect?: number; lightscreen?: number; auroraveil?: number; tailwind?: number;  // 残りターン
    wish?: number;            // ねがいごと：次のターンの終わりに、場のポケモンが回復する量
    healingwish?: boolean;    // いやしのねがい：次に出てきたポケモンが全回復する（Showdown の場所の状態）
  };
}

export interface Position {
  sides: [PosSide, PosSide];
  field?: {
    weather?: { id: string; turns: number };   // id: raindance / sunnyday / sandstorm / snowscape
    terrain?: { id: string; turns: number };   // id: electricterrain / grassyterrain / mistyterrain / psychicterrain
    trickroom?: number;
  };
  turn?: number;
}

/** 1ターンの行動。move の slot は 0〜3、switch の to は mons の番号。 */
export type Action = { kind: 'move'; slot: number; mega?: boolean } | { kind: 'switch'; to: number };

/** 1ターン（と、その途中の交代）を終えた後の結果。両方の実装でこの形にそろえて比べる。 */
export interface Outcome {
  ended: boolean;
  winner: 0 | 1 | null;
  sides: OutcomeSide[];
  field: { weather: string; weatherTurns: number; terrain: string; terrainTurns: number; trickroom: number };
}
export interface OutcomeSide {
  active: number;
  cond: Record<string, number>;      // 場の状態：層の数か残りターン
  mons: OutcomeMon[];
}
export interface OutcomeMon {
  hp: number; status: string; boosts: string; item: string; species: string; vols: string;
}

/** 比べる対象にする場の状態・一時的な状態（両方の実装で同じ名前にする）。 */
export const TRACKED_VOLATILES = [
  'substitute', 'confusion', 'leechseed', 'taunt', 'encore', 'disable', 'choicelock', 'lockedmove',
  'partiallytrapped', 'yawn', 'focusenergy', 'curse', 'perishsong', 'destinybond', 'smackdown', 'stall',
  'charge', 'throatchop', 'glaiverush', 'flashfire', 'mustrecharge', 'twoturnmove', 'protosynthesis',
] as const;
export const TRACKED_SIDE = ['stealthrock', 'spikes', 'toxicspikes', 'stickyweb', 'reflect', 'lightscreen', 'auroraveil', 'tailwind', 'wish', 'healingwish'] as const;

export function toID(s: string): string { return (s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
