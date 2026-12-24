/**
 * 给「不完整的内嵌字体」补表。
 *
 * ## 背景
 *
 * 版式软件往文档里嵌字体时，为了省体积通常只嵌一个子集，并且只保留画字形必需的表，
 * 省掉 cmap（字符 → 字形编号的对照表）、post、name 这些表。字符怎么对应到字形，
 * 改由页面内容里的 CGTransform 逐字写明（对照关系的收集见 parse/glyphMap.ts）。
 *
 * 这样的字体「能画，但没法当字体用」：浏览器和 pdf-lib 都要靠 cmap 把文字变成字形，
 * 没有 cmap 就只能显示成空白或者直接报错。
 *
 * ## 做法
 *
 * 把 CGTransform 给出的对照关系做成一张标准的 cmap 表，补进字体文件。
 * 字体如果自带 cmap，先读出来，再让 CGTransform 的对照覆盖上去（文档里写明的以文档为准）。
 * 同时补上 post、name 两张基础表（pdf-lib 读字体的名称、倾斜角度时需要）。
 * 补完之后的字体文件与普通字体无异，SVG 和 PDF 两条链路都可以照常处理。
 *
 * ## 这个模块认两种文件
 *
 *   - TrueType / OpenType 共用的 sfnt 容器（文件头 + 表目录 + 各张表的数据）：按上面的做法补表；
 *   - 裸 CFF（只有字形数据、没有容器）：包一层 sfnt 外壳，再补表。
 *
 * 字体集合（.ttc）、压缩过的 woff 不处理：原样返回，由调用方按「字体用不了」处理。
 *
 * 另有一个只给 PDF 链路用的函数 makeCffCharsetIdentity：裁剪过的 CID 字体，要让它的 CID 与字形序号一致
 * （原因见该函数的说明）。
 *
 * 参考规范：OpenType Specification 的 "File Organization" 与 "cmap" 两章。
 */

/** 字体文件里的一张表在文件里的位置（表目录里的一条记录） */
interface SfntTable {
	/** 表名，正好 4 个 ASCII 字符，例如 "cmap"、"glyf"、"head" */
	readonly tag: string;
	/** 这张表的校验和（文件里原有的值） */
	readonly checksum: number;
	/** 表数据在文件里的起始偏移 */
	readonly offset: number;
	/** 表数据的长度（不含末尾的对齐填充） */
	readonly length: number;
}

/** 用来组装新表的字节缓冲：在一段新内存上按大端写入 */
class Writer {
	readonly bytes: Uint8Array;
	readonly #view: DataView;
	#at = 0;

	constructor(length: number) {
		this.bytes = new Uint8Array(length);
		this.#view = new DataView(this.bytes.buffer);
	}

	/** 写入位置 */
	get position(): number {
		return this.#at;
	}

	uint8(value: number): this {
		this.#view.setUint8(this.#at, value & 0xff);
		this.#at += 1;
		return this;
	}

	uint16(value: number): this {
		this.#view.setUint16(this.#at, value & 0xffff, false);
		this.#at += 2;
		return this;
	}

	/** 按有符号 16 位写入（取值的低 16 位与无符号写法相同，这里只是让调用处的意图更清楚） */
	int16(value: number): this {
		return this.uint16(value);
	}

	uint32(value: number): this {
		this.#view.setUint32(this.#at, value >>> 0, false);
		this.#at += 4;
		return this;
	}

	/** 在指定的绝对位置写一个 32 位数（不动当前写入位置） */
	uint32At(at: number, value: number): void {
		this.#view.setUint32(at, value >>> 0, false);
	}

	/** 拷贝一段字节 */
	write(data: Uint8Array): this {
		this.bytes.set(data, this.#at);
		this.#at += data.byteLength;
		return this;
	}

	/** 用 0 填充到 length 指定的长度 */
	padTo(length: number): this {
		while (this.#at < length) {
			this.uint8(0);
		}
		return this;
	}
}

/** 把 4 个字节当成 ASCII 字符串读出来（读不了的字符显示成问号） */
function readTag(bytes: Uint8Array, at: number): string {
	let tag = "";
	for (let index = 0; index < 4; index++) {
		const code = bytes[at + index] ?? 0;
		tag += code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : "?";
	}
	return tag;
}

/** readTag 的反操作：把 4 个字符的表名写回 4 个字节（当成 32 位整数） */
function tagToUint32(tag: string): number {
	return (
		[0, 1, 2, 3].reduce((value, index) => (value << 8) | (tag.charCodeAt(index) & 0xff), 0) >>> 0
	);
}

/** 给一段字节建立大端读写视图 */
function viewOf(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * 文件头是不是 sfnt 容器的版本标记。
 * 认的三种：0x00010000（TrueType）、"true"（苹果）、"OTTO"（CFF 轮廓）——与 fontkit 认的一致
 */
function isSfntVersion(bytes: Uint8Array): boolean {
	// 0x00010000 里有不可见字节，不能经过 readTag（它会把读不了的字符换成问号），所以直接按整数比较
	const version = viewOf(bytes).getUint32(0, false);
	return (
		version === 0x00010000 || version === tagToUint32("true") || version === tagToUint32("OTTO")
	);
}

/**
 * 读出字体文件的表目录。
 * 文件太短、文件头不是字体的版本标记、表目录越界、某张表超出了文件范围时返回 undefined
 * （说明不是能修的文件：已损坏，或者是不认识的格式，例如字体集合 .ttc、压缩的 woff）。
 * 读字体的 PostScript 名（见 fontName.ts）也用它来找 name 表
 */
export function readTables(bytes: Uint8Array): SfntTable[] | undefined {
	if (bytes.byteLength < 12) {
		return undefined;
	}
	if (!isSfntVersion(bytes)) {
		return undefined;
	}
	const view = viewOf(bytes);
	const count = view.getUint16(4, false);
	if (12 + count * 16 > bytes.byteLength) {
		return undefined;
	}
	const tables: SfntTable[] = [];
	for (let index = 0; index < count; index++) {
		const at = 12 + index * 16;
		const offset = view.getUint32(at + 8, false);
		const length = view.getUint32(at + 12, false);
		if (offset + length > bytes.byteLength) {
			return undefined;
		}
		tables.push({
			tag: readTag(bytes, at),
			checksum: view.getUint32(at + 4, false),
			offset,
			length,
		});
	}
	return tables;
}

/**
 * 字体文件里有哪些表（表名列表）。
 * 文件不是单个字体的 TrueType / OpenType 时返回 undefined。
 */
export function fontTableTags(bytes: Uint8Array): readonly string[] | undefined {
	return readTables(bytes)?.map((table) => table.tag);
}

// ---------------------------------------------------------------------------
// 读 cmap
// ---------------------------------------------------------------------------

/**
 * 读出一张 cmap 表里的全部「字符 → 字形编号」对照。
 * 只认最常见的 4 种子表格式（0、4、6、12）。内容越界、格式不认识时返回已经读到的部分（可能是空表）。
 */
function readCmap(bytes: Uint8Array, table: SfntTable): Map<number, number> {
	const view = viewOf(bytes);
	const base = table.offset;
	const end = table.offset + table.length;
	const mapping = new Map<number, number>();
	try {
		// 一张 cmap 里可以有好几个子表（给不同平台用的），挑信息最全的那一个：
		// Windows 的 (3, 10) 和跨平台的 (0, 4~6) 能表示全部 Unicode；其余的只能表示基本区（BMP）
		const count = view.getUint16(base + 2, false);
		let best: { score: number; at: number } | undefined;
		for (let index = 0; index < count; index++) {
			const record = base + 4 + index * 8;
			const platform = view.getUint16(record, false);
			const encoding = view.getUint16(record + 2, false);
			const offset = view.getUint32(record + 4, false);
			const full =
				(platform === 3 && encoding === 10) || (platform === 0 && encoding >= 4 && encoding <= 6);
			const partial = (platform === 3 && encoding === 1) || (platform === 0 && encoding <= 3);
			const score = full ? 2 : partial ? 1 : -1;
			if (score > (best?.score ?? -1) && offset < table.length) {
				best = { score, at: base + offset };
			}
		}
		if (!best) {
			return mapping;
		}
		const at = best.at;
		const format = view.getUint16(at, false);
		// 子表的长度：格式 12 里是 32 位（它可能有上万个分组），其余格式里是 16 位
		const length = format === 12 ? view.getUint32(at + 4, false) : view.getUint16(at + 2, false);
		const tableEnd = Math.min(end, at + length);
		const glyphAt = (position: number): number =>
			position + 2 <= tableEnd ? view.getUint16(position, false) : 0;

		if (format === 0) {
			// 格式 0：256 个字节，字节下标就是字符编码，内容是字形编号
			for (let code = 0; code < 256; code++) {
				const glyph = at + 6 + code < tableEnd ? view.getUint8(at + 6 + code) : 0;
				if (glyph !== 0) {
					mapping.set(code, glyph);
				}
			}
		} else if (format === 6) {
			// 格式 6：从 firstCode 起连续 entryCount 个字符，依次对应 glyphIdArray 里的字形编号
			const firstCode = view.getUint16(at + 6, false);
			const entryCount = view.getUint16(at + 8, false);
			for (let index = 0; index < entryCount; index++) {
				const glyph = glyphAt(at + 10 + index * 2);
				if (glyph !== 0) {
					mapping.set(firstCode + index, glyph);
				}
			}
		} else if (format === 4) {
			// 格式 4：把基本区的字符分成若干「段」，每段里的字符用同一个公式算出字形编号
			const segmentCount = view.getUint16(at + 6, false) / 2;
			const endCode = at + 14;
			const startCode = endCode + 2 + segmentCount * 2;
			const idDelta = startCode + segmentCount * 2;
			const idRangeOffset = idDelta + segmentCount * 2;
			for (let segment = 0; segment < segmentCount; segment++) {
				const start = view.getUint16(startCode + segment * 2, false);
				const stop = view.getUint16(endCode + segment * 2, false);
				const delta = view.getUint16(idDelta + segment * 2, false);
				const rangeOffset = view.getUint16(idRangeOffset + segment * 2, false);
				// 防御：有的字体把段的起止写反了，按空段处理
				if (stop < start || stop - start > 0xffff) {
					continue;
				}
				for (let code = start; code <= stop; code++) {
					let glyph: number;
					if (rangeOffset === 0) {
						glyph = (code + delta) & 0xffff;
					} else {
						// 字形编号不按公式算，而是存在 glyphIndexArray 里，偏移量相对当前这一项
						const entry = idRangeOffset + segment * 2 + rangeOffset + (code - start) * 2;
						glyph = glyphAt(entry);
						if (glyph !== 0) {
							glyph = (glyph + delta) & 0xffff;
						}
					}
					// 0 表示没有对应的字形；0xFFFF 是格式规定必须存在的「结束标记」，不是真的字符
					if (glyph !== 0 && code !== 0xffff) {
						mapping.set(code, glyph);
					}
				}
			}
		} else if (format === 12) {
			// 格式 12：按「分组」表示，每组是从 startCharCode 到 endCharCode 的连续字符，
			// 字形编号从 startGlyphID 起依次加一。能表示基本区以外的字符（生僻字、 emoji 等）
			const groupCount = view.getUint32(at + 12, false);
			for (let group = 0; group < groupCount; group++) {
				const atGroup = at + 16 + group * 12;
				if (atGroup + 12 > tableEnd) {
					break;
				}
				const start = view.getUint32(atGroup, false);
				const stop = view.getUint32(atGroup + 4, false);
				const firstGlyph = view.getUint32(atGroup + 8, false);
				for (let code = start; code <= stop; code++) {
					const glyph = firstGlyph + (code - start);
					if (glyph !== 0 && glyph <= 0xffff) {
						mapping.set(code, glyph);
					}
				}
			}
		}
	} catch {
		// 读到文件外面去了：保留已经读到的部分
	}
	return mapping;
}

// ---------------------------------------------------------------------------
// 组装 cmap / post / name
// ---------------------------------------------------------------------------

/** 一条有效的对照：字符编码在 Unicode 范围内，字形编号不是 0（0 表示「没有字形」） */
function isValidEntry(codePoint: number, glyph: number): boolean {
	return (
		Number.isInteger(codePoint) &&
		codePoint >= 0 &&
		codePoint <= 0x10ffff &&
		codePoint !== 0xffff &&
		Number.isInteger(glyph) &&
		glyph > 0 &&
		glyph <= 0xffff
	);
}

/**
 * 组装只表示基本区字符的子表（格式 4）。
 * 把字符按「连续、且字形编号与字符编码的差值不变」归成一段一段，每段只记起点、终点和那个差值。
 * points 必须已按字符编码升序排好。
 */
function buildCmapFormat4(points: readonly (readonly [number, number])[]): Uint8Array {
	interface Segment {
		start: number;
		end: number;
		delta: number;
	}
	const segments: Segment[] = [];
	for (const [code, glyph] of points) {
		const delta = (glyph - code) & 0xffff;
		const last = segments.at(-1);
		if (last && code === last.end + 1 && delta === last.delta) {
			last.end = code;
		} else {
			segments.push({ start: code, end: code, delta });
		}
	}
	// 规定必须有一段 0xFFFF ~ 0xFFFF，作为「字符不在这张表里」时的结束标记
	segments.push({ start: 0xffff, end: 0xffff, delta: 1 });

	const count = segments.length;
	const largestPowerOfTwo = 2 ** Math.floor(Math.log2(count));
	const writer = new Writer(16 + count * 8);
	writer
		.uint16(4)
		.uint16(16 + count * 8)
		.uint16(0)
		.uint16(count * 2)
		.uint16(largestPowerOfTwo * 2)
		.uint16(Math.log2(largestPowerOfTwo))
		.uint16(count * 2 - largestPowerOfTwo * 2);
	for (const segment of segments) {
		writer.uint16(segment.end);
	}
	writer.uint16(0);
	for (const segment of segments) {
		writer.uint16(segment.start);
	}
	for (const segment of segments) {
		writer.int16(segment.delta);
	}
	// idRangeOffset 数组：全部段都用「差值」表示字形编号，不需要 glyphIndexArray，所以每一项都是 0
	for (let index = 0; index < count; index += 1) {
		writer.uint16(0);
	}
	// 子表长度要是 4 的倍数，在文件里才好对齐
	return writer.padTo(Math.ceil(writer.position / 4) * 4).bytes;
}

/**
 * 组装能表示全部 Unicode 的子表（格式 12）。
 * 把「连续字符依次对应连续字形编号」的对照归成一组，每组只记起点、终点和起始字形编号。
 * points 必须已按字符编码升序排好。
 */
function buildCmapFormat12(points: readonly (readonly [number, number])[]): Uint8Array {
	interface Group {
		start: number;
		end: number;
		firstGlyph: number;
	}
	const groups: Group[] = [];
	for (const [code, glyph] of points) {
		const last = groups.at(-1);
		if (last && code === last.end + 1 && glyph === last.firstGlyph + (code - last.start)) {
			last.end = code;
		} else {
			groups.push({ start: code, end: code, firstGlyph: glyph });
		}
	}
	const writer = new Writer(16 + groups.length * 12);
	writer
		.uint16(12)
		.uint16(0)
		.uint32(16 + groups.length * 12)
		.uint32(0)
		.uint32(groups.length);
	for (const group of groups) {
		writer.uint32(group.start).uint32(group.end).uint32(group.firstGlyph);
	}
	return writer.bytes;
}

/** 组装一张完整的 cmap 表：同时提供基本区（给老软件）和全 Unicode（给现代软件）两种子表 */
function buildCmap(mapping: ReadonlyMap<number, number>): Uint8Array {
	const points = [...mapping]
		.filter(([code, glyph]) => isValidEntry(code, glyph))
		.sort((left, right) => left[0] - right[0]);
	const format4 = buildCmapFormat4(points.filter(([code]) => code <= 0xffff));
	const format12 = buildCmapFormat12(points);
	// 表头 4 字节 + 两条「编码记录」（每条 8 字节），之后是两个子表
	const headerLength = 4 + 8 * 2;
	const writer = new Writer(headerLength + format4.byteLength + format12.byteLength);
	writer.uint16(0).uint16(2);
	// (3, 1)：Windows、基本区； (3, 10)：Windows、全 Unicode
	writer.uint16(3).uint16(1).uint32(headerLength);
	writer
		.uint16(3)
		.uint16(10)
		.uint32(headerLength + format4.byteLength);
	return writer.write(format4).write(format12).bytes;
}

/**
 * 组装 post 表（版本 3.0，不带字形名字）。
 * pdf-lib 嵌入字体时要从里面读倾斜角度、判断是不是等宽字体。
 */
function buildPost(): Uint8Array {
	return new Writer(32)
		.uint32(0x00030000) // 版本号 3.0
		.uint32(0) // 倾斜角度（固定小数，0 表示正体）
		.int16(-100) // 下划线位置
		.int16(50) // 下划线粗细
		.uint32(0) // 是不是等宽字体：否
		.uint32(0)
		.uint32(0)
		.uint32(0)
		.uint32(0).bytes; // 四个内存用量字段：现代字体都填 0
}

/**
 * 把字体名整理成合法的 PostScript 名：只能用 ASCII 可见字符，不能有空格、括号、斜杠这类特殊符号，最长 63 个字符。
 * pdf-lib 用它作为 PDF 里字体资源的名字。
 */
function toPostscriptName(name: string): string {
	const cleaned = name
		.replace(/[^\x21-\x7e]/g, "-")
		.replace(/[[\](){}<>/%\\]/g, "-")
		.slice(0, 63);
	return cleaned.length > 0 ? cleaned : "EmbeddedFont";
}

/**
 * 组装 name 表：字体名、PostScript 名（都是 Windows 平台的英文名记录）。
 * pdf-lib 从里面读字体的 PostScript 名。
 */
function buildName(fontName: string): Uint8Array {
	const postscriptName = toPostscriptName(fontName);
	// 记录依次是：PostScript 名（6）、完整名称（4）、字体家族名（1）
	const entries: readonly (readonly [number, string])[] = [
		[6, postscriptName],
		[4, fontName],
		[1, fontName],
	];
	const encode = (text: string): Uint8Array => {
		// Windows 平台的名字用 UTF-16 大端存储
		const writer = new Writer(text.length * 2);
		for (let index = 0; index < text.length; index++) {
			writer.uint16(text.charCodeAt(index));
		}
		return writer.bytes;
	};
	const strings = entries.map(([, text]) => encode(text));
	const headerLength = 6 + entries.length * 12;
	const total = headerLength + strings.reduce((sum, string) => sum + string.byteLength, 0);
	const writer = new Writer(total);
	writer.uint16(0).uint16(entries.length).uint16(headerLength);
	let offset = 0;
	for (const [index, [nameId]] of entries.entries()) {
		writer
			.uint16(3) // 平台：Windows
			.uint16(1) // 编码：Unicode
			.uint16(0x0409) // 语言：英语（美国）
			.uint16(nameId)
			.uint16(strings[index]?.byteLength ?? 0)
			.uint16(offset);
		offset += strings[index]?.byteLength ?? 0;
	}
	for (const string of strings) {
		writer.write(string);
	}
	return writer.bytes;
}

// ---------------------------------------------------------------------------
// 组装字体文件
// ---------------------------------------------------------------------------

/**
 * 计算一段字节的校验和：按 4 字节一组当成 32 位整数全部相加，取低 32 位。
 * OpenType 规定的算法。不足 4 字节的末尾按 0 补齐（调用方应保证这段已经补齐过）。
 */
function checksum(bytes: Uint8Array, start: number, end: number): number {
	const view = viewOf(bytes);
	let sum = 0;
	for (let at = start; at < end; at += 4) {
		sum = (sum + view.getUint32(at, false)) >>> 0;
	}
	return sum >>> 0;
}

/** 按 sfnt 规范的要求重新排布并写出整个字体文件 */
function assembleFont(
	original: Uint8Array,
	tables: readonly SfntTable[],
	replacements: ReadonlyMap<string, Uint8Array>,
): Uint8Array {
	// 原有的表，去掉被替换掉的；再拆掉数字签名（字体内容变了，签名必然失效）
	const kept = tables
		.filter((table) => !replacements.has(table.tag) && table.tag !== "DSIG")
		.map((table) => ({
			tag: table.tag,
			data: original.subarray(table.offset, table.offset + table.length),
			checksum: table.tag === "head" ? undefined : table.checksum,
		}));
	// 新补的表：校验和还没算
	const added = [...replacements].map(([tag, data]) => ({ tag, data, checksum: undefined }));
	// 表目录必须按表名升序排列（规范要求，读取方用二分查找）
	const all = [...kept, ...added].sort((left, right) =>
		left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0,
	);

	const count = all.length;
	const largestPowerOfTwo = 2 ** Math.floor(Math.log2(count));
	// 每张表的数据从 4 字节边界开始
	const headerLength = 12 + count * 16;
	const dataLength = all.reduce((sum, table) => sum + Math.ceil(table.data.byteLength / 4) * 4, 0);
	const writer = new Writer(headerLength + dataLength);
	writer
		.write(original.subarray(0, 4)) // 版本标记原样保留（TrueType 与 OpenType 不同）
		.uint16(count)
		.uint16(largestPowerOfTwo * 16)
		.uint16(Math.log2(largestPowerOfTwo))
		.uint16(count * 16 - largestPowerOfTwo * 16);
	// 表目录的 16 × count 字节留到后面再写（校验和依赖数据的位置），这里先把写入位置挪到表目录之后
	writer.padTo(headerLength);

	// 先算出每张表的位置，把数据拷进去
	const positions = all.map(() => ({ offset: 0 }));
	let offset = headerLength;
	for (const [index, table] of all.entries()) {
		positions[index] = { offset };
		writer.write(table.data);
		offset += Math.ceil(table.data.byteLength / 4) * 4;
		writer.padTo(offset);
	}
	// 再写表目录（校验和依赖数据的位置，所以放在后面）
	for (const [index, table] of all.entries()) {
		const at = 12 + index * 16;
		const { offset: start } = positions[index] ?? { offset: 0 };
		const paddedEnd = start + Math.ceil(table.data.byteLength / 4) * 4;
		// 表名：4 个 ASCII 字符，正好当成一个 32 位整数
		writer.uint32At(at, tagToUint32(table.tag));
		// head 表的校验和按规范要在「校验和调整值」为 0 的状态下计算；新写入的 head 里这个位置本来就是 0
		const sum =
			table.checksum ??
			(table.tag === "head"
				? checksumOfHead(writer.bytes, start, paddedEnd)
				: checksum(writer.bytes, start, paddedEnd));
		writer.uint32At(at + 4, sum);
		writer.uint32At(at + 8, start);
		writer.uint32At(at + 12, table.data.byteLength);
	}
	// 最后写校验和调整值：让整个文件的校验和正好等于一个规定的常数（0xB1B0AFBA）
	const head = all.findIndex((table) => table.tag === "head");
	if (head >= 0) {
		const headOffset = positions[head]?.offset ?? 0;
		writer.uint32At(headOffset + 8, 0);
		writer.uint32At(
			headOffset + 8,
			(0xb1b0afba - checksum(writer.bytes, 0, writer.bytes.byteLength)) >>> 0,
		);
	}
	return writer.bytes;
}

/** head 表的校验和：把「校验和调整值」那 4 个字节当成 0 来算 */
function checksumOfHead(bytes: Uint8Array, start: number, end: number): number {
	const copy = bytes.slice(start, end);
	copy.set([0, 0, 0, 0], 8);
	return checksum(copy, 0, copy.byteLength);
}

// ---------------------------------------------------------------------------
// 裸 CFF：包一层 OpenType 外壳
// ---------------------------------------------------------------------------

/**
 * 是不是裸 CFF 文件。
 * CFF 表头固定是「主版本 1、次版本 0、表头长度 4、偏移值字节数 1~4」，与 render/fonts.ts 里
 * sniffFontFile 的判断依据相同（这里是更底层的模块，不反过来依赖渲染层，所以各写一份）
 */
function isBareCff(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength >= 4 &&
		bytes[0] === 1 &&
		bytes[1] === 0 &&
		bytes[2] === 4 &&
		(bytes[3] ?? 0) >= 1 &&
		(bytes[3] ?? 0) <= 4
	);
}

/**
 * CFF 的 INDEX：一组变长的数据项。前面是一张偏移表，记着每一项的位置。
 * offsets 已经换算成文件里的绝对位置；第 i 项的数据是 [offsets[i], offsets[i + 1])；
 * end 是整个 INDEX 的结束位置（也就是下一个 INDEX 的起点）
 */
interface CffIndex {
	readonly count: number;
	readonly offsets: readonly number[];
	readonly end: number;
}

/** 读 CFF 的 INDEX。at 是它在文件里的偏移。偏移值字节数不合法时返回 undefined */
function readCffIndex(view: DataView, at: number): CffIndex | undefined {
	const count = view.getUint16(at, false);
	if (count === 0) {
		return { count: 0, offsets: [], end: at + 2 };
	}
	const offSize = view.getUint8(at + 2);
	if (offSize < 1 || offSize > 4) {
		return undefined;
	}
	// 偏移表之后是数据区；偏移值是从 1 开始数的，所以减 1
	const dataStart = at + 3 + (count + 1) * offSize;
	const offsets: number[] = [];
	for (let index = 0; index <= count; index += 1) {
		let value = 0;
		for (let digit = 0; digit < offSize; digit += 1) {
			value = value * 256 + view.getUint8(at + 3 + index * offSize + digit);
		}
		offsets.push(dataStart + value - 1);
	}
	const last = offsets.at(-1);
	return last === undefined ? undefined : { count, offsets, end: last };
}

/** DICT 里的一条记录：一个操作符，以及它前面的全部操作数 */
interface CffDictEntry {
	/** 操作符。单字节的 0~21 原样记录；双字节的（12 开头）记成 1200 + 第二个字节 */
	readonly operator: number;
	readonly operands: readonly number[];
	/** 这条记录（操作数加操作符）在文件里的字节范围 [start, end)。重新写字典时，不用改的记录按它原样抄过去 */
	readonly start: number;
	readonly end: number;
}

/** 读出一个 DICT 里的全部记录，按出现顺序 */
function readCffDict(view: DataView, start: number, end: number): CffDictEntry[] {
	const entries: CffDictEntry[] = [];
	let operands: number[] = [];
	let at = start;
	let entryStart = start;
	while (at < end) {
		const b0 = view.getUint8(at);
		at += 1;
		if (b0 >= 32 && b0 <= 246) {
			operands.push(b0 - 139);
		} else if (b0 >= 247 && b0 <= 250) {
			operands.push((b0 - 247) * 256 + view.getUint8(at) + 108);
			at += 1;
		} else if (b0 >= 251 && b0 <= 254) {
			operands.push(-(b0 - 251) * 256 - view.getUint8(at) - 108);
			at += 1;
		} else if (b0 === 28) {
			operands.push(view.getInt16(at, false));
			at += 2;
		} else if (b0 === 29) {
			operands.push(view.getInt32(at, false));
			at += 4;
		} else if (b0 === 30) {
			// 实数：每个字节两位十六进制，读到结束符 f 为止。这里用不到实数的值，跳过
			while (at < end) {
				const digit = view.getUint8(at);
				at += 1;
				if ((digit & 0x0f) === 0x0f || digit >> 4 === 0x0f) {
					break;
				}
			}
		} else {
			// 操作符：0~21。12 开头的是双字节操作符
			const operator = b0 === 12 ? 1200 + view.getUint8(at) : b0;
			at += b0 === 12 ? 1 : 0;
			entries.push({ operator, operands, start: entryStart, end: at });
			// 开一个新的数组给下一条记录用，已经记下的那条保持不动
			operands = [];
			entryStart = at;
		}
	}
	return entries;
}

/**
 * 从一条 Type 2 字形程序的开头读出字宽（没写就是 undefined）。
 *
 * Type 2 规定：字宽如果写的话，一定是程序的第一个操作数，后面紧跟第一个操作符。所以只需读到第一个操作符：
 *   - 第一个操作符是「辅助线」类（hstem / vstem 及其变体）：它的操作数是成对出现的，
 *     个数是奇数就说明多出来的那一个是字宽；
 *   - 第一个操作符是「移动画笔」类：操作数比「只有坐标」时多一个，多出来的是字宽；
 *   - 第一个操作符是 endchar（没有轮廓的字形，例如空格）：操作数里第一个是字宽。
 */
function readCharstringWidth(view: DataView, start: number, end: number): number | undefined {
	const operands: number[] = [];
	let at = start;
	while (at < end) {
		const b0 = view.getUint8(at);
		at += 1;
		if (b0 >= 32 || b0 === 28) {
			if (b0 === 28) {
				operands.push(view.getInt16(at, false));
				at += 2;
			} else if (b0 === 255) {
				// 字形程序里的 255 表示一个 16.16 的定点数（在 DICT 里它表示 32 位整数，含义不同）
				operands.push(view.getInt32(at, false) / 65536);
				at += 4;
			} else if (b0 <= 246) {
				operands.push(b0 - 139);
			} else if (b0 <= 250) {
				operands.push((b0 - 247) * 256 + view.getUint8(at) + 108);
				at += 1;
			} else {
				operands.push(-(b0 - 251) * 256 - view.getUint8(at) - 108);
				at += 1;
			}
			continue;
		}
		// 到第一个操作符了
		const count = operands.length;
		const isStem = b0 === 1 || b0 === 2 || b0 === 18 || b0 === 19 || b0 === 20 || b0 === 23;
		const isMove = b0 === 21 || b0 === 22 || b0 === 4;
		// rmoveto 的坐标有 2 个，hmoveto / vmoveto 只有 1 个
		const hasWidth = isStem
			? count % 2 === 1
			: isMove
				? count === (b0 === 21 ? 3 : 2)
				: b0 === 14 && count >= 1;
		return hasWidth ? operands[0] : undefined;
	}
	return undefined;
}

/** 读一个 CFF 字体时得到的几项信息 */
interface CffMetrics {
	/** 字形个数 */
	readonly glyphCount: number;
	/** 每个字形的步进宽度（字体单位），下标就是字形序号 */
	readonly widths: readonly number[];
	/**
	 * CID 字体里「CID → 字形序号」的对照；不是 CID 字体时为 undefined。
	 *
	 * CID 字体把字形按一套叫 CID 的公共编号来称呼（简体中文是 Adobe-GB1），字形在文件里的序号是另一回事。
	 * 版式软件写进字形变换表的，对 CID 字体来说是 CID 而不是字形序号——所以要先换算。
	 */
	readonly cidToGlyph: ReadonlyMap<number, number> | undefined;
}

/** CFF 操作符：charset（每个字形的 CID 或字形名字） */
const CFF_OP_CHARSET = 15;
/** CFF 操作符：CharStrings（字形程序表的偏移） */
const CFF_OP_CHAR_STRINGS = 17;
/** CFF 操作符：Private（私有字典的长度和偏移） */
const CFF_OP_PRIVATE = 18;
/** CFF 操作符（双字节）：ROS，CID 字体的标识（登记处、排序名、补充号）。有它就是 CID 字体 */
const CFF_OP_ROS = 1200 + 30;
/** CFF 操作符（双字节）：FDArray，CID 字体里各个子字体字典 */
const CFF_OP_FD_ARRAY = 1200 + 36;
/** CFF 操作符（双字节）：FDSelect，CID 字体里「字形 → 子字体」的对应 */
const CFF_OP_FD_SELECT = 1200 + 37;
/** CFF 私有字典操作符：默认字宽（字形程序里没写字宽时用它） */
const CFF_OP_DEFAULT_WIDTH = 20;
/** CFF 私有字典操作符：字宽基准值（字形程序里写的字宽要加上它） */
const CFF_OP_NOMINAL_WIDTH = 21;

/**
 * 读 CFF 的 charset，得到「CID → 字形序号」的对照。
 *
 * charset 是按字形序号排列的一张表：第 glyph 项写的是这个字形的 CID。
 * 这里把它反过来查。只有 CID 字体才有意义——非 CID 字体的 charset 里是字形名字而不是 CID，
 * 这时返回 undefined，调用方按「变换表里写的就是字形序号」处理。
 *
 * @param glyphCount 字形个数（charset 里有多少项）
 */
function readCidToGlyph(
	view: DataView,
	top: readonly CffDictEntry[],
	glyphCount: number,
): ReadonlyMap<number, number> | undefined {
	if (!top.some((entry) => entry.operator === CFF_OP_ROS)) {
		return undefined;
	}
	const offset = top.find((entry) => entry.operator === CFF_OP_CHARSET)?.operands[0] ?? 0;
	// 0~2 是三种预定义的 charset（按字形名字），CID 字体不会用到
	if (offset < 3) {
		return undefined;
	}
	const mapping = new Map<number, number>();
	// 同一个 CID 出现多次时保留第一个
	const add = (cid: number, glyph: number): void => {
		if (!mapping.has(cid)) {
			mapping.set(cid, glyph);
		}
	};
	const format = view.getUint8(offset);
	if (format !== 0 && format !== 1 && format !== 2) {
		return undefined;
	}
	let at = offset + 1;
	let glyph = 1;
	while (glyph < glyphCount) {
		if (format === 0) {
			// 格式 0：从 1 号字形起逐个列出 CID
			add(view.getUint16(at, false), glyph);
			at += 2;
			glyph += 1;
			continue;
		}
		// 格式 1 / 2：「起始 CID + 连续多少个字形」。格式 1 的个数是 8 位，格式 2 是 16 位
		const first = view.getUint16(at, false);
		at += 2;
		const run = format === 1 ? view.getUint8(at) : view.getUint16(at, false);
		at += format === 1 ? 1 : 2;
		for (let step = 0; step <= run && glyph < glyphCount; step += 1) {
			add(first + step, glyph);
			glyph += 1;
		}
	}
	return mapping;
}

/**
 * 把文档给的「字符编码 → 字形编号」整理成「字符编码 → 字形序号」。
 *
 * 字形编号是 CID 字体的 CID 时，换算成字形在文件里的序号；否则就是字形序号本身。
 * 换算不到的、超出字形个数的条目丢掉。
 */
function toGlyphIndexes(
	glyphMap: ReadonlyMap<number, number>,
	metrics: CffMetrics,
): Map<number, number> {
	const mapping = new Map<number, number>();
	for (const [code, glyph] of glyphMap) {
		if (!isValidEntry(code, glyph)) {
			continue;
		}
		// CID 字体：编号必须能在 charset 里查到。查不到就丢掉——
		// 不能退一步把它当成字形序号，那会画出另一个不相干的字
		const index = metrics.cidToGlyph ? metrics.cidToGlyph.get(glyph) : glyph;
		if (index !== undefined && index < metrics.glyphCount) {
			mapping.set(code, index);
		}
	}
	return mapping;
}

/**
 * 读出裸 CFF 字体的字形个数和每个字形的步进宽度。
 * 读不出来（文件损坏、结构不认识）时返回 undefined。
 */
function readCffMetrics(cff: Uint8Array): CffMetrics | undefined {
	try {
		const view = viewOf(cff);
		// CFF 的布局：表头 → 名称 INDEX → 顶层字典 INDEX → 字符串 INDEX → 全局子程序 INDEX → 各类字典与字形程序
		const headerSize = view.getUint8(2);
		const names = readCffIndex(view, headerSize);
		const tops = names ? readCffIndex(view, names.end) : undefined;
		if (!names || !tops || tops.count === 0) {
			return undefined;
		}
		const top = readCffDict(view, tops.offsets[0] ?? 0, tops.offsets[1] ?? 0);
		const charStringsOffset = top.find((entry) => entry.operator === CFF_OP_CHAR_STRINGS)
			?.operands[0];
		if (charStringsOffset === undefined) {
			return undefined;
		}

		/** 「字宽基准值、默认字宽」：从一段私有字典里读 */
		const widthBasesOf = (dict: readonly CffDictEntry[]): readonly [number, number] => [
			dict.find((entry) => entry.operator === CFF_OP_NOMINAL_WIDTH)?.operands[0] ?? 0,
			dict.find((entry) => entry.operator === CFF_OP_DEFAULT_WIDTH)?.operands[0] ?? 0,
		];
		// 普通字体：全字体共用一个私有字典。
		// CID 字体：字形分属几个「子字体」，各有一套字宽基准，由 FDSelect 指定每个字形属于哪个子字体
		const [nominalWidth, defaultWidth] = widthBasesOf(
			readCffDict(
				view,
				top.find((entry) => entry.operator === CFF_OP_PRIVATE)?.operands[1] ?? 0,
				(top.find((entry) => entry.operator === CFF_OP_PRIVATE)?.operands[1] ?? 0) +
					(top.find((entry) => entry.operator === CFF_OP_PRIVATE)?.operands[0] ?? 0),
			),
		);
		const fdArrayOffset = top.find((entry) => entry.operator === CFF_OP_FD_ARRAY)?.operands[0];
		const fdSelectOffset = top.find((entry) => entry.operator === CFF_OP_FD_SELECT)?.operands[0];
		const subfontBases: (readonly [number, number])[] = [];
		if (fdArrayOffset !== undefined) {
			const fdArray = readCffIndex(view, fdArrayOffset);
			for (let index = 0; fdArray && index < fdArray.count; index += 1) {
				const dict = readCffDict(
					view,
					fdArray.offsets[index] ?? 0,
					fdArray.offsets[index + 1] ?? 0,
				);
				const size = dict.find((entry) => entry.operator === CFF_OP_PRIVATE)?.operands[0] ?? 0;
				const offset = dict.find((entry) => entry.operator === CFF_OP_PRIVATE)?.operands[1] ?? 0;
				subfontBases.push(widthBasesOf(readCffDict(view, offset, offset + size)));
			}
		}
		/** 第 glyph 号字形用的「字宽基准值、默认字宽」 */
		const basesOf = (glyph: number): readonly [number, number] => {
			if (fdSelectOffset === undefined || subfontBases.length === 0) {
				return [nominalWidth, defaultWidth];
			}
			// FDSelect 有两种格式：格式 0 是每个字形一个字节的子字体编号；格式 3 是「若干区间，每个区间一个子字体编号」
			const format = view.getUint8(fdSelectOffset);
			let subfont = 0;
			if (format === 0) {
				subfont = view.getUint8(fdSelectOffset + 1 + glyph);
			} else if (format === 3) {
				const rangeCount = view.getUint16(fdSelectOffset + 1, false);
				for (let range = 0; range < rangeCount; range += 1) {
					const first = view.getUint16(fdSelectOffset + 3 + range * 3, false);
					const next = view.getUint16(fdSelectOffset + 3 + range * 3 + 3, false);
					if (glyph >= first && glyph < next) {
						subfont = view.getUint8(fdSelectOffset + 5 + range * 3);
						break;
					}
				}
			}
			return subfontBases[subfont] ?? [nominalWidth, defaultWidth];
		};

		const charStrings = readCffIndex(view, charStringsOffset);
		if (!charStrings || charStrings.count === 0) {
			return undefined;
		}
		const widths: number[] = [];
		for (let glyph = 0; glyph < charStrings.count; glyph += 1) {
			const [nominal, fallback] = basesOf(glyph);
			const written = readCharstringWidth(
				view,
				charStrings.offsets[glyph] ?? 0,
				charStrings.offsets[glyph + 1] ?? 0,
			);
			widths.push(Math.round(written === undefined ? fallback : written + nominal));
		}
		return {
			glyphCount: charStrings.count,
			widths,
			cidToGlyph: readCidToGlyph(view, top, charStrings.count),
		};
	} catch {
		return undefined;
	}
}

/** 组装 head 表（字体全局信息）。CFF 字体的坐标单位固定是 1000 */
function buildHead(): Uint8Array {
	return new Writer(54)
		.uint32(0x00010000) // 版本
		.uint32(0x00010000) // 字体版本
		.uint32(0) // 校验和调整值（由 assembleFont 最后填）
		.uint32(0x5f0f3cf5) // 规定不变的魔数
		.uint16(0x000b) // 标志：基线在 y=0、最左边在 x=0、下深色时取整像素
		.uint16(1000) // 坐标单位
		.uint32(0)
		.uint32(0) // 创建时间
		.uint32(0)
		.uint32(0) // 修改时间
		.int16(0)
		.int16(-300)
		.int16(1000)
		.int16(900) // 字形范围（估计值，只影响排版时的参考框）
		.uint16(0) // 风格：常规
		.uint16(8) // 推荐的最小显示字号
		.int16(2) // 书写方向：从左到右
		.int16(0)
		.int16(0).bytes;
}

/** 组装 hhea 表（横向排版的全局度量） */
function buildHhea(widths: readonly number[]): Uint8Array {
	const widest = Math.max(0, ...widths);
	return new Writer(36)
		.uint32(0x00010000)
		.int16(800) // 上升部分
		.int16(-200) // 下降部分
		.int16(0) // 行间距
		.uint16(widest) // 最宽的字形
		.int16(0)
		.int16(0)
		.int16(widest) // 最小左 / 右边距、最大延伸
		.int16(1)
		.int16(0)
		.int16(0) // 重音符的斜率
		.int16(0)
		.int16(0)
		.int16(0)
		.int16(0) // 保留
		.int16(0)
		.uint16(widths.length).bytes; // 每个字形都记录完整的宽度
}

/** 组装 hmtx 表（每个字形的步进宽度） */
function buildHmtx(widths: readonly number[]): Uint8Array {
	const writer = new Writer(widths.length * 4);
	for (const width of widths) {
		writer.uint16(width).int16(0); // 宽度、左边界
	}
	return writer.bytes;
}

/** 组装 maxp 表（版本 0.5：CFF 轮廓的字体只需要记字形个数） */
function buildMaxp(glyphCount: number): Uint8Array {
	return new Writer(6).uint32(0x00005000).uint16(glyphCount).bytes;
}

/** 组装 OS/2 表要用到的几项字体度量。长度都以字体自己的坐标单位计 */
interface Os2Metrics {
	/** 全部字形的平均宽度 */
	readonly averageWidth: number;
	/** 基线以上、以下的典型高度（ ascent / descent） */
	readonly ascender: number;
	readonly descender: number;
	/** 全部字形的上下范围 */
	readonly yMin: number;
	readonly yMax: number;
	/** 每个 em 等于多少字体单位，用来换算 x 高度、大写字母高度 */
	readonly unitsPerEm: number;
	readonly bold: boolean;
	readonly italic: boolean;
}

/** 常规字体的一组默认度量。CFF 字体的坐标单位固定是 1000 */
const DEFAULT_OS2_METRICS: Os2Metrics = {
	averageWidth: 500,
	ascender: 800,
	descender: -200,
	yMin: -300,
	yMax: 900,
	unitsPerEm: 1000,
	bold: false,
	italic: false,
};

/** 夹到 0 ~ 65535 的整数（写 16 位无符号数用） */
function clampToUint16(value: number): number {
	return Math.min(Math.max(Math.round(value), 0), 0xffff);
}

/**
 * 组装 OS/2 表（版本 4，Windows 的字体属性）。
 * 浏览器把它当成字体的必备表：缺了就拒收整个字体。只填阅读器和排版引擎会参考的几项。
 *
 * @param codes 这个字体能表示的字符编码（已升序），用来填「支持的字符范围」
 */
function buildOs2(codes: readonly number[], metrics: Os2Metrics): Uint8Array {
	// 「支持哪些文字区块」：按惯例填上拉丁基本区和中日韩区块（只是提示，不影响显示）
	const unicodeRange = (bit: number): number => (1 << (bit % 32)) >>> 0;
	const range1 = unicodeRange(32); // 基本拉丁
	const range2 =
		[62, 63, 64, 65, 67, 68, 69, 70, 71].reduce((bits, bit) => bits | unicodeRange(bit), 0) >>> 0;
	// 风格位：加粗 0x20、倾斜 0x01；两者都不是时标成「常规」0x40
	const style = (metrics.bold ? 0x20 : 0) | (metrics.italic ? 0x01 : 0);
	return new Writer(96)
		.uint16(4) // 版本
		.int16(clampToUint16(metrics.averageWidth)) // 平均字宽
		.uint16(400) // 字重：常规
		.uint16(5) // 宽度：中等
		.uint16(0) // 嵌入权限：不限制
		.int16(650)
		.int16(600)
		.int16(0)
		.int16(75) // 下标
		.int16(650)
		.int16(600)
		.int16(0)
		.int16(350) // 上标
		.int16(50)
		.int16(250) // 删除线
		.int16(0) // 字体类别
		.write(new Uint8Array(10)) // 外观分类（PANOSE），不填
		.uint32(range1)
		.uint32(range2)
		.uint32(0)
		.uint32(0) // 支持的文字区块
		.write(new Uint8Array([0x4e, 0x4f, 0x4e, 0x45])) // 厂商标识：NONE
		.uint16(style | (style === 0 ? 0x40 : 0)) // 风格
		.uint16(clampToUint16(codes[0] ?? 0))
		.uint16(clampToUint16(codes.at(-1) ?? 0)) // 基本区内最小的字符编码、最大的字符编码
		.int16(metrics.ascender)
		.int16(metrics.descender)
		.int16(0) // 排版用的上升 / 下降部分、行间距
		.uint16(clampToUint16(Math.max(metrics.ascender, metrics.yMax, 0)))
		.uint16(clampToUint16(Math.max(-metrics.descender, -metrics.yMin, 0))) // Windows 用的上升 / 下降部分
		.uint32(0x000c0000) // 支持的代码页：简体中文 GB2312、GBK
		.uint32(0)
		.uint16(clampToUint16(metrics.unitsPerEm * 0.5)) // 小写 x 的高度
		.uint16(clampToUint16(metrics.unitsPerEm * 0.7)) // 大写字母的高度
		.uint16(0) // 没有对应字形时用的替代字符：0 号字形
		.uint16(32) // 允许断行的字符：空格
		.uint16(0).bytes;
}

/**
 * 从字体自己的 head、hhea、hmtx、maxp 表里读出补 OS/2 表要用的度量。
 * 读不出来时用常规字体的默认值。
 */
function readOs2Metrics(bytes: Uint8Array, tables: readonly SfntTable[]): Os2Metrics {
	try {
		const view = viewOf(bytes);
		const offsetOf = (tag: string): number | undefined => tables.find((t) => t.tag === tag)?.offset;
		const head = offsetOf("head");
		const hhea = offsetOf("hhea");
		if (head === undefined || hhea === undefined) {
			return DEFAULT_OS2_METRICS;
		}
		const unitsPerEm = view.getUint16(head + 18, false) || DEFAULT_OS2_METRICS.unitsPerEm;
		const macStyle = view.getUint16(head + 44, false);
		// 平均字宽：hmtx 里逐个字形的宽度加起来求平均。前 numberOfHMetrics 个字形各有一条完整记录，之后的沿用最后一条
		let averageWidth = DEFAULT_OS2_METRICS.averageWidth;
		const hmtx = offsetOf("hmtx");
		const maxp = offsetOf("maxp");
		if (hmtx !== undefined && maxp !== undefined) {
			const glyphCount = view.getUint16(maxp + 4, false);
			const metricCount = view.getUint16(hhea + 34, false);
			if (glyphCount > 0 && metricCount > 0) {
				let total = 0;
				for (let glyph = 0; glyph < glyphCount; glyph += 1) {
					total += view.getUint16(hmtx + Math.min(glyph, metricCount - 1) * 4, false);
				}
				averageWidth = total / glyphCount;
			}
		}
		return {
			averageWidth,
			ascender: view.getInt16(hhea + 4, false) || unitsPerEm * 0.8,
			descender: view.getInt16(hhea + 6, false) || unitsPerEm * -0.2,
			yMin: view.getInt16(head + 38, false),
			yMax: view.getInt16(head + 42, false),
			unitsPerEm,
			bold: (macStyle & 0x01) !== 0,
			italic: (macStyle & 0x02) !== 0,
		};
	} catch {
		return DEFAULT_OS2_METRICS;
	}
}

/**
 * 给裸 CFF 字体包一层 OpenType 外壳，变成一个普通的 .otf 字体。
 *
 * 裸 CFF 只有字形轮廓和字宽。OpenType 外壳需要的那几张表里：
 *   - hmtx（字宽）从 CFF 的字形程序里读出来；
 *   - cmap（字符对照）用文档的字形变换表（glyphMap）；
 *   - 其余几张（head、hhea、maxp、OS/2、post、name）填常规默认值。
 *
 * @returns 文档没有给这个字体的字形对照（没有它就没法做 cmap）、CFF 读不出来、
 *          或者对照表里的编号在这个字体里一个都对不上时，返回 undefined
 */
function wrapBareCff(
	cff: Uint8Array,
	glyphMap: ReadonlyMap<number, number> | undefined,
	fontName: string,
): Uint8Array | undefined {
	if (!glyphMap || glyphMap.size === 0) {
		return undefined;
	}
	const metrics = readCffMetrics(cff);
	if (!metrics) {
		return undefined;
	}
	const mapping = toGlyphIndexes(glyphMap, metrics);
	if (mapping.size === 0) {
		return undefined;
	}
	const widths = metrics.widths.map((width) => Math.min(Math.max(width, 0), 0xffff));
	const averageWidth = Math.round(widths.reduce((sum, width) => sum + width, 0) / widths.length);
	const codes = [...mapping.keys()].sort((left, right) => left - right);
	const tables = new Map<string, Uint8Array>([
		["CFF ", cff],
		["OS/2", buildOs2(codes, { ...DEFAULT_OS2_METRICS, averageWidth })],
		["cmap", buildCmap(mapping)],
		["head", buildHead()],
		["hhea", buildHhea(widths)],
		["hmtx", buildHmtx(widths)],
		["maxp", buildMaxp(metrics.glyphCount)],
		["name", buildName(fontName)],
		["post", buildPost()],
	]);
	// OpenType（CFF 轮廓）的版本标记是 "OTTO"。这里只有文件头，各张表由 assembleFont 放进去
	const header = new Uint8Array(12);
	header.set([0x4f, 0x54, 0x54, 0x4f]);
	return assembleFont(header, [], tables);
}

// ---------------------------------------------------------------------------
// CID 字体：让 CID 与字形序号一致
// ---------------------------------------------------------------------------

/**
 * 把一条 DICT 记录的操作数换成新值。
 * 入参是原来的操作数，返回值是要写进去的新操作数（个数可以不同）。
 */
type OperandMap = (operands: readonly number[]) => readonly number[];

/** CFF 操作符：Encoding（字符编码表。它的值 0、1 表示两种预定义编码，不是文件里的偏移） */
const CFF_OP_ENCODING = 16;

/** 取 DICT 里某个操作符的操作数；没有这个操作符时返回空数组 */
function operandsOf(dict: readonly CffDictEntry[], operator: number): readonly number[] {
	return dict.find((entry) => entry.operator === operator)?.operands ?? [];
}

/** 组装一个 CFF 的 INDEX（一组数据项）。偏移值的字节数按需要取最小的 */
function buildCffIndex(items: readonly Uint8Array[]): Uint8Array {
	if (items.length === 0) {
		return new Uint8Array(2);
	}
	const dataLength = items.reduce((sum, item) => sum + item.byteLength, 0);
	const last = dataLength + 1;
	const offSize = last <= 0xff ? 1 : last <= 0xffff ? 2 : last <= 0xffffff ? 3 : 4;
	const writer = new Writer(3 + (items.length + 1) * offSize + dataLength);
	writer.uint16(items.length).uint8(offSize);
	let offset = 1;
	const writeOffset = (value: number): void => {
		for (let shift = (offSize - 1) * 8; shift >= 0; shift -= 8) {
			writer.uint8(value >>> shift);
		}
	};
	writeOffset(offset);
	for (const item of items) {
		offset += item.byteLength;
		writeOffset(offset);
	}
	for (const item of items) {
		writer.write(item);
	}
	return writer.bytes;
}

/**
 * 重新写一个 DICT。
 *
 * maps 里有的记录，把操作数换成新值，每个数固定写成 5 个字节（「29 + 32 位整数」这种写法能表示任何整数，
 * 而且长度不随数值变化——所以写字典之前就能知道它会有多长）；
 * 其余记录按原来的字节原样抄过去：实数、提示参数这些的编码不必重新生成，也就不会抄错。
 *
 * @param cff 整个 CFF 数据（原样抄的记录从这里取）
 * @param dict 原来的记录
 * @param maps 要改的记录：操作符 → 换算操作数的方法
 */
function encodeCffDict(
	cff: Uint8Array,
	dict: readonly CffDictEntry[],
	maps: ReadonlyMap<number, OperandMap>,
): Uint8Array {
	const mapOf = (entry: CffDictEntry): OperandMap | undefined => maps.get(entry.operator);
	const length = dict.reduce((sum, entry) => {
		const map = mapOf(entry);
		return (
			sum +
			(map
				? map(entry.operands).length * 5 + (entry.operator > 21 ? 2 : 1)
				: entry.end - entry.start)
		);
	}, 0);
	const writer = new Writer(length);
	for (const entry of dict) {
		const map = mapOf(entry);
		if (!map) {
			writer.write(cff.subarray(entry.start, entry.end));
			continue;
		}
		for (const value of map(entry.operands)) {
			writer.uint8(29).uint32(value);
		}
		if (entry.operator > 21) {
			writer.uint8(12).uint8(entry.operator - 1200);
		} else {
			writer.uint8(entry.operator);
		}
	}
	return writer.bytes;
}

/** 「偏移」类操作数的换算：原值加上平移量。操作数缺省时按 0 处理 */
const shiftBy =
	(delta: number): OperandMap =>
	([offset = 0]) => [offset + delta];
/** Private（私有字典的长度和偏移）的换算：长度不变，偏移加上平移量 */
const shiftPrivate =
	(delta: number): OperandMap =>
	([size = 0, offset = 0]) => [size, offset + delta];
/** Encoding 的换算：预定义编码（0、1）原样保留，其余是偏移 */
const shiftEncoding =
	(delta: number): OperandMap =>
	([value = 0]) => [value < 2 ? value : value + delta];

/**
 * 把 CID 字体的 CFF 数据重新排一次：charset 换成恒等的，其余数据原样保留。
 * 不是 CID 字体、本来就一致、或者结构读不出来时返回 undefined（调用方保持原文件不动）。
 *
 * 新的布局：
 *   表头 → 名称 INDEX → 新的顶层字典 INDEX → 字符串 INDEX → 全局子程序 INDEX → 新的 charset
 *   → 原来的其余部分（原样）→ 新的 FDArray INDEX
 * 原来的 charset 和 FDArray INDEX 留在原处成了没人引用的数据，多占几百个字节，换来的是不用挪动别的任何东西：
 *   - 私有字典里的「局部子程序」用的是相对偏移，原样不动就不会错位；
 *   - 只需要改两处的绝对偏移——顶层字典里的，和各个子字体字典里的私有字典偏移。
 */
function rewriteCffCharset(cff: Uint8Array): Uint8Array | undefined {
	try {
		const view = viewOf(cff);
		// CFF 的布局：表头 → 名称 INDEX → 顶层字典 INDEX → 字符串 INDEX → 全局子程序 INDEX → 各类字典与字形程序
		const headerSize = view.getUint8(2);
		const names = readCffIndex(view, headerSize);
		const tops = names && readCffIndex(view, names.end);
		const strings = tops && readCffIndex(view, tops.end);
		const gsubrs = strings && readCffIndex(view, strings.end);
		if (!names || !tops || !strings || !gsubrs || tops.count !== 1) {
			return undefined;
		}
		const top = readCffDict(view, tops.offsets[0] ?? 0, tops.offsets[1] ?? 0);
		// 非 CID 字体：字形的编号只有字形序号一种，不存在两套编号对不上的问题
		if (!top.some((entry) => entry.operator === CFF_OP_ROS)) {
			return undefined;
		}
		const charStrings = readCffIndex(view, operandsOf(top, CFF_OP_CHAR_STRINGS)[0] ?? -1);
		if (!charStrings) {
			return undefined;
		}
		const glyphCount = charStrings.count;
		/**
		 * 这个 CFF 的 charset 是不是恰好恒等：登记的正是 glyphCount - 1 个字形（不多不少），
		 * 而且每个字形的 CID 就是它的序号。
		 * 「不多」也要查：格式 1 / 2 的 charset 用「连续多少个字形」的区间来写，区间写长了一个，
		 * 就等于多登记了一个不存在的字形——宽松的解析器不在乎，HarfBuzz 这种严格的会拒收整个字体
		 */
		const isIdentity = (data: Uint8Array, dict: readonly CffDictEntry[]): boolean => {
			const dataView = viewOf(data);
			const mapping = readCidToGlyph(dataView, dict, glyphCount);
			if (
				!mapping ||
				mapping.size !== glyphCount - 1 ||
				![...mapping].every(([cid, glyph]) => cid === glyph)
			) {
				return false;
			}
			const offset = operandsOf(dict, CFF_OP_CHARSET)[0] ?? 0;
			const format = dataView.getUint8(offset);
			if (format === 0) {
				// 格式 0 逐个字形列出 CID，有几个字形就读几个，不存在「写长了」
				return true;
			}
			let at = offset + 1;
			let covered = 0;
			while (covered < glyphCount - 1) {
				const nLeft = format === 1 ? dataView.getUint8(at + 2) : dataView.getUint16(at + 2, false);
				at += format === 1 ? 3 : 4;
				covered += nLeft + 1;
			}
			return covered === glyphCount - 1;
		};
		if (isIdentity(cff, top)) {
			return undefined;
		}

		// 子字体字典（FDArray）：每个子字体字典里的私有字典偏移要改
		const oldFdArrayAt = operandsOf(top, CFF_OP_FD_ARRAY)[0];
		const fdArray = oldFdArrayAt === undefined ? undefined : readCffIndex(view, oldFdArrayAt);
		if (oldFdArrayAt !== undefined && !fdArray) {
			return undefined;
		}
		const fontDicts = fdArray
			? Array.from({ length: fdArray.count }, (_, index) =>
					readCffDict(view, fdArray.offsets[index] ?? 0, fdArray.offsets[index + 1] ?? 0),
				)
			: [];

		// 恒等的 charset：格式 2 只用一条区间——「从 CID 1 起的 glyphCount - 1 个字形」（0 号字形不用登记）。
		// 区间里记的是「除第一个之外还有几个」，所以是 glyphCount - 2；只有 .notdef 一个字形时没有可登记的，用格式 0 空表
		const nLeft = glyphCount - 2;
		const charset =
			nLeft >= 0 ? new Uint8Array([2, 0, 1, nLeft >> 8, nLeft & 0xff]) : new Uint8Array([0]);
		/**
		 * 顶层字典的写法。偏移写成固定 5 个字节，字典的长度不随偏移值变化——
		 * 所以先用占位的偏移量写一版量出长度，算出真实的偏移量之后再写一版
		 */
		const topDict = (delta: number, charsetAt: number, fdArrayAt: number): Uint8Array =>
			encodeCffDict(
				cff,
				top,
				new Map<number, OperandMap>([
					[CFF_OP_CHARSET, () => [charsetAt]],
					[CFF_OP_ENCODING, shiftEncoding(delta)],
					[CFF_OP_CHAR_STRINGS, shiftBy(delta)],
					[CFF_OP_FD_SELECT, shiftBy(delta)],
					[CFF_OP_PRIVATE, shiftPrivate(delta)],
					// FDArray 挪到了文件的最后
					[CFF_OP_FD_ARRAY, () => [fdArrayAt]],
				]),
			);
		// 原来的其余部分整体往后挪了多少：新的顶层字典与原来的长度差，加上新 charset 的长度
		const delta =
			buildCffIndex([topDict(0, 0, 0)]).byteLength - (tops.end - names.end) + charset.byteLength;
		const tailStart = gsubrs.end + delta;
		const newTop = buildCffIndex([
			topDict(delta, tailStart - charset.byteLength, cff.byteLength + delta),
		]);
		const newFdArray = fdArray
			? buildCffIndex(
					fontDicts.map((dict) =>
						encodeCffDict(
							cff,
							dict,
							new Map<number, OperandMap>([[CFF_OP_PRIVATE, shiftPrivate(delta)]]),
						),
					),
				)
			: undefined;

		const writer = new Writer(cff.byteLength + delta + (newFdArray?.byteLength ?? 0));
		writer.write(cff.subarray(0, names.end)); // 表头、名称 INDEX
		writer.write(newTop);
		writer.write(cff.subarray(tops.end, gsubrs.end)); // 字符串 INDEX、全局子程序 INDEX
		writer.write(charset);
		writer.write(cff.subarray(gsubrs.end)); // 其余部分，原样
		if (newFdArray) {
			writer.write(newFdArray);
		}
		// 写完再按新数据读一遍：字形个数没变、CID 与字形序号一致，才算成功
		const result = writer.bytes;
		const resultView = viewOf(result);
		const resultTops = readCffIndex(resultView, readCffIndex(resultView, headerSize)?.end ?? -1);
		const resultTop = resultTops
			? readCffDict(resultView, resultTops.offsets[0] ?? 0, resultTops.offsets[1] ?? 0)
			: [];
		const resultCharStrings = readCffIndex(
			resultView,
			operandsOf(resultTop, CFF_OP_CHAR_STRINGS)[0] ?? -1,
		);
		if (
			!resultCharStrings ||
			resultCharStrings.count !== glyphCount ||
			!isIdentity(result, resultTop)
		) {
			return undefined;
		}
		return result;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/**
 * 给内嵌字体补上缺的东西，返回补完之后的字体文件。
 *
 * 遇到两种文件会动手：
 *   1. 裸 CFF（只有字形数据、没有 TrueType / OpenType 容器）：包一层 OpenType 外壳，
 *      变成普通的 .otf 文件（见 wrapBareCff）。前提是文档给了这个字体的字形对照；
 *   2. 带容器但表不全的字体：
 *      - 文档给了字形对照（glyphMap 非空）：把对照并进 cmap（字体没有 cmap 就新建一张）；
 *      - 缺 post、name、OS/2 表：补上。
 *        其中 OS/2 是浏览器认定的必备表（缺了整个字体会被拒收），度量值从字体自己的其他表里读。
 *
 * 都不需要、或者文件结构读不出来（已损坏）时原样返回传入的那个对象——
 * 问题留给后续环节按「字体用不了」处理，并给出告警。
 *
 * @param bytes 字体文件内容（单个字体的 TrueType / OpenType / 裸 CFF）
 * @param glyphMap 文档通过 CGTransform 给出的「字符编码 → 字形编号」对照
 * @param fontName 字体的名字，用来生成 name 表里的名称
 */
export function repairEmbeddedFont(
	bytes: Uint8Array,
	glyphMap: ReadonlyMap<number, number> | undefined,
	fontName: string,
): Uint8Array {
	if (isBareCff(bytes)) {
		return wrapBareCff(bytes, glyphMap, fontName) ?? bytes;
	}
	const tables = readTables(bytes);
	if (!tables) {
		return bytes;
	}
	const has = (tag: string): boolean => tables.some((table) => table.tag === tag);
	const replacements = new Map<string, Uint8Array>();
	// 这个字体能表示的字符编码（升序），补 OS/2 表时要用
	let codes: readonly number[] = [];

	// 字符对照：字体自带的 + 文档指定的（文档指定的优先）
	if (glyphMap && glyphMap.size > 0) {
		const mapping = new Map<number, number>();
		const cmap = tables.find((table) => table.tag === "cmap");
		if (cmap) {
			for (const [code, glyph] of readCmap(bytes, cmap)) {
				mapping.set(code, glyph);
			}
		}
		// CFF 轮廓的字体如果是 CID 字体，文档指定的编号是 CID，要换算成字形序号（见 toGlyphIndexes）
		const cff = has("glyf") ? undefined : tables.find((table) => table.tag === "CFF ");
		const metrics = cff
			? readCffMetrics(bytes.subarray(cff.offset, cff.offset + cff.length))
			: undefined;
		const specified = metrics ? toGlyphIndexes(glyphMap, metrics) : glyphMap;
		for (const [code, glyph] of specified) {
			if (isValidEntry(code, glyph)) {
				mapping.set(code, glyph);
			}
		}
		codes = [...mapping.keys()].sort((left, right) => left - right);
		replacements.set("cmap", buildCmap(mapping));
	}
	if (!has("post")) {
		replacements.set("post", buildPost());
	}
	if (!has("name")) {
		replacements.set("name", buildName(fontName));
	}
	if (!has("OS/2")) {
		replacements.set("OS/2", buildOs2(codes, readOs2Metrics(bytes, tables)));
	}
	return replacements.size === 0 ? bytes : assembleFont(bytes, tables, replacements);
}

/**
 * 字体文件里有没有字形轮廓数据。
 *
 * 个别内嵌字体带着一张长度为 0 的字形表（glyf）——文件本身是坏的，任何软件都画不出它的字。
 * 调用方据此把这种字体当成「不可用」，改走兜底字体，免得文字整段消失。
 * 文件结构读不出来、或者是不认识的格式时按「有」处理，交给后面的环节去判断。
 */
export function fontHasOutlines(bytes: Uint8Array): boolean {
	if (isBareCff(bytes)) {
		return true;
	}
	const tables = readTables(bytes);
	if (!tables) {
		return true;
	}
	const lengthOf = (tag: string): number => tables.find((table) => table.tag === tag)?.length ?? 0;
	// TrueType 轮廓的字形在 glyf 表里，CFF 轮廓的在 "CFF " 表里
	return lengthOf("glyf") > 0 || lengthOf("CFF ") > 0;
}

/**
 * 让 CFF 轮廓的 OpenType 字体（.otf）里的 CID 与字形序号一致，返回处理后的字体文件。
 * 不是这种字体、本来就一致、或者结构读不出来时，原样返回传入的那个对象。
 *
 * ## 为什么需要
 *
 * Adobe 系的中文字体（思源黑体、思源宋体等）是「CID 字体」：每个字形有两套编号——
 * 在文件里的序号（字形序号）和一套公共编号（CID），靠 CFF 里的 charset 表对应起来。
 * 原字体里两套编号通常是一样的；但 HarfBuzz 裁剪字体时会重新编字形序号，却把原来的 CID 留了下来，
 * 两套编号就错开了。
 *
 * 把这样的字体嵌进 PDF 就会出事：内容流里写的是字形序号，而 PDF 规范规定 CID 字体要先按 charset
 * 把它当成 CID 换成字形。严格的阅读器（macOS 预览等）照规范做，取到的是别的字形或者空字形；
 * 宽松的阅读器（poppler 等）直接当成字形序号用，显示正常——所以在 poppler 里看着没问题，
 * 换个阅读器却是满页空白。
 *
 * 这里把 charset 改成恒等的（CID 就是字形序号），两种读法取到的都是同一个字形。
 *
 * @param bytes 单个字体的 OpenType 文件（通常是裁剪之后、嵌入 PDF 之前的那一份）
 */
export function makeCffCharsetIdentity(bytes: Uint8Array): Uint8Array {
	try {
		const tables = readTables(bytes);
		const cffTable = tables?.find((table) => table.tag === "CFF ");
		if (!tables || !cffTable) {
			return bytes;
		}
		const rewritten = rewriteCffCharset(
			bytes.subarray(cffTable.offset, cffTable.offset + cffTable.length),
		);
		return rewritten ? assembleFont(bytes, tables, new Map([["CFF ", rewritten]])) : bytes;
	} catch {
		return bytes;
	}
}
