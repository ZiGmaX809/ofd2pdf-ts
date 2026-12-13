/**
 * 测试辅助：手工拼装最简 ZIP 字节流（只用 STORE 存储方式，不压缩）。
 *
 * 为什么要自己拼？因为 jszip 只能生成「标准」的包：文件名一定是 UTF-8、
 * 一定带 UTF-8 标志位、内容一定没有加密。而本库恰恰要对下面这些不规范情况做兼容：
 *   - 老工具在中文 Windows 上生成的 GBK 文件名（没有 UTF-8 标志位）；
 *   - 带加密标志位的条目。
 * 这些只能自己按 ZIP 格式（PKWARE APPNOTE）逐字节构造出来。
 *
 * ZIP 结构说明（新人可参考）：
 *   [本地文件头 + 文件名 + 数据] × N  →  [中央目录项 + 文件名] × N  →  [中央目录结束记录]
 * 读取方靠最后的「中央目录结束记录」找到中央目录，再逐个定位每个文件。
 */
import { TextEncoder } from "node:util";

export interface RawZipEntry {
	/** 文件名的原始字节（编码由调用方决定） */
	readonly nameBytes: Uint8Array;
	/** 文件内容 */
	readonly data: Uint8Array;
	/** 是否设置通用标志位第 11 位（0x0800，表示文件名是 UTF-8） */
	readonly utf8?: boolean;
	/** 是否设置通用标志位第 0 位（0x0001，表示内容已加密） */
	readonly encrypted?: boolean;
}

const encoder = new TextEncoder();

/** 把字符串按 UTF-8 编码成字节 */
export function utf8(text: string): Uint8Array {
	return encoder.encode(text);
}

// CRC-32 查找表（多项式 0xEDB88320，ZIP 规范指定的那一个）
const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let value = n;
		for (let bit = 0; bit < 8; bit += 1) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		table[n] = value >>> 0;
	}
	return table;
})();

/** 计算一段字节的 CRC-32 校验值（ZIP 用它校验解压结果是否完好） */
export function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.length; i += 1) {
		crc = (CRC_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** 拼装 ZIP 字节流 */
export function buildRawZip(entries: readonly RawZipEntry[]): Uint8Array {
	// ---- 第一遍：算出总长度，方便一次性分配 ----
	const localSize = (entry: RawZipEntry): number => 30 + entry.nameBytes.length + entry.data.length;
	const centralSize = (entry: RawZipEntry): number => 46 + entry.nameBytes.length;
	let total = 22; // 结尾的「中央目录结束记录」固定 22 字节
	for (const entry of entries) {
		total += localSize(entry) + centralSize(entry);
	}
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);
	let offset = 0;

	const writeU16 = (value: number): void => {
		view.setUint16(offset, value, true);
		offset += 2;
	};
	const writeU32 = (value: number): void => {
		view.setUint32(offset, value >>> 0, true);
		offset += 4;
	};
	const writeBytes = (bytes: Uint8Array): void => {
		out.set(bytes, offset);
		offset += bytes.length;
	};

	// ---- 第二遍：依次写本地文件头 + 数据 ----
	const centralDirectory: Uint8Array[] = [];
	for (const entry of entries) {
		const flags = (entry.utf8 === true ? 0x0800 : 0) | (entry.encrypted === true ? 0x0001 : 0);
		const localHeaderOffset = offset;
		writeU32(0x04034b50); // 本地文件头签名
		writeU16(20); // 解压所需最低版本
		writeU16(flags);
		writeU16(0); // 压缩方式：0 = STORE（不压缩）
		writeU16(0); // 修改时间
		writeU16(0x21); // 修改日期（随便给一个合法值：1980-01-01）
		writeU32(crc32(entry.data));
		writeU32(entry.data.length); // 压缩后大小
		writeU32(entry.data.length); // 压缩前大小
		writeU16(entry.nameBytes.length);
		writeU16(0); // 扩展字段长度
		writeBytes(entry.nameBytes);
		writeBytes(entry.data);

		// 中央目录项先暂存，等所有本地数据写完再统一追加
		const central = new Uint8Array(centralSize(entry));
		const centralView = new DataView(central.buffer);
		let cursor = 0;
		const cw16 = (value: number): void => {
			centralView.setUint16(cursor, value, true);
			cursor += 2;
		};
		const cw32 = (value: number): void => {
			centralView.setUint32(cursor, value >>> 0, true);
			cursor += 4;
		};
		cw32(0x02014b50); // 中央目录文件头签名
		cw16(20); // 生成方版本
		cw16(20); // 解压所需最低版本
		cw16(flags);
		cw16(0); // 压缩方式
		cw16(0); // 修改时间
		cw16(0x21); // 修改日期
		cw32(crc32(entry.data));
		cw32(entry.data.length);
		cw32(entry.data.length);
		cw16(entry.nameBytes.length);
		cw16(0); // 扩展字段长度
		cw16(0); // 注释长度
		cw16(0); // 起始磁盘号
		cw16(0); // 内部属性
		cw32(0); // 外部属性
		cw32(localHeaderOffset); // 本地文件头的偏移
		central.set(entry.nameBytes, cursor);
		centralDirectory.push(central);
	}

	// ---- 第三遍：写中央目录与结束记录 ----
	const centralOffset = offset;
	for (const central of centralDirectory) {
		writeBytes(central);
	}
	// 中央目录的大小必须在开始写结束记录之前算好，否则会把结束记录自身的字节也数进去
	const centralDirectorySize = offset - centralOffset;
	writeU32(0x06054b50); // 中央目录结束记录签名
	writeU16(0); // 当前磁盘号
	writeU16(0); // 中央目录所在磁盘号
	writeU16(entries.length); // 本磁盘上的条目数
	writeU16(entries.length); // 条目总数
	writeU32(centralDirectorySize); // 中央目录大小
	writeU32(centralOffset); // 中央目录偏移
	writeU16(0); // 注释长度

	if (offset !== total) {
		throw new Error(`拼装 ZIP 长度不符：预计 ${total}，实际 ${offset}`);
	}
	return out;
}
