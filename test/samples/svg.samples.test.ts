/**
 * 真实 OFD 样本上的 SVG 渲染回归测试。
 *
 * 对每个样本的每一页生成 SVG，并做两项检查：
 *   - 生成过程不抛异常；
 *   - 输出能被 XML 解析器重新解析（标签闭合、特殊字符转义、没有非法控制字符）。
 * SVG 画出来对不对，要靠人眼对照参考 PDF，那部分不在自动化测试里（见 test/samples 下的说明）。
 *
 * 样本文件不放进仓库。通过环境变量指定目录：
 *   OFD_SAMPLES_DIR=/path/to/samples npx vitest run test/samples
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tryParseXml } from "../../src/package/xmlParser";
import { parseOfd } from "../../src/parse/parser";
import type { RenderWarning } from "../../src/render/warnings";
import { renderPageSvg } from "../../src/svg/svg";

const SAMPLES_DIR = process.env.OFD_SAMPLES_DIR;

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

describe.skipIf(!SAMPLES_DIR)("真实样本：SVG 渲染", () => {
	it("每个样本的每一页都能输出结构合法的 SVG", async () => {
		if (!SAMPLES_DIR) {
			return;
		}
		const files = collectOfdFiles(SAMPLES_DIR);
		const failures: string[] = [];
		const warnings: RenderWarning[] = [];
		let pages = 0;
		let totalBytes = 0;
		let maxBytes = 0;
		let maxFile = "";
		let textElements = 0;
		let pathElements = 0;
		let imageElements = 0;
		let fontFaces = 0;
		const started = performance.now();
		for (const file of files) {
			const name = file.split("/").pop() ?? file;
			try {
				const doc = await parseOfd(new Uint8Array(readFileSync(file)));
				for (const page of doc.pages) {
					pages += 1;
					const svg = await renderPageSvg(doc, page, {
						onWarning: (warning) => warnings.push(warning),
					});
					// 重新解析一遍：有任何 XML 层面的错误都会在这里抛出来
					const reparsed = await tryParseXml(svg);
					if (!reparsed.root || reparsed.error) {
						throw new Error(`输出的 SVG 不是合法的 XML：${reparsed.error ?? "未知原因"}`);
					}
					const size = svg.length;
					totalBytes += size;
					if (size > maxBytes) {
						maxBytes = size;
						maxFile = `${name} 第 ${page.index + 1} 页`;
					}
					textElements += count(svg, "<text");
					pathElements += count(svg, "<path");
					imageElements += count(svg, "<image");
					fontFaces += count(svg, "@font-face");
				}
				doc.dispose();
			} catch (error) {
				failures.push(`${name}：${(error as Error).message}`);
			}
		}
		const elapsed = performance.now() - started;

		console.log(
			`样本 ${files.length} 个，页面 ${pages} 页，耗时 ${elapsed.toFixed(0)}ms，` +
				`平均每页 ${(elapsed / pages).toFixed(2)}ms`,
		);
		console.log(
			`SVG 总大小 ${(totalBytes / 1024).toFixed(0)} KB，平均每页 ${(totalBytes / pages / 1024).toFixed(1)} KB，` +
				`最大的一页 ${(maxBytes / 1024).toFixed(0)} KB（${maxFile}）`,
		);
		console.log(
			`元素：<text ${textElements} 个，<path ${pathElements} 个，<image ${imageElements} 个；@font-face ${fontFaces} 条`,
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
	}, 120_000);
});

/** 统计一个子串出现的次数 */
function count(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}
