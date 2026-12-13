# -*- coding: utf-8 -*-
"""
paperlib.py — 论文库工具：识别 PDF 元数据并按规范重命名

命名规范 A（可读优先）:
    年 - 第一作者 - 标题 - 期刊缩写.pdf
    例: 2026 - Zhu X. - Customizing Ion Transport by ... - Adv. Mater.pdf

识别流水线（逐级降级）:
    1. PDF 内嵌元数据 (Info 字典 / XMP)
    2. DOI → Crossref 精确查询（权威，含作者、期刊全称、年份）
    3. 首页文本兜底（正则/启发式）
    4. 文件名兜底（已是 Wiley 风格命名的能直接拆）

用法:
    python paperlib.py inspect <pdf>            单篇详细诊断
    python paperlib.py scan   <dir>             扫描目录，输出识别结果
    python paperlib.py plan   <dir> [--json]    生成改名计划（不改动文件）
    python paperlib.py apply  <dir>             执行改名
"""
import sys, os, json, re, time, hashlib, unicodedata, shutil
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

TOOLS_DIR = Path(__file__).resolve().parent
# 本地隔离安装的 pypdf（可选）；没有就用系统安装的
_LOCAL_LIBS = TOOLS_DIR / '.pylibs'
if _LOCAL_LIBS.exists():
    sys.path.insert(0, str(_LOCAL_LIBS))
sys.stdout.reconfigure(encoding='utf-8')

from pypdf import PdfReader

CACHE_DIR = Path(os.environ.get('PAPERLIB_CACHE') or (Path.home() / '.dsh' / 'paper-reader-cache'))
CROSSREF_CACHE = CACHE_DIR / 'crossref'
ABBR_JSON = TOOLS_DIR / 'journal_abbr.json'
ABBR_SRC = TOOLS_DIR / '_abbr'

# ============================================================
# 期刊缩写表
# ============================================================

def _norm_key(s):
    """归一化期刊名用于查表：小写、去标点、压空白。"""
    s = unicodedata.normalize('NFKD', s)
    s = s.lower()
    s = re.sub(r'[^a-z0-9\u4e00-\u9fff ]+', ' ', s)
    return re.sub(r'\s+', ' ', s).strip()

def build_abbr():
    """把 JabRef 的多份 CSV 合并成一个 JSON 映射（全称→缩写）。"""
    table = {}
    # 覆盖顺序：general 先，ACS、UBC 后写入以覆盖（UBC 覆盖面最广、最接近 ISO4）
    order = ['journal_abbreviations_general.csv',
             'journal_abbreviations_acs.csv',
             'journal_abbreviations_ubc.csv']
    for fn in order:
        p = ABBR_SRC / fn
        if not p.exists():
            continue
        with open(p, encoding='utf-8-sig', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                # 格式: "全称","缩写"[,可选]
                parts = re.findall(r'"([^"]*)"', line)
                if len(parts) < 2:
                    continue
                full, abbr = parts[0].strip(), parts[1].strip()
                if not full or not abbr:
                    continue
                table[_norm_key(full)] = abbr
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    ABBR_JSON.write_text(json.dumps(table, ensure_ascii=False, indent=0), encoding='utf-8')
    return table

_ABBR = None
def abbr_table():
    global _ABBR
    if _ABBR is None:
        if ABBR_JSON.exists():
            _ABBR = json.loads(ABBR_JSON.read_text(encoding='utf-8'))
        else:
            _ABBR = build_abbr()
    return _ABBR

def journal_abbrev(full_name):
    """期刊全称 → 缩写；查不到返回原全称（并标记）。"""
    if not full_name:
        return None, False
    t = abbr_table()
    key = _norm_key(full_name)
    if key in t:
        return t[key], True
    # 容忍 "&" vs "and"、"the" 前缀等差异
    alt = key.replace(' and ', ' & ')
    if alt in t:
        return t[alt], True
    alt2 = re.sub(r'^the ', '', key)
    if alt2 in t:
        return t[alt2], True
    return full_name, False

# ============================================================
# PDF 元数据
# ============================================================

DOI_RE = re.compile(r'10\.\d{4,9}/[-._;()/:A-Za-z0-9]+')

# Supporting-information suffixes:
#   ACS      X_si_001.pdf
#   Springer X_MOESM1_ESM.pdf
#   Wiley    X-sup-0001-suppmat.pdf
#   generic  X - SI.pdf / X supporting information.pdf
# 注意：Elsevier 的 "-main.pdf" 是主文，不在此列。
SI_PATTERN = re.compile(
    r'^(.*?)(?:[_\-\s]+)(?:si|sm|supp|suppl|supplement|supplementary|supporting|esi'
    r'|moesm\d*(?:[_\-\s]?esm)?'
    r'|sup(?:[_\-\s]+\d+)?(?:[_\-\s]+suppmat)?'
    r'|补充信息|补充材料)'
    r'(?:[_\-\s]+\d+)?$',
    re.I,
)

def _norm_title(text):
    """标题比较用的归一化：去掉所有空白并转小写。

    Crossref 的标题常出现单词粘连（"Framework" 前缺空格），而 PDF 首页抽出的
    标题带空格，直接做子串比较会失败。
    """
    return re.sub(r'\s+', '', text or '').lower()

# 下载站常把文件名改成 "xxx_sm(科研通-ablesci.com).pdf"，判断前先摘掉这类标记
SITE_MARK = re.compile(r'[(（][^)）]*(?:科研通|ablesci|\.com|\.net|\.org|下载|www)[^)）]*[)）]', re.I)

# ---------------------------------------------------------------
# 分组：按标题关键词判定（确定性，不依赖模型）
# ---------------------------------------------------------------
GROUP_RULES = [
    ('锂电',       [r'lithium', r'li[-\s]?metal', r'lithium-ion']),
    ('电池体系',   [r'iodine', r'zinc-iodine', r'sulfur', r'zinc-sulfur', r'mno2', r'zinc air', r'zinc-air']),
    ('低温电解液', [r'low[-\s]?temperature', r'cryogenic', r'\bcold\b', r'ultralow', r'hydrofluorocarbon']),
    ('界面与负极', [r'interphase', r'\bsei\b', r'nucleation', r'dendrite', r'separator',
                    r'interfacial chemistry', r'reduction on cathodes']),
    ('方法与计算', [r'spectroscopy', r'raman', r'infrared', r'\bdft\b', r'\bhpc\b', r'computing',
                    r'operando', r'quantum', r'far-from-equilibrium', r'electrode potential', r'inverse design']),
    ('溶剂化设计', [r'solvation', r'solvent', r'eutectic', r'hydrotrope', r'cosolvent', r'dilute', r'water',
                    r'additive', r'cation', r'ion transport', r'entropy', r'kosmotropic', r'upcycling',
                    r'liquid electrolyte', r'acetate', r'formate', r'dmso', r'sulfolane',
                    r'design for future batteries']),
]
OTHER_HINTS = [r'lactide', r'zeolite', r'biological systems']


def classify_title(title, groups=None):
    """按标题关键词选一个分组；`groups` 非空时只从其中选，选不中返回 ''。"""
    low = (title or '').lower()
    if any(re.search(p, low) for p in OTHER_HINTS):
        candidate = '其他'
    else:
        candidate = ''
        for name, pats in GROUP_RULES:
            if any(re.search(p, low) for p in pats):
                candidate = name
                break
        if not candidate:
            candidate = '其他'
    if groups is not None and candidate not in groups:
        return ''
    return candidate


def cmd_classify(path):
    """打印该论文建议的分组名（只读文件名，不解析 PDF）。"""
    name = Path(path).name
    m = re.match(r'^\d{4} - [^-]+ - (.+?) - [^-]+\.pdf$', name)
    title = m.group(1) if m else re.sub(r'\.pdf$', '', name, flags=re.I)
    print(classify_title(title))


def split_supplement(name):
    """Return (is_supplement, base_key) for a PDF file name."""
    base = re.sub(r'\.pdf$', '', name, flags=re.I)
    cleaned = SITE_MARK.sub('', base).strip()
    m = SI_PATTERN.match(cleaned)
    if m and m.group(1).strip():
        return True, m.group(1).strip()
    return False, cleaned

def pair_supplements(rows):
    """Rename each SI after its main paper, so the library can group them.

    Called after every row has been identified. SI rows lose their own
    auto-rename decision and follow the main paper they belong to.
    """
    by_key = {}
    for r in rows:
        if r.get('is_supplement'):
            continue
        by_key[r['base_key'].strip().lower()] = r

    def adopt(r, main):
        stem = main['proposed_name'][:-4] if main['proposed_name'].lower().endswith('.pdf') \
            else main['proposed_name']
        r['proposed_name'] = stem + ' - SI.pdf'
        r['supplement_of'] = main['current_name']
        r['status'] = 'auto'
        r['warnings'] = []
        r['needs_rename'] = r['proposed_name'] != r['current_name']

    pending = []
    for r in rows:
        if not r.get('is_supplement'):
            continue
        main = by_key.get(r['base_key'].strip().lower())
        if main is not None and main.get('proposed_name'):
            adopt(r, main)
        else:
            pending.append(r)

    # 第一级没配上的，用识别出的标题兜底（SI 首页常印着主文标题）
    for r in pending:
        si_norm = _norm_title(r.get('title'))
        matched = None
        if len(si_norm) >= 15:
            for main in rows:
                if main.get('is_supplement') or not main.get('proposed_name'):
                    continue
                main_norm = _norm_title(main.get('title'))
                if len(main_norm) < 15:
                    continue
                if si_norm in main_norm or main_norm in si_norm:
                    matched = main
                    break
        if matched is not None:
            adopt(r, matched)
            r['warnings'] = ['按标题匹配到主文']
        else:
            r['status'] = 'review'
            r['needs_rename'] = False
            r.setdefault('warnings', []).append('未找到对应的主文，需人工确认')
    return rows


def read_pdf_meta(path, max_pages=2):
    """读 PDF：内嵌元数据 + 前 N 页文本。"""
    r = PdfReader(path)
    info = {}
    if r.metadata:
        for k, v in r.metadata.items():
            try:
                info[str(k)] = str(v)
            except Exception:
                pass
    xmp = {}
    try:
        x = r.xmp_metadata
        if x is not None:
            for attr in dir(x):
                if attr.startswith('_'):
                    continue
                try:
                    v = getattr(x, attr)
                    if isinstance(v, (str, int, float)) and str(v):
                        xmp[attr] = str(v)
                except Exception:
                    pass
    except Exception:
        pass

    text_pages = []
    for i in range(min(max_pages, len(r.pages))):
        try:
            text_pages.append(r.pages[i].extract_text() or '')
        except Exception:
            text_pages.append('')
    return {'info': info, 'xmp': xmp, 'text': '\n'.join(text_pages), 'pages': len(r.pages)}

def find_doi(meta):
    """按可靠性顺序找 DOI，返回 (doi, 来源)。"""
    info = meta['info']
    for key in ('/WPS-ARTICLEDOI', '/doi', '/DOI', '/WPS-DOI'):
        v = info.get(key, '').strip()
        m = DOI_RE.search(v)
        if m:
            return m.group(0).rstrip('.,;'), f'info{key}'
    # XMP
    for attr, val in meta['xmp'].items():
        m = DOI_RE.search(str(val))
        if m:
            return m.group(0).rstrip('.,;'), f'xmp:{attr}'
    # 首页文本：优先 "doi.org/…" 或 "DOI: …" 附近的
    text = meta['text']
    for pat in (r'doi\.org/(10\.\d{4,9}/[^\s]+)',
                r'DOI[:\s]+(10\.\d{4,9}/[^\s]+)',
                r'(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)'):
        m = re.search(pat, text, re.I)
        if m:
            return m.group(1).rstrip('.,;'), 'text'
    return None, None

# ============================================================
# Crossref
# ============================================================

def _cache_path(doi):
    h = hashlib.sha1(doi.encode()).hexdigest()[:16]
    return CROSSREF_CACHE / f'{h}.json'

def crossref(doi, timeout=15, use_cache=True):
    """查 Crossref；失败返回 None。结果本地缓存。"""
    if not doi:
        return None
    cp = _cache_path(doi)
    if use_cache and cp.exists():
        try:
            return json.loads(cp.read_text(encoding='utf-8'))
        except Exception:
            pass
    url = 'https://api.crossref.org/works/' + quote_doi(doi) + '?mailto=paperlib@local'
    req = Request(url, headers={'User-Agent': 'PaperLib/0.1 (mailto:paperlib@local)'})
    try:
        with urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        msg = data.get('message', {})
        out = {
            'doi': msg.get('DOI'),
            'title': (msg.get('title') or [''])[0],
            'authors': [{'given': a.get('given', ''), 'family': a.get('family', ''),
                         'sequence': a.get('sequence', '')}
                        for a in (msg.get('author') or [])],
            'container': (msg.get('container-title') or [''])[0],
            'short_container': (msg.get('short-container-title') or [''])[0],
            'volume': msg.get('volume'),
            'page': msg.get('page') or msg.get('article-number'),
            'year': _crossref_year(msg),
            'type': msg.get('type'),
        }
        CROSSREF_CACHE.mkdir(parents=True, exist_ok=True)
        cp.write_text(json.dumps(out, ensure_ascii=False), encoding='utf-8')
        return out
    except (HTTPError, URLError, TimeoutError, ValueError) as e:
        print(f'  [warn] Crossref 失败 {doi}: {e}', file=sys.stderr)
        return None

def quote_doi(doi):
    return doi.replace('(', '%28').replace(')', '%29')

def _crossref_year(msg):
    for key in ('published-print', 'published-online', 'issued', 'published', 'created'):
        dp = (msg.get(key) or {}).get('date-parts')
        if dp and dp[0] and dp[0][0]:
            return dp[0][0]
    return None

# ============================================================
# 文件名构建
# ============================================================

# Windows 非法字符
ILLEGAL = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

def clean_text(s):
    """Unicode 归一化 + 去非法字符 + 压空白。"""
    if not s:
        return ''
    # 各种连字符 → ASCII
    for ch in '\u2010\u2011\u2012\u2013\u2014\u2015\u2212':
        s = s.replace(ch, '-')
    # 各种引号 → 直引号
    for ch in '\u2018\u2019\u201a\u201b':
        s = s.replace(ch, "'")
    for ch in '\u201c\u201d\u201e\u201f':
        s = s.replace(ch, '"')
    s = unicodedata.normalize('NFKC', s)
    s = ILLEGAL.sub('', s)
    s = re.sub(r'\s+', ' ', s).strip()
    s = s.strip('. ')          # 结尾的点/空格在 Windows 上非法
    return s

def author_label(authors):
    """第一作者 → 'Zhu X.'（姓 + 空格 + 名首字母 + 点）。"""
    if not authors:
        return ''
    first = authors[0]
    family = clean_text(first.get('family', ''))
    given = clean_text(first.get('given', ''))
    if not family:
        return clean_text(given.split()[0]) if given else ''
    initials = ''.join(w[0].upper() for w in re.findall(r"[A-Za-z\u4e00-\u9fff]+", given))
    if initials:
        return f'{family} {initials}.'
    return family

def truncate_title(title, maxlen):
    if len(title) <= maxlen:
        return title
    cut = title[:maxlen]
    if ' ' in cut:
        cut = cut[:cut.rfind(' ')]
    return cut.rstrip(' -,')

# 非论文特征（仪器报告、证书、说明书、简历等）
NON_PAPER_HINTS = re.compile(
    r'(METTLER|TOLEDO|Instrument\s*ID|Calibration|Certificate|Data\s*Sheet|'
    r'User\s*(Guide|Manual)|Invoice|Receipt|Curriculum\s*Vitae|SevenExcellence|'
    r'Measurement\s*Report|Software\s*Version|Model\s*No)', re.I)

def looks_garbled(text):
    """检测正文抽取乱码：大量 's数字' 模式，或字母占比过低。"""
    if not text:
        return False
    low = text.lower()
    if len(re.findall(r'\bs\d{2,3}\b', low)) >= 3:
        return True
    letters = sum(1 for ch in text if ch.isalpha())
    if len(text) > 40 and letters / len(text) < 0.35:
        return True
    return False

def looks_non_paper(title):
    return bool(NON_PAPER_HINTS.search(title or ''))

def build_filename(year, author, title, journal_abbr, title_max=120):
    """按规范 A 拼文件名（不含 .pdf）。"""
    parts = []
    if year:
        parts.append(str(year))
    if author:
        parts.append(author)
    t = truncate_title(clean_text(title), title_max)
    if t:
        parts.append(t)
    j = (journal_abbr or '').rstrip('.').strip()
    if j:
        parts.append(j)
    name = ' - '.join(parts)
    return clean_text(name)

# ============================================================
# 单篇识别
# ============================================================

def identify(path):
    """识别一篇 PDF，返回结构化结果（含改名建议）。"""
    path = Path(path)
    is_sup, base_key = split_supplement(path.name)
    result = {
        'file': str(path),
        'current_name': path.name,
        'ok': False,
        'warnings': [],
        'is_supplement': is_sup,
        'base_key': base_key,
    }
    try:
        meta = read_pdf_meta(path)
    except Exception as e:
        result['warnings'].append(f'PDF 读取失败: {e}')
        return result

    info = meta['info']
    result['pages'] = meta['pages']

    # 内容级 SI 判断：文件名没标记，但首页开头就是 SI 标题
    if not result['is_supplement']:
        head = (meta['text'] or '')[:400].lower()
        # 只在行首认 SI 标题（真正的 SI 封面第一行就是 Supporting Information）。
        # 不能全文搜——JACS 等正文首页会带 "Article Recommendations *Supporting Information" 链接。
        if re.match(r'^(?:\s*\S[^\n]{0,40}\n)?\s*(supplementary|supporting)\s+information', head[:240]):
            result['is_supplement'] = True
            result.setdefault('warnings', []).append('首页首行为 SI 标题，按补充材料处理')

        # --- DOI ---
    doi, doi_src = find_doi(meta)
    result['doi'] = doi
    result['doi_source'] = doi_src

    # --- Crossref ---
    cr = crossref(doi) if doi else None
    result['metadata_source'] = []

    title = author = year = journal_full = None
    journal_abbr = None

    if cr:
        result['metadata_source'].append('crossref')
        title = cr.get('title') or None
        year = cr.get('year')
        journal_full = cr.get('container') or None
        author = author_label(cr.get('authors'))
        result['authors_all'] = [f"{a['family']} {a['given']}".strip() for a in cr.get('authors') or []]
        result['volume'] = cr.get('volume')
        result['page'] = cr.get('page')

    # --- 内嵌元数据兜底 ---
    if not title:
        for key in ('/Title', '/dc:title'):
            if info.get(key):
                # 排除明显是文件名/软件名的假标题
                cand = info[key].strip()
                if cand and not re.search(r'\.(doc|docx|pdf|tex|dvi)$', cand, re.I) \
                        and 'Microsoft Word' not in cand and 'untitled' not in cand.lower():
                    title = cand
                    result['metadata_source'].append(f'info{key}')
                    break
    if not year:
        m = re.search(r'(20\d{2})', info.get('/CreationDate', '') or '')
        if m:
            year = int(m.group(1))
            result['metadata_source'].append('info:CreationDate')
    if not journal_full:
        subj = info.get('/Subject', '') or ''
        m = re.match(r'(.+?)\s+(20\d{2})', subj)
        if m:
            journal_full = m.group(1).strip()
            if not year:
                year = int(m.group(2))
            result['metadata_source'].append('info:/Subject')

    # --- 首页文本兜底标题（很大概率是标题行） ---
    if not title:
        lines = [l.strip() for l in meta['text'].split('\n') if l.strip()]
        for line in lines[:12]:
            if 20 < len(line) < 300 and len(line.split()) >= 4:
                if re.search(r'(https?://|@|www\.|Received|Accepted|ABSTRACT|Keywords)', line, re.I):
                    continue
                title = line
                result['metadata_source'].append('text:header')
                break

    # --- 期刊缩写 ---
    if journal_full:
        journal_abbr, hit = journal_abbrev(journal_full)
        if not hit:
            # 用 Crossref short-container-title 试一次
            if cr and cr.get('short_container') and cr['short_container'] != journal_full:
                journal_abbr = cr['short_container']
                if not journal_abbr.endswith('.'):
                    journal_abbr += '.'
            else:
                journal_abbr = journal_full
                result['warnings'].append(f'期刊缩写未收录，已用全称: {journal_full}')

    result.update({
        'title': clean_text(title) if title else None,
        'author_first': author,
        'journal_full': journal_full,
        'journal_abbr': journal_abbr,
        'year': year,
    })

    # --- 置信度与处理状态 ---
    if cr and title:
        confidence, conf_src = 0.95, 'crossref'
    elif title and any(str(s) in ('info:/Title', 'info:/dc:title') for s in result['metadata_source']):
        # 只有真正的标题元数据才算数；CreationDate 人人都有，不能当依据
        confidence, conf_src = 0.70, 'embedded-meta'
    elif title:
        confidence, conf_src = 0.30, 'text-guess'
    else:
        confidence, conf_src = 0.0, 'none'

    status = 'auto'
    if title and looks_non_paper(title):
        status = 'skip'
        result['warnings'].append('疑似非论文（仪器报告/证书/说明书）')
    elif confidence < 0.60:
        status = 'review'
        result['warnings'].append(f'置信度低（{confidence:.2f}，来源 {conf_src}），需人工确认')
    if status != 'skip' and looks_garbled(meta['text']):
        status = 'review'
        result['warnings'].append('正文抽取疑似乱码，标题可能不可靠')

    # --- 建议文件名 ---
    proposed = build_filename(year, author, title, journal_abbr) if status != 'skip' else ''
    result['confidence'] = confidence
    result['confidence_source'] = conf_src
    result['status'] = status
    result['proposed_name'] = (proposed + '.pdf') if proposed else None
    result['needs_rename'] = bool(proposed) and status == 'auto' and (proposed + '.pdf') != path.name
    result['ok'] = bool(title and proposed) and status != 'skip'
    return result

# ============================================================
# CLI
# ============================================================

def collect_pdfs(directory):
    """Collect PDFs under `directory`, skipping `_`-prefixed working folders.

    `_duplicates/` and friends hold moved-out copies; scanning them again would
    collide with the files that stayed.
    """
    d = Path(directory)
    out = []
    for p in d.rglob('*.pdf'):
        rel_parts = p.relative_to(d).parts[:-1]
        if any(part.startswith('_') for part in rel_parts):
            continue
        out.append(p)
    return sorted(out, key=lambda p: str(p).lower())

def cmd_inspect(pdf):
    r = identify(pdf)
    print(json.dumps(r, ensure_ascii=False, indent=2))

def cmd_scan(directory):
    pdfs = collect_pdfs(directory)
    print(f'扫描 {directory}：{len(pdfs)} 个 PDF\n')
    results = []
    for i, p in enumerate(pdfs, 1):
        print(f'[{i}/{len(pdfs)}] {p.name[:70]}', file=sys.stderr)
        results.append(identify(p))
    print(json.dumps(results, ensure_ascii=False, indent=2))

def detect_collisions(rows):
    """多个文件算出同一个目标名 → 集合（会互相覆盖，必须人工处理）。"""
    counts = {}
    for r in rows:
        n = r.get('proposed_name')
        if n:
            counts[n] = counts.get(n, 0) + 1
    return {n for n, c in counts.items() if c > 1}

def cmd_plan(directory, as_json=False):
    pdfs = collect_pdfs(directory)
    rows = []
    for i, p in enumerate(pdfs, 1):
        print(f'  [{i}/{len(pdfs)}] {p.name[:70]}', file=sys.stderr)
        rows.append(identify(p))

    # SI 跟随主文命名（必须在冲突检测之前，因为它会改写 proposed_name）
    pair_supplements(rows)

    # 冲突降级：算出同名目标的一律转人工
    collisions = detect_collisions(rows)
    for r in rows:
        if r.get('proposed_name') in collisions:
            r['status'] = 'review'
            r['needs_rename'] = False
            r['warnings'].append('目标名与其他文件重复，需人工处理')

    if as_json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return

    auto = [r for r in rows if r.get('needs_rename')]
    review = [r for r in rows if r.get('status') == 'review']
    skip = [r for r in rows if r.get('status') == 'skip']
    compliant = [r for r in rows if not r.get('needs_rename')
                 and r.get('status') == 'auto']

    print(f'\n合计 {len(rows)} 篇'
          f' | ✅ 可自动改名 {len(auto)}'
          f' | ⚠ 待人工确认 {len(review)}'
          f' | ⛔ 非论文/跳过 {len(skip)}'
          f' | 已合规 {len(compliant)}\n')

    if auto:
        print('── 可自动改名 ──')
        for r in auto:
            print(f'  旧: {r["current_name"]}')
            print(f'  新: {r["proposed_name"]}')
            print(f'      置信度 {r["confidence"]:.2f} ({r["confidence_source"]})'
                  f' | {r.get("journal_full") or "?"} → {r.get("journal_abbr") or "?"}')
            print()

    if review:
        print('── 待人工确认（不会自动改）──')
        for r in review:
            print(f'  文件: {r["current_name"]}')
            print(f'  猜测: {r.get("proposed_name") or "(无有效标题)"}')
            for w in r.get('warnings') or []:
                print(f'        ⚠ {w}')
            print()

    if skip:
        print('── 非论文/跳过 ──')
        for r in skip:
            print(f'  {r["current_name"]}  ({"; ".join(r.get("warnings") or [])})')

    if auto:
        print(f'\n确认后执行: python paperlib.py apply "{directory}"')

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def cmd_dedupe(directory, dry_run=False):
    """把内容完全相同的重复 PDF 移到 ../_duplicates/，每组保留一份。

    先按文件大小分桶，只有大小相同的才算哈希 —— 几百篇的库也很快。
    保留优先：在分组目录里的 > 根目录的；已规范命名的 > 未规范的；更早的。
    """
    root = Path(directory)
    dup_dir = root.parent / '_duplicates'
    pdfs = collect_pdfs(directory)

    by_size = {}
    for p in pdfs:
        try:
            by_size.setdefault(p.stat().st_size, []).append(p)
        except OSError:
            continue

    removed = 0
    kept = 0
    for size, files in by_size.items():
        if len(files) < 2:
            continue
        by_hash = {}
        for p in files:
            try:
                by_hash.setdefault(sha256_file(p), []).append(p)
            except OSError:
                continue
        for digest, same in by_hash.items():
            if len(same) < 2:
                continue

            def rank(p):
                in_group = 0 if p.parent != root else 1
                normalized = 0 if re.match(r'^\d{4} - ', p.name) else 1
                try:
                    mtime = p.stat().st_mtime
                except OSError:
                    mtime = 0
                return (in_group, normalized, mtime)

            same.sort(key=rank)
            keep = same[0]
            kept += 1
            print('  [keep] %s' % keep.name[:70])
            for p in same[1:]:
                if dry_run:
                    print('  [dup ] %s' % p.name[:70])
                    removed += 1
                    continue
                dup_dir.mkdir(parents=True, exist_ok=True)
                target = dup_dir / p.name
                if target.exists():
                    target = dup_dir / ('dup_' + p.name)
                try:
                    shutil.move(str(p), str(target))
                    removed += 1
                    print('  [dup ] %s' % p.name[:70])
                except Exception as e:
                    print('  [fail] %s: %s' % (p.name[:50], e))

    print('完成：移出重复 %d 篇，保留 %d 组' % (removed, kept))
    return removed


def quick_row(path):
    """已规范命名的主文：不读 PDF，直接从文件名构造 row。

    apply 每次都被 Host 调用，如果对几百篇都重新解析 PDF 会非常慢；
    文件名已经是权威来源（用户可能手动改过），直接沿用。
    """
    name = path.name
    base = name[:-4]
    parts = base.split(' - ')
    year = 0
    author = ''
    title = base
    journal = ''
    if len(parts) >= 4 and re.fullmatch(r'\d{4}', parts[0].strip()):
        year = int(parts[0].strip())
        author = parts[1].strip()
        title = ' - '.join(parts[2:-1]).strip()
        journal = parts[-1].strip()
    return {
        'path': str(path),
        'file': name,
        'current_name': name,
        'base_key': title,
        'title': title,
        'title_candidate': title,
        'year': year,
        'authors': [author] if author else [],
        'journal': journal,
        'journal_abbr': journal,
        'doi': '',
        'confidence': 1.0,
        'needs_rename': False,
        'proposed_name': name,
        'is_supplement': False,
        'warnings': [],
    }


def quick_supplement(path):
    """已命名规范的 SI：同样不读 PDF，从文件名推出它属于哪篇主文。"""
    name = path.name
    _, base = split_supplement(name)
    return {
        'path': str(path),
        'file': name,
        'current_name': name,
        'base_key': base,
        'title': base,
        'title_candidate': base,
        'year': 0,
        'authors': [],
        'journal': '',
        'journal_abbr': '',
        'doi': '',
        'confidence': 1.0,
        'needs_rename': False,
        'proposed_name': name,
        'is_supplement': True,
        'warnings': [],
    }


def cmd_apply(directory):
    pdfs = collect_pdfs(directory)
    rows = []
    for p in pdfs:
        is_side = split_supplement(p.name)[0]
        if is_side:
            # SI 已按主文命名规范 → 不读 PDF
            rows.append(quick_supplement(p))
        elif re.match(r'^\d{4} - ', p.name):
            # 已规范的主文 → 不读 PDF
            rows.append(quick_row(p))
        else:
            # 只有未规范的才真正解析
            rows.append(identify(p))
    pair_supplements(rows)
    collisions = detect_collisions(rows)

    changed = skipped = 0
    for p, r in zip(pdfs, rows):
        if not r.get('needs_rename'):
            continue
        if r.get('proposed_name') in collisions:
            print(f'  [skip] 目标名冲突: {r["proposed_name"]}')
            skipped += 1
            continue
        target = p.with_name(r['proposed_name'])
        if target.exists():
            print(f'  [skip] 目标已存在: {target.name}')
            skipped += 1
            continue
        try:
            p.rename(target)
            print(f'  [ok] {p.name}')
            print(f'       -> {target.name}')
            changed += 1
        except OSError as e:
            print(f'  [fail] {p.name}: {e}')
            skipped += 1
    print(f'\n完成：改名 {changed} 篇，跳过 {skipped} 篇')

if __name__ == '__main__':
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    cmd, target = sys.argv[1], sys.argv[2]
    if cmd == 'inspect':
        cmd_inspect(target)
    elif cmd == 'scan':
        cmd_scan(target)
    elif cmd == 'plan':
        cmd_plan(target, as_json='--json' in sys.argv)
    elif cmd == 'apply':
        cmd_apply(target)
    elif cmd == 'classify':
        cmd_classify(target)
    elif cmd == 'dedupe':
        cmd_dedupe(target)
    elif cmd == 'dedupe-dry':
        cmd_dedupe(target, dry_run=True)
    else:
        print(f'未知命令: {cmd}')
        sys.exit(1)
