/**
 * 「给内嵌字体补表」的单元测试（src/core/fontRepair.ts）。
 *
 * 字体文件全部用 test/helpers/fontBuilder.ts 手工拼出来，不依赖机器上装了什么字体。
 * 补完之后的字体用 fontkit（pdf-lib 嵌入字体用的同一个解析器）打开来验证：
 * 它读得出，说明结构是合法的。涉及裁剪的用例会用真正的 HarfBuzz 裁一遍。
 */
import fontkit from "@pdf-lib/fontkit";
import { describe, expect, it } from "vitest";
import {
	fontHasOutlines,
	fontTableTags,
	makeCffCharsetIdentity,
	repairEmbeddedFont,
} from "../src/core/fontRepair";
import { subsetFont } from "../src/pdf/fontSubset";
import { buildCff, buildOtf, buildTtc, buildTtf, cidsOf } from "./helpers/fontBuilder";

/** 字符编码：人、脸、检、测、A */
const REN = 0x4eba;
const LIAN = 0x8138;
const JIAN = 0x68c0;
const CE = 0x6d4b;
const A = 0x41;

/** 文档通过 CGTransform 指定的「字符 → 字形编号」 */
const GLYPH_MAP = new Map<number, number>([
	[REN, 1],
	[LIAN, 2],
	[JIAN, 3],
	[A, 1],
]);

/** 用 fontkit 打开字体（它会校验结构） */
function open(bytes: Uint8Array) {
	return fontkit.create(bytes);
}

/** 求整个字体文件的校验和（OpenType 规定的算法），规范要求它等于 0xB1B0AFBA */
function wholeFileChecksum(bytes: Uint8Array): number {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let sum = 0;
	for (let at = 0; at + 4 <= bytes.byteLength; at += 4) {
		sum = (sum + view.getUint32(at, false)) >>> 0;
	}
	return sum >>> 0;
}

/** 取出字体文件里某一张表的数据（按表目录里记的偏移和长度），建立成可按表内偏移读的视图 */
function tableData(bytes: Uint8Array, tag: string): DataView {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const count = view.getUint16(4, false);
	for (let index = 0; index < count; index += 1) {
		const at = 12 + index * 16;
		if (String.fromCharCode(...bytes.subarray(at, at + 4)) === tag) {
			const offset = view.getUint32(at + 8, false);
			// 注意要带上这段数据在整个文件里的起点，不能直接用 bytes.buffer
			return new DataView(bytes.buffer, bytes.byteOffset + offset, view.getUint32(at + 12, false));
		}
	}
	throw new Error(`字体里没有「${tag}」表`);
}

describe("内嵌字体补表：读表目录", () => {
	it("列出字体里有哪些表", () => {
		const ttf = buildTtf();
		expect(fontTableTags(ttf)).toEqual(["glyf", "head", "hhea", "hmtx", "loca", "maxp"]);
		expect(fontTableTags(buildTtf({ extras: ["post", "name", "OS/2"] }))).toEqual([
			"OS/2",
			"glyf",
			"head",
			"hhea",
			"hmtx",
			"loca",
			"maxp",
			"name",
			"post",
		]);
	});

	it("不是字体文件时返回 undefined", () => {
		expect(fontTableTags(new Uint8Array([1, 2, 3]))).toBeUndefined();
		// 文件够长、表数也读得出来，但文件头不是字体的版本标记
		expect(fontTableTags(new Uint8Array(20))).toBeUndefined();
		// 声称有 100 张表，但文件根本没那么长
		const truncated = buildTtf();
		new DataView(truncated.buffer).setUint16(4, 100, false);
		expect(fontTableTags(truncated)).toBeUndefined();
	});
});

describe("内嵌字体补表：TrueType / OpenType 字体", () => {
	it("补上 cmap、post、name、OS/2，原有各张表的内容原样保留", () => {
		const ttf = buildTtf({ glyphCount: 4, widths: [0, 700, 800, 900] });
		const repaired = repairEmbeddedFont(ttf, GLYPH_MAP, "子集宋体");
		expect(fontTableTags(repaired)).toEqual([
			"OS/2",
			"cmap",
			"glyf",
			"head",
			"hhea",
			"hmtx",
			"loca",
			"maxp",
			"name",
			"post",
		]);

		const font = open(repaired);
		// 字形轮廓和字宽都还在：补表没有破坏原有数据
		expect(font.numGlyphs).toBe(4);
		expect(font.glyphForCodePoint(REN).id).toBe(1);
		expect(font.glyphForCodePoint(LIAN).advanceWidth).toBe(800);
		expect(font.glyphForCodePoint(REN).advanceWidth).toBe(700);
		// 补的 cmap 生效：同一个字形可以对应多个字符
		expect(font.hasGlyphForCodePoint(CE)).toBe(false);
		expect(font.hasGlyphForCodePoint(A)).toBe(true);
	});

	it("补的 name 表里有 PostScript 名：空格、中文、括号这些不能出现在 PostScript 名里的字符被换成连字符", () => {
		const repaired = repairEmbeddedFont(buildTtf(), GLYPH_MAP, "Subset 宋体");
		expect(open(repaired).postscriptName).toBe("Subset---");
		const repaired2 = repairEmbeddedFont(buildTtf(), GLYPH_MAP, "A/B (C)");
		expect(open(repaired2).postscriptName).toBe("A-B--C-");
	});

	it("字体自带 cmap 时：文档指定的字形优先，字体自带的其他字符保留", () => {
		// 字体自己的对照：「人」→ 2 号字形，「A」→ 3 号；文档指定「人」→ 1 号（以文档为准）
		const ttf = buildTtf({
			cmap: new Map([
				[REN, 2],
				[A, 3],
			]),
		});
		const repaired = repairEmbeddedFont(ttf, new Map([[REN, 1]]), "F");
		const font = open(repaired);
		expect(font.glyphForCodePoint(REN).id).toBe(1);
		expect(font.glyphForCodePoint(A).id).toBe(3);
	});

	it("补的 OS/2 表里的度量来自字体自己的表", () => {
		// 字重 2048 的加粗字体，字宽和上下高度都不是常规默认值
		const repaired = repairEmbeddedFont(
			buildTtf({
				unitsPerEm: 2048,
				macStyle: 1,
				widths: [600, 700, 800, 900],
				ascender: 1500,
				descender: -400,
			}),
			GLYPH_MAP,
			"F",
		);
		// 直接按字节读：fontkit 只认 OS/2 的第 0、1、2、5 版，读不出第 4 版的后面几个字段
		const os2 = tableData(repaired, "OS/2");
		expect(os2.getUint16(0, false)).toBe(4); // 版本
		// 平均字宽：(600 + 700 + 800 + 900) / 4
		expect(os2.getInt16(2, false)).toBe(750);
		// 风格位：加粗（0x20）；这时不再标「常规」（0x40）
		expect(os2.getUint16(62, false) & 0x20).toBe(0x20);
		expect(os2.getUint16(62, false) & 0x40).toBe(0);
		// 上升部分取「hhea 的 1500」和「字形上边界 700」里较大的那个；下降部分同理
		expect(os2.getUint16(74, false)).toBe(1500);
		expect(os2.getUint16(76, false)).toBe(400);
		// x 高度、大写字母高度按 2048 换算，而不是按 1000
		expect(os2.getUint16(86, false)).toBe(1024);
		expect(os2.getUint16(88, false)).toBe(1434);
	});

	it("常规字体补的 OS/2 表标成「常规」，度量是常规字体的常见值", () => {
		const os2 = tableData(repairEmbeddedFont(buildTtf(), GLYPH_MAP, "F"), "OS/2");
		const style = os2.getUint16(62, false);
		expect(style & 0x20).toBe(0);
		expect(style & 0x40).toBe(0x40);
		// hhea 的上升 800、下降 200
		expect(os2.getUint16(74, false)).toBe(800);
		expect(os2.getUint16(76, false)).toBe(200);
		// 字体里出现的字符编码的最小值、最大值：A（0x41）、脸（0x8138）
		expect(os2.getUint16(64, false)).toBe(A);
		expect(os2.getUint16(66, false)).toBe(LIAN);
	});

	it("什么都不缺、文档也没指定字形时不改动文件", () => {
		const ttf = buildTtf({ extras: ["post", "name", "OS/2"] });
		expect(repairEmbeddedFont(ttf, undefined, "F")).toBe(ttf);
		// 字体什么表都不缺，但文档指定了字形：只需要换 cmap
		expect(fontTableTags(repairEmbeddedFont(ttf, GLYPH_MAP, "F"))).toContain("cmap");
	});

	it("补完之后整个文件的校验和等于规范要求的常数", () => {
		const repaired = repairEmbeddedFont(buildTtf({ extras: ["post"] }), GLYPH_MAP, "F");
		expect(wholeFileChecksum(repaired)).toBe(0xb1b0afba);
	});

	it("文件损坏时原样返回，不抛错", () => {
		// 表目录里有一张表声称自己超出了文件范围
		const broken = buildTtf();
		new DataView(broken.buffer).setUint32(12 + 8, 0xfffffff0, false);
		expect(repairEmbeddedFont(broken, GLYPH_MAP, "F")).toBe(broken);
		const garbage = new Uint8Array([1, 2, 3]);
		expect(repairEmbeddedFont(garbage, GLYPH_MAP, "F")).toBe(garbage);
	});
});

describe("内嵌字体补表：裸 CFF", () => {
	it("包一层 OpenType 外壳：字符对照来自文档的字形变换表", () => {
		const repaired = repairEmbeddedFont(
			buildCff({ cids: [0, 100, 300, 205] }),
			new Map([
				[REN, 100],
				[LIAN, 300],
			]),
			"TestCff",
		);
		// 版本标记变成 OpenType 的 "OTTO"，有容器了
		expect(repaired.subarray(0, 4)).toEqual(new Uint8Array([0x4f, 0x54, 0x54, 0x4f]));
		expect(fontTableTags(repaired)).toEqual([
			"CFF ",
			"OS/2",
			"cmap",
			"head",
			"hhea",
			"hmtx",
			"maxp",
			"name",
			"post",
		]);
		const font = open(repaired);
		expect(font.numGlyphs).toBe(4);
		expect(font.postscriptName).toBe("TestCff");
		// CID 字体：变换表里写的是 CID（100、300），换算成了字形序号（1、2）
		expect(font.glyphForCodePoint(REN).id).toBe(1);
		expect(font.glyphForCodePoint(LIAN).id).toBe(2);
	});

	it("字宽从字形程序里读出来：写了的用「写的值 + 基准值」，没写的用默认字宽", () => {
		// CID 字体的字形序号是：0 号 .notdef，然后依次是 CID 100、300、205
		const repaired = repairEmbeddedFont(
			buildCff({
				cids: [0, 100, 300, 205],
				writtenWidths: [undefined, 500, undefined, 700],
				defaultWidthX: 1000,
				nominalWidthX: 50,
			}),
			new Map([
				[REN, 100],
				[LIAN, 300],
				[JIAN, 205],
			]),
			"TestCff",
		);
		const font = open(repaired);
		// CID 100 写了 500：500 + 50
		expect(font.glyphForCodePoint(REN).advanceWidth).toBe(550);
		// CID 300 没写：默认 1000
		expect(font.glyphForCodePoint(LIAN).advanceWidth).toBe(1000);
		// CID 205 写了 700：700 + 50
		expect(font.glyphForCodePoint(JIAN).advanceWidth).toBe(750);
	});

	it("非 CID 字体：变换表里写的就是字形序号", () => {
		const repaired = repairEmbeddedFont(
			buildCff({ cids: [0, 1, 2, 3], cidKeyed: false }),
			GLYPH_MAP,
			"TestCff",
		);
		const font = open(repaired);
		expect(font.glyphForCodePoint(REN).id).toBe(1);
		expect(font.glyphForCodePoint(JIAN).id).toBe(3);
	});

	it("文档没有给字形对照时不包壳，原样返回", () => {
		const cff = buildCff({ cids: [0, 100, 300, 205] });
		expect(repairEmbeddedFont(cff, undefined, "F")).toBe(cff);
	});

	it("CID 字体：对照里的编号查不到对应 CID 的条目丢掉，不会退一步当成字形序号", () => {
		const cff = buildCff({ cids: [0, 100, 300, 205] });
		// 给的编号全是字形序号（1、2），而字体是 CID 字体，一个都对不上：不包壳
		expect(repairEmbeddedFont(cff, new Map([[REN, 1]]), "F")).toBe(cff);
		// 「人」的 100 是 CID（对应 1 号字形），「脸」的 2 查不到：「脸」被丢掉，不会画成 2 号字形
		const font = open(
			repairEmbeddedFont(
				cff,
				new Map([
					[REN, 100],
					[LIAN, 2],
				]),
				"TestCff",
			),
		);
		expect(font.glyphForCodePoint(REN).id).toBe(1);
		expect(font.hasGlyphForCodePoint(LIAN)).toBe(false);
	});
});

describe("内嵌字体补表：有没有字形数据", () => {
	it("正常的字体、裸 CFF、读不出结构的文件都按「有」处理", () => {
		expect(fontHasOutlines(buildTtf())).toBe(true);
		expect(fontHasOutlines(buildCff())).toBe(true);
		expect(fontHasOutlines(new Uint8Array([9, 9, 9]))).toBe(true);
	});

	it("字形表长度为 0 的字体没有字形数据", () => {
		const ttf = buildTtf({ glyphCount: 2, emptyGlyphs: [0, 1] });
		// 这个夹具拼出来的 glyf 表本来就是 0 字节：所有字形都是空的
		expect(fontHasOutlines(ttf)).toBe(false);
		const repaired = repairEmbeddedFont(ttf, GLYPH_MAP, "F");
		// 补了别的表也算没有字形数据：补表不会凭空造出轮廓
		expect(fontHasOutlines(repaired)).toBe(false);
	});

	it("字体集合（.ttc）没有表目录可读", () => {
		expect(fontTableTags(buildTtc([buildTtf()]))).toBeUndefined();
	});
});

describe("CID 字体：让 CID 与字形序号一致", () => {
	/** 字符 → 字形序号：人 → 1、脸 → 2、检 → 3 */
	const CMAP = new Map([
		[REN, 1],
		[LIAN, 2],
		[JIAN, 3],
	]);

	/**
	 * 检查一个 OpenType 字体各部分完好：字形个数、每个字形的 CID、字符对照、
	 * 字形程序（要调用到局部子程序才画得出来，所以能画出东西说明子字体、私有字典、局部子程序都对得上）
	 */
	function expectIntact(bytes: Uint8Array, cids: readonly number[], codes: readonly number[]) {
		const font = open(bytes);
		expect(font.numGlyphs).toBe(cids.length);
		expect(cidsOf(bytes)).toEqual(cids);
		// codes 里的字符依次对应 1 号起的字形
		expect(codes.map((code) => font.glyphForCodePoint(code).id)).toEqual(
			codes.map((_, index) => index + 1),
		);
		for (const code of codes) {
			// 夹具的字形程序是「移动画笔 + 调用子程序画一条线」：路径里有一条线段（L），
			// 说明子程序调用走通了——子字体、私有字典、局部子程序三处的偏移都对得上
			expect(font.glyphForCodePoint(code).path.toSVG()).toMatch(/L/);
			// 夹具的默认字宽是 1000
			expect(font.glyphForCodePoint(code).advanceWidth).toBe(1000);
		}
	}

	/** 画出来有 2 个点的字形程序里用到的字符：人、脸、检 */
	const ALL = [REN, LIAN, JIAN];

	it("CID 与字形序号不一致时：把 charset 改成恒等，其余的表和数据不动", () => {
		// 字形序号 1、2、3 对应的 CID 是 100、300、205
		const original = buildOtf({ cids: [0, 100, 300, 205], cmap: CMAP });
		expect(cidsOf(original)).toEqual([0, 100, 300, 205]);

		const fixed = makeCffCharsetIdentity(original);
		expect(cidsOf(fixed)).toEqual([0, 1, 2, 3]);
		expectIntact(fixed, [0, 1, 2, 3], ALL);
		// 文件里有哪些表没变（cmap、head 这些原样保留），整个文件的校验和仍然合规
		expect(fontTableTags(fixed)).toEqual(fontTableTags(original));
		expect(wholeFileChecksum(fixed)).toBe(0xb1b0afba);
	});

	it("有多个子字体时：每个子字体字典里的私有字典偏移都跟着改对", () => {
		const original = buildOtf({ cids: [0, 100, 300, 205], cmap: CMAP, fdCount: 2 });
		const fixed = makeCffCharsetIdentity(original);
		expect(cidsOf(fixed)).toEqual([0, 1, 2, 3]);
		// 字形 1、2 属于子字体 0，字形 3 属于子字体 1：两边的私有字典都要读得出来
		expectIntact(fixed, [0, 1, 2, 3], ALL);
	});

	it("本来就一致、不是 CID 字体、不是 CFF 轮廓、读不出结构：都不改动文件", () => {
		const identity = buildOtf({ cids: [0, 1, 2, 3], cmap: CMAP });
		expect(makeCffCharsetIdentity(identity)).toBe(identity);
		// 非 CID 字体：字形只有序号一种编号，没有对不上的问题
		const named = buildOtf({ cids: [0, 1, 2, 3], cmap: CMAP, cidKeyed: false });
		expect(cidsOf(named)).toBeUndefined();
		expect(makeCffCharsetIdentity(named)).toBe(named);
		const ttf = buildTtf();
		expect(makeCffCharsetIdentity(ttf)).toBe(ttf);
		const garbage = new Uint8Array([1, 2, 3]);
		expect(makeCffCharsetIdentity(garbage)).toBe(garbage);
	});

	it("经得起真实的裁剪流程：裁剪 → 对齐 → 再裁剪 → 再对齐，结果都完好", async () => {
		// HarfBuzz 裁剪时会保留原来的 CID、重排字形序号，所以裁剪出来的子集两套编号是对不上的——
		// 这正是 PDF 链路里要对齐的那种形态（思源黑体这类字体裁剪后都是如此）
		const subset = await subsetFont(buildOtf({ cids: [0, 100, 300, 205], cmap: CMAP }), "人脸");
		// 只用到「人」「脸」：子集里剩 3 个字形，CID 还是原来的 0、100、300
		expect(cidsOf(subset)).toEqual([0, 100, 300]);

		const fixed = makeCffCharsetIdentity(subset);
		expect(cidsOf(fixed)).toEqual([0, 1, 2]);
		expectIntact(fixed, [0, 1, 2], [REN, LIAN]);

		// 再裁一次再对齐一次：嵌进 PDF 的字体经别的软件再处理一遍也不会坏
		const again = makeCffCharsetIdentity(await subsetFont(fixed, "脸"));
		expect(cidsOf(again)).toEqual([0, 1]);
		expectIntact(again, [0, 1], [LIAN]);
	});
});
