/**
 * 「读字体的 PostScript 名」（src/core/fontName.ts）的单元测试。
 *
 * PostScript 名记在字体的 name 表里。同一条记录在不同平台下的存法不一样（Windows / Unicode 用 UTF-16 大端，
 * Macintosh 用单字节），而 pdf-lib 用的解析器 fontkit 对其中一种登记方式解不出来。
 * 这里的字体文件全部用 test/helpers/fontBuilder.ts 手工拼出来，不依赖机器上装了什么字体。
 */
import fontkit from "@pdf-lib/fontkit";
import { describe, expect, it } from "vitest";
import { fontPostscriptName } from "../src/core/fontName";
import {
	buildCff,
	buildTtf,
	type NameRecordIds,
	tableLengthOf,
	tableOffsetOf,
} from "./helpers/fontBuilder";

/** 只缺 name 表之外什么都齐的字体：各条 name 记录按 ids 登记 */
const fontWithNames = (fontName: string, ids: NameRecordIds = {}) =>
	buildTtf({ extras: ["post", "name", "OS/2"], fontName, nameIds: ids });

/** 夹具字体的 name 表：返回它在文件里的起始位置和一个可以直接改字节的视图。找不到时说明夹具拼错了 */
function nameTableOf(font: Uint8Array): { at: number; view: DataView } {
	const at = tableOffsetOf(font, "name");
	if (at === undefined) {
		throw new Error("夹具字体里应当有 name 表");
	}
	return { at, view: new DataView(font.buffer, font.byteOffset, font.byteLength) };
}

/** name 表里某条记录的起始位置：表头 6 个字节，之后每条记录 12 个字节 */
const nameRecordAt = (nameAt: number, index: number): number => nameAt + 6 + index * 12;

/** 把夹具字体 name 表里的第 0 条记录（PostScript 名）的名字编号改成规范里没有定义的 250 */
function withoutPostscriptNameRecord(): Uint8Array {
	const font = fontWithNames("TestFont");
	// 名字编号是记录里的第 4 个字段
	const { at, view } = nameTableOf(font);
	view.setUint16(nameRecordAt(at, 0) + 6, 250, false);
	return font;
}

describe("fontPostscriptName", () => {
	it("Windows 平台的记录登记成「符号编码」：照样按 UTF-16 大端读出名字", () => {
		// 夹具照着一张通行费电子发票里内嵌的楷体子集造：平台、编码、语言三个编号原样照搬
		const font = fontWithNames("ABCDEF+KaiTi", { encodingId: 0 });
		// 先确认这个夹具确实复现了问题：fontkit 拿到的是原始字节，不是字符串
		expect(typeof fontkit.create(font).postscriptName).not.toBe("string");
		expect(fontPostscriptName(font)).toBe("ABCDEF+KaiTi");
	});

	it("Windows 平台的常规记录（Unicode 编码）", () => {
		expect(fontPostscriptName(fontWithNames("TestFont"))).toBe("TestFont");
	});

	it("Windows 平台的非英语记录", () => {
		const font = fontWithNames("ABCDEF+Song", { languageId: 0x0804 });
		expect(fontPostscriptName(font)).toBe("ABCDEF+Song");
	});

	it("Macintosh 平台的记录：按单字节读", () => {
		const font = fontWithNames("MacFont-Regular", { platformId: 1 });
		expect(fontPostscriptName(font)).toBe("MacFont-Regular");
	});

	it("Unicode 平台的记录（格式 4 的完整 Unicode 子表）", () => {
		const font = fontWithNames("UnicodeFont", { platformId: 0, encodingId: 4 });
		expect(fontPostscriptName(font)).toBe("UnicodeFont");
	});

	it("名字里有基本区之外的字符（代理对）：按 UTF-16 大端拼回一个字符", () => {
		const name = "Emoji\uD83D\uDE00Font";
		expect(fontPostscriptName(fontWithNames(name))).toBe(name);
	});

	it("没有 name 表的字体：返回 undefined", () => {
		expect(fontPostscriptName(buildTtf({ extras: ["post", "OS/2"] }))).toBeUndefined();
	});

	it("不是单个字体的文件（裸 CFF、空文件、随便一段字节）：返回 undefined，不抛错", () => {
		expect(fontPostscriptName(buildCff())).toBeUndefined();
		expect(fontPostscriptName(new Uint8Array(0))).toBeUndefined();
		expect(
			fontPostscriptName(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])),
		).toBeUndefined();
	});

	it("name 表里没有 PostScript 名这条记录：返回 undefined", () => {
		expect(fontPostscriptName(withoutPostscriptNameRecord())).toBeUndefined();
	});

	it("PostScript 名不在第一条记录里：照样能找到", () => {
		const font = fontWithNames("TestFont");
		// 夹具的三条记录依次是 PostScript 名（6）、完整名称（4）、字体家族名（1）。把前两条的名字编号对调，
		// PostScript 名就排到了第二条
		const { at, view } = nameTableOf(font);
		view.setUint16(nameRecordAt(at, 0) + 6, 4, false);
		view.setUint16(nameRecordAt(at, 1) + 6, 6, false);
		expect(fontPostscriptName(font)).toBe("TestFont");
	});

	it("记录的内容超出了文件范围（字体文件被截断）：跳过这条记录，不抛错", () => {
		const font = fontWithNames("TestFont");
		const { at, view } = nameTableOf(font);
		// 第 0 条记录（PostScript 名）：偏移指到文件末尾之外，长度也超出一张表能有的范围
		view.setUint16(nameRecordAt(at, 0) + 8, 0xffff, false);
		view.setUint16(nameRecordAt(at, 0) + 10, 0xffff, false);
		expect(fontPostscriptName(font)).toBeUndefined();
	});

	it("记录的内容不在 name 表里（偏移指到了后面的别的表）：不读这条记录，返回 undefined", () => {
		const font = fontWithNames("TestFont");
		const { at, view } = nameTableOf(font);
		const length = tableLengthOf(font, "name");
		if (length === undefined) {
			throw new Error("夹具字体里应当有 name 表");
		}
		// 记录里的偏移是相对「字符串区起点」的。把第 0 条记录（PostScript 名）的偏移改大，
		// 让它的内容正好从 name 表的末尾开始——落在文件里面（后面是 post 表），但已经不是这条记录自己的内容。
		// 按规范，名字字符串只能放在本张表的字符串区里；指到别处说明这张表写坏了，不能把别处的字节当成名字
		const textLength = view.getUint16(nameRecordAt(at, 0) + 8, false);
		view.setUint16(nameRecordAt(at, 0) + 10, length - view.getUint16(at + 4, false), false);
		// 前提：整段内容都在文件范围内，而且一个字节都不在 name 表里
		expect(at + length + textLength).toBeLessThanOrEqual(font.byteLength);
		expect(fontPostscriptName(font)).toBeUndefined();
	});
});
