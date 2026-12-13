/**
 * 真实 OFD 样本上的 PDF 转换回归测试。
 *
 * 对每个样本做转换，并把结果重新加载一遍，检查页数、尺寸对不对。
 * 画得对不对由人眼对照参考 PDF 确认（用 test/samples/export.samples.test.ts 导出后比对）。
 *
 * 样本里大多数文件没有内嵌字体，而 PDF 必须嵌入字体，所以需要通过环境变量指定一个兜底字体文件：
 *   OFD_SAMPLES_DIR=/path/to/samples OFD_FALLBACK_FONT=/path/to/font.ttf npx vitest run test/samples
 * 两个变量有一个没设置时，整组用例自动跳过。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { parseOfd } from "../../src/parse/parser";
import { convertToPdf } from "../../src/pdf/pdf";
import type { RenderWarning } from "../../src/render/warnings";

const SAMPLES_DIR = process.env.OFD_SAMPLES_DIR;
const FALLBACK_FONT = process.env.OFD_FALLBACK_FONT;
/** 毫米 → 磅 */
const MM_TO_PT = 72 / 25.4;

function collectOfdFiles(dir: string, output: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			collectOfdFiles(full, output);
		} else if (name.toLowerCase().endsWith(".ofd")) {
			output.push(full);
		}
	}
	return output;
}

describe.skipIf(!SAMPLES_DIR || !FALLBACK_FONT)("真实样本：PDF 转换", () => {
	it("每个样本都能转换成页数、尺寸正确的 PDF", async () => {
		if (!SAMPLES_DIR || !FALLBACK_FONT) {
			return;
		}
		const fallbackFont = { family: "Fallback", data: new Uint8Array(readFileSync(FALLBACK_FONT)) };
		const files = collectOfdFiles(SAMPLES_DIR);
		const failures: string[] = [];
		const warnings: RenderWarning[] = [];
		let pages = 0;
		let totalBytes = 0;
		const started = performance.now();
		for (const file of files) {
			const name = file.split("/").pop() ?? file;
			try {
				const doc = await parseOfd(new Uint8Array(readFileSync(file)));
				const bytes = await convertToPdf(doc, {
					fallbackFont,
					onWarning: (warning) => warnings.push(warning),
				});
				// 重新加载一遍，确认是合法的 PDF
				const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
				if (pdf.getPageCount() !== doc.pageCount) {
					throw new Error(`页数不对：OFD ${doc.pageCount} 页，PDF ${pdf.getPageCount()} 页`);
				}
				for (const [index, page] of doc.pages.entries()) {
					const box = page.area.physicalBox;
					const size = pdf.getPage(index).getSize();
					if (
						Math.abs(size.width - box.width * MM_TO_PT) > 1 ||
						Math.abs(size.height - box.height * MM_TO_PT) > 1
					) {
						throw new Error(
							`第 ${index + 1} 页尺寸不对：应为 ${box.width}×${box.height}mm，实际 ${(size.width / MM_TO_PT).toFixed(1)}×${(size.height / MM_TO_PT).toFixed(1)}mm`,
						);
					}
				}
				pages += doc.pageCount;
				totalBytes += bytes.length;
				doc.dispose();
			} catch (error) {
				failures.push(`${name}：${(error as Error).message}`);
			}
		}
		const elapsed = performance.now() - started;

		console.log(
			`样本 ${files.length} 个，页面 ${pages} 页，耗时 ${elapsed.toFixed(0)}ms，平均每页 ${(elapsed / pages).toFixed(1)}ms`,
		);
		console.log(
			`PDF 总大小 ${(totalBytes / 1024).toFixed(0)} KB，平均每页 ${(totalBytes / pages / 1024).toFixed(1)} KB`,
		);
		const byMessage = new Map<string, number>();
		for (const warning of warnings) {
			byMessage.set(warning.message, (byMessage.get(warning.message) ?? 0) + 1);
		}
		console.log(`渲染告警 ${warnings.length} 条，${byMessage.size} 种：`);
		for (const [message, count] of [...byMessage.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 12)) {
			console.log(`  ${count} × ${message}`);
		}
		for (const failure of failures) {
			console.log(`  失败：${failure}`);
		}
		expect(failures).toEqual([]);
	}, 180_000);
});
