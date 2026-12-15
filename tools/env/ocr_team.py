"""構築の詳しい画面（ゲームの「能力」の画面：6匹の名前・特性・持ち物・技4つが並ぶ）のスクリーンショットから、構築を文字で読む（docs/plan.md の EV-9）。

読み方：
  1. 6つの紫の枠を色で見つける（左右2列×3段）。枠が6つでなければ読まない。
  2. 枠の中の決まった場所（名前・特性・持ち物・技4つ）を切り抜き、白い文字だけを残して Tesseract（日本語）で読む。
  3. 読んだ文字を、名前の表（data/names/ja.json）の名前とくらべ、いちばん近い名前にする。
     くらべ方：そのままの近さと、濁点・半濁点・小さい字をそろえた近さの平均（「オポン」→「オボン」のような読み違いを直すため）。
  4. 名前の近さが SPECIES_MIN 以上で、6匹が違う種族のときだけ構築とする。技・持ち物・特性は、近さが FIELD_MIN 未満なら空にする。

使い方：
  python3 tools/env/ocr_team.py --read <画像>...                 読んだ結果を出す
  python3 tools/env/ocr_team.py --add <画像> [--url URL] [--date 2026-12-15]
                                                               読めたら data/env/sightings/<id>.json（サイトの「環境の入力」と同じ形）に書く
  python3 tools/env/ocr_team.py --bluesky                        .cache/env/bsky-images.json の画像を読み、構築を data/env/sns.json に足す
Tesseract と日本語のデータが要る（Ubuntu：apt-get install tesseract-ocr tesseract-ocr-jpn）。
"""
import datetime, difflib, io, json, os, subprocess, sys, tempfile, unicodedata, urllib.request
import numpy as np
from PIL import Image

SPECIES_MIN = 0.6
FIELD_MIN = 0.6
JA = json.load(open('data/names/ja.json', encoding='utf-8'))

# 枠の中の場所（枠の幅・高さに対する割合）。2026-12-15 に利用者が貼った画面（1280×670）で決めた
FIELDS = {
    'name': (0.10, 0.02, 0.45, 0.25), 'ability': (0.10, 0.28, 0.45, 0.48), 'item': (0.11, 0.53, 0.60, 0.74),
    'm0': (0.655, 0.05, 0.96, 0.25), 'm1': (0.655, 0.29, 0.96, 0.49), 'm2': (0.655, 0.53, 0.96, 0.73), 'm3': (0.655, 0.77, 0.96, 0.97),
}
KIND = {'name': 'species', 'ability': 'abilities', 'item': 'items'}


def vocab(kind):
    out = {}
    for k, v in JA[kind].items():
        if v:
            out[v] = k
    if kind == 'species':
        for k, vs in JA.get('speciesAliases', {}).items():
            for v in vs:
                out.setdefault(v, k)
    return out


VOCAB = {k: vocab(k) for k in ('species', 'moves', 'items', 'abilities')}
SMALL = str.maketrans('ァィゥェォッャュョヮぁぃぅぇぉっゃゅょゎ', 'アイウエオツヤユヨワあいうえおつやゆよわ')


def norm(s):
    return unicodedata.normalize('NFKC', s).replace(' ', '').replace('　', '').replace('|', '')


def plain(s):
    """濁点・半濁点・小さい字をそろえる"""
    d = unicodedata.normalize('NFD', norm(s))
    return ''.join(c for c in d if c not in '゙゚').translate(SMALL)


def best(kind, text):
    t, tp = norm(text), plain(text)
    if not t:
        return None, 0.0
    sc = max((0.5 * difflib.SequenceMatcher(None, t, norm(n)).ratio() + 0.5 * difflib.SequenceMatcher(None, tp, plain(n)).ratio(), n) for n in VOCAB[kind])
    return VOCAB[kind][sc[1]], sc[0]


def runs(flags, min_len):
    out, s = [], None
    for i, v in enumerate(list(flags) + [False]):
        if v and s is None:
            s = i
        if not v and s is not None:
            if i - s >= min_len:
                out.append((s, i))
            s = None
    return out


def panels(a):
    """紫の枠を探す。左右の列ごとに、紫の多い行のかたまりを枠とする。左右で段の数が同じなら、上下の端をそろえる。高さは中央値にそろえる"""
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    m = (b > r + 40) & (b > g + 30) & (b > 140)
    H, W = m.shape
    cols = []
    for x0, x1 in ((0, W // 2), (W // 2, W)):
        col = []
        for y0, y1 in runs(m[:, x0:x1].mean(axis=1) > 0.5, int(H * 0.12)):
            xs = np.where(m[y0:y1, x0:x1].mean(axis=0) > 0.5)[0]
            if len(xs):
                col.append([x0 + xs.min(), y0, x0 + xs.max(), y1])
        cols.append(col)
    L, R = cols
    if len(L) == len(R):
        for l, rr in zip(L, R):
            y0, y1 = min(l[1], rr[1]), max(l[3], rr[3])
            l[1] = rr[1] = y0
            l[3] = rr[3] = y1
    ps = [p for pair in zip(L, R) for p in pair] if len(L) == len(R) else L + R
    # 枠の上の端は、名前の帯の色で切れ目がずれやすい。下の端はずれにくいので、高さを中央値にそろえて下の端から決める
    if ps:
        hm = float(np.median([p[3] - p[1] for p in ps]))
        for p in ps:
            p[1] = int(round(p[3] - hm))
    return ps


def ocr(img, height):
    """白い文字だけを黒く残し、切り抜きの高さを height 画素にそろえて読む"""
    a = np.asarray(img).astype(int)
    white = (a.min(axis=2) > 185) & ((a.max(axis=2) - a.min(axis=2)) < 60)
    b = Image.fromarray(np.where(white, 0, 255).astype('uint8'))
    k = height / b.height
    b = b.resize((max(1, int(b.width * k)), height), Image.LANCZOS)
    b = Image.fromarray(np.pad(np.asarray(b), 20, constant_values=255))
    with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as f:
        b.save(f.name)
    try:
        return subprocess.run(['tesseract', f.name, '-', '-l', 'jpn', '--psm', '7'], capture_output=True, text=True, timeout=60).stdout.strip()
    finally:
        os.unlink(f.name)


# 読む大きさ（切り抜きの高さ）。2通りで読み、名前の表といちばん近く合ったほうを使う
HEIGHTS = (100, 140)


def read_field(img, kind):
    """(読んだ文字, 名前の id, 近さ)"""
    out = ('', None, 0.0)
    for hgt in HEIGHTS:
        raw = ocr(img, hgt)
        got = (raw, *best(kind, raw))
        if got[2] > out[2]:
            out = got
    return out


def read_image(im):
    """6匹が読めたら [{species, ability, item, moves, score}]、読めなければ (None, 理由)"""
    a = np.asarray(im).astype(int)
    ps = panels(a)
    if len(ps) != 6:
        return None, f'紫の枠が{len(ps)}個（6個のときだけ読む）'
    team = []
    for (x0, y0, x1, y1) in ps:
        w, h = x1 - x0, y1 - y0
        if w < 200 or h < 60:
            return None, '枠が小さすぎる'
        got = {}
        for f, (fx0, fy0, fx1, fy1) in FIELDS.items():
            got[f] = read_field(im.crop((int(x0 + fx0 * w), int(y0 + fy0 * h), int(x0 + fx1 * w), int(y0 + fy1 * h))), KIND.get(f, 'moves'))
        name = got['name']
        if not name[1] or name[2] < SPECIES_MIN:
            return None, f'名前が読めない（{name[0]}）'
        keep = lambda k: got[k][1] if got[k][2] >= FIELD_MIN else ''
        team.append({'species': name[1], 'ability': keep('ability'), 'item': keep('item'),
                     'moves': [m for m in (keep(f'm{i}') for i in range(4)) if m],
                     'score': round(min(v[2] for v in got.values()), 2), 'raw': {k: v[0] for k, v in got.items()}})
    sp = [m['species'] for m in team]
    if len(set(sp)) != 6:
        return None, '同じ種族が2匹に読めた'
    return team, None


def jp(kind, i):
    return JA[kind].get(i) or i


def show(team):
    return ' ／ '.join(f"{jp('species', m['species'])}（{jp('abilities', m['ability']) if m['ability'] else '?'}・{jp('items', m['item']) if m['item'] else '?'}：{'・'.join(jp('moves', x) for x in m['moves'])}）" for m in team)


def main():
    args = sys.argv[1:]
    opt = lambda k, d=None: args[args.index(k) + 1] if k in args else d
    if '--read' in args:
        for f in args[args.index('--read') + 1:]:
            team, why = read_image(Image.open(f).convert('RGB'))
            print(f, show(team) if team else f'読めない：{why}')
        return
    if '--add' in args:
        f = opt('--add')
        team, why = read_image(Image.open(f).convert('RGB'))
        if not team:
            print(f'読めない：{why}')
            sys.exit(1)
        date = opt('--date', datetime.date.today().isoformat())
        sid = 'o' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d%H%M%S')
        s = {'id': sid, 'date': date, 'kind': 'team', 'mons': [{'species': m['species'], **({'item': m['item']} if m['item'] else {}), 'moves': m['moves']} for m in team]}
        if opt('--url'):
            s['url'] = opt('--url')
        os.makedirs('data/env/sightings', exist_ok=True)
        json.dump(s, open(f'data/env/sightings/{sid}.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        print(f'data/env/sightings/{sid}.json に書いた：{show(team)}')
        return
    if '--bluesky' in args:
        work = '.cache/env/bsky-images.json'
        if not os.path.exists(work):
            print('読む画像がない')
            return
        todo = json.load(open(work, encoding='utf-8'))
        sns_file = 'data/env/sns.json'
        sns = json.load(open(sns_file, encoding='utf-8'))
        have = {t['url'] for t in sns['teams']}
        found = 0
        for t in todo:
            if t['url'] in have:
                continue
            for u in t['images']:
                try:
                    data = urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'champions-env-collector'}), timeout=30).read()
                    team, why = read_image(Image.open(io.BytesIO(data)).convert('RGB'))
                except Exception as e:
                    print('読めなかった', u, e)
                    continue
                if team:
                    sns['teams'].append({'url': t['url'], 'date': t['date'], 'species': [m['species'] for m in team], 'from': 'image-text',
                                         'mons': [{'species': m['species'], 'item': m['item'], 'moves': m['moves']} for m in team]})
                    have.add(t['url'])
                    found += 1
                    print('画像の文字から', t['date'], show(team), t['url'])
                    break
        sns.setdefault('lastRun', {})['imageTextTeams'] = found
        json.dump(sns, open(sns_file, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        print(f'画像を読んだ投稿 {len(todo)}、構築が読めた {found}')
        return
    print(__doc__)


if __name__ == '__main__':
    main()
