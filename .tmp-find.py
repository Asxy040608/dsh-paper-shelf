import sys, glob, os
sys.stdout.reconfigure(encoding='utf-8')
from pypdf import PdfReader

root = r'E:\dsh\endnote\papers'
files = glob.glob(os.path.join(root, '**', '*.pdf'), recursive=True)
print('total pdfs', len(files))
hits = []
for f in files:
    try:
        r = PdfReader(f)
        t = ''
        for p in r.pages[:2]:
            t += p.extract_text() or ''
    except Exception:
        continue
    low = t.lower()
    if 'od stretching' in low or 'anion-bound water' in low or 'percolating ion network' in low:
        hits.append(os.path.relpath(f, root))
        print('HIT:', os.path.relpath(f, root))
print('done, hits', len(hits))
