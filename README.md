# ofd2pdf-ts

OFD（GB/T 33190-2016）解析、SVG 渲染、PDF 转换与文字提取库。纯 TypeScript 实现，浏览器与 Node.js 双端可用。

OFD 是中国版式文档标准，电子发票、电子证照、公文归档里很常见。这个库面向「拿到一个 `.ofd` 文件，要显示、要转 PDF、要提取文字」的场景：

- **解析**：页面、图元（路径 / 图片 / 文字 / 复合对象）、图层、模板页、注释、印章、附件、标引、大纲、文档信息；
- **SVG 渲染**：每页一个自包含的 SVG（可内嵌字体），直接放进网页；
- **PDF 转换**：内嵌字体、按文档实际用到的字裁剪、生成完整的文字层（复制、搜索、提取都正常）；
- **文字提取**：纯文本，或带坐标的逐段文字。

## 特性

- 浏览器与 Node.js 都能用，不需要 DOM，不需要 canvas；
- PDF 的字体处理是完整的：优先用文件内嵌字体，缺字或字体损坏时自动回退到调用方提供的字体，并给出告警；
- 字体用 HarfBuzz（WebAssembly）裁剪，中文文档转出的 PDF 通常只有几十 KB 到几百 KB；
- 文字层由本库自己生成：只记录文档里实际写到的字符，复制出来的文字与原文一致；
- 错误分两级：致命问题抛 `OfdError`，局部问题（某个图元坏了）收集为 `OfdWarning`，不会因为一处坏数据打不开整份文档。

## 安装

```bash
npm install ofd2pdf-ts
```

要求 Node.js 20.19 及以上。浏览器端只需支持 WebAssembly（用于字体裁剪；不支持时会退回嵌入完整字体，PDF 会变大，功能不受影响）。

## 快速开始（Node.js）

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { pageText, parseOfd, renderPageSvg } from "ofd2pdf-ts";
import { convertToPdf } from "ofd2pdf-ts/pdf";

// 1. 解析
const doc = await parseOfd(new Uint8Array(readFileSync("发票.ofd")));
console.log(doc.pageCount, doc.info.title);

// 2. 渲染第一页为 SVG
const svg = await renderPageSvg(doc, doc.pages[0]);
writeFileSync("page-1.svg", svg);

// 3. 提取文字
console.log(await pageText(doc, doc.pages[0]));

// 4. 转 PDF。绝大多数电子发票不内嵌字体，必须提供一个含中文字形的字体文件
const pdf = await convertToPdf(doc, {
	fallbackFont: {
		family: "Source Han Sans SC",
		data: new Uint8Array(readFileSync("SourceHanSansSC-Regular.otf")),
	},
	onWarning: (warning) => console.warn(warning.code, warning.message),
});
writeFileSync("发票.pdf", pdf);

// 5. 释放文档占用的内存（图片、字体都缓存在文档对象里）
doc.dispose();
```

想一步完成解析和转换，用 `convertOfdToPdf`：

```ts
import { convertOfdToPdf } from "ofd2pdf-ts/pdf";

const pdf = await convertOfdToPdf(new Uint8Array(readFileSync("发票.ofd")), {
	pdf: { fallbackFont: { family: "Source Han Sans SC", data: fontBytes } },
});
```

## 浏览器

```ts
import { parseOfd, renderPageSvg } from "ofd2pdf-ts";
import { convertToPdf } from "ofd2pdf-ts/pdf";

const bytes = new Uint8Array(await (await fetch("/files/发票.ofd")).arrayBuffer());
const doc = await parseOfd(bytes);

// 直接塞进页面：SVG 是自包含的，不依赖系统字体
container.innerHTML = await renderPageSvg(doc, doc.pages[0]);

// 转 PDF：字体文件同样用 fetch 读进来
const fontBytes = new Uint8Array(
	await (await fetch("/fonts/SourceHanSansSC-Regular.otf")).arrayBuffer(),
);
const pdf = await convertToPdf(doc, {
	fallbackFont: { family: "Source Han Sans SC", data: fontBytes },
});

// 下载
const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
```

## PDF 导出与字体（重要）

PDF 必须把字体程序嵌进文件，不能像 SVG 那样交给系统字体。而 OFD 文件经常只写字体名（宋体、楷体、黑体……）却不带字体文件——电子发票、行程单几乎都是这样。所以：

1. **没有内嵌字体的文字，靠 `fallbackFont` 来写**。不传的话，这类文字没有可用字体，转换会直接抛 `OfdError`，而不是悄悄生成一份缺字的 PDF。
2. **字体文件必须是单个字体的 TTF / OTF，不能是 `.ttc` 字体集合**（一个文件里装了多个字体）。传 `.ttc` 会抛 `InvalidArgument` 并说明原因。
3. **推荐用开源中文字体**：思源黑体（Source Han Sans SC）、思源宋体、Noto Sans CJK 的 `.otf` 单文件版本。它们体积大，但本库只把文档实际用到的字裁剪进 PDF，最终通常只有几十 KB 到几百 KB。
4. **文件内嵌的字体优先**。只有它缺个别字、或者字体文件损坏时，才把那段文字改走 `fallbackFont`，并在告警里说明。
5. **兜底字体也不一定覆盖所有字**（例如泰文、私用区符号）。缺的字会通过 `FONT_FALLBACK` 告警列出来，PDF 里对应位置显示为缺字符；换一个覆盖更全的字体即可。
6. 包内**不附带任何字体**。如果你把字体文件随程序分发，请确认它的许可证允许嵌入和再分发。

字体相关的告警示例：

```
FONT_FALLBACK 字体「宋体」没有内嵌字体文件，改用兜底字体
FONT_FALLBACK 字体「思源黑体」里没有「𠀀」字的字形，PDF 里这些字显示不出来
FONT_FALLBACK 字体「楷体」的内嵌字体文件是无法识别的格式，PDF 嵌入不了，改用兜底字体
```

## API 一览

主入口 `ofd2pdf-ts`（解析、SVG、文字提取）：

| 函数                                        | 说明                                                            |
| ------------------------------------------- | --------------------------------------------------------------- |
| `parseOfd(data, options?)`                  | 解析 OFD 字节，返回 `OfdDocument`                               |
| `renderPageSvg(doc, page, options?)`        | 一页渲染成 SVG 字符串                                           |
| `renderDocumentSvg(doc, options?)`          | 全部页面渲染成 SVG 数组（各页 id 前缀互不相同，可放进同一网页） |
| `pageText(doc, page, options?)`             | 一页的纯文本                                                    |
| `pageTextItems(doc, page, options?)`        | 一页的逐段文字（文字、位置、字号、字体名、来源）                |
| `documentText(doc, options?)`               | 整份文档的纯文本（按页返回）                                    |
| `buildPageDisplayList(doc, page, options?)` | 与渲染完全一致的绘制指令，用于 Canvas / WebGL 自绘              |
| `isOfdError(value)` / `OfdErrorCode`        | 判断与区分错误类型                                              |

PDF 入口 `ofd2pdf-ts/pdf`：

| 函数                              | 说明                  |
| --------------------------------- | --------------------- |
| `convertToPdf(doc, options?)`     | 把文档转换成 PDF 字节 |
| `convertOfdToPdf(data, options?)` | 解析 + 转换一步完成   |

`OfdDocument` 上的常用成员：

| 成员                                                                          | 说明                                           |
| ----------------------------------------------------------------------------- | ---------------------------------------------- |
| `pages` / `pageCount`                                                         | 页面数组 / 页数                                |
| `info`                                                                        | 文档信息（标题、作者、主题、关键字、时间等）   |
| `version`                                                                     | OFD 版本                                       |
| `signatures` / `stampAnnots`                                                  | 签章（只做结构解析，不做密码学验证）/ 签章注释 |
| `attachments` / `outlines` / `bookmarks` / `customTags`                       | 附件、大纲、书签、标引                         |
| `warnings`                                                                    | 解析阶段的告警                                 |
| `loadImage(...)` / `loadFont(...)` / `loadAttachment(...)` / `readFile(path)` | 按需读取包内资源                               |
| `dispose()`                                                                   | 释放缓存的图片、字体等                         |

### 常用选项

渲染（SVG）与转换（PDF）共用这些选项：

| 选项                                  | 说明                                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `onWarning(warning)`                  | 实时接收渲染告警                                                                          |
| `annotations` / `seals` / `templates` | 是否绘制注释 / 印章 / 模板页，默认都绘制                                                  |
| `scaleStrokeWithCtm`                  | 线宽是否随图元矩阵缩放，默认 true（PDF 语义）；个别生成工具做出的文件线条偏细时设为 false |
| `embedFonts`                          | SVG 是否内嵌字体，默认 true；设为 false 时 SVG 明显变小，但显示效果依赖系统字体           |
| `fontFamilies`                        | 自定义字体回退列表：`{ 宋体: "Source Han Serif SC, serif" }`                              |
| `fallbackFont`                        | 兜底字体 `{ family, data }`，转 PDF 时强烈建议提供                                        |
| `background`                          | SVG 是否画白色背景，默认 true                                                             |
| `idPrefix`                            | SVG 内部 id 前缀（多页放进同一网页时用）                                                  |

PDF 专属选项：

| 选项       | 说明                                        |
| ---------- | ------------------------------------------- |
| `metadata` | 是否把 OFD 文档信息写进 PDF 属性，默认 true |
| `producer` | 覆盖 PDF 里的「生成程序」字段               |

解析选项（`parseOfd` 的第二个参数）：

| 选项                 | 说明                                                             |
| -------------------- | ---------------------------------------------------------------- |
| `onWarning(warning)` | 解析过程中实时回调告警                                           |
| `maxWarnings`        | 最多保存多少条告警，默认 500（坏得很彻底的文件可能产生海量告警） |

## 命令行 demo

```bash
npm run build
node demo/render-demo.mjs 某文件.ofd --out=demo-out
```

会输出网页预览（`preview.html` + 每页 SVG）、`text.txt` 和 `output.pdf`。不指定 `--font` 时会自动找一个本机可用的字体；也可以显式指定：

```bash
node demo/render-demo.mjs 某文件.ofd --font="/path/to/SourceHanSansSC-Regular.otf"
```

## 支持范围与已知限制

- **签章**：解析签章结构、把印章画出来；**不做数字签名的密码学验证**，转换出的 PDF 里也不携带 OFD 的数字签名（两套签名体系不通用）。
- **字体**：支持 TrueType 与 CFF 轮廓的单个 TTF / OTF；`.ttc` 字体集合不能作为 `fallbackFont`。
- **图片**：PNG、JPEG 直接嵌入；BMP 自动转成 PNG；JBIG2 内置解码器（来自 pdf.js 的移植）；GIF / WebP / TIFF 不支持，会告警并跳过（SVG 输出里 GIF / WebP 交给浏览器显示）。
- **PDF 文字层**：正常文字可以复制、搜索、提取；字体画不出来的字会以替换字符占位，并通过 PDF 的 `ActualText` 保留原字符，复制出来仍是正确的文字。
- **加密的 ZIP 条目**：没有密码无法读取，会抛出 `OfdError`。

## 开发

```bash
npm run build       # 构建 dist/（tsdown）
npm run check       # TypeScript 类型检查
npm test            # 单元测试
npm run bench       # 性能基准
npm run lint        # Biome 检查
npm run pack:check  # 检查发布产物的入口、类型声明
```

真实 OFD 样本的回归测试通过环境变量开启（样本不入库）：

```bash
OFD_SAMPLES_DIR=/path/to/samples npm test
OFD_FALLBACK_FONT=/path/to/font.otf npm run bench
```

## 许可证

[Apache License 2.0](LICENSE)。第三方组件与内嵌代码的版权声明见 [NOTICE](NOTICE)，其中包含：

- Mozilla pdf.js 的 JBIG2 / CCITT 解码器（Apache-2.0，`src/vendor/pdfjs/`）；
- HarfBuzz（MIT，经 harfbuzzjs 编译为 WebAssembly，Base64 内嵌在 `src/pdf/harfbuzzWasm.ts`）；
- pdf-lib、fontkit、JSZip、xmldom、regenerator-runtime（MIT）。
