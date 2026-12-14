# ofd2pdf-ts

OFD（GB/T 33190-2016）解析、SVG 渲染、PDF 转换与文字提取库。纯 TypeScript 实现，浏览器与 Node.js 双端可用。

OFD 是中国版式文档标准，电子发票、电子证照、公文归档里很常见。这个库面向「拿到一个 `.ofd` 文件，要显示、要转 PDF、要提取文字」的场景：

- **解析**：页面、图元（路径 / 图片 / 文字 / 复合对象）、图层、模板页、注释、印章、附件、标引、大纲、文档信息；
- **SVG 渲染**：每页一个自包含的 SVG（可内嵌字体），直接放进网页；
- **PDF 转换**：Node 端自动探测系统宋体/中文字体、支持 `registerBuiltinFont` 注册本地/远程兜底字体、按文档实际用到的字裁剪、生成完整的文字层（复制、搜索、提取都正常）；
- **文字提取**：纯文本，或带坐标的逐段文字。

## 特性

- 浏览器与 Node.js 都能用，不需要 DOM，不需要 canvas；
- 轻量开箱即用：Node.js 端自动探测系统已安装的中文字体（支持 `.ttc` 字体集合），浏览器端可通过 `registerBuiltinFont` 或 `fallbackFont` 按需指定字体；同时保留将本地字体随包打包的能力；
- PDF 的字体处理是完整的：优先用文件内嵌字体，缺字或字体损坏时自动回退到兜底字体，并给出告警；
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

// 4. 转 PDF。Node 端没传 fallbackFont 时会自动探测系统宋体/中文字体
const pdf = await convertToPdf(doc, {
	onWarning: (warning) => console.warn(warning.code, warning.message),
});
writeFileSync("发票.pdf", pdf);

// 想用指定的字体（覆盖内置宋体）：
// const pdf = await convertToPdf(doc, {
//   fallbackFont: { family: "思源宋体", data: new Uint8Array(readFileSync("SourceHanSerifSC-Regular.otf")) },
// });

// 5. 释放文档占用的内存（图片、字体都缓存在文档对象里）
doc.dispose();
```

想一步完成解析和转换，用 `convertOfdToPdf`：

```ts
import { convertOfdToPdf } from "ofd2pdf-ts/pdf";

const pdf = await convertOfdToPdf(new Uint8Array(readFileSync("发票.ofd")), {
	pdf: {}, // Node 端自动探测系统字体；也可以传 fallbackFont 或提前调用 registerBuiltinFont
});
```

## 浏览器

```ts
import { parseOfd, renderPageSvg } from "ofd2pdf-ts";
import { convertToPdf, registerBuiltinFont } from "ofd2pdf-ts/pdf";

// 浏览器端只需在启动时注册一次兜底字体 URL（按需拉取并缓存），也可以每次传 fallbackFont
registerBuiltinFont("/fonts/NotoSerifSC-Builtin.otf");

const bytes = new Uint8Array(await (await fetch("/files/发票.ofd")).arrayBuffer());
const doc = await parseOfd(bytes);

// 直接塞进页面：SVG 是自包含的，不依赖系统字体
container.innerHTML = await renderPageSvg(doc, doc.pages[0]);

// 转 PDF：自动复用已注册的兜底字体
const pdf = await convertToPdf(doc);

// 下载
const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
```

## PDF 导出与字体（重要）

PDF 必须把字体程序嵌进文件，不能像 SVG 那样交给系统字体。而 OFD 文件经常只写字体名（宋体、楷体、黑体……）却不带字体文件——电子发票、行程单几乎都是这样。所以：

1. **默认兜底字体解析顺序**：为保持发布包轻量（未默认打包 2 MB 字体文件），未传 `fallbackFont` 时按以下顺序解析默认兜底字体：
   - ① 通过 `registerBuiltinFont(source)` 注册的字体（支持内存字节、URL、本地路径或按需异步加载函数，全局缓存）；
   - ② 随包打包的本地字体（仓库保留了 `assets/fonts/NotoSerifSC-Builtin.otf` 及完整打包接口：只需在 `package.json` 的 `files` 中加回 `"assets/fonts"` 或替换为更轻量的字体后重新 `npm run build` 即可启用）；
   - ③ Node.js 端自动探测系统已安装的中文字体（macOS 的 `Songti.ttc`、Windows 的 `simsun.ttc`、Linux 的 Noto CJK / 文泉驿等，亦可用环境变量 `OFD_BUILTIN_FONT` 指定）。
2. **缺字会告警**：遇到兜底字体未覆盖的生僻字或异体字时，`FONT_FALLBACK` 告警会列出缺的字，PDF 里对应位置显示为缺字符。需要更全的字形时，传一个覆盖更全的字体即可。
3. **用 `fallbackFont` 指定自己的字体**（思源宋体、思源黑体、系统宋体等）。体积大没关系：本库只把文档实际用到的字裁剪进 PDF，最终通常只有几十 KB 到几百 KB。
4. **支持字体集合（`.ttc`）**。macOS 的宋体是 `Songti.ttc`，Windows 的宋体是 `simsun.ttc`，都可以直接传。库会按 `family` 挑字体面（匹配简体/繁体/英文写法，优先常规体），取不出来时选常规体；单个字体面会被重新拼成独立字体再嵌入。
5. **文件内嵌的字体优先**。只有它缺个别字、或者字体文件损坏时，才把那段文字改走兜底字体，并在告警里说明。
6. 关掉内置字体：`convertToPdf(doc, { builtinFont: false })`。此时没传 `fallbackFont` 的缺字体文字会让转换报错（而不是悄悄生成缺字的 PDF）。
7. **英文和数字按声明字体选**：声明等宽字体（Courier New 等）时用 Courier——这类文字按固定字宽逐字定位，换成 Times 后 M、G 这类宽字母会压到下一个字上；无衬线（Arial、黑体等）用 Helvetica；其余（宋体、楷体、Times 等）用 Times。想强制统一可用 `latinFont: "times" | "helvetica" | "courier"`，但把等宽文字强制成比例字体会出现重叠。

字体相关的告警示例：

```
FONT_FALLBACK 字体「宋体」没有内嵌字体文件，改用兜底字体
FONT_FALLBACK 字体「内置宋体」里没有「𠀀」字的字形，PDF 里这些字显示不出来
FONT_FALLBACK 字体「楷体」的内嵌字体文件是无法识别的格式，PDF 嵌入不了，改用兜底字体
```

内置字体的来源、许可与子集化步骤见 `assets/fonts/README.txt`。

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

| 函数                              | 说明                                                               |
| --------------------------------- | ------------------------------------------------------------------ |
| `convertToPdf(doc, options?)`     | 把文档转换成 PDF 字节                                              |
| `convertOfdToPdf(data, options?)` | 解析 + 转换一步完成                                                |
| `registerBuiltinFont(source)`     | 注册全局默认兜底字体（字节 / 路径 / URL / 异步加载函数），自动缓存 |
| `resetBuiltinFont()`              | 清除已注册的兜底字体与缓存，恢复默认探测策略                       |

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
| `fallbackFont`                        | 兜底字体 `{ family, data }`（TTF / OTF / TTC）；不传时用内置宋体                          |
| `background`                          | SVG 是否画白色背景，默认 true                                                             |
| `idPrefix`                            | SVG 内部 id 前缀（多页放进同一网页时用）                                                  |

PDF 专属选项：

| 选项          | 说明                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `metadata`    | 是否把 OFD 文档信息写进 PDF 属性，默认 true                                                                                         |
| `producer`    | 覆盖 PDF 里的「生成程序」字段                                                                                                       |
| `builtinFont` | 是否允许使用内置宋体，默认 true；设为 false 后，没传 fallbackFont 时缺字体的文字会让转换报错                                        |
| `latinFont`   | 英文数字用哪种字体：`"auto"`（默认，等宽声明用 Courier、无衬线用 Helvetica、其余用 Times）/ `"times"` / `"helvetica"` / `"courier"` |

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

会输出网页预览（`preview.html` + 每页 SVG）、`text.txt` 和 `output.pdf`。不指定 `--font` 时 PDF 用内置宋体；也可以显式指定字体（支持 `.ttc`）：

```bash
node demo/render-demo.mjs 某文件.ofd --font="/path/to/SourceHanSansSC-Regular.otf"
```

## 支持范围与已知限制

- **签章**：解析签章结构、把印章画出来；**不做数字签名的密码学验证**，转换出的 PDF 里也不携带 OFD 的数字签名（两套签名体系不通用）。
- **字体**：支持 TrueType 与 CFF 轮廓的 TTF / OTF，也支持 `.ttc` 字体集合（自动挑一个字体面）。
- **图片**：PNG、JPEG 直接嵌入；BMP / GIF / JBIG2 自动转成 PNG——GIF 取首帧（支持透明色与交错扫描，动图在 SVG 输出里仍交给浏览器显示、动起来），JBIG2 是内置解码器（来自 pdf.js 的移植）；WebP / TIFF 不支持，会告警并跳过（SVG 输出里 WebP 交给浏览器显示）。
- **PDF 文字层**：正常文字可以复制、搜索、提取；字体画不出来的字会以替换字符占位，并通过 PDF 的 `ActualText` 保留原字符，复制出来仍是正确的文字。
- **加密的 ZIP 条目**：没有密码无法读取，会抛出 `OfdError`。
- **浏览器打包**：HarfBuzz 裁剪引擎以单份 gzip 资源存放在 `assets/wasm/harfbuzz-subset.wasm.gz`，通过 `new URL("...", import.meta.url)` 按需加载，Vite / webpack 会自动复制进产物；如果打包配置不处理包内静态资源，裁剪会优雅降级为嵌入完整字体。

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

## 致谢

- [SignitDoc/liteofd](https://github.com/SignitDoc/liteofd)：本项目的功能范围与 OFD 解析思路参考了这个 Java 实现，在此致谢。

## 许可证

[Apache License 2.0](LICENSE)。第三方组件与内嵌代码的版权声明见 [NOTICE](NOTICE)，其中包含：

- 仓库内可选内置宋体：Noto Serif CJK SC 的 GB2312 子集（SIL OFL 1.1，全文见 `assets/fonts/LICENSE-NotoSerifCJK.txt`，默认不随 npm 包分发）；
- Mozilla pdf.js 的 JBIG2 / CCITT 解码器（Apache-2.0，`src/vendor/pdfjs/`）；
- HarfBuzz（MIT，经 harfbuzzjs 编译为 WebAssembly 并 gzip 压缩存放在 `assets/wasm/harfbuzz-subset.wasm.gz`）；
- pdf-lib、fontkit、JSZip、xmldom、regenerator-runtime（MIT）。
