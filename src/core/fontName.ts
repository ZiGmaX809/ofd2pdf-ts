/**
 * 读字体文件里记着的 PostScript 名（name 表里编号为 6 的那条记录）。
 *
 * ## 为什么不用 fontkit
 * pdf-lib 嵌入字体用的解析器 fontkit 也提供 PostScript 名，但它对一种登记方式解不出来。
 *
 * name 表的每条记录都标着「平台 + 编码 + 语言」。内容该怎么解码由平台决定，规范里是定死的：
 *   - Windows、Unicode 平台：UTF-16 大端（每个字符 2 个字节，英文就是「一个空字节 + 一个 ASCII 码」）；
 *   - Macintosh 平台：单字节（英文就是 ASCII）。
 *
 * fontkit 不看平台，而是拿这三个编号去查一张「编码名」表，再把编码名交给解码器去解。
 * 有的字体把 Windows 平台的记录登记成「符号编码」（从 PDF 里导出的子集字体里见过这种写法，例如电子发票内嵌的字体），
 * 查出来的编码名解码器不认识，于是 fontkit 把原始字节原样返回——是一个字节数组，不是字符串。
 *
 * 调用方要是把它当成名字用了，写出去的就是一串「空字节 + 字母」。后果见 pdf/pdf.ts 里给字体起名的地方。
 * 所以这里直接按规范读 name 表：平台是确定的，编码就不会查错。
 *
 * 参考规范：OpenType Specification 的 "naming table" 一章。
 */

import { readTables } from "./fontRepair";

/** name 表里「PostScript 名」这条记录的编号 */
const POSTSCRIPT_NAME_ID = 6;

/** name 表头的长度：格式（2）+ 记录条数（2）+ 字符串区起点（2） */
const NAME_TABLE_HEADER_LENGTH = 6;

/** name 表里一条记录的长度：平台、编码、语言、名字编号、长度、偏移，各 2 个字节 */
const NAME_RECORD_LENGTH = 12;

/** 平台编号：Unicode（跨平台） */
const UNICODE_PLATFORM = 0;
/** 平台编号：Windows */
const WINDOWS_PLATFORM = 3;

/**
 * 按平台规定的方式解码一条名字记录。
 * 内容不完整（不在 name 表里面、UTF-16 的字节数是奇数）时返回 undefined。
 *
 * @param bytes 整个字体文件
 * @param platformId 这条记录登记的平台
 * @param start 记录内容在文件里的起始位置
 * @param length 记录内容的字节数
 * @param table name 表在文件里的范围：按规范，名字字符串只能放在这张表自己的字符串区里
 */
function decodeName(
	bytes: Uint8Array,
	platformId: number,
	start: number,
	length: number,
	table: { readonly start: number; readonly end: number },
): string | undefined {
	// 写坏的字体可能把偏移指到别的表、甚至文件外面去。读出来的是别处的字节，不能当成名字，
	// 所以要求整段内容都落在 name 表里面（这同时也就保证了不超出文件范围）
	if (length <= 0 || start < table.start || start + length > table.end) {
		return undefined;
	}
	const end = start + length;
	let text = "";
	if (platformId === WINDOWS_PLATFORM || platformId === UNICODE_PLATFORM) {
		// UTF-16 大端：高字节在前。一个字符基本都落在 2 个字节里，超出基本区的字符是相邻的两个码元，
		// 两个码元按顺序接起来仍然是正确的字符
		if (length % 2 !== 0) {
			return undefined;
		}
		for (let at = start; at < end; at += 2) {
			text += String.fromCharCode(((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0));
		}
		return text;
	}
	// 其余平台（Macintosh、已废弃的 ISO）都是单字节编码。
	// PostScript 名按规定只能是 ASCII，所以超出 ASCII 的字节按原样读入（得到 0x80~0xFF 的字符）就够了，
	// 调用方会把它们换掉
	for (let at = start; at < end; at += 1) {
		text += String.fromCharCode(bytes[at] ?? 0);
	}
	return text;
}

/**
 * 读出字体的 PostScript 名（解码后的原文，不做任何整理）。
 * 字体里没有 name 表、name 表里没有 PostScript 名这条记录、或者记录的内容读不出来时返回 undefined。
 * 字体文件不完整、内容越界都不会抛错，一样返回 undefined。 *
 * 同一个字体可以给不同平台、不同语言各登记一份名字，这里取排在最前面的那条读得出来的记录
 * （PostScript 名按规定只能有一个）。
 *
 * @param bytes 单个字体的 TTF / OTF 文件内容（字体集合 .ttc 要先取出其中一个字面）
 */
export function fontPostscriptName(bytes: Uint8Array): string | undefined {
	const table = readTables(bytes)?.find((candidate) => candidate.tag === "name");
	if (!table) {
		return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const base = table.offset;
	const end = table.offset + table.length;
	if (base + NAME_TABLE_HEADER_LENGTH > end) {
		return undefined;
	}
	// name 表只有 0、1 两种格式（格式 1 多出一块「语言标签」），记录部分的写法完全一样
	const format = view.getUint16(base, false);
	if (format !== 0 && format !== 1) {
		return undefined;
	}
	const count = view.getUint16(base + 2, false);
	// 各条记录的内容集中放在「字符串区」里，记录里写的偏移是相对字符串区起点的
	const stringsAt = base + view.getUint16(base + 4, false);
	// 按规范，字符串区是 name 表自己的一部分：内容只有落在这个范围里才算数
	const bounds = { start: base, end };
	for (let index = 0; index < count; index += 1) {
		const at = base + NAME_TABLE_HEADER_LENGTH + index * NAME_RECORD_LENGTH;
		if (at + NAME_RECORD_LENGTH > end) {
			break;
		}
		if (view.getUint16(at + 6, false) !== POSTSCRIPT_NAME_ID) {
			continue;
		}
		const text = decodeName(
			bytes,
			view.getUint16(at, false),
			stringsAt + view.getUint16(at + 10, false),
			view.getUint16(at + 8, false),
			bounds,
		);
		if (text !== undefined && text.trim() !== "") {
			return text;
		}
	}
	return undefined;
}
