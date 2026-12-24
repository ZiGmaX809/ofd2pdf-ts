/**
 * 测试辅助：手工拼几个「结构最小但合法」的字体文件。
 *
 * 「给内嵌字体补表」「字体裁剪」「CID 换算」这些逻辑的单元测试不能依赖机器上装了什么字体
 * （换台机器、换个系统就没有了），所以在这里按规范逐字节拼出来：
 * 测试想验证哪种结构，就只拼哪种结构。
 *
 * 拼出来的字体只求「结构合法、能被 fontkit 和 HarfBuzz 打开」：每个字形就是一个空心的方框。
 * 参考：OpenType Specification 里各张表的定义。
 */

/** 逐字节写大端整数的小工具 */
class ByteWriter {
	readonly #bytes: number[] = [];

	u8(value: number): this {
		this.#bytes.push(value & 0xff);
		return this;
	}

	u16(value: number): this {
		return this.u8(value >> 8).u8(value);
	}

	/** 有符号 16 位：在内存里与无符号写法相同，单独列出来只是让调用处的意图更清楚 */
	i16(value: number): this {
		return this.u16(value);
	}

	u32(value: number): this {
		return this.u16(value >>> 16).u16(value);
	}

	raw(bytes: Uint8Array): this {
		for (const byte of bytes) {
			this.#bytes.push(byte);
		}
		return this;
	}

	/** 用 0 填充到 length 指定的总长度 */
	padTo(length: number): this {
		while (this.#bytes.length < length) {
			this.#bytes.push(0);
		}
		return this;
	}

	get length(): number {
		return this.#bytes.length;
	}

	toUint8Array(): Uint8Array {
		return new Uint8Array(this.#bytes);
	}
}

/** 表名（4 个 ASCII 字符）→ 32 位整数 */
function tagNumber(tag: string): number {
	return [...tag].reduce((value, char) => (value << 8) | char.charCodeAt(0), 0) >>> 0;
}

/** 字符串 → UTF-16 大端字节 */
function utf16be(text: string): Uint8Array {
	const writer = new ByteWriter();
	for (let index = 0; index < text.length; index += 1) {
		writer.u16(text.charCodeAt(index));
	}
	return writer.toUint8Array();
}

/** OpenType 规定的校验和：按 4 字节一组当 32 位整数相加，末尾不足 4 字节按 0 补齐 */
function checksum(bytes: Uint8Array): number {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let sum = 0;
	for (let at = 0; at + 4 <= bytes.byteLength; at += 4) {
		sum = (sum + view.getUint32(at, false)) >>> 0;
	}
	return sum >>> 0;
}

/**
 * 把各张表组装成一个字体文件（sfnt 容器）：文件头 + 表目录 + 各张表的数据。
 * 表目录按表名升序；校验和、head 里的校验和调整值都按规范算好。
 *
 * @param version 版本标记：0x00010000 或 "true" 是 TrueType，"OTTO" 是 OpenType / CFF
 */
function assembleFont(version: number, tables: ReadonlyMap<string, Uint8Array>): Uint8Array {
	const sorted = [...tables].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	const count = sorted.length;
	const largestPowerOfTwo = 2 ** Math.floor(Math.log2(count));
	// 先算出每张表的位置（都从 4 字节边界开始）
	const offsets: number[] = [];
	let offset = 12 + count * 16;
	for (const [, data] of sorted) {
		offsets.push(offset);
		offset += Math.ceil(data.length / 4) * 4;
	}
	// head 表的校验和要在「校验和调整值」为 0 的状态下计算
	const sumOf = (tag: string, data: Uint8Array): number => {
		const copy = new Uint8Array(Math.ceil(data.length / 4) * 4);
		copy.set(data);
		if (tag === "head") {
			copy.set([0, 0, 0, 0], 8);
		}
		return checksum(copy);
	};

	const writer = new ByteWriter().u32(version).u16(count);
	writer
		.u16(largestPowerOfTwo * 16)
		.u16(Math.log2(largestPowerOfTwo))
		.u16(count * 16 - largestPowerOfTwo * 16);
	for (const [index, [tag, data]] of sorted.entries()) {
		writer
			.u32(tagNumber(tag))
			.u32(sumOf(tag, data))
			.u32(offsets[index] ?? 0)
			.u32(data.length);
	}
	for (const [, data] of sorted) {
		writer.raw(data);
		writer.padTo(writer.length + ((4 - (data.length % 4)) % 4));
	}
	// 校验和调整值：让整个文件的校验和正好等于 0xB1B0AFBA
	const bytes = writer.toUint8Array();
	const headIndex = sorted.findIndex(([tag]) => tag === "head");
	if (headIndex >= 0) {
		const view = new DataView(bytes.buffer);
		view.setUint32((offsets[headIndex] ?? 0) + 8, (0xb1b0afba - checksum(bytes)) >>> 0, false);
	}
	return bytes;
}

/**
 * 表目录里某张表的记录：这张表在文件里的起始偏移与长度。
 * 用例想直接改动某张表里的几个字节（模拟字体文件写得不对）时，先用它找到表的位置
 */
export interface TableEntry {
	readonly offset: number;
	readonly length: number;
}

/** 在表目录里找某张表的记录；表目录里没有这张表时返回 undefined */
export function tableEntryOf(font: Uint8Array, tag: string): TableEntry | undefined {
	const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
	const count = view.getUint16(4, false);
	for (let index = 0; index < count; index += 1) {
		const at = 12 + index * 16;
		if (String.fromCharCode(...font.subarray(at, at + 4)) === tag) {
			return { offset: view.getUint32(at + 8, false), length: view.getUint32(at + 12, false) };
		}
	}
	return undefined;
}

/**
 * 把夹具字体 name 表里某条记录的名字编号改成另一个值（直接改字体文件里的字节）。
 * 夹具的第 0 条记录是 PostScript 名（编号 6）：把它改成规范里没有定义的 250，就是「没有 PostScript 名」的字体
 *
 * @param nameId 新的名字编号
 * @param index 第几条记录，默认 0
 */
export function renameNameRecord(font: Uint8Array, nameId: number, index = 0): void {
	const entry = tableEntryOf(font, "name");
	if (!entry) {
		throw new Error("夹具字体里应当有 name 表");
	}
	// 表头 6 个字节，之后每条记录 12 个字节；名字编号是记录里的第 4 个字段
	const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
	view.setUint16(entry.offset + 6 + index * 12 + 6, nameId, false);
}

// ---------------------------------------------------------------------------
// TrueType 字体
// ---------------------------------------------------------------------------

/** 一个空心方框的字形：一条闭合轮廓，4 个点 */
const BOX_GLYPH = new ByteWriter()
	.i16(1) // 轮廓数
	.i16(50)
	.i16(0)
	.i16(550)
	.i16(600) // 外接矩形
	.u16(3) // 唯一一条轮廓的最后一个点的序号
	.u16(0) // 没有指令
	.u8(0x01)
	.u8(0x01)
	.u8(0x01)
	.u8(0x01) // 4 个点：都在曲线上
	.i16(50)
	.i16(550)
	.i16(550)
	.i16(50)
	.i16(0)
	.i16(0)
	.i16(600)
	.i16(600)
	.toUint8Array();

/** head 表：字体全局信息 */
function headTable(unitsPerEm: number, macStyle: number): Uint8Array {
	return new ByteWriter()
		.u32(0x00010000)
		.u32(0x00010000)
		.u32(0) // 校验和调整值（assembleFont 会填）
		.u32(0x5f0f3cf5)
		.u16(0x000b)
		.u16(unitsPerEm)
		.u32(0)
		.u32(0)
		.u32(0)
		.u32(0) // 创建、修改时间
		.i16(0)
		.i16(0)
		.i16(600)
		.i16(700) // 字形范围
		.u16(macStyle)
		.u16(8)
		.i16(2)
		.i16(0) // loca 表用短格式
		.i16(0)
		.toUint8Array();
}

/** hhea 表：横向排版的全局度量 */
function hheaTable(ascender: number, descender: number, widths: readonly number[]): Uint8Array {
	const widest = Math.max(0, ...widths);
	return new ByteWriter()
		.u32(0x00010000)
		.i16(ascender)
		.i16(descender)
		.i16(0)
		.u16(widest)
		.i16(0)
		.i16(0)
		.i16(widest)
		.i16(1)
		.i16(0)
		.i16(0)
		.i16(0)
		.i16(0)
		.i16(0)
		.i16(0)
		.i16(0)
		.u16(widths.length)
		.toUint8Array();
}

/** maxp 表（版本 1.0）：字形个数与内存需求。除字形个数外都按这个夹具字体的实际情况取最小值 */
function maxpTable(glyphCount: number): Uint8Array {
	return new ByteWriter()
		.u32(0x00010000)
		.u16(glyphCount) // numGlyphs
		.u16(4) // maxPoints：一个字形最多的点数
		.u16(1) // maxContours：一个字形最多的轮廓数
		.u16(0) // maxCompositePoints
		.u16(0) // maxCompositeContours
		.u16(2) // maxZones
		.u16(0) // maxTwilightPoints
		.u16(0) // maxStorage
		.u16(0) // maxFunctionDefs
		.u16(0) // maxInstructionDefs
		.u16(0) // maxStackElements
		.u16(0) // maxSizeOfInstructions
		.u16(0) // maxComponentElements
		.u16(0) // maxComponentDepth：版本 1.0 一共 14 个 16 位字段，少一个 HarfBuzz 就拒收
		.toUint8Array();
}

/** hmtx 表：每个字形的步进宽度 */
function hmtxTable(widths: readonly number[]): Uint8Array {
	const writer = new ByteWriter();
	for (const width of widths) {
		writer.u16(width).i16(0);
	}
	return writer.toUint8Array();
}

/**
 * loca + glyf：字形轮廓及其位置表。
 *
 * @param emptyGlyphs 哪些字形是空的（没有轮廓，例如空格）
 */
function outlineTables(
	glyphCount: number,
	emptyGlyphs: ReadonlySet<number>,
): { loca: Uint8Array; glyf: Uint8Array } {
	// loca 用短格式：偏移值要除以 2，所以每个字形的数据必须占偶数个字节
	const data: Uint8Array[] = [];
	for (let glyph = 0; glyph < glyphCount; glyph += 1) {
		data.push(emptyGlyphs.has(glyph) ? new Uint8Array(0) : BOX_GLYPH);
	}
	const offsets: number[] = [];
	let offset = 0;
	for (const glyph of data) {
		offsets.push(offset);
		offset += glyph.length;
	}
	offsets.push(offset);
	const loca = new ByteWriter();
	for (const value of offsets) {
		loca.u16(value / 2);
	}
	const glyf = new ByteWriter();
	for (const glyph of data) {
		glyf.raw(glyph);
	}
	return { loca: loca.toUint8Array(), glyf: glyf.toUint8Array() };
}

/** cmap 表（格式 4，只表示基本区字符） */
function cmapTable(mapping: ReadonlyMap<number, number>): Uint8Array {
	const points = [...mapping].sort(([left], [right]) => left - right);
	const segments = points.map(([code, glyph]) => ({
		start: code,
		end: code,
		delta: (glyph - code) & 0xffff,
	}));
	segments.push({ start: 0xffff, end: 0xffff, delta: 1 });
	const count = segments.length;
	const writer = new ByteWriter().u16(0).u16(1).u16(3).u16(1).u32(12);
	writer
		.u16(4)
		.u16(16 + count * 8)
		.u16(0)
		.u16(count * 2)
		.u16(2 ** Math.floor(Math.log2(count)) * 2)
		.u16(Math.floor(Math.log2(count)))
		.u16(0);
	for (const segment of segments) {
		writer.u16(segment.end);
	}
	writer.u16(0);
	for (const segment of segments) {
		writer.u16(segment.start);
	}
	for (const segment of segments) {
		writer.u16(segment.delta);
	}
	for (let index = 0; index < count; index += 1) {
		writer.u16(0);
	}
	return writer.toUint8Array();
}

/** post 表（版本 3.0，不带字形名字） */
function postTable(): Uint8Array {
	return new ByteWriter()
		.u32(0x00030000)
		.u32(0)
		.i16(-100)
		.i16(50)
		.u32(0)
		.u32(0)
		.u32(0)
		.u32(0)
		.u32(0)
		.toUint8Array();
}

/**
 * name 表里一条记录登记的「平台 + 编码 + 语言」。
 * 字体软件按这三样来解释记录的内容该怎么解码，所以同一个名字在不同平台下的存法可能不一样
 */
export interface NameRecordIds {
	/** 平台：0 = Unicode，1 = Macintosh，3 = Windows。默认 3 */
	readonly platformId?: number;
	/**
	 * 编码（含义随平台而定）。Windows 平台下 1 是 Unicode、0 是「符号」，默认 1；
	 * 有的字体（例如电子发票里内嵌的子集字体）会把它登记成 0
	 */
	readonly encodingId?: number;
	/** 语言。默认英语（Windows 下是美国英语 0x0409，Macintosh 下是 0） */
	readonly languageId?: number;
}

/**
 * name 表：只写 PostScript 名、完整名称、字体家族名（都是 Windows 平台的英文名）。
 * Windows / Unicode 平台的记录用 UTF-16 大端存，Macintosh 平台的记录用单字节（英文名就是 ASCII）
 */
function nameTable(fontName: string, ids: NameRecordIds = {}): Uint8Array {
	const platformId = ids.platformId ?? 3;
	const encodingId = ids.encodingId ?? (platformId === 3 ? 1 : 0);
	const languageId = ids.languageId ?? (platformId === 3 ? 0x0409 : 0);
	const entries: readonly (readonly [number, string])[] = [
		[6, fontName],
		[4, fontName],
		[1, fontName],
	];
	const encode = (text: string): Uint8Array =>
		platformId === 1 ? new TextEncoder().encode(text) : utf16be(text);
	const strings = entries.map(([, text]) => encode(text));
	const headerLength = 6 + entries.length * 12;
	const writer = new ByteWriter().u16(0).u16(entries.length).u16(headerLength);
	let offset = 0;
	for (const [index, [nameId]] of entries.entries()) {
		writer
			.u16(platformId)
			.u16(encodingId)
			.u16(languageId)
			.u16(nameId)
			.u16(strings[index]?.length ?? 0)
			.u16(offset);
		offset += strings[index]?.length ?? 0;
	}
	for (const string of strings) {
		writer.raw(string);
	}
	return writer.toUint8Array();
}

/** OS/2 表（版本 4）：只填能保持结构合法的最少内容 */
function os2Table(): Uint8Array {
	const writer = new ByteWriter().u16(4).i16(500).u16(400).u16(5).u16(0);
	for (const value of [650, 600, 0, 75, 650, 600, 0, 350, 50, 250, 0]) {
		writer.i16(value);
	}
	writer.u32(0).u32(0); // 外观分类的前 8 字节
	writer.u16(0);
	writer.u32(1); // 支持基本拉丁
	writer.u32(0);
	writer.u32(0);
	writer.u32(0);
	writer.raw(new Uint8Array([0x4e, 0x4f, 0x4e, 0x45])); // 厂商标识 NONE
	writer
		.u16(0x40)
		.u16(0x20)
		.u16(0x7e)
		.i16(880)
		.i16(-120)
		.i16(0)
		.u16(800)
		.u16(200)
		.u32(1)
		.u32(0)
		.i16(500)
		.i16(700)
		.u16(0)
		.u16(32)
		.u16(0);
	return writer.toUint8Array();
}

/** 拼一个 TrueType 字体的选项 */
export interface TtfOptions {
	/** 字形个数（含 0 号字形），默认 4 */
	readonly glyphCount?: number;
	/** 每个字形的步进宽度（字体单位）；没给的按 500 */
	readonly widths?: readonly number[];
	/** 没有轮廓的字形（例如空格） */
	readonly emptyGlyphs?: readonly number[];
	/** 坐标单位（每 em 多少字体单位），默认 1000 */
	readonly unitsPerEm?: number;
	/** head 里的风格位：1 加粗、2 倾斜，默认 0 */
	readonly macStyle?: number;
	/** hhea 里的基线以上、以下的高度（字体单位），默认 800、-200 */
	readonly ascender?: number;
	readonly descender?: number;
	/** 字符 → 字形序号。给了就带 cmap 表 */
	readonly cmap?: ReadonlyMap<number, number>;
	/** 额外要带的表；不给就只有画字形必需的几张 */
	readonly extras?: readonly ("post" | "name" | "OS/2")[];
	/** PostScript 名（带 name 表时用） */
	readonly fontName?: string;
	/** name 表里各条记录登记的平台、编码、语言；不给就是最常见的「Windows · Unicode · 美国英语」 */
	readonly nameIds?: NameRecordIds;
}

/**
 * 拼一个 TrueType 字体（.ttf）。
 * 默认只带画字形必需的 head、hhea、maxp、hmtx、loca、glyf——版式软件嵌入的子集字体常常就是这样，
 * 没有 cmap、post、name、OS/2。
 */
export function buildTtf(options: TtfOptions = {}): Uint8Array {
	const glyphCount = options.glyphCount ?? 4;
	const widths = Array.from({ length: glyphCount }, (_, index) => options.widths?.[index] ?? 500);
	const { loca, glyf } = outlineTables(glyphCount, new Set(options.emptyGlyphs ?? []));
	const tables = new Map<string, Uint8Array>([
		["head", headTable(options.unitsPerEm ?? 1000, options.macStyle ?? 0)],
		["hhea", hheaTable(options.ascender ?? 800, options.descender ?? -200, widths)],
		["maxp", maxpTable(glyphCount)],
		["hmtx", hmtxTable(widths)],
		["loca", loca],
		["glyf", glyf],
	]);
	if (options.cmap) {
		tables.set("cmap", cmapTable(options.cmap));
	}
	const fontName = options.fontName ?? "TestFont";
	for (const extra of options.extras ?? []) {
		if (extra === "post") {
			tables.set("post", postTable());
		} else if (extra === "name") {
			tables.set("name", nameTable(fontName, options.nameIds));
		} else {
			tables.set("OS/2", os2Table());
		}
	}
	return assembleFont(0x00010000, tables);
}

// ---------------------------------------------------------------------------
// 裸 CFF
// ---------------------------------------------------------------------------

/**
 * CFF 的 INDEX：一组数据项。offSize（偏移值占几个字节）固定用 4，省得分支
 */
function cffIndex(items: readonly Uint8Array[]): Uint8Array {
	const writer = new ByteWriter().u16(items.length);
	if (items.length === 0) {
		return writer.toUint8Array();
	}
	writer.u8(4);
	let offset = 1;
	writer.u32(offset);
	for (const item of items) {
		offset += item.length;
		writer.u32(offset);
	}
	for (const item of items) {
		writer.raw(item);
	}
	return writer.toUint8Array();
}

/** DICT 里写一个整数操作数。这里统一用「28 + 16 位」的形式（能表示 0 ~ 32767，够测试用） */
function dictInt(writer: ByteWriter, value: number): void {
	writer.u8(28).i16(value);
}

/** 拼一个裸 CFF 字体的选项 */
export interface CffOptions {
	/**
	 * 每个字形的 CID，下标就是字形序号（0 号是 .notdef，CID 固定为 0）。
	 * 默认 [0, 100, 300, 205]
	 */
	readonly cids?: readonly number[];
	/**
	 * 写进字形程序里的字宽操作数；undefined 表示这个字形不写字宽（用私有字典里的默认字宽）。
	 * 实际宽度 = 写的值 + nominalWidthX，或者 defaultWidthX
	 */
	readonly writtenWidths?: readonly (number | undefined)[];
	/** 私有字典里的默认字宽，默认 1000 */
	readonly defaultWidthX?: number;
	/** 私有字典里的字宽基准值，默认 0 */
	readonly nominalWidthX?: number;
	/** 是不是 CID 字体（带 ROS 标识、charset 里是 CID）。默认 true */
	readonly cidKeyed?: boolean;
	/**
	 * 子字体的个数（只有 CID 字体有）。字形按顺序平均分给各个子字体，每个子字体各有一套私有字典和局部子程序。
	 * 默认 1
	 */
	readonly fdCount?: number;
}

/**
 * 拼一个裸 CFF 字体（没有 TrueType / OpenType 容器，只有 CFF 本身）。
 * 字形程序只有「移动画笔 + 画一条线 + 结束」，没有轮廓；重点是字宽、CID、子字体、局部子程序
 * 这几处的写法要和真实字体一致——读字体、改字体时出问题的地方都在这些结构上。
 *
 * CID 字体按规范要有 FDArray（各个子字体的字典）和 FDSelect（每个字形属于哪个子字体），字宽的基准值
 * 和局部子程序写在子字体的私有字典里；非 CID 字体全字体共用一个私有字典，写在顶层字典里。
 */
export function buildCff(options: CffOptions = {}): Uint8Array {
	const cids = options.cids ?? [0, 100, 300, 205];
	const cidKeyed = options.cidKeyed ?? true;
	const fdCount = cidKeyed ? Math.max(1, options.fdCount ?? 1) : 1;
	const defaultWidthX = options.defaultWidthX ?? 1000;
	const nominalWidthX = options.nominalWidthX ?? 0;

	// 局部子程序：一条线段（横向 1、纵向 1），然后返回（操作符 11）
	const subrsIndex = cffIndex([new ByteWriter().u8(140).u8(140).u8(5).u8(11).toUint8Array()]);

	// 字形程序（Type 2）：[字宽] 横 10 纵 0 rmoveto（21），调用 0 号局部子程序（callsubr = 10），
	// 最后 endchar（14）。callsubr 的操作数是「子程序序号 − 偏置」，只有 1 个子程序时偏置是 107，所以是 -107；
	// -107 超出了两字节能表示的负数范围（-108 起），要用「28 + 16 位」的三字节写法。
	// 0 号字形（.notdef）是空的
	const charstrings = cids.map((_, glyph) => {
		const writer = new ByteWriter();
		if (glyph === 0) {
			writer.u8(14);
			return writer.toUint8Array();
		}
		const written = options.writtenWidths?.[glyph];
		if (written !== undefined) {
			// 255 开头的是 16.16 定点数
			writer.u8(255).u32(Math.round(written * 65536));
		}
		writer
			.u8(255)
			.u32(10 * 65536)
			.u8(255)
			.u32(0)
			.u8(21);
		writer.u8(28).i16(-107).u8(10).u8(14);
		return writer.toUint8Array();
	});

	/**
	 * 私有字典：默认字宽（20）、字宽基准值（21）、局部子程序的位置（19）。
	 * 局部子程序的位置是相对私有字典起点的偏移
	 *
	 * @param privateAt 私有字典在文件里的位置
	 * @param subrsAt 局部子程序 INDEX 在文件里的位置
	 */
	const privateDict = (privateAt: number, subrsAt: number): Uint8Array => {
		const writer = new ByteWriter();
		dictInt(writer, defaultWidthX);
		writer.u8(20);
		dictInt(writer, nominalWidthX);
		writer.u8(21);
		dictInt(writer, subrsAt - privateAt);
		writer.u8(19);
		return writer.toUint8Array();
	};
	/** 子字体字典：只有一条「私有字典的长度和位置」（操作符 18） */
	const fontDict = (privateAt: number): Uint8Array => {
		const writer = new ByteWriter();
		dictInt(writer, PRIVATE_LENGTH);
		dictInt(writer, privateAt);
		writer.u8(18);
		return writer.toUint8Array();
	};

	// 各部分的大小要先知道，才能算出它们在文件里的偏移，写进顶层字典
	const header = new ByteWriter().u8(1).u8(0).u8(4).u8(4).toUint8Array();
	const names = cffIndex([new TextEncoder().encode("TestCff")]);
	const strings = cffIndex([]);
	const gsubrs = cffIndex([]);
	const charStringsIndex = cffIndex(charstrings);
	// charset：格式 0，从 1 号字形起逐个列出 CID。非 CID 字体用预定义的第 0 号 charset，不占空间
	const charsetWriter = new ByteWriter().u8(0);
	if (cidKeyed) {
		for (const cid of cids.slice(1)) {
			charsetWriter.u16(cid);
		}
	}
	const charsetBytes = cidKeyed ? charsetWriter.toUint8Array() : new Uint8Array(0);
	// 字形按顺序平均分给各个子字体（前面的子字体多拿一个）
	const fdOf = (glyph: number): number =>
		Math.min(fdCount - 1, Math.floor((glyph * fdCount) / cids.length));
	// FDSelect：格式 3——若干区间，每个区间一个子字体编号；最后再写一个「结束位置」
	const fdSelectWriter = new ByteWriter().u8(3);
	if (cidKeyed) {
		const ranges: { first: number; fd: number }[] = [];
		for (let glyph = 0; glyph < cids.length; glyph += 1) {
			const fd = fdOf(glyph);
			if (ranges.at(-1)?.fd !== fd) {
				ranges.push({ first: glyph, fd });
			}
		}
		fdSelectWriter.u16(ranges.length);
		for (const range of ranges) {
			fdSelectWriter.u16(range.first).u8(range.fd);
		}
		fdSelectWriter.u16(cids.length);
	}
	const fdSelectBytes = cidKeyed ? fdSelectWriter.toUint8Array() : new Uint8Array(0);
	// 私有字典里三条记录都是「3 字节整数 + 操作符」，长度固定，所以现在就能量出来
	const PRIVATE_LENGTH = privateDict(0, 0).length;
	// FDArray 是一个装着全部子字体字典的 INDEX。各字典长度相同，所以用占位的偏移量就能量出整个 INDEX 的长度。
	// 非 CID 字体没有 FDArray（私有字典写在顶层字典里）
	const fdArrayLength = cidKeyed
		? cffIndex(Array.from({ length: fdCount }, () => fontDict(0))).length
		: 0;

	/**
	 * 各部分在文件里的起始位置。文件里的先后顺序：
	 * 表头 → 名称 INDEX → 顶层字典 INDEX → 字符串 INDEX → 全局子程序 INDEX → [charset] → CharStrings
	 * → [FDSelect → FDArray] → 每个子字体的「私有字典 + 局部子程序」
	 * （方括号里的只有 CID 字体才有）
	 *
	 * @param topDictLength 顶层字典数据的长度。它决定了顶层字典 INDEX 有多长，后面各部分才能各就各位
	 */
	const layout = (topDictLength: number) => {
		const stringsAt = header.length + names.length;
		const topsAt = stringsAt + strings.length;
		const gsubrsAt = topsAt + cffIndex([new Uint8Array(topDictLength)]).length;
		const charsetAt = gsubrsAt + gsubrs.length;
		const charStringsAt = charsetAt + charsetBytes.length;
		const fdSelectAt = charStringsAt + charStringsIndex.length;
		const fdArrayAt = fdSelectAt + fdSelectBytes.length;
		const privatesAt = fdArrayAt + fdArrayLength;
		/** 第 fd 个子字体的私有字典的位置（它的局部子程序紧跟在后面） */
		const privateAt = (fd: number): number =>
			privatesAt + fd * (PRIVATE_LENGTH + subrsIndex.length);
		return { charsetAt, charStringsAt, fdSelectAt, fdArrayAt, privateAt };
	};
	/** 按给定的布局写顶层字典 */
	const topDict = (at: ReturnType<typeof layout>): Uint8Array => {
		const writer = new ByteWriter();
		if (cidKeyed) {
			// ROS：登记处 391、排序名 392、补充号 0（Adobe-GB1-0）
			dictInt(writer, 391);
			dictInt(writer, 392);
			dictInt(writer, 0);
			writer.u8(12).u8(30);
			dictInt(writer, at.charsetAt);
			writer.u8(15); // charset
		} else {
			writer.u8(139); // charset = 0（预定义）
			writer.u8(15);
		}
		dictInt(writer, at.charStringsAt);
		writer.u8(17); // CharStrings
		if (cidKeyed) {
			dictInt(writer, at.fdArrayAt);
			writer.u8(12).u8(36); // FDArray
			dictInt(writer, at.fdSelectAt);
			writer.u8(12).u8(37); // FDSelect
		} else {
			dictInt(writer, PRIVATE_LENGTH);
			dictInt(writer, at.privateAt(0));
			writer.u8(18); // Private
		}
		return writer.toUint8Array();
	};
	// 顶层字典里每个整数都占 3 字节，长度不随偏移值变化。所以先用占位的布局量出字典长度，
	// 再按真实布局算出各部分的偏移，最后写一遍——两遍写出来的长度一定相同
	const topDictLength = topDict(layout(0)).length;
	const at = layout(topDictLength);
	const tops = cffIndex([topDict(at)]);

	const writer = new ByteWriter();
	writer.raw(header).raw(names).raw(tops).raw(strings).raw(gsubrs);
	writer.raw(charsetBytes).raw(charStringsIndex);
	if (cidKeyed) {
		writer.raw(fdSelectBytes);
		writer.raw(cffIndex(Array.from({ length: fdCount }, (_, fd) => fontDict(at.privateAt(fd)))));
	}
	for (let fd = 0; fd < fdCount; fd += 1) {
		writer.raw(privateDict(at.privateAt(fd), at.privateAt(fd) + PRIVATE_LENGTH));
		writer.raw(subrsIndex);
	}
	return writer.toUint8Array();
}

/**
 * 读出 CFF 字体的 charset：每个字形的 CID（下标就是字形序号）。非 CID 字体的 charset 里不是 CID，返回 undefined。
 * 这是一份独立的读法（不经过被测的库），用来核对「改写之后 CID 与字形序号一致」
 */
export function cidsOf(fontFile: Uint8Array): number[] | undefined {
	const file = new DataView(fontFile.buffer, fontFile.byteOffset, fontFile.byteLength);
	const cffAt = [0, 1, 2, 3]
		.map((index) => {
			const at = 12 + index * 16;
			return String.fromCharCode(...fontFile.subarray(at, at + 4)) === "CFF "
				? file.getUint32(at + 8)
				: -1;
		})
		.find((offset) => offset >= 0);
	if (cffAt === undefined) {
		return undefined;
	}
	const view = new DataView(fontFile.buffer, fontFile.byteOffset + cffAt);
	const index = (at: number) => {
		const count = view.getUint16(at);
		const offSize = view.getUint8(at + 2);
		const start = at + 3 + (count + 1) * offSize;
		const offsets = Array.from({ length: count + 1 }, (_, which) => {
			let value = 0;
			for (let digit = 0; digit < offSize; digit += 1) {
				value = value * 256 + view.getUint8(at + 3 + which * offSize + digit);
			}
			return start + value - 1;
		});
		return { count, offsets, end: offsets[count] ?? at };
	};
	const dict = (start: number, end: number): Record<number, number[]> => {
		const entries: Record<number, number[]> = {};
		let operands: number[] = [];
		for (let at = start; at < end; ) {
			const b0 = view.getUint8(at++);
			if (b0 >= 32 && b0 <= 246) operands.push(b0 - 139);
			else if (b0 >= 247 && b0 <= 250) operands.push((b0 - 247) * 256 + view.getUint8(at++) + 108);
			else if (b0 >= 251 && b0 <= 254) operands.push(-(b0 - 251) * 256 - view.getUint8(at++) - 108);
			else if (b0 === 28) {
				operands.push(view.getInt16(at));
				at += 2;
			} else if (b0 === 29) {
				operands.push(view.getInt32(at));
				at += 4;
			} else if (b0 === 30) {
				while (at < end) {
					const digit = view.getUint8(at++);
					if ((digit & 15) === 15 || digit >> 4 === 15) break;
				}
			} else {
				const operator = b0 === 12 ? 1200 + view.getUint8(at++) : b0;
				entries[operator] = operands;
				operands = [];
			}
		}
		return entries;
	};
	const tops = index(index(view.getUint8(2)).end);
	const top = dict(tops.offsets[0] ?? 0, tops.offsets[1] ?? 0);
	if (!top[1230]) {
		return undefined;
	}
	const glyphCount = index(top[17]?.[0] ?? 0).count;
	const cids = [0];
	const charsetAt = top[15]?.[0] ?? 0;
	const format = view.getUint8(charsetAt);
	let at = charsetAt + 1;
	for (let glyph = 1; glyph < glyphCount; ) {
		if (format === 0) {
			cids.push(view.getUint16(at));
			at += 2;
			glyph += 1;
		} else {
			const first = view.getUint16(at);
			at += 2;
			const nLeft = format === 1 ? view.getUint8(at++) : view.getUint16(at);
			if (format === 2) at += 2;
			for (let step = 0; step <= nLeft && glyph < glyphCount; step += 1) {
				cids.push(first + step);
				glyph += 1;
			}
		}
	}
	return cids;
}

// ---------------------------------------------------------------------------
// OpenType 字体（.otf）
// ---------------------------------------------------------------------------

/**
 * 每个字形的步进宽度（字体单位），与 buildCff 写进字形程序的字宽一致：
 * 写了的用「写的值 + 基准值」，没写的用默认字宽
 */
function cffWidths(options: CffOptions): number[] {
	const cids = options.cids ?? [0, 100, 300, 205];
	const defaultWidthX = options.defaultWidthX ?? 1000;
	const nominalWidthX = options.nominalWidthX ?? 0;
	return cids.map((_, glyph) => {
		const written = options.writtenWidths?.[glyph];
		return written === undefined ? defaultWidthX : written + nominalWidthX;
	});
}

/** 拼一个 OpenType 字体（.otf）的选项：CFF 部分同 buildCff，外加字体自带的字符对照表 */
export interface OtfOptions extends CffOptions {
	/** 字符 → 字形序号。正常的 .otf 都自带 cmap，不靠文档的字形变换表 */
	readonly cmap: ReadonlyMap<number, number>;
}

/**
 * 拼一个 OpenType 字体（.otf）：CFF 轮廓 + sfnt 容器，各张表是齐的（普通 .otf 文件都是这个形态）。
 * 版式软件嵌进文档的 CFF 轮廓字体有两种形态：这种带容器的，和 buildCff 那种裸的
 */
export function buildOtf(options: OtfOptions): Uint8Array {
	const widths = cffWidths(options);
	return assembleFont(
		tagNumber("OTTO"),
		new Map<string, Uint8Array>([
			["CFF ", buildCff(options)],
			["OS/2", os2Table()],
			["cmap", cmapTable(options.cmap)],
			["head", headTable(1000, 0)],
			["hhea", hheaTable(800, -200, widths)],
			["hmtx", hmtxTable(widths)],
			// CFF 轮廓的字体用 0.5 版的 maxp：只有字形个数
			["maxp", new ByteWriter().u32(0x00005000).u16(widths.length).toUint8Array()],
			["name", nameTable("TestOtf")],
			["post", postTable()],
		]),
	);
}

// ---------------------------------------------------------------------------
// 字体集合
// ---------------------------------------------------------------------------

/**
 * 把几个字体文件装进一个字体集合（.ttc）。
 *
 * .ttc 与普通字体的区别只有一处：表记录里的偏移是「从 .ttc 文件开头算起」的绝对值。
 * 所以这里不能把各个字体文件原样拼在一起，要把表数据搬到新位置并改写偏移
 * （与 src/render/fontCollection.ts 读到的那种真实文件结构一致）。
 */
export function buildTtc(fonts: readonly Uint8Array[]): Uint8Array {
	const faces = fonts.map((font) => {
		const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
		const tables: { tag: number; checksum: number; data: Uint8Array }[] = [];
		for (let index = 0, count = view.getUint16(4, false); index < count; index += 1) {
			const at = 12 + index * 16;
			const offset = view.getUint32(at + 8, false);
			const length = view.getUint32(at + 12, false);
			tables.push({
				tag: view.getUint32(at, false),
				checksum: view.getUint32(at + 4, false),
				data: font.subarray(offset, offset + length),
			});
		}
		return {
			version: view.getUint32(0, false),
			searchRange: view.getUint16(6, false),
			entrySelector: view.getUint16(8, false),
			rangeShift: view.getUint16(10, false),
			tables,
		};
	});

	const headerSize = 12 + faces.length * 4;
	// 各个字体面的表目录依次排在文件头之后，表数据放在所有目录之后
	const directoryOffsets: number[] = [];
	let cursor = headerSize;
	for (const face of faces) {
		directoryOffsets.push(cursor);
		cursor += 12 + face.tables.length * 16;
	}
	// 表数据的位置：先算好每张表放在哪里，再统一写
	const tableOffsets: number[][] = [];
	for (const face of faces) {
		const offsets: number[] = [];
		for (const table of face.tables) {
			cursor = (cursor + 3) & ~3;
			offsets.push(cursor);
			cursor += table.data.length;
		}
		tableOffsets.push(offsets);
	}
	const out = new Uint8Array(cursor);
	const view = new DataView(out.buffer);
	// 文件头："ttcf"、版本 1、字体面个数、各个面的偏移
	view.setUint32(0, tagNumber("ttcf"), false);
	view.setUint32(4, 0x00010000, false);
	view.setUint32(8, faces.length, false);
	for (const [index, offset] of directoryOffsets.entries()) {
		view.setUint32(12 + index * 4, offset, false);
	}
	for (const [faceIndex, face] of faces.entries()) {
		const start = directoryOffsets[faceIndex] ?? 0;
		view.setUint32(start, face.version, false);
		view.setUint16(start + 4, face.tables.length, false);
		view.setUint16(start + 6, face.searchRange, false);
		view.setUint16(start + 8, face.entrySelector, false);
		view.setUint16(start + 10, face.rangeShift, false);
		for (const [tableIndex, table] of face.tables.entries()) {
			const at = start + 12 + tableIndex * 16;
			view.setUint32(at, table.tag, false);
			view.setUint32(at + 4, table.checksum, false);
			view.setUint32(at + 8, tableOffsets[faceIndex]?.[tableIndex] ?? 0, false);
			view.setUint32(at + 12, table.data.length, false);
			out.set(table.data, tableOffsets[faceIndex]?.[tableIndex] ?? 0);
		}
	}
	return out;
}
