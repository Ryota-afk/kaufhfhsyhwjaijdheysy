// 対戦の記録係の Worker：記録の出る Showdown（速さの層なし）で、入力したターンの再現・推定・仮の盤面づくりをする。
import { PS } from '@showdown';
import { makeAnalyzer, type Analyzer } from '../../battle/analyze.ts';

import { FORMAT } from '../../format.ts';
let AnalyzerClass: ReturnType<typeof makeAnalyzer> | null = null;
let an: Analyzer | null = null;

function view() {
  if (!an) return null;
  const seen = an.opp.map((o, i) => o.seen ? i : -1).filter(i => i >= 0);
  return {
    pos: an.pos, opp: an.opp, oppOrder: an.oppOrder, turn: an.turn, notes: an.notes, pending: an.pendingSides(),
    summaries: Object.fromEntries(seen.map(i => [i, an!.summary(i)])),
  };
}

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data;
  try {
    if (msg.type === 'load') {
      // 型の割合等は更新されるので、毎回サーバーに新しい版があるか確かめる（古い版のまま計算しないように。変わっていなければ中身は送られない）
      const [priors, teams, selections] = await Promise.all([msg.priorsUrl, msg.teamsUrl, msg.selectionsUrl].map((u: string) => fetch(u, { cache: 'no-cache' }).then(r => r.json())));
      // 対戦記録から数えた割合（まだ記録がなければ、ないまま）
      const learned = msg.learnedUrl ? await fetch(msg.learnedUrl, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null) : null;
      // 見つけた構築の使われ方（docs/plan.md の MT-4。まだなければ、ないまま）
      const meta = msg.metaUrl ? await fetch(msg.metaUrl, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null) : null;
      // 今の環境から作った、種族の選出に入る割合（docs/plan.md の EV-7。まだなければ、ないまま）
      const env = msg.envPriorUrl ? await fetch(msg.envPriorUrl, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null) : null;
      AnalyzerClass = makeAnalyzer(PS, FORMAT, priors, teams, selections, learned, meta, env?.rates ?? null);
      (self as any).postMessage({ type: 'load' });
    } else if (msg.type === 'replay') {
      // 対戦の記録（準備・始まり・各ターン・状態の直し）を最初から当て直す
      an = new AnalyzerClass!(msg.battle.setup);
      an.start(msg.battle.start);
      // 最初のターンの前に「今の状態」で直したもの
      if (msg.battle.startVisible) an.applyVisible(an.pos, msg.battle.startVisible);
      for (const step of msg.battle.turns) {
        if (step.replace) an.replace(step.replace); else an.record(step.input);
        if (step.visible) an.applyVisible(an.pos, step.visible);
      }
      (self as any).postMessage({ type: 'view', view: view() });
    } else if (msg.type === 'record') {
      an!.record(msg.input);
      (self as any).postMessage({ type: 'view', view: view() });
    } else if (msg.type === 'replace') {
      an!.replace(msg.input);
      (self as any).postMessage({ type: 'view', view: view() });
    } else if (msg.type === 'replacePreview') {
      (self as any).postMessage({ type: 'replacePreview', pred: an!.replace(msg.input, true) });
    } else if (msg.type === 'predict') {
      (self as any).postMessage({ type: 'predict', pred: an!.predict(msg.input, 24, msg.how ?? {}) });
    } else if (msg.type === 'edit') {
      an!.applyVisible(an!.pos, msg.visible);
      (self as any).postMessage({ type: 'view', view: view() });
    } else if (msg.type === 'dets') {
      let s = msg.seed >>> 0 || 1;
      const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
      (self as any).postMessage({ type: 'dets', positions: an!.determinizations(msg.k, rand) });
    }
  } catch (e: any) {
    (self as any).postMessage({ type: 'error', message: String(e?.stack ?? e) });
  }
};
