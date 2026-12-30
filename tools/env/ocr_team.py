"""構築の画面（ゲームの「能力」と「ステータス」の画面：6匹が並ぶ）のスクリーンショットから、構築を文字で読む（docs/plan.md の EV-9・EV-9b）。

読み方：
  1. 画面の上の黄緑の見出しを探す。見出しと6つの枠の位置の関係はどの画像でも同じなので、見出しの左端・上端・幅から枠の場所を決める。
     左の見出しが黄緑なら「能力」（特性・持ち物・技4つ）、右なら「ステータス」（実数値・能力ポイント・性格の矢印）の画面。
  2. 枠の中の決まった場所を切り抜き、白い文字だけを残して Tesseract で読む。
  3. 種族を割り出す。名前の欄はニックネームのことがあるので、名前だけでは決めない。名前の横のタイプと性別の印の色・特性・技4つ・メガストーン・実数値が
     その種族であり得るか（.cache/env/ocr-dex.json、tools/env/ocr-dex.ts）を足し合わせ、2番目の種族とはっきり差があるときだけ決める。
  4. 決めた種族の特性・覚える技（技の横のタイプの印と同じタイプ）の中から、読んだ文字にいちばん近いものを選び直す。
  5. 同じ投稿に「ステータス」の画面があれば、能力ポイントと性格も読む。実数値と計算が合ったものだけを使う。
  6匹の種族が全部決まったときだけ構築とする。日本語の画面だけを読む。

使い方：
  npx tsx tools/env/ocr-dex.ts                                   検算に使う表を先に作る
  python3 tools/env/ocr_team.py --read <画像>...                 読んだ結果を出す（2枚渡すと「能力」と「ステータス」の組として読む）
  python3 tools/env/ocr_team.py --add <画像> [<ステータスの画像>] [--url URL] [--date 2026-12-15]
                                                               読めたら data/env/sightings/<id>.json（サイトの「環境の入力」と同じ形）に書く
  python3 tools/env/ocr_team.py --bluesky                        .cache/env/bsky-images.json の画像を読み、構築を data/env/sns.json に足す
Tesseract と日本語・英語のデータが要る（Ubuntu：apt-get install tesseract-ocr tesseract-ocr-jpn）。
"""
import datetime, difflib, functools, io, itertools, json, math, os, subprocess, sys, tempfile, unicodedata, urllib.request
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image

FIELD_MIN = 0.6
# 技は、覚える技で、横の印とタイプが同じものだけから選ぶので、文字の近さは低くてもよい。そのかわり2番目の技との差を求める
MOVE_MIN, MOVE_GAP = 0.35, 0.08
# 種族を決めるのに要る、2番目の候補との点の差
MARGIN = 2.5
WORKERS = max(2, os.cpu_count() or 2)
JA = json.load(open('data/names/ja.json', encoding='utf-8'))
DEX_FILE = '.cache/env/ocr-dex.json'

# 枠の場所。見出しの左端を0、見出しの幅を1とした横と縦（2026-12-22、Bluesky の画像9枚で測った値。どの画像も差は0.02以内）
PANEL_X, PANEL_W, PANEL_Y, PANEL_H, ROW = (-1.157, 1.046), 2.044, 0.115, 0.599, 0.597
# 「ステータス」が選ばれているときの見出しは、「能力」のときより幅の0.934倍だけ右にある
STATUS_SHIFT = 0.934
# 枠の中の場所（枠の幅・高さに対する割合）
FIELDS = {
    'name': (0.108, 0.15, 0.42, 0.36), 'ability': (0.12, 0.385, 0.56, 0.555), 'item': (0.12, 0.60, 0.60, 0.775),
    'm0': (0.667, 0.175, 0.95, 0.35), 'm1': (0.667, 0.385, 0.95, 0.56), 'm2': (0.667, 0.59, 0.95, 0.77), 'm3': (0.667, 0.79, 0.95, 0.975),
}
# タイプの印の色（2026-12-22、種族の分かった画像から測った中央の値。同じタイプの中の差は最大21）
TYPE_COLOR = {'Bug': (141, 154, 68), 'Dark': (79, 66, 72), 'Dragon': (89, 96, 204), 'Electric': (239, 191, 38), 'Fairy': (221, 120, 228), 'Fighting': (232, 132, 65),
              'Fire': (193, 47, 54), 'Flying': (133, 181, 234), 'Ghost': (108, 69, 118), 'Grass': (77, 152, 63), 'Ground': (134, 84, 55), 'Ice': (85, 208, 241),
              'Normal': (158, 157, 164), 'Poison': (136, 71, 191), 'Psychic': (211, 75, 131), 'Rock': (169, 165, 144), 'Steel': (104, 156, 181), 'Water': (52, 125, 226)}
GENDER_COLOR = {'M': (39, 68, 198), 'F': (184, 45, 72)}
ICON_X, ICON_Y, MOVE_ICON_X = {'gender': 0.443, 't1': 0.490, 't2': 0.546}, (0.19, 0.33), 0.635
KIND = {'name': 'species', 'ability': 'abilities', 'item': 'items'}
STATS = (('hp', 0, 0), ('atk', 0, 1), ('def', 0, 2), ('spa', 1, 0), ('spd', 1, 1), ('spe', 1, 2))
VAL_X, PT_X, ARROW_X, STAT_Y = ((0.285, 0.366), (0.755, 0.833)), ((0.428, 0.485), (0.898, 0.955)), ((0.249, 0.277), (0.716, 0.744)), (0.375, 0.580, 0.785)
STAT_H = 0.155


def vocab(kind):
    out = {}
    for k, v in JA[kind].items():
        if v:
            out[v] = k
    return out


VOCAB = {k: vocab(k) for k in ('moves', 'items', 'abilities')}
SMALL = str.maketrans('ァィゥェォッャュョヮぁぃぅぇぉっゃゅょゎ', 'アイウエオツヤユヨワあいうえおつやゆよわ')
_dex = None


def dex():
    global _dex
    if _dex is None:
        if not os.path.exists(DEX_FILE):
            sys.exit(f'{DEX_FILE} がない。先に npx tsx tools/env/ocr-dex.ts を動かす')
        _dex = json.load(open(DEX_FILE, encoding='utf-8'))
        for k, s in _dex['species'].items():
            s['moves'] = set(s['moves'])
            # 画面の名前：姿の違い（ヒートロトム、アローラのすがた など）は出ず、元の名前だけが出る
            s['ja'] = {n for n in (JA['species'].get(k), JA['species'].get(s['baseId'])) if n}
        # 見た目だけ違って中身が同じ姿（ビビヨンの模様など）は、元の種族だけを候補にする
        same = lambda s: (s['baseId'], s['gender'], json.dumps([s['base'], s['types'], s['abilities']]))
        first = {}
        for k in sorted(_dex['species'], key=lambda k: (k != _dex['species'][k]['baseId'], k)):
            first.setdefault(same(_dex['species'][k]), k)
        _dex['cands'] = {k: _dex['species'][k] for k in first.values()}
    return _dex


def norm(s):
    return unicodedata.normalize('NFKC', s).replace(' ', '').replace('　', '').replace('|', '')


def plain(s):
    """濁点・半濁点・小さい字をそろえる"""
    d = unicodedata.normalize('NFD', norm(s))
    return ''.join(c for c in d if c not in '゙゚').translate(SMALL)


@functools.lru_cache(maxsize=None)
def near(a, b):
    """名前の近さ。そのままの近さと、濁点・半濁点・小さい字をそろえた近さの平均（「オポン」→「オボン」のような読み違いを直すため）"""
    return 0.5 * difflib.SequenceMatcher(None, norm(a), norm(b)).ratio() + 0.5 * difflib.SequenceMatcher(None, plain(a), plain(b)).ratio()


def best(names, texts):
    """names（日本語名 → id）のうち、読んだ文字のどれかにいちばん近いもの：(id, 近さ)"""
    out = (None, 0.0)
    for t in texts:
        if not norm(t):
            continue
        for n, i in names.items():
            v = near(t, n)
            if v > out[1]:
                out = (i, v)
    return out


def find_tab(a):
    """黄緑の見出し：(左端, 上端, 幅)。幅と高さの比が見出しのものだけ"""
    a = a.astype(int)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    m = (g > 200) & (r > 150) & (r < 225) & (b < 90) & (g - r > 10)
    w = a.shape[1]
    ys = np.where(m.sum(axis=1) > 0.08 * w)[0]
    if len(ys) < 4:
        return None
    for seg in sorted(np.split(ys, np.where(np.diff(ys) > 2)[0] + 1), key=len, reverse=True):
        y0, y1 = seg[0], seg[-1]
        xs = np.where(m[y0:y1 + 1].mean(axis=0) > 0.5)[0]
        if len(xs) < 20:
            continue
        W, H = xs[-1] - xs[0], y1 - y0
        if 7.6 <= W / max(H, 1) <= 9.2 and W > 150:
            return int(xs[0]), int(y0), int(W)
    return None


def boxes(tab, status):
    x0, y0, W = tab
    if status:
        x0 = x0 - STATUS_SHIFT * W
    return [(x0 + px * W, y0 + (PANEL_Y + k * ROW) * W, x0 + (px + PANEL_W) * W, y0 + (PANEL_Y + k * ROW + PANEL_H) * W) for k in range(3) for px in PANEL_X]


def screen_kind(im):
    """('ability' か 'status', 枠6つ)。構築の画面でなければ None"""
    a = np.asarray(im)
    tab = find_tab(a)
    if not tab:
        return None
    H, W = a.shape[:2]
    a = a.astype(int)
    purple = (a[..., 2] > a[..., 0] + 25) & (a[..., 2] > a[..., 1] + 25) & (a[..., 2] > 120)
    for status in (False, True):
        bs = boxes(tab, status)
        if min(b[0] for b in bs) < -4 or min(b[1] for b in bs) < 0 or max(b[2] for b in bs) > W + 4 or max(b[3] for b in bs) > H + 4:
            continue
        # 枠の下半分は紫、枠と枠のあいだは紫でない
        inside = [purple[int(b[1] + 0.45 * (b[3] - b[1])):int(b[3] - 0.08 * (b[3] - b[1])), int(max(0, b[0]) + 6):int(b[2] - 6)].mean() for b in bs]
        gap = [purple[int(bs[i][1] + 0.45 * (bs[i][3] - bs[i][1])):int(bs[i][3]), int(bs[i][2] + 0.05 * tab[2]):int(bs[i + 1][0] - 0.05 * tab[2])].mean() for i in (0, 2, 4)]
        if min(inside) > 0.6 and max(gap) < 0.4:
            return ('status' if status else 'ability'), bs
    return None


def tess(img, height, lang, extra=()):
    """白い文字だけを黒く残し、切り抜きの高さを height 画素にそろえて読む"""
    a = np.asarray(img).astype(int)
    white = (a.min(axis=2) > 185) & ((a.max(axis=2) - a.min(axis=2)) < 60)
    b = Image.fromarray(np.where(white, 0, 255).astype('uint8'))
    k = height / b.height
    b = b.resize((max(1, int(b.width * k)), height), Image.LANCZOS)
    b = Image.fromarray(np.pad(np.asarray(b), 20, constant_values=255))
    buf = io.BytesIO()
    b.save(buf, 'PNG')
    r = subprocess.run(['tesseract', '-', '-', '-l', lang, '--psm', '7', *extra], input=buf.getvalue(), capture_output=True, timeout=60, env={**os.environ, 'OMP_THREAD_LIMIT': '1'})
    return r.stdout.decode('utf-8', 'ignore').strip()


# 読む大きさ（切り抜きの高さ）。2通りで読み、いちばん近く合ったほうを使う
HEIGHTS = (100, 140)


def cut(im, b, f):
    w, h = b[2] - b[0], b[3] - b[1]
    return im.crop((int(b[0] + f[0] * w), int(b[1] + f[1] * h), int(b[0] + f[2] * w), int(b[1] + f[3] * h)))


def icon(im, b, cx, y, colors, limit=45):
    """印の色にいちばん近いもの。どれとも遠ければ None（枠の地の色など）"""
    a = np.asarray(cut(im, b, (cx - 0.016, y[0], cx + 0.016, y[1]))).reshape(-1, 3).astype(int)
    dark = a[a.min(axis=1) < 170]   # 印の中の白い絵を除く
    c = np.median(dark if len(dark) > 10 else a, axis=0)
    d, k = min((float(np.abs(c - np.array(v)).max()), k) for k, v in colors.items())
    return k if d <= limit and (np.abs(c - np.array((102, 88, 179))).max() > 12) else None


def read_ability(im, bs, pool):
    jobs = [(i, f, pool.submit(tess, cut(im, bs[i], FIELDS[f]), h, 'jpn')) for i in range(6) for f in FIELDS for h in HEIGHTS]
    out = [{**{f: [] for f in FIELDS}, **{k: icon(im, bs[i], x, ICON_Y, GENDER_COLOR if k == 'gender' else TYPE_COLOR) for k, x in ICON_X.items()},
            'mt': [icon(im, bs[i], MOVE_ICON_X, FIELDS[f'm{j}'][1::2], TYPE_COLOR) for j in range(4)]} for i in range(6)]
    for i, f, j in jobs:
        out[i][f].append(j.result())
    return out


def arrow(img):
    """性格の矢印：1（上がる・赤）、-1（下がる・青）、0"""
    a = np.asarray(img).astype(int)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    red, blue = ((r > 200) & (r - b > 25) & (r - g > 60)).mean(), ((g > 170) & (b > 200) & (g - r > 40)).mean()
    return 1 if red > 0.04 and red > blue else -1 if blue > 0.04 else 0


def read_status(im, bs, pool):
    dig = ('-c', 'tessedit_char_whitelist=0123456789')
    names = [(i, h, pool.submit(tess, cut(im, bs[i], FIELDS['name']), h, 'jpn')) for i in range(6) for h in HEIGHTS]
    jobs = []
    for i in range(6):
        for s, c, k in STATS:
            y = (STAT_Y[k], STAT_Y[k] + STAT_H)
            for what, X in (('val', VAL_X), ('pt', PT_X)):
                for h in (60, 90):
                    jobs.append((i, s, what, pool.submit(tess, cut(im, bs[i], (X[c][0], y[0], X[c][1], y[1])), h, 'eng', dig)))
    out = [{'name': [], 'val': {s[0]: set() for s in STATS}, 'pt': {s[0]: set() for s in STATS}, 'arrow': {}} for _ in range(6)]
    for i, h, j in names:
        out[i]['name'].append(j.result())
    for i, s, what, j in jobs:
        t = j.result()
        if t.isdigit() and int(t) < 400:
            out[i][what][s].add(int(t))
    for i in range(6):
        for s, c, k in STATS:
            out[i]['arrow'][s] = 0 if s == 'hp' else arrow(cut(im, bs[i], (ARROW_X[c][0], STAT_Y[k], ARROW_X[c][1], STAT_Y[k] + STAT_H)))
    return out


def stat_value(base, stat, pt, arr):
    if stat == 'hp':
        return 1 if base == 1 else base + 75 + pt
    v = base + 20 + pt
    return v * (11 if arr > 0 else 9 if arr < 0 else 10) // 10


def stat_options(st, base):
    """読んだ実数値・ポイントと、種族値からの計算が合う能力ポイントの候補。{能力: [ポイント…]}（合わない能力は空）"""
    out = {}
    for s, _, _ in STATS:
        val, pt = st['val'][s], st['pt'][s]
        calc = {p: stat_value(base[s], s, p, st['arrow'][s]) for p in range(33)}
        out[s] = ([p for p in calc if calc[p] in val and p in pt]
                  # 片方の数字の端が欠けて読めたとき（131 → 31、32 → 3）は、もう片方と合えば使う
                  or [p for p in calc if (calc[p] in val and any(str(p).startswith(str(x)) for x in pt)) or (p in pt and any(len(str(x)) > 1 and str(calc[p]).endswith(str(x)) for x in val))]
                  or ([p for p in calc if calc[p] in val] if not pt else sorted(p for p in pt if p <= 32) if not val else []))
    return out


def solve_points(opts):
    """候補から能力ポイントを1通りに決める。候補が2つ以上ある能力は、合計が上限の66になる組が1つだけのときに決める"""
    if any(not v for v in opts.values()):
        return None
    combos = list(itertools.islice(itertools.product(*opts.values()), 5000))
    full = [c for c in combos if sum(c) == 66]
    pick = full if len(full) == 1 else combos if len(combos) == 1 and sum(combos[0]) <= 66 else []
    return dict(zip(opts.keys(), pick[0])) if pick else None


def packed_post(t, team):
    """data/env/sns.json の1件"""
    return {'url': t['url'], 'date': t['date'], 'species': [m['species'] for m in team], 'from': 'image-text',
            **({'doubles': True} if t.get('doubles') else {}), 'mons': [packed(m) for m in team]}


def by_name(kind, ids):
    return {JA[kind][x]: x for x in ids if JA[kind].get(x)}


def guess_species(ab, st, share):
    """点の高い順の [(点, 種族 id)]"""
    D = dex()
    texts = ab['name'] + (st['name'] if st else [])
    item = best(VOCAB['items'], ab['item'])
    types = {t for t in (ab['t1'], ab['t2']) if t}
    # 読んだ文字と、特性・技の名前の近さ（全部の種族で使い回す）
    A = {i: best({n: i}, ab['ability'])[1] for n, i in VOCAB['abilities'].items()}
    M = [{i: best({n: i}, ab[f'm{j}'])[1] for n, i in VOCAB['moves'].items() if i in D['moveType'] and ab['mt'][j] in (None, D['moveType'][i])} for j in range(4)]
    topA, topM = max(A.values()), [max(m.values(), default=0) for m in M]
    out = []
    for k, s in D['cands'].items():
        p = 0.0
        if types and types != set(s['types']):
            p -= 8 if ab['t1'] else 3
        if ab['gender'] and s['gender'] in ('M', 'F') and s['gender'] != ab['gender']:
            p -= 6
        if topA >= 0.5:
            p -= 8 * (topA - max(A.get(a, 0) for a in s['abilities']))
        for m, top in zip(M, topM):
            if top >= 0.5:
                p -= 6 * (top - max((v for i, v in m.items() if i in s['moves']), default=0))
        if item[1] >= 0.8 and item[0] in D['megaStone']:
            p += 3 if D['megaStone'][item[0]] in (k, s['baseId']) else -8
        nm = max((near(t, n) for t in texts for n in s['ja'] if norm(t)), default=0)
        p += 4 if nm >= 0.85 else 2 if nm >= 0.7 else 0
        if st:
            p -= 1.5 * sum(not v for v in stat_options(st, s['base']).values())
        out.append((p + 0.5 * math.log(0.002 + share.get(k, 0)), k))
    return sorted(out, reverse=True)


def pick_moves(ab, sp):
    """覚える技のうち、横の印とタイプが同じものから選ぶ。はっきり決まらない技は入れない"""
    D, out = dex(), []
    for j in range(4):
        ids = [m for m in D['species'][sp]['moves'] if ab['mt'][j] in (None, D['moveType'][m]) and m not in out]
        c = sorted(((best({n: i}, ab[f'm{j}'])[1], i) for n, i in by_name('moves', ids).items()), reverse=True)
        if c and c[0][0] >= MOVE_MIN and (len(c) == 1 or c[0][0] - c[1][0] >= MOVE_GAP):
            out.append(c[0][1])
    return out


def usage_share():
    try:
        return {u['id']: u['share'] for u in json.load(open('data/env/usage.json', encoding='utf-8'))['usage']}
    except (OSError, KeyError):
        return {}


def nature_of(arr):
    up, dn = [s for s, v in arr.items() if v > 0], [s for s, v in arr.items() if v < 0]
    if not up and not dn:
        return 'serious'
    if len(up) != 1 or len(dn) != 1:
        return None
    return next((k for k, n in dex()['natures'].items() if n.get('plus') == up[0] and n.get('minus') == dn[0]), None)


def read_images(ims):
    """1つの投稿の画像から構築を読む：[(mons, 理由)]。「能力」の画面のすぐ後に「ステータス」の画面があれば、同じ構築かを確かめて組にする"""
    kinds = [screen_kind(im) for im in ims]
    share, D, out = usage_share(), dex(), []
    with ThreadPoolExecutor(WORKERS) as pool:
        status = [read_status(im, k[1], pool) if k and k[0] == 'status' else None for im, k in zip(ims, kinds)]
        for n, (im, k) in enumerate(zip(ims, kinds)):
            if not k or k[0] != 'ability':
                continue
            first = list(pool.map(lambda x: tess(cut(im, k[1][x[0]], FIELDS[x[1]]), 100, 'jpn'), [(i, f'm{j}') for i in (0, 1) for j in range(4)]))
            if np.mean([best(VOCAB['moves'], [t])[1] for t in first]) < 0.45:
                out.append((None, '技が日本語で読めない（ほかの言葉の画面か、小さすぎる）'))
                continue
            ab = read_ability(im, k[1], pool)
            # 同じ構築の「ステータス」の画面：6匹の名前（ニックネーム）の近さの平均が高いもの
            alike = lambda st: np.mean([max(near(x, y) for x in a['name'] for y in s['name']) for a, s in zip(ab, st)])
            cands = [s for s in status if s]
            st = max(cands, key=alike) if cands else None
            if st and alike(st) < 0.75:
                st = None
            team, why = [], None
            for i in range(6):
                g = guess_species(ab[i], st[i] if st else None, share)
                if g[0][0] - g[1][0] < MARGIN or g[0][0] < -9:
                    why = f"{i + 1}匹目の種族が決まらない（{'／'.join(ab[i]['name'])}：{' '.join(f'{k}{p:.1f}' for p, k in g[:3])}）"
                    break
                sp = g[0][1]
                a = best(by_name('abilities', D['species'][sp]['abilities']), ab[i]['ability'])
                it = best(VOCAB['items'], ab[i]['item'])
                m = {'species': sp, 'ability': a[0] if a[1] >= MOVE_MIN else '', 'item': it[0] if it[1] >= FIELD_MIN else '',
                     'moves': pick_moves(ab[i], sp), 'name': ab[i]['name'][0]}
                if st:
                    pts, nat = solve_points(stat_options(st[i], D['species'][sp]['base'])), nature_of(st[i]['arrow'])
                    if pts and nat:
                        m['evs'], m['nature'] = {s: pts[s] for s, _, _ in STATS}, nat
                team.append(m)
            if not why and len({m['species'] for m in team}) != 6:
                why = '同じ種族が2匹に読めた'
            out.append((None, why) if why else (team, None))
    return out


def jp(kind, i):
    return JA[kind].get(i) or i


def show(team):
    ev = lambda m: f"・{jp('natures', m['nature'])} {'-'.join(str(v) for v in m['evs'].values())}" if m.get('evs') else ''
    return ' ／ '.join(f"{jp('species', m['species'])}（{jp('abilities', m['ability']) if m['ability'] else '?'}・{jp('items', m['item']) if m['item'] else '?'}{ev(m)}：{'・'.join(jp('moves', x) for x in m['moves'])}）" for m in team)


# 書き出す中身（ニックネームは残さない）
def packed(m):
    return {k: m[k] for k in ('species', 'item', 'ability', 'moves', 'evs', 'nature') if m.get(k)}


def main():
    args = sys.argv[1:]
    opt = lambda k, d=None: args[args.index(k) + 1] if k in args else d
    files = lambda k: [a for a in args[args.index(k) + 1:] if not a.startswith('--') and a not in (opt('--url'), opt('--date'))]
    if '--read' in args:
        r = read_images([Image.open(f).convert('RGB') for f in files('--read')])
        for team, why in r or [(None, '「能力」の画面がない')]:
            print(show(team) if team else f'読めない：{why}')
        return
    if '--add' in args:
        r = read_images([Image.open(f).convert('RGB') for f in files('--add')])
        team, why = r[0] if r else (None, '「能力」の画面がない')
        if not team:
            print(f'読めない：{why}')
            sys.exit(1)
        date = opt('--date', datetime.date.today().isoformat())
        sid = 'o' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d%H%M%S')
        s = {'id': sid, 'date': date, 'kind': 'team', 'mons': [packed(m) for m in team]}
        if opt('--url'):
            s['url'] = opt('--url')
        os.makedirs('data/env/sightings', exist_ok=True)
        json.dump(s, open(f'data/env/sightings/{sid}.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        print(f'data/env/sightings/{sid}.json に書いた：{show(team)}')
        return
    if '--bluesky' in args:
        work, sns_file = '.cache/env/bsky-images.json', 'data/env/sns.json'
        if not os.path.exists(work):
            print('読む画像がない')
            return
        todo, sns = json.load(open(work, encoding='utf-8')), json.load(open(sns_file, encoding='utf-8'))
        have = {t['url'] for t in sns['teams'] if t.get('from') == 'image-text'}
        todo = [t for t in todo if t['url'] not in have]
        found, screens, bad = 0, 0, {}

        def get(t):
            ims = []
            for u in t['images']:
                try:
                    im = Image.open(io.BytesIO(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'champions-env-collector'}), timeout=30).read())).convert('RGB')
                    if screen_kind(im):
                        ims.append(im)
                except Exception as e:
                    print('読めなかった', u, e)
            return ims
        # 画像は大きいので、構築の画面だけを残しながら、少しずつ取って読む
        with ThreadPoolExecutor(4) as pool:
            for k in range(0, len(todo), 16):
                part = todo[k:k + 16]
                for t, ims in zip(part, pool.map(get, part)):
                    screens += len(ims)
                    new = []
                    for team, why in read_images(ims) if ims else []:
                        if team:
                            new.append(packed_post(t, team))
                            print('画像の文字から', t['date'], show(team), t['url'], flush=True)
                            continue
                        key = why.split('（')[0]
                        key = '種族が決まらない' if '種族が決まらない' in key else key
                        bad[key] = bad.get(key, 0) + 1
                        print('読めない', t['date'], t['url'], why, flush=True)
                    if new:
                        # 同じ投稿の、文字から読んだ6匹を置きかえる
                        sns['teams'] = [x for x in sns['teams'] if x['url'] != t['url']] + new
                        found += len(new)
        sns.setdefault('lastRun', {}).update({'imageScreens': screens, 'imageTextTeams': found, 'imageFailed': bad})
        json.dump(sns, open(sns_file, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        print(f'画像を読んだ投稿 {len(todo)}、構築の画面 {screens}、構築が読めた {found}、読めない {bad}')
        return
    print(__doc__)


if __name__ == '__main__':
    main()
