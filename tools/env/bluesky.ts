// Bluesky の投稿から構築を集める（docs/plan.md の EV-8、規約は docs/season-import.md の EV-0）。毎日1回、env.yml から。
// ログインなしの検索（api.bsky.app の app.bsky.feed.searchPosts）で、決まった言葉を新しい順に1ページ（100件）。
// 文字にポケモンがちょうど6匹書かれた投稿を構築として data/env/sns.json に足す（src/env/sns.ts）。
// 保存するのは、投稿の場所（URL）・日付・6匹だけ。投稿の文字は保存しない。KEEP_DAYS 日より古いものは消す。
// 使い方：npx tsx tools/env/bluesky.ts
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { nameDict, teamFromText } from '../../src/env/sns.ts';

const QUERIES = ['ポケチャン 構築', 'ポケモンチャンピオンズ 構築', 'チャンピオンズ 構築 シングル'];
// 2ページ目（cursor つき）は、ログインなしでは毎回 403 になった（2026-12-15、3回やり直しても同じ）。1ページ（100件）だけ読む
const PAGES = 1, KEEP_DAYS = 60;
const API = 'https://api.bsky.app/xrpc/app.bsky.feed.searchPosts';
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface SnsTeam { url: string; date: string; species: string[]; images?: number }

async function search(q: string, cursor?: string): Promise<{ posts: any[]; cursor?: string }> {
  const u = new URL(API);
  u.searchParams.set('q', q); u.searchParams.set('limit', '100'); u.searchParams.set('sort', 'latest');
  if (cursor) u.searchParams.set('cursor', cursor);
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, { headers: { 'User-Agent': 'champions-env-collector' } });
    if (r.ok) return r.json();
    // 403・429・5xx は少し待ってやり直す（手元で、同じ問い合わせが 403 のあと 200 になった。2026-12-15）
    if (r.status < 500 && r.status !== 403 && r.status !== 429) throw new Error(`検索できませんでした：${r.status}`);
    await new Promise(res => setTimeout(res, 5000 * (i + 1)));
  }
  throw new Error('検索できませんでした（3回失敗）');
}

/** at://did/app.bsky.feed.post/rkey → https://bsky.app/profile/did/post/rkey */
const webUrl = (uri: string) => { const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri); return m ? `https://bsky.app/profile/${m[1]}/post/${m[2]}` : uri; };

async function main() {
  const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets as { species: string }[];
  const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
  const dict = nameDict(new Set(pool.map(s => toID(s.species))), ja.species, ja.speciesAliases);
  const file = 'data/env/sns.json';
  const prev: SnsTeam[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).teams : [];
  const have = new Set(prev.map(t => t.url));
  let read = 0, withImages = 0, failed = 0;
  const added: SnsTeam[] = [];
  for (const q of QUERIES) {
    let cursor: string | undefined;
    for (let p = 0; p < PAGES; p++) {
      let r: { posts: any[]; cursor?: string };
      try { r = await search(q, cursor); } catch (e: any) { console.log(`「${q}」の ${p + 1}ページ目：${e?.message ?? e}`); failed++; break; }
      for (const post of r.posts) {
        read++;
        const url = webUrl(post.uri);
        const images = post.embed?.images?.length ?? post.embed?.media?.images?.length ?? 0;
        if (images) withImages++;
        if (have.has(url)) continue;
        const sp = teamFromText(String(post.record?.text ?? ''), dict);
        if (!sp) continue;
        have.add(url);
        added.push({ url, date: String(post.record?.createdAt ?? post.indexedAt).slice(0, 10), species: sp, ...(images ? { images } : {}) });
      }
      cursor = r.cursor;
      if (!cursor || !r.posts.length) break;
      await new Promise(res => setTimeout(res, 1000));
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const keep = [...prev, ...added].filter(t => (Date.parse(today) - Date.parse(t.date)) / 86400000 <= KEEP_DAYS);
  mkdirSync('data/env', { recursive: true });
  writeFileSync(file, JSON.stringify({
    note: 'Bluesky の投稿の文字から読んだ構築（tools/env/bluesky.ts、EV-8）。url は投稿の場所、species は種族 id。投稿の文字は保存しない',
    updatedAt: new Date().toISOString(), queries: QUERIES, lastRun: { read, withImages, added: added.length, failed },
    teams: keep,
  }, null, 1) + '\n');
  if (failed === QUERIES.length) throw new Error('どの言葉でも検索できませんでした');
  console.log(`Bluesky：読んだ投稿 ${read}（画像つき ${withImages}）、文字に6匹が書かれた新しい構築 ${added.length}、持っている構築 ${keep.length}`);
  for (const t of added) console.log(`  ${t.date} ${t.species.map(id => ja.species[id] ?? id).join('・')} ${t.url}`);
}

main().catch(e => { console.error(e); process.exit(1); });
