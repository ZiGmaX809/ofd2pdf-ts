/**
 * 开发工具：把真实样本渲染成 SVG（以及 PDF），写到磁盘上供人工比对。
 *
 * 自动化测试只能验证「不报错、结构合法」，画得对不对最终要靠人眼对照参考实现。
 * 这个用例平时是跳过的，只有设置了环境变量才会执行：
 *
 *   OFD_SAMPLES_DIR=/path/to/samples OFD_EXPORT_DIR=/path/to/out npx vitest run test/samples/export
 *
 * 可选：
 *   OFD_EXPORT_FILTER=关键字        只导出路径里包含该关键字的样本
 *   OFD_FALLBACK_FONT=字体文件路径  同时导出 PDF（转 PDF 需要兜底字体）
 *   OFD_EXPORT_PDF_ONLY=1           只导出 PDF，不导出 SVG
 * 输出文件名是「样本的相对路径（目录分隔符换成 __）.页码.svg」，例如 pdf-match__1-1.ofd.1.svg。
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseOfd } from "../../src/parse/parser";
import { convertToPdf } from "../../src/pdf/pdf";
import { renderPageSvg } from "../../src/svg/svg";

const SAMPLES_DIR = process.env.OFD_SAMPLES_DIR;
const EXPORT_DIR = process.env.OFD_EXPORT_DIR;
const FILTER = process.env.OFD_EXPORT_FILTER ?? "";
/** 兜底字体文件。设置了它才会同时导出 PDF（大多数样本没有内嵌字体，转 PDF 必须有兜底字体） */
const FALLBACK_FONT = process.env.OFD_FALLBACK_FONT;
/** 设为 1 时只导出 PDF，不导出 SVG */
const PDF_ONLY = process.env.OFD_EXPORT_PDF_ONLY === "1";

function collectOfdFiles(dir: string, output: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			collectOfdFiles(full, output);
		} else if (name.toLowerCase().endsWith(".ofd") && full.includes(FILTER)) {
			output.push(full);
		}
	}
	return output;
}

describe.skipIf(!SAMPLES_DIR || !EXPORT_DIR)("开发工具：导出渲染结果", () => {
	it("把样本的每一页渲染成 SVG（以及 PDF）文件", async () => {
		if (!SAMPLES_DIR || !EXPORT_DIR) {
			return;
		}
		mkdirSync(EXPORT_DIR, { recursive: true });
		const files = collectOfdFiles(SAMPLES_DIR);
		let pages = 0;
		for (const file of files) {
			const doc = await parseOfd(new Uint8Array(readFileSync(file)));
			for (const page of doc.pages) {
				const name = `${file.slice(SAMPLES_DIR.length + 1).replaceAll("/", "__")}.${page.index + 1}.svg`;
				if (!PDF_ONLY) {
					writeFileSync(join(EXPORT_DIR, name), await renderPageSvg(doc, page));
				}
				pages += 1;
			}
			if (FALLBACK_FONT) {
				const bytes = await convertToPdf(doc, {
					fallbackFont: { family: "Fallback", data: new Uint8Array(readFileSync(FALLBACK_FONT)) },
				});
				writeFileSync(
					join(EXPORT_DIR, `${file.slice(SAMPLES_DIR.length + 1).replaceAll("/", "__")}.pdf`),
					bytes,
				);
			}
			doc.dispose();
		}
		console.log(
			`已导出 ${files.length} 个样本、${pages} 页到 ${EXPORT_DIR}${FALLBACK_FONT ? "（含 PDF）" : "（仅 SVG）"}`,
		);
		expect(pages).toBeGreaterThan(0);
	}, 120_000);
});
