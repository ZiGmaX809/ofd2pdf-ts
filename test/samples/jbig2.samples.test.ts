/**
 * 真实样本上的 JBIG2 解码回归测试。
 *
 * JBIG2 是发票 / 行程单票面二维码常用的黑白图压缩格式。单元测试没法凭空造一份合法的
 * JBIG2 文件（编码器很复杂），所以拿真实样本验证：pdf-match/1.ofd 的二维码就是 JBIG2。
 *
 * 样本文件不放进仓库。通过环境变量指定目录：
 *   OFD_SAMPLES_DIR=/path/to/samples npx vitest run test/samples
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeJbig2 } from "../../src/jbig2/decode";
import type { OfdPageContent } from "../../src/model/types";
import { parseOfd } from "../../src/parse/parser";
import { jbig2ToPng } from "../../src/render/images";
import type { RenderWarning } from "../../src/render/warnings";
import { renderPageSvg } from "../../src/svg/svg";

const SAMPLES_DIR = process.env.OFD_SAMPLES_DIR;

describe.skipIf(!SAMPLES_DIR)("真实样本：JBIG2 解码", () => {
	it("发票二维码（JBIG2）能解码、转 PNG，渲染时不再告警", async () => {
		if (!SAMPLES_DIR) {
			return;
		}
		const file = join(SAMPLES_DIR, "ofdrw-converter/src/test/resources/pdf-match/1.ofd");
		const doc = await parseOfd(new Uint8Array(readFileSync(file)));
		const page = doc.pages[0];
		if (!page) {
			throw new Error("文档没有页面");
		}

		// 递归找出页面上的全部图片图元，把字节读出来，确认里面有一张 JBIG2
		const jbig2Bytes: Uint8Array[] = [];
		const walk = async (nodes: readonly OfdPageContent[]): Promise<void> => {
			for (const node of nodes) {
				if (node.kind === "image") {
					const image = await doc.loadImage(node);
					if (image && image.format === "jbig2") {
						jbig2Bytes.push(image.bytes);
					}
				} else if (node.kind === "block" || node.kind === "layer") {
					await walk(node.children);
				}
			}
		};
		await walk(page.content);
		expect(jbig2Bytes.length).toBeGreaterThan(0);

		// 直接解码：二维码尺寸合理，像素只有黑白两色
		const decoded = decodeJbig2(jbig2Bytes[0] as Uint8Array);
		expect(decoded?.width).toBeGreaterThan(20);
		expect(decoded?.height).toBeGreaterThan(20);
		const values = new Set([...(decoded?.gray ?? [])]);
		expect([...values].every((value) => value === 0 || value === 255)).toBe(true);

		// 转 PNG：输出是合法的 PNG（IHDR 灰度 8 位）
		const png = await jbig2ToPng(jbig2Bytes[0] as Uint8Array);
		expect(png?.subarray(0, 8)).toEqual(
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
		expect(png?.[25]).toBe(0); // IHDR 颜色类型 0 = 灰度

		// 端到端：渲染整页，不再出现「JBIG2 不支持」的告警，二维码内嵌在 SVG 里
		const warnings: RenderWarning[] = [];
		const svg = await renderPageSvg(doc, page, { onWarning: (warning) => warnings.push(warning) });
		expect(warnings.filter((warning) => warning.code === "UNSUPPORTED_IMAGE")).toEqual([]);
		expect(svg).toContain("data:image/png;base64,");
		doc.dispose();
	});
});
