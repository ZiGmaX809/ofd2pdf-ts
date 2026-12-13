/**
 * 渲染 Demo：把一个 OFD 文件渲染成网页预览 + PDF。
 *
 * 运行前先构建一次（demo 直接引用 dist/ 下的产物，不需要额外安装）：
 *
 *   npm run build
 *   node demo/render-demo.mjs 某文件.ofd
 *
 * 可选参数：
 *   --out=目录        输出目录，默认 demo-out
 *   --font=字体文件   兜底字体（TTF/OTF）。文件没有内嵌字体时，转 PDF 必须提供。
 *                     不指定时会自动找一个本机可用的字体（见 findLocalFont），找不到再提示怎么传
 *
 * 输出（写到输出目录）：
 *   preview.html      网页预览：所有页面的 SVG 按顺序排好，浏览器打开即可看
 *   page-1.svg …      每页的独立 SVG（自包含，可直接放进网页或另存）
 *   output.pdf        转换出的 PDF（没给兜底字体且文件里没有可用字体时跳过）
 *   text.txt          每页提取出的文字
 *
 * 渲染告警（比如某张图片格式不支持）会实时打印出来，方便对照着看少了什么。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pageText, parseOfd, renderPageSvg, sniffFontFile } from "../dist/index.js";
import { convertToPdf } from "../dist/pdf.js";

// ---------------------------------------------------------------------------
// 命令行参数
// ---------------------------------------------------------------------------

/** 解析命令行参数：第一个非 -- 开头的参数是 OFD 文件路径 */
const args = process.argv.slice(2);
const flags = new Map();
let ofdPath;
for (let index = 0; index < args.length; index += 1) {
	const arg = args[index];
	if (arg.startsWith("--")) {
		// 同时支持 --font=路径 和 --font 路径 两种写法
		const eq = arg.indexOf("=");
		if (eq > 0) {
			flags.set(arg.slice(2, eq), arg.slice(eq + 1));
		} else {
			flags.set(arg.slice(2), args[index + 1]);
			index += 1;
		}
	} else {
		ofdPath = arg;
	}
}
if (!ofdPath) {
	console.error("用法：node demo/render-demo.mjs <OFD 文件> [--out=目录] [--font=字体文件]");
	process.exit(1);
}
const outDir = resolve(flags.get("out") ?? "demo-out");

/**
 * 找一个本机可用的兜底字体（用户没有指定 --font 时用）。
 *
 * PDF 必须把字体程序嵌进文件，所以转 PDF 一定要有字体。这里按「常见、含中文、单个字体文件」的顺序
 * 试几个本机常见位置：字体集合（.ttc）不能用（一个文件里装了多个字体，PDF 嵌入接口不接受），
 * 大小写特殊、只有几 KB 的也不试。都找不到时返回 undefined，由调用方提示用户用 --font 指定。
 */
function findLocalFont() {
	const candidates = [
		// macOS：Arial Unicode 含中文字形，几乎每台机器都有
		"/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
		// macOS / Linux 用户自己装的思源黑体、Noto 之类
		join(homedir(), "Library/Fonts/SourceHanSansSC-Regular.otf"),
		join(homedir(), "Library/Fonts/SourceHanSansSC-Regular.ttf"),
		"/Library/Fonts/SourceHanSansSC-Regular.otf",
		"/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", // 字体集合，下面会排除
		"/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttf",
		"/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
	];
	for (const path of candidates) {
		if (!existsSync(path)) continue;
		try {
			const data = readFileSync(path);
			// 只接受单个的 TTF / OTF：字体集合（.ttc）和其它格式嵌不进 PDF
			const format = sniffFontFile(new Uint8Array(data));
			if (format === "truetype" || format === "opentype") return { path, data };
		} catch {
			// 读不了就试下一个
		}
	}
	return undefined;
}

let fontPath = flags.get("font");
let fallbackFont;
if (fontPath) {
	fallbackFont = new Uint8Array(readFileSync(fontPath));
} else {
	const local = findLocalFont();
	if (local) {
		fontPath = local.path;
		fallbackFont = new Uint8Array(local.data);
		console.log(`没有指定 --font，自动使用本机字体：${local.path}`);
		console.log("  想换字体可以加 --font=字体文件（单个字体的 TTF / OTF，要包含文档里用到的文字）");
	}
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

console.log(`读取 ${ofdPath} …`);
const bytes = readFileSync(ofdPath);
const doc = await parseOfd(new Uint8Array(bytes));
console.log(
	`解析完成：${doc.pageCount} 页，标题「${doc.info.title ?? "（无）"}」，` +
		`签章 ${doc.signatures.length} 个，附件 ${doc.attachments.length} 个，标引 ${doc.customTags.length} 个`,
);
// 解析阶段的告警是「文件本身的问题」（缺文件、字段不合法等），与渲染告警是两类
// 告警可能很多（一页几十张图都读不到时），这里只列前 10 条，但总数一定要说清楚
for (const warning of doc.warnings.slice(0, 10)) {
	console.log(`  解析告警：${warning.message}`);
}
if (doc.warnings.length > 10) {
	console.log(`  ……解析告警共 ${doc.warnings.length} 条，以上只列了前 10 条`);
}

mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// 渲染：每页一个 SVG，并汇总成一个预览网页
// ---------------------------------------------------------------------------

/** 渲染告警实时打印 */
const onWarning = (warning) => console.log(`  渲染告警[${warning.code}]：${warning.message}`);

const htmlPages = [];
let totalSvg = 0;
for (const page of doc.pages) {
	const svg = await renderPageSvg(doc, page, { onWarning });
	const name = `page-${page.index + 1}.svg`;
	writeFileSync(join(outDir, name), svg);
	totalSvg += svg.length;
	// 预览页里直接内嵌 SVG 内容；<img> 标签方式会丢失内嵌字体，所以用 object/inline
	htmlPages.push(
		`<div class="page"><div class="label">第 ${page.index + 1} 页 / ${doc.pageCount}</div>` +
			`<div class="sheet">${svg}</div></div>`,
	);
}

/** 预览网页：灰底居中，页面白纸带阴影，单位毫米直接交给浏览器的排版 */
const html = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>${doc.info.title ?? ofdPath} — ofd2pdf-ts 渲染预览</title>
<style>
  body { margin: 0; padding: 24px; background: #555; }
  .page { margin: 0 auto 24px; max-width: 900px; }
  .label { color: #ddd; font: 13px/2 sans-serif; }
  .sheet { background: #fff; box-shadow: 0 2px 12px rgba(0,0,0,.5); }
  /* OFD 的 SVG 用毫米声明尺寸，这里统一缩到可视宽度；svg 本身是矢量，放大不失真 */
  .sheet svg { width: 100%; height: auto; display: block; }
</style>
</head>
<body>
${htmlPages.join("\n")}
</body>
</html>`;
writeFileSync(join(outDir, "preview.html"), html);
console.log(
	`SVG 渲染完成：${doc.pageCount} 页，共 ${(totalSvg / 1024).toFixed(0)} KB → ${join(outDir, "preview.html")}`,
);

// ---------------------------------------------------------------------------
// 文字提取
// ---------------------------------------------------------------------------

const texts = [];
for (const page of doc.pages) {
	texts.push(`===== 第 ${page.index + 1} 页 =====\n${await pageText(doc, page)}`);
}
writeFileSync(join(outDir, "text.txt"), texts.join("\n\n"));
const preview = texts.join("\n").replaceAll("\n", " ").slice(0, 80);
console.log(`文字提取完成 → ${join(outDir, "text.txt")}（开头预览：${preview}…）`);

// ---------------------------------------------------------------------------
// 转 PDF
// ---------------------------------------------------------------------------

try {
	const options = { onWarning };
	if (fallbackFont) {
		options.fallbackFont = { family: "Fallback", data: fallbackFont };
	}
	const pdf = await convertToPdf(doc, options);
	writeFileSync(join(outDir, "output.pdf"), pdf);
	console.log(`PDF 转换完成：${(pdf.length / 1024).toFixed(0)} KB → ${join(outDir, "output.pdf")}`);
} catch (error) {
	// 最常见的失败是「文件没内嵌字体、又没给兜底字体」——给出可操作的提示而不是一堆堆栈
	if (/fallbackFont/.test(error.message)) {
		console.error(
			`PDF 转换跳过：${error.message}\n` +
				`  用 --font=字体文件 重新运行即可，例如：\n` +
				`  node demo/render-demo.mjs ${ofdPath} --font="/System/Library/Fonts/Supplemental/Arial Unicode.ttf"`,
		);
		console.error(
			"  提示：字体文件要包含文档里用到的全部文字，否则缺的字显示不出来（转换时会告警）",
		);
	} else {
		console.error(`PDF 转换失败：${error.message}`);
	}
}

doc.dispose();
console.log(`全部完成，输出在 ${outDir}/`);
