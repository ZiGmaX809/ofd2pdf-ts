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
 *   --font=字体文件   兜底字体（TTF/OTF/TTC）。不指定时用库里内置的宋体（Noto Serif CJK SC 的
 *                     GB2312 子集），装上就能转 PDF；指定别的字体可以覆盖它
 *
 * 输出（写到输出目录）：
 *   preview.html      网页预览：所有页面的 SVG 按顺序排好，浏览器打开即可看
 *   page-1.svg …      每页的独立 SVG（自包含，可直接放进网页或另存）
 *   output.pdf        转换出的 PDF
 *   text.txt          每页提取出的文字
 *
 * 渲染告警（比如某张图片格式不支持）会实时打印出来，方便对照着看少了什么。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pageText, parseOfd, renderPageSvg } from "../dist/index.js";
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

/** 用户用 --font 指定的字体；不指定时为 undefined，PDF 转换会用库内置的宋体 */
let fallbackFont;
const fontPath = flags.get("font");
if (fontPath) {
	fallbackFont = { family: fontPath, data: new Uint8Array(readFileSync(fontPath)) };
	console.log(`使用指定的字体：${fontPath}`);
} else {
	console.log("没有指定 --font，PDF 将使用内置宋体（Noto Serif CJK SC 的 GB2312 子集，OFL 许可）");
	console.log("  想换字体可以加 --font=字体文件（TTF / OTF，字体集合 .ttc 也可以）");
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
	const options = { onWarning, fallbackFont };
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
