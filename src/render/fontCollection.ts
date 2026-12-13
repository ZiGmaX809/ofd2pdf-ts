/**
 * 从字体集合（.ttc）里取出一个字体面，重新拼成单个字体（.ttf / .otf）。
 *
 * ## 为什么需要
 *
 * 系统里的中文字体经常是字体集合：macOS 的宋体是 Songti.ttc（简体/繁体 × 多个字重），
 * Windows 的宋体是 simsun.ttc。一个 .ttc 文件里装着好几个「字体面」，它们共用一部分表数据。
 * 而 PDF 只能嵌入单个字体，pdf-lib 的嵌入接口也只认单个的 TTF / OTF。
 * 所以要在嵌入之前，把选中的那个字体面连同它用到的表数据复制出来，拼成一个独立的字体文件。
 *
 * ## .ttc 的结构
 *
 *   偏移 0   "ttcf"                     ← 文件标识
 *   偏移 4   版本号（1 或 2）
 *   偏移 8   字体面个数 N
 *   偏移 12   N 个 4 字节偏移，每个指向一个字体面的表目录
 *   ……       各个字体面的「表目录 + 表数据」
 *
 * 每个字体面的开头与普通 TTF / OTF 完全一样：4 字节的格式号、2 字节的表个数、6 字节的索引参数，
 * 然后是每个表一条 16 字节的记录（标签、校验和、偏移、长度）。
 * 区别只有一处：**表记录里的偏移是从 .ttc 文件开头算起的绝对位置**，
 * 而不是像普通字体那样从字体开头算。所以提取时不能直接拷贝表目录，要把表数据搬到新位置并改写偏移。
 *
 * ## 选哪个字体面
 *
 * 先按字体家族名匹配（见 FAMILY_ALIASES，照顾简体/繁体/英文三种写法），
 * 匹配上之后再优先挑「常规体」（名字里带 Regular / 标准 / Roman 等），
 * 避免用黑体、粗体之类的字面去顶替正文。一个都没匹配上时也按这个规则挑一个常规体。
 */
interface TableRecord {
	/** 4 个字符的表标签，例如 "glyf"、"CFF " */
	readonly tag: string;
	/** 原文件里的校验和（重新拼装时我们自己重算，这里只用来读结构） */
	readonly checksum: number;
	/** 表数据在原文件里的绝对偏移 */
	readonly offset: number;
	readonly length: number;
}

/** 一个字体面的结构信息（还没复制表数据） */
interface FaceInfo {
	readonly index: number;
	/** sfnt 格式号：0x00010000（TrueType）、"OTTO"（CFF 轮廓）、"true" */
	readonly sfntVersion: number;
	readonly tables: readonly TableRecord[];
	/** name 表里的字串（家族名、全名、PostScript 名等），用于挑选字体面 */
	readonly names: readonly string[];
}

/**
 * 常见中文字体的不同写法：简体、繁体、英文名。
 * 用户说「宋体」，而 macOS 的字体里写的是「宋體-簡」，直接比较字符串是对不上的。
 */
const FAMILY_ALIASES: readonly (readonly string[])[] = [
	["宋体", "宋體", "songti", "simsun", "stsong"],
	["仿宋", "fangsong", "stfangsong", "simfang"],
	["楷体", "楷體", "kaiti", "stkaiti", "simkai"],
	["黑体", "黑體", "heiti", "stheiti", "simhei"],
	["微软雅黑", "微軟雅黑", "microsoftyahei", "msyh"],
	["新宋体", "nsimsun"],
	["等线", "dengxian"],
	["思源黑体", "思源黑體", "sourcehansans", "notosanscjk"],
	["思源宋体", "思源宋體", "sourcehanserif", "notoserifcjk"],
];

/** 名字里带这些词的字体面是「常规体」，正文优先用它 */
const REGULAR_HINTS: readonly string[] = [
	"regular",
	"标准",
	"標準",
	"常规",
	"常規",
	"roman",
	"normal",
	"book",
];

/** 去掉空白和常见标点，统一小写，方便比较「宋体」和「宋 體」这类写法差异 */
function normalizeName(text: string): string {
	return text.toLowerCase().replace(/[\s\-_·.,()（）]/gu, "");
}

/** 把用户给的字体名换成一组等价的写法（见 FAMILY_ALIASES）；认不出来的就用它自己 */
function variantsOf(family: string): readonly string[] {
	const wanted = normalizeName(family);
	for (const group of FAMILY_ALIASES) {
		const normalized = group.map(normalizeName);
		if (normalized.some((alias) => wanted.includes(alias) || alias.includes(wanted))) {
			return normalized;
		}
	}
	return wanted === "" ? [] : [wanted];
}

/** 读 4 个字节的表标签（只用于比较，不做编码转换） */
function tagAt(bytes: Uint8Array, offset: number): string {
	return String.fromCharCode(
		bytes[offset] ?? 0,
		bytes[offset + 1] ?? 0,
		bytes[offset + 2] ?? 0,
		bytes[offset + 3] ?? 0,
	);
}

/** 把标签转成无符号整数，用于按规范要求的「标签升序」排列表记录 */
function tagNumber(tag: string): number {
	let value = 0;
	for (let index = 0; index < 4; index += 1) {
		value = value * 256 + (tag.charCodeAt(index) || 0);
	}
	return value;
}

/** 读一个字体面的结构信息；结构不合法时返回 undefined */
function readFace(bytes: Uint8Array, faceOffset: number, index: number): FaceInfo | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const length = bytes.byteLength;
	if (faceOffset < 0 || faceOffset + 12 > length) {
		return undefined;
	}
	const sfntVersion = view.getUint32(faceOffset, false);
	// 只认 PDF 能嵌入的三种：TrueType 轮廓、CFF 轮廓、旧式 "true"
	const isSfnt =
		sfntVersion === 0x00010000 ||
		sfntVersion === tagNumber("OTTO") ||
		sfntVersion === tagNumber("true");
	const tableCount = view.getUint16(faceOffset + 4, false);
	if (!isSfnt || tableCount === 0 || tableCount > 512) {
		return undefined;
	}
	const directoryEnd = faceOffset + 12 + tableCount * 16;
	if (directoryEnd > length) {
		return undefined;
	}
	const tables: TableRecord[] = [];
	for (let tableIndex = 0; tableIndex < tableCount; tableIndex += 1) {
		const at = faceOffset + 12 + tableIndex * 16;
		const record: TableRecord = {
			tag: tagAt(bytes, at),
			checksum: view.getUint32(at + 4, false),
			offset: view.getUint32(at + 8, false),
			length: view.getUint32(at + 12, false),
		};
		// 表数据必须完整落在文件里：越界的记录说明文件坏了
		if (record.offset + record.length > length) {
			return undefined;
		}
		tables.push(record);
	}
	const nameTable = tables.find((table) => table.tag === "name");
	return {
		index,
		sfntVersion,
		tables,
		names: nameTable ? readNames(bytes, nameTable) : [],
	};
}

/**
 * 读 name 表里的字体名（家族名、全名、PostScript 名等）。
 * 只解析格式 0（最常见的格式）；Windows / Unicode 平台的字符串是 UTF-16BE，Mac 平台按单字节读。
 */
function readNames(bytes: Uint8Array, table: TableRecord): string[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const base = table.offset;
	const end = table.offset + table.length;
	if (base + 6 > end) {
		return [];
	}
	const count = view.getUint16(base + 2, false);
	const stringOffset = base + view.getUint16(base + 4, false);
	const names: string[] = [];
	for (let index = 0; index < count && index < 512; index += 1) {
		const record = base + 6 + index * 12;
		if (record + 12 > end) {
			break;
		}
		const platform = view.getUint16(record, false);
		const nameId = view.getUint16(record + 6, false);
		// 只关心字体名：1 家族名、4 全名、6 PostScript 名、16/17 排版用的家族名与子名
		if (![1, 4, 6, 16, 17].includes(nameId)) {
			continue;
		}
		const length = view.getUint16(record + 8, false);
		const offset = stringOffset + view.getUint16(record + 10, false);
		if (length === 0 || offset + length > end) {
			continue;
		}
		const text =
			platform === 0 || platform === 2 || platform === 3
				? decodeUtf16Be(bytes, offset, length)
				: decodeLatin1(bytes, offset, length);
		if (text !== "") {
			names.push(text);
		}
	}
	return names;
}

/** UTF-16BE → 字符串（name 表里 Windows / Unicode 平台的写法） */
function decodeUtf16Be(bytes: Uint8Array, offset: number, length: number): string {
	let text = "";
	for (let at = offset; at + 1 < offset + length; at += 2) {
		text += String.fromCharCode(((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0));
	}
	return text;
}

/** 单字节 → 字符串（name 表里 Mac 平台的写法；中文名不会走这里，够用） */
function decodeLatin1(bytes: Uint8Array, offset: number, length: number): string {
	let text = "";
	for (let at = offset; at < offset + length; at += 1) {
		text += String.fromCharCode(bytes[at] ?? 0);
	}
	return text;
}

/**
 * 从候选字体面里挑一个：
 * 名字匹配目标字体族的优先（+2），其次是常规体（+1），同分取序号靠前的。
 */
function chooseFace(faces: readonly FaceInfo[], wantedFamily: string): FaceInfo {
	const first = faces[0];
	if (!first) {
		// 调用方保证至少有一个字体面；这里只是让类型检查通过
		throw new Error("字体集合里没有可用的字体面");
	}
	const variants = variantsOf(wantedFamily);
	let best = first;
	let bestScore = -1;
	for (const face of faces) {
		const normalizedNames = face.names.map(normalizeName);
		const matches = variants.some((variant) =>
			normalizedNames.some((name) => variant.length >= 2 && name.includes(variant)),
		);
		const regular = normalizedNames.some((name) =>
			REGULAR_HINTS.some((hint) => name.includes(normalizeName(hint))),
		);
		const score = (matches ? 2 : 0) + (regular ? 1 : 0);
		if (score > bestScore) {
			best = face;
			bestScore = score;
		}
	}
	return best;
}

/** 一个 4 字节对齐的数值 */
function align4(value: number): number {
	return (value + 3) & ~3;
}

/** 一段数据的校验和：按 4 字节大端求和（末尾不足 4 字节的补 0） */
function checksumOf(bytes: Uint8Array, offset: number, length: number): number {
	let sum = 0;
	const end = offset + length;
	let at = offset;
	while (at + 4 <= end) {
		sum =
			(sum +
				(((bytes[at] ?? 0) << 24) |
					((bytes[at + 1] ?? 0) << 16) |
					((bytes[at + 2] ?? 0) << 8) |
					(bytes[at + 3] ?? 0))) >>>
			0;
		at += 4;
	}
	if (at < end) {
		let tail = 0;
		for (let shift = 24; at < end; at += 1, shift -= 8) {
			tail |= (bytes[at] ?? 0) << shift;
		}
		sum = (sum + tail) >>> 0;
	}
	return sum >>> 0;
}

/**
 * 把一个字体面重新拼成独立的字体文件。
 *
 * 做法：新文件 = 字体头 + 表目录 + 各个表的数据（4 字节对齐）。
 * 表数据按标签升序排列（规范要求），所有偏移重写；校验和与 head 里的 checkSumAdjustment 重新计算，
 * 保证输出的字体文件在严格校验下也是合法的。
 */
function assembleFace(bytes: Uint8Array, face: FaceInfo): Uint8Array {
	// 按标签升序排列（规范要求），相同标签的记录去重（保留第一条）
	const seen = new Set<string>();
	const tables = [...face.tables]
		.sort((left, right) => tagNumber(left.tag) - tagNumber(right.tag))
		.filter((table) => {
			if (seen.has(table.tag)) {
				return false;
			}
			seen.add(table.tag);
			return true;
		});
	const headerSize = 12 + tables.length * 16;
	// 先算好每张表在新文件里的位置
	const placements = new Map<string, number>();
	let dataOffset = align4(headerSize);
	for (const table of tables) {
		placements.set(table.tag, dataOffset);
		dataOffset = align4(dataOffset + table.length);
	}
	const out = new Uint8Array(dataOffset);
	const view = new DataView(out.buffer);
	view.setUint32(0, face.sfntVersion, false);
	view.setUint16(4, tables.length, false);
	// sfnt 头的三个索引参数：记录个数是 2 的几次方、每条记录 16 字节
	const power = Math.floor(Math.log2(tables.length));
	const searchRange = 16 * 2 ** power;
	view.setUint16(6, searchRange, false);
	view.setUint16(8, power, false);
	view.setUint16(10, tables.length * 16 - searchRange, false);
	// 先把表数据搬过去，再写目录（目录里的校验和要用搬过去之后的字节算）
	for (const table of tables) {
		const at = placements.get(table.tag) ?? 0;
		out.set(bytes.subarray(table.offset, table.offset + table.length), at);
	}
	const headAt = placements.get("head");
	// head 表的 checkSumAdjustment 字段（head 的第 8 字节起）参与全文件校验，规范要求算校验和时先置 0
	if (headAt !== undefined) {
		view.setUint32(headAt + 8, 0, false);
	}
	for (const [index, table] of tables.entries()) {
		// 表目录紧跟在 12 字节的 sfnt 文件头之后
		const at = 12 + index * 16;
		const dataAt = placements.get(table.tag) ?? 0;
		view.setUint32(at, tagNumber(table.tag), false);
		view.setUint32(at + 4, checksumOf(out, dataAt, table.length), false);
		view.setUint32(at + 8, dataAt, false);
		view.setUint32(at + 12, table.length, false);
	}
	// 全文件校验：补上 checkSumAdjustment，让整个文件的校验和等于规范规定的常数
	if (headAt !== undefined) {
		const adjustment = (0xb1b0afba - checksumOf(out, 0, out.length)) >>> 0;
		view.setUint32(headAt + 8, adjustment, false);
	}
	return out;
}

/**
 * 从字体集合（.ttc）里取出一个字体面，返回独立字体文件的字节。
 *
 * @param bytes 字体集合文件的字节
 * @param wantedFamily 想要的字体家族，例如「宋体」「仿宋」；匹配不上时挑常规体
 * @returns 单个字体（TTF / OTF）的字节；不是字体集合、或者结构读不出来时返回 undefined
 */
export function extractFaceFromCollection(
	bytes: Uint8Array,
	wantedFamily = "",
): Uint8Array | undefined {
	if (bytes.byteLength < 16 || tagAt(bytes, 0) !== "ttcf") {
		return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = view.getUint32(4, false);
	// 版本 1 和 2 的头部只差后面多出来的 DSIG 信息，字体面偏移的位置一样
	if (version !== 0x00010000 && version !== 0x00020000) {
		return undefined;
	}
	const count = view.getUint32(8, false);
	// 字体面个数：规范里没有上限，但超出合理范围的一定是坏文件
	if (count === 0 || count > 1024 || 12 + count * 4 > bytes.byteLength) {
		return undefined;
	}
	const faces: FaceInfo[] = [];
	for (let index = 0; index < count; index += 1) {
		const faceOffset = view.getUint32(12 + index * 4, false);
		const face = readFace(bytes, faceOffset, index);
		if (face) {
			faces.push(face);
		}
	}
	if (faces.length === 0) {
		return undefined;
	}
	try {
		return assembleFace(bytes, chooseFace(faces, wantedFamily));
	} catch {
		// 结构看似合法、实际越界之类的坏文件：统一当作「提取不出来」
		return undefined;
	}
}
