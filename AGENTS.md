# 工作区说明：论文库

这个工作区是 **DSH 论文管理器插件**（`plugin/`）+ **论文库**（`papers/`）。

## 读论文 PDF

论文在 `papers/` 下，按研究方向分成子目录（溶剂化设计 / 低温电解液 / 锂电 / 界面与负极 / 电池体系 / 方法与计算 / 其他）。

**用 pypdf 读取。已安装在系统 Python（`E:\Python314\python.exe`），不需要再 `pip install`。**

```bash
python -c "
import sys; sys.stdout.reconfigure(encoding='utf-8')
from pypdf import PdfReader
r = PdfReader(r'papers/低温电解液/2026 - Luo W. - ... - Joule.pdf')
print('页数:', len(r.pages))
for i, page in enumerate(r.pages[:5]):
    print(f'--- 第 {i+1} 页 ---')
    print(page.extract_text() or '')
"
```

要点：

- **按页码范围抽**。长论文（几十页）全量抽会超出上下文，先抽前几页看结构，再按需取
- 抽出的文本可直接用于翻译、总结、问答
- 扫描版 PDF 没有文本层，`extract_text()` 会返回空或乱码 —— 这种情况直接告诉用户

## 划词引用格式

选中文字点「引用」后，对话框里会出现：

```
【papers/<分组>/<文件名>.pdf】
选中的那段文字
```

方括号里是**相对本工作区的路径**，据此读全文/定位。
