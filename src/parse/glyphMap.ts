/**
 * 字形变换表（CGTransform）：整理出每个字体资源的「字符 → 字形编号」与「字形编号 → 渲染字符」对照。
 *
 * ## 为什么需要它
 *
 * 版式软件嵌入的字体经常是没有 cmap（字符对照表）的子集，字符怎么对应到字形，
 * 改在文字对象里用 CGTransform 逐字写明，例如：
 *
 *   <ofd:TextObject Font="128" …>
 *     <ofd:CGTransform CodePosition="0" CodeCount="4" GlyphCount="4">
 *       <ofd:Glyphs>1352 5788 3844 4197</ofd:Glyphs>
 *     </ofd:CGTransform>
 *     <ofd:TextCode …>人脸检测</ofd:TextCode>
 *   </ofd:TextObject>
 *
 * 意思是：这段文字的第 0 个字（人）用 1352 号字形，第 1 个字（脸）用 5788 号字形，依此类推。
 *
 * ## 现实文件里的两类常见瑕疵
 *
 * 1. `TextCode` 多塞了空格（例如表头两列之间插入一个空格），导致字符数比 `Glyphs` 多，
 *    直接按序号逐字配对会让空格之后的所有字符全部错位并污染全文档的 cmap；
 * 2. `TextCode` 与 `Glyphs` 里的空格顺序颠倒（例如 `TextCode` 写 `"计 "`，而 `Glyphs` 是 `[空格字形, 计字形]`），
 *    直接覆盖会把 `'计'` 和 `' '` 全部映错。
 *
 * 因此这里用「高可信配对优先 + 剩余唯一配对 + PUA 兜底」构建双向表：
 *   - `glyphMaps`（字符码位 → 字形编号）：给 `repairEmbeddedFont` 合成 cmap；
 *   - `glyphChars`（字形编号 → 渲染字符）：给 `displayList` 按 `CGTransform` 里的真实字形序列渲染。
 */

import type { OfdResourceChain } from "../model/resourceChain";
import type { OfdFontResource, OfdGraphicUnit, OfdTextCode } from "../model/types";

/** 汇总结果：双向对照表 */
export interface CollectedGlyphMaps {
	/** 字体资源 → 「字符码位 → 字形编号」（用于补全字体 cmap） */
	readonly glyphMaps: ReadonlyMap<OfdFontResource, ReadonlyMap<number, number>>;
	/** 字体资源 → 「字形编号 → 渲染字符」（用于渲染时按 CGTransform 的 Glyphs 精确取字形） */
	readonly glyphChars: ReadonlyMap<OfdFontResource, ReadonlyMap<number, string>>;
}

interface PairCandidate {
	readonly codePoint: number;
	readonly glyph: number;
	weight: number;
	readonly order: number;
}

interface FontAccumulator {
	readonly candidates: Map<string, PairCandidate>;
	readonly allGlyphs: Set<number>;
	readonly residualCodes: {
		readonly codePoints: readonly number[];
		readonly glyphs: readonly number[];
	}[];
	nextOrder: number;
}

/** 是否是常见空白字符（空格、制表符、全角空格等） */
function isWhitespaceChar(char: string): boolean {
	return char.trim().length === 0;
}

function addVote(acc: FontAccumulator, codePoint: number, glyph: number, weight: number): void {
	const key = `${codePoint}:${glyph}`;
	const existing = acc.candidates.get(key);
	if (existing) {
		existing.weight += weight;
	} else {
		acc.candidates.set(key, {
			codePoint,
			glyph,
			weight,
			order: acc.nextOrder++,
		});
	}
}

/** 收集单个 TextCode 上所有 CGTransform 的候选配对 */
function collectFromTextCode(acc: FontAccumulator, code: OfdTextCode): void {
	const chars = [...code.text];
	const codePoints = chars.map((ch) => ch.codePointAt(0) ?? 0);

	for (const transform of code.glyphTransforms) {
		for (const glyph of transform.glyphs) {
			acc.allGlyphs.add(glyph);
		}
	}

	// 常见情况：单个从 0 开始的 CGTransform 覆盖整段文字
	if (code.glyphTransforms.length === 1) {
		const transform = code.glyphTransforms[0];
		if (transform && transform.codePosition === 0 && transform.glyphs.length > 0) {
			if (chars.length === transform.glyphs.length) {
				const hasSpace = chars.length > 1 && chars.some(isWhitespaceChar);
				const weight = hasSpace ? 1 : 10;
				for (let index = 0; index < chars.length; index += 1) {
					const cp = codePoints[index];
					const glyph = transform.glyphs[index];
					if (cp !== undefined && glyph !== undefined) {
						addVote(acc, cp, glyph, weight);
					}
				}
				if (hasSpace) {
					acc.residualCodes.push({ codePoints, glyphs: transform.glyphs });
				}
				return;
			}
			// TextCode 多了空白字符，但去掉空白后与 Glyphs 等长（如数电通行费发票表头）
			if (chars.length > transform.glyphs.length) {
				const nonSpace = chars
					.filter((ch) => !isWhitespaceChar(ch))
					.map((ch) => ch.codePointAt(0) ?? 0);
				if (nonSpace.length === transform.glyphs.length) {
					for (let index = 0; index < nonSpace.length; index += 1) {
						const cp = nonSpace[index];
						const glyph = transform.glyphs[index];
						if (cp !== undefined && glyph !== undefined) {
							addVote(acc, cp, glyph, 10);
						}
					}
					return;
				}
			}
			acc.residualCodes.push({ codePoints, glyphs: transform.glyphs });
			return;
		}
	}

	// 一般情况：多个 CGTransform 或非零偏移
	for (const transform of code.glyphTransforms) {
		const sliceChars = chars.slice(
			transform.codePosition,
			transform.codePosition + transform.codeCount,
		);
		const hasSpace = sliceChars.length > 1 && sliceChars.some(isWhitespaceChar);
		const weight = !hasSpace && sliceChars.length === transform.glyphs.length ? 10 : 1;
		for (let index = 0; index < transform.codeCount; index += 1) {
			const cp = codePoints[transform.codePosition + index];
			const glyph = transform.glyphs[index];
			if (cp === undefined || glyph === undefined) {
				continue;
			}
			addVote(acc, cp, glyph, weight);
		}
	}
}

/**
 * 汇全文档的字形变换表。
 *
 * @param units 全文档的图元对象，以及各自所属的资源链（用来把文字对象上的字体 ID 换成字体资源）
 * @returns 双向字形对照表；没有用到字形变换的字体不会出现在结果里
 */
export function collectGlyphMaps(
	units: readonly (readonly [OfdGraphicUnit, OfdResourceChain])[],
): CollectedGlyphMaps {
	const accumulators = new Map<OfdFontResource, FontAccumulator>();
	for (const [unit, chain] of units) {
		if (unit.kind !== "text") {
			continue;
		}
		const resource = chain.font(unit.fontId);
		if (!resource) {
			continue;
		}
		for (const code of unit.textCodes) {
			if (code.glyphTransforms.length === 0) {
				continue;
			}
			let acc = accumulators.get(resource);
			if (!acc) {
				acc = { candidates: new Map(), allGlyphs: new Set(), residualCodes: [], nextOrder: 0 };
				accumulators.set(resource, acc);
			}
			collectFromTextCode(acc, code);
		}
	}

	const glyphMaps = new Map<OfdFontResource, Map<number, number>>();
	const glyphChars = new Map<OfdFontResource, Map<number, string>>();

	for (const [resource, acc] of accumulators) {
		const charToGid = new Map<number, number>();
		const gidToChar = new Map<number, string>();

		// 1. 按权重降序（同权重按出现先后）建立无冲突的 1:1 绑定
		const sorted = [...acc.candidates.values()].sort(
			(a, b) => b.weight - a.weight || a.order - b.order,
		);
		for (const item of sorted) {
			if (!charToGid.has(item.codePoint) && !gidToChar.has(item.glyph)) {
				charToGid.set(item.codePoint, item.glyph);
				gidToChar.set(item.glyph, String.fromCodePoint(item.codePoint));
			}
		}

		// 2. 残余唯一配对：例如 "计 " 对应 [3, 16855]，16855 已绑定给 '计'，
		//    剩下唯一未绑定的字符 ' ' 与唯一未绑定的字形 3 自然配对
		for (const residual of acc.residualCodes) {
			const unmatchedChars = [...new Set(residual.codePoints.filter((cp) => !charToGid.has(cp)))];
			const unmatchedGlyphs = [...new Set(residual.glyphs.filter((g) => !gidToChar.has(g)))];
			if (unmatchedChars.length === 1 && unmatchedGlyphs.length === 1) {
				const cp = unmatchedChars[0];
				const gid = unmatchedGlyphs[0];
				if (cp !== undefined && gid !== undefined) {
					charToGid.set(cp, gid);
					gidToChar.set(gid, String.fromCodePoint(cp));
				}
			}
		}

		// 3. 仍有字符未绑定但有候选时（多个字符共用同一字形），补进 charToGid（不覆写 gidToChar）
		for (const item of sorted) {
			if (!charToGid.has(item.codePoint)) {
				charToGid.set(item.codePoint, item.glyph);
			}
		}

		// 4. 任何尚未分配渲染字符的 GID，从 Unicode 私用区（U+E000 起）分配专属码位，
		//    确保渲染时每个 GID 都能通过 cmap 精确寻址到自身
		let nextPua = 0xe000;
		for (const gid of acc.allGlyphs) {
			if (gidToChar.has(gid)) {
				continue;
			}
			while (charToGid.has(nextPua) && nextPua <= 0xf8ff) {
				nextPua += 1;
			}
			if (nextPua > 0xf8ff) {
				break;
			}
			charToGid.set(nextPua, gid);
			gidToChar.set(gid, String.fromCodePoint(nextPua));
			nextPua += 1;
		}

		if (charToGid.size > 0) {
			glyphMaps.set(resource, charToGid);
		}
		if (gidToChar.size > 0) {
			glyphChars.set(resource, gidToChar);
		}
	}

	return { glyphMaps, glyphChars };
}
