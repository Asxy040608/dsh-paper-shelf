# 设计说明

记录架构与关键取舍，尤其是「为什么这么做」和「踩过哪些坑」。

## 为什么是 DSH 插件，不是独立 App

读文献时真正需要的是「**读 + 查 + 问**」在同一屏。独立 App 意味着：

- 自己接模型、管 API Key、存对话历史
- 和 DSH 里已有的会话能力重复
- 读完想追问还得复制粘贴到别处

做成 DSH 插件则直接拿到：模型路由、Key 保管、会话系统、文件访问、PDF 预览（DSH 原生就带文本层）。代价是受限于 DSH 的插件座位机制（见「踩坑」）。

## 三层结构

```
┌─────────────────────────────────────────────┐
│ Client（浏览器）                             │
│  · 论文库弹窗（composer dock 按钮触发）        │
│  · 划词浮层（shell.overlay）                  │
│  · 期刊分级色块、SI 徽章                      │
├─────────────────────────────────────────────┤
│ Host（Node）                                 │
│  · GET  /paper-reader/library   论文列表      │
│  · POST /paper-reader/translate 流式翻译      │
│  · POST /paper-reader/explain   流式解释      │
│  · fs.watch 论文库目录 → 自动整理              │
├─────────────────────────────────────────────┤
│ Python（paperlib.py）                        │
│  · PDF 元数据抽取（pypdf）                    │
│  · DOI → Crossref → 期刊/作者/年份            │
│  · 期刊缩写查表（JabRef，14,978 条）           │
│  · 规范命名 + SI 配对                         │
└─────────────────────────────────────────────┘
```

**为什么翻译走 Host 而不是浏览器直连模型 API**：API Key 只在 Host 进程内，浏览器只发送选中文本、只接收增量。网络面板里看不到 Key。

**为什么识别用 Python 而不是 Node**：pypdf 的文本抽取和 Crossref 处理写起来快，且这是个可以独立跑的命令行工具（`python paperlib.py plan/apply 目录`），便于调试和复用。

## 关键决策

### 文件系统就是数据库

论文不搬进私有数据库，只**原地登记 + 改名**。好处：

- 用资源管理器/Everything 都能看到
- 卸载插件不丢东西
- 不用维护索引与文件的一致性

代价：文件名本身承载元数据，改名会破坏外部引用（EndNote 的链接）。

### 论文库用弹窗，不用中央面板

最初做成 `main` 面板（侧栏图标 → 全屏列表），发现是错的：

- `main` 是**独占**的，进去就看不到对话
- 用户要的是「一边聊一边找论文」，不是「切走再切回」

改成 `conversation.composer.dock` 里的按钮 + `shell.overlay` 弹窗 —— 中央永远是会话，论文库浮在上面，点完自动关。

### 置信度门槛：只改有把握的

自动改名不可逆，所以分三档：

| 置信度 | 条件 | 行为 |
|---|---|---|
| 0.95 | Crossref 确认了 DOI | 自动改名 |
| 0.70 | PDF 内嵌 `/Title` 或 XMP | 自动改名 |
| 0.30 | 只有首页文本猜测 | **不自动改**，留给人工 |
| — | 扫描件/无文本层 | 不动 |

扫描版、仪器报告、证书、简历都有额外拦截（关键词 + 乱码检测）。

### SI 配对：文件名优先，标题兜底

补充材料常见的命名：

- ACS `X_si_001.pdf`
- Springer/Nature `X_MOESM1_ESM.pdf`
- Wiley `X-sup-0001-suppmat.pdf`
- Science `X_sm.pdf`
- 通用 `X - SI.pdf`

第一级按文件名前缀配对；配不上的用**标题匹配**兜底 —— SI 首页通常印着主文标题。

⚠️ 标题匹配必须**去掉所有空白再比较**：Crossref 返回的标题常出现单词粘连（`Three-DescriptorFramework`），而 PDF 抽出的标题有空格，直接子串比较会失败。

## 踩过的坑

这些是 DSH 0.2.x 上的真实教训，供后来者参考。

### 1. `sidebarRight` 需要「屏幕上的会话」

`openResource` 内部要求 `binding` 已建立，而 binding 只在**会话的停靠面挂载时**存在。会话不在主栏、或右栏从未打开过时，调用会抛：

```
sidebarRight: no session surface is mounted
```

正确顺序：先 `layout.selectPanel('conversation')` → 展开右栏 → 等挂载 → 再 `openResource`（本实现带重试）。

### 2. 资源地址要用 workspace 相对路径

`dsh-resource://file/session/<sid>/<path>` 的 `<path>` 由 Host 相对 Session workspace 解析。传绝对路径会被再拼一次。

正确做法：从 `sessions.list.getSnapshot().byId[sid].cwd` 拿 workspace 根，算出相对路径 —— 和 DSH 自己的 `fileAddressFor` 一致。

### 3. `main` 面板拿不到任何 props

```js
renderSlot("main", {}, { entryKey })
```

中央面板的 props 是空对象，`useSessions` 之类都用不了。想在面板里拿会话 id，得从别处（如 `conversation.composer.dock` 的 `sessionId` prop）带出来。

### 4. `mounted` 是 observable，不是方法

0.2.x 里 `sidebarRight.mounted` 是可观察值（`getSnapshot()`），不是函数调用。0.1.x 的源码里它是方法 —— 读错版本会写出永远返回 undefined 的代码。

### 5. `rglob` 会把工作目录也扫进来

`_duplicates/` 放在论文库下时，递归扫描会让移走的副本和留下的正本互相「目标名冲突」。现在 `collect_pdfs` 跳过 `_` 开头的目录。

### 6. 置信度判断别把 `CreationDate` 当标题

任何 PDF 都有 `info:CreationDate`。早期版本用「`info*` 开头就算内嵌元数据」判断，导致只有创建时间的文件被误认为 0.70 置信度、被自动改名成实验步骤文本。

## 扩展点

| 想改什么 | 改哪里 |
|---|---|
| 期刊分级 | `plugin/client.js` 的 `TIER2` / `TIER3` / `TIER4` 集合（归一化后的期刊名，如 `natmater`） |
| 命名格式 | `plugin/tools/paperlib.py` 的 `build_filename()` |
| SI 后缀识别 | `plugin/tools/paperlib.py` 的 `SI_PATTERN` |
| 期刊缩写表 | 替换 `plugin/tools/_abbr/*.csv` 后删 `plugin/tools/journal_abbr.json` 让它重建 |
| 学术翻译提示词 | `plugin/index.js` 的 `TRANSLATE_PROMPT` / `EXPLAIN_PROMPT` |
| 自动整理开关 | `plugin/index.js` 的 `createAutoOrganizer`（当前无开关，可加 Config） |
