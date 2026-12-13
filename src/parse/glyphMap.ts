/**
 * 字形变换表（CGTransform）：整理出每个字体资源的「字符 → 字形编号」对照。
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
 * 把全文档这样的对照关系按字体汇总起来，就得到一张这个字体的「字符 → 字形编号」表。
 * 读取字体时用它给字体补一张标准的 cmap 表（见 core/fontRepair.ts），
 * 之后浏览器和 pdf-lib 都能照常把文字变成字形。
 */

import type { OfdResourceChain } from "../model/resourceChain";
import type { OfdFontResource, OfdGraphicUnit } from "../model/types";

/**
 * 汇全文档的字形变换表。
 *
 * @param units 全文档的图元对象，以及各自所属的资源链（用来把文字对象上的字体 ID 换成字体资源）
 * @returns 字体资源 → 「字符编码 → 字形编号」。没有用到字形变换的字体不会出现在结果里
 */
export function collectGlyphMaps(
	units: readonly (readonly [OfdGraphicUnit, OfdResourceChain])[],
): ReadonlyMap<OfdFontResource, ReadonlyMap<number, number>> {
	const maps = new Map<OfdFontResource, Map<number, number>>();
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
			// CodePosition 是「字符」在文字里的序号（从 0 开始），所以按码位拆分——
			// 用 split("") 会把生僻字、emoji 这类占两个码元的字符拆坏
			const codePoints = [...code.text];
			for (const transform of code.glyphTransforms) {
				for (let index = 0; index < transform.codeCount; index += 1) {
					const char = codePoints[transform.codePosition + index];
					const glyph = transform.glyphs[index];
					// 字形比字符少（多个字符合成一个连字字形）时，后面没有字形的字符保持原样
					if (char === undefined || glyph === undefined) {
						continue;
					}
					let mapping = maps.get(resource);
					if (!mapping) {
						mapping = new Map<number, number>();
						maps.set(resource, mapping);
					}
					mapping.set(char.codePointAt(0) ?? 0, glyph);
				}
			}
		}
	}
	return maps;
}
