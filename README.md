# dsh-paper-shelf

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的**论文库管理器**：把一堆乱命的 PDF 变成有结构、能搜索、能直接对话的文献库。

> 核心是「管」：自动识别、规范命名、按方向分组、清掉重复。
> 翻译和引用是顺带 —— 选中就能译，引用就能让模型读全文。
>
> 用 EndNote 管文献、用浏览器读 PDF、用另一个工具翻译、再开一个 AI 窗口问问题 —— 在这套里合成一件事。

## 做什么

```
丢 PDF 进论文库
      ↓  自动识别期刊/作者/标题/年份 → 规范重命名 → 按研究方向归类
  论文库弹窗（分组筛选，期刊按等级上色）
      ↓  点一篇
  右侧栏打开 PDF
      ↓  选中一段英文
  译 / 解释 / 引用到对话（带源文件路径）
      ↓  接着说「翻译这篇」「这篇结论是什么」
  模型自己读全文，继续对话
```

### 1. 自动入库（核心）

把 PDF 放进论文库目录，插件**每 15 秒轮询一次**（不依赖 `fs.watch`，在部分环境下收不到事件），自动：

- 从 PDF 内嵌元数据、DOI、Crossref、首页文本逐级识别 **标题 / 作者 / 期刊 / 年份**
- 重命名为 `年 - 作者 - 标题 - 期刊缩写.pdf`
- **SI（补充材料）跟随主文命名**，并在列表里合并成一条
- **内容完全相同的重复文件**移到 `_duplicates/`（可恢复，不真删）

只对**置信度足够高**（Crossref 确认过 DOI、或 PDF 内嵌标题）的自动改名；扫描件、无 DOI、重名的不动，留给人工。

**提速**：已规范的文件只解析文件名、不重读 PDF —— 89 个文件约 **0.4 秒**完成一轮。

### 2. 论文库弹窗

对话输入框下方一个 `📄` 按钮，点开就是论文列表 —— **不离开当前对话**。

- **分组**：论文库下的每个子目录就是一个分组，顶部标签栏切换
- **期刊分级色块**（见下）
- 首行显示「期刊 · 年份 · 作者 · 时间」，标题为次要信息
- 点条目 → 右栏打开 PDF；点 `SI` 徽章 → 单独打开补充材料

#### 分组 = 目录，人和 AI 操作同一份结构

```
papers/
├── 溶剂化设计/
├── 低温电解液/
├── 锂电/
├── 界面与负极/
├── 电池体系/
├── 方法与计算/
└── 其他/
```

- **AI 自动**：新论文入库后按标题关键词判定分组（确定性规则，不调模型）
- **手动**：条目右侧「分组…」下拉随时改；资源管理器里直接拖也行
- **新建**：标签栏最右「+ 新建分组」

判定规则在 `plugin/tools/paperlib.py` 的 `GROUP_RULES`，改完对**新论文**生效，对已归档的不追溯。

### 3. 划词三件套

在 PDF（或页面任意位置）选中文字：

| 动作 | 效果 |
|---|---|
| **译** | 学术风格中文翻译，流式输出 |
| **解释** | 讲清「这段在说什么 / 为什么这么做 / 关键概念」，不逐字翻译 |
| **引用** | 把 `【源文件路径】\n选中文字` 放进对话框草稿，接着追问 |

翻译固定了学术约束：术语统一、公式与引用标记原样保留、被动语态转中文科技文体、长难句可拆但不丢逻辑。支持**术语表**（`terms.json`），结果按文本哈希缓存 6 小时。

### 4. 全文翻译与问答，靠引用 + 对话

引用块长这样：

```
【papers/低温电解液/2026 - Luo W. - Solvation-configurational entropy... - Joule.pdf】
Selected text here...
```

方括号是**相对工作区的路径**。所以引用之后你可以直接说：

- 「翻译这篇」
- 「这篇的结论是什么」
- 「只翻第 3-8 页」
- 「它和我上一篇提到的 xxx 有什么区别」

模型据此读全文再回答 —— 不需要为「全文翻译」「全文问答」各做一套 UI。长论文按页码范围抽，避免超出上下文。

## 期刊分级

列表里期刊名前色块表示等级（可在 `plugin/client.js` 的 `TIER2/TIER3/TIER4` 集合里改）：

| 颜色 | 等级 | 期刊 |
|---|---|---|
| 🔴 深红 | 正刊 | Nature、Science |
| 🟣 紫 | 顶尖子刊 | Nat. Mater.、Nat. Energy、Nat. Nanotechnol.、Nat. Chem.、Nat. Commun.、Nat. Rev. 系列、Nat. Catal.、Nat. Synth.、Nat. Chem. Eng.、Nat. Sustainability |
| 🟠 橙 | 化学旗舰 | JACS、Angew. Chem. Int. Ed.、Adv. Mater.、Sci. Adv.、Chem、Matter、Joule、Chem. Rev. |
| 🔵 蓝 | 领域强刊 | PNAS、EES、ACS Energy Lett.、ACS Nano、Adv. Energy/Funct. Mater.、Small、Chem. Eng. J.、Energy Storage Mater.、Green Chem、Nano Micro Lett、ACS Appl. Mater. Interfaces |
| ⚪ 灰框 | 其他 | 其余正式期刊 |
| ⬜ 虚线框 | 预印本 | ChemRxiv、arXiv、bioRxiv、medRxiv、SSRN |

## 安装

### 前置

- **DSH 0.2.x**（用到 `sidebarRight` / `InputActions` 等 0.2 才有的接口）
- **Python 3.10+**，装一个依赖：

```bash
pip install pypdf
```

### 装插件

把 `plugin/` 作为 bundle 安装：

- **图形界面**：DSH → **Plugins** → **Add plugin** → 选 `plugin/` 目录
- **或** agent 工具：`plugin_manager install_bundle`，target 指向 `plugin/` 绝对路径

安装后**重启 DSH**（替换已装插件需要重启加载新的 Host 代码）。

### 配置

创建 `~/.dsh/paper-reader.json`：

```json
{
  "papersDir": "D:\\Papers",
  "pythonPath": "python",
  "termsFile": "D:\\Papers\\..\\terms.json"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `papersDir` | ✅ | 论文库目录（PDF 放这里，子目录即分组） |
| `pythonPath` | 否 | Python 解释器，默认 PATH 里的 `python` |
| `termsFile` | 否 | 术语表路径，默认是 `papersDir` 的上一级 `terms.json` |

也可以用环境变量 `DSH_PAPER_DIR` 代替 `papersDir`。

建好论文库目录，把 PDF 丢进去即可。

## 目录结构

```
.
├── plugin/                   # DSH 插件（bundle）
│   ├── index.js              # Host：论文库扫描、翻译/解释路由、轮询整理
│   ├── client.js             # Client：弹窗、分组、划词浮层、期刊分级、引用
│   ├── cordis.patch.yml
│   ├── locale/               # 中英文案
│   ├── docs/DETAIL.md        # 插件详情页
│   └── tools/                # 随包分发的识别引擎
│       ├── paperlib.py       # 识别 / 重命名 / 归类 / 去重（Python）
│       ├── journal_abbr.json # 期刊缩写表（14,978 条，源自 JabRef）
│       └── _abbr/            # 原始 CSV 数据
├── examples/terms.json       # 术语表示例
├── docs/DESIGN.md            # 架构与设计取舍
├── papers/                   # 论文库（gitignore，运行时生成）
└── terms.json                # 你的术语表（gitignore）
```

## 识别流水线

| 级别 | 来源 | 置信度 |
|---|---|---|
| 1 | DOI → **Crossref**（作者、期刊全称、年份、卷页） | 0.95 |
| 2 | PDF 内嵌元数据（Info `/Title`、XMP） | 0.70 |
| 3 | 首页文本启发式 | 0.30（不自动改名） |
| — | 文件名兜底（SI 配对与孤儿文件） | — |

SI 后缀识别：`_si_001`（ACS）、`_MOESM1_ESM`（Springer）、`-sup-0001-suppmat`（Wiley）、`_sm`（Science）、` - SI`、`supplementary information`。

配不上主文的 SI 用**标题匹配**兜底（首页印着主文标题，做无空白归一化后比较）。

期刊缩写表来自 [JabRef abbrv.jabref.org](https://github.com/JabRef/abbrv.jabref.org)（MIT）。

### 命令行工具

`plugin/tools/paperlib.py` 可以单独跑：

```bash
python paperlib.py inspect <file.pdf>     # 看识别结果
python paperlib.py apply <dir>            # 识别 + 改名（含 SI 配对）
python paperlib.py classify <file.pdf>    # 输出建议分组
python paperlib.py dedupe <dir>           # 移出重复文件
python paperlib.py dedupe-dry <dir>       # 只报告不动手
```

## 已知限制

- **扫描版 PDF**（无文本层）抽不到字，只能靠文件名 → 不自动改名
- **中文期刊**缩写覆盖不完整，回退用全称
- **依赖 DSH 0.2.x 内部接口**：`sidebarRight` 会话停靠面、`InputActions.setDraft`。DSH 升级可能需要适配
- 论文库弹窗不带会话上下文，打开 PDF 依赖「最近使用的会话」（自动复用，不新建）
- **批注 / 高亮未实现**：DSH 原生 PDF 预览是封闭组件，没有可注入的 slot 或 service；要用只能 DOM 叠加（脆弱）或自建渲染器（工作量大）。**用「引用到对话」代替** —— 既标了重点，又能接着追问
- 分组规则是**关键词判定**，标题里没出现关键词的会落到「其他」，需要手动移

## 许可

[MIT](LICENSE)

第三方数据：[JabRef abbrv.jabref.org](https://github.com/JabRef/abbrv.jabref.org) 期刊缩写表（MIT）。
