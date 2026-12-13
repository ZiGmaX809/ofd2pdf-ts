/**
 * 极简 DER 解析器：把 ASN.1 DER 编码的字节解析成节点树。
 *
 * ## 什么是 DER
 *
 * DER（Distinguished Encoding Rules）是 ASN.1 的一种二进制编码规则，特点是「一种数据只有一种编码方式」。
 * 数字证书（X.509）、电子签章（SES_Signature）、密码学签名值都用它来存。
 *
 * ## 编码结构
 *
 * 每个数据单元由三部分组成，依次是：
 *   标签 Tag（1 字节，特殊情况下更长）—— 说明「这是什么类型的数据」；
 *   长度 Length                  —— 说明内容有多少字节；
 *   内容 Value                   —— 数据本身。
 * 复合类型（如 SEQUENCE、SET）的「内容」又是由若干个这样的单元拼成的，所以天然是一棵树。
 *
 * ## 为什么自己写而不用现成库
 *
 * 需要的只是「把字节拆成一棵树」，不到两百行代码。
 * 引入 @peculiar/asn1-js 或 asn1js 会带来不小的体积和一整套 schema 机制，
 * 而本库对签章数据采取的是「按内容特征识别」的策略（见 src/ses/signature.ts），用不上 schema。
 *
 * ## 不支持的情况
 *
 * 只支持 DER，不支持 BER 的「不定长编码」（长度字节为 0x80、内容以两个 0x00 结尾）。
 * 签章与证书按规定都是 DER 编码，不会出现不定长编码。
 */

/** 节点所属的类别：由标签字节的最高两位决定 */
export const DerClass = {
	/** 通用类别：SEQUENCE、INTEGER、OCTET STRING 这些标准类型 */
	UNIVERSAL: 0,
	/** 应用类别 */
	APPLICATION: 1,
	/** 上下文类别：标签号在特定结构里才有含义，例如证书里的 [0]、[3] */
	CONTEXT: 2,
	/** 私有类别 */
	PRIVATE: 3,
} as const;

export type DerClass = (typeof DerClass)[keyof typeof DerClass];

/** 通用类别里本库会用到的标签号 */
export const UniversalTag = {
	INTEGER: 2,
	BIT_STRING: 3,
	OCTET_STRING: 4,
	NULL: 5,
	OBJECT_IDENTIFIER: 6,
	UTF8_STRING: 12,
	SEQUENCE: 16,
	SET: 17,
	PRINTABLE_STRING: 19,
	IA5_STRING: 22,
	UTC_TIME: 23,
	GENERALIZED_TIME: 24,
	VISIBLE_STRING: 26,
} as const;

/** 解析出来的一个数据单元（树上的一个节点） */
export interface DerNode {
	/** 节点类别 */
	readonly class: DerClass;
	/** 标签号：通用类别下等同于类型编号（见 UniversalTag），其他类别下是 [n] 里的 n */
	readonly tag: number;
	/** 是否是复合类型（内容里还有子节点） */
	readonly constructed: boolean;
	/** 整个单元（标签 + 长度 + 内容）在整个字节串里的起止偏移 */
	readonly start: number;
	readonly end: number;
	/** 内容部分的起止偏移 */
	readonly contentStart: number;
	readonly contentEnd: number;
	/** 子节点；非复合类型时为空数组 */
	readonly children: readonly DerNode[];
}

/** 解析失败的描述 */
export interface DerError {
	readonly offset: number;
	readonly message: string;
}

/** 标签字节里的「多字节标签」标记位：低 5 位全是 1 表示标签号要往后接着读 */
const HIGH_TAG_NUMBER_FLAG = 0x1f;
/** 标签字节里的「复合类型」标记位 */
const CONSTRUCTED_FLAG = 0x20;

export class DerParseError extends Error {
	readonly offset: number;

	constructor(message: string, offset: number) {
		super(`${message}（偏移 ${offset}）`);
		this.name = "DerParseError";
		this.offset = offset;
	}
}

/**
 * 读取「长度」字段。
 * DER 的长度有两种写法：
 *   - 短格式：最高位是 0，这个字节本身就是长度（0~127）；
 *   - 长格式：最高位是 1，低 7 位表示「后面还有几个字节用来表示长度」。
 * @returns 长度的数值，以及长度字段本身占了几个字节
 */
function readLength(bytes: Uint8Array, offset: number): { length: number; headerSize: number } {
	const first = bytes[offset];
	if (first === undefined) {
		throw new DerParseError("数据在长度字段处被截断", offset);
	}
	if (first < 0x80) {
		return { length: first, headerSize: 1 };
	}
	const count = first & 0x7f;
	if (count === 0) {
		throw new DerParseError("遇到不定长编码（BER），本库只支持 DER", offset);
	}
	// 超过 4 个字节就超出了 JS 能精确表示的整数范围，而且签章数据远不可能这么大
	if (count > 4) {
		throw new DerParseError("长度字段异常", offset);
	}
	let length = 0;
	for (let i = 1; i <= count; i += 1) {
		const byte = bytes[offset + i];
		if (byte === undefined) {
			throw new DerParseError("数据在长度字段处被截断", offset);
		}
		length = length * 256 + byte;
	}
	return { length, headerSize: 1 + count };
}

/**
 * 解析从 offset 开始的一个数据单元。
 * @param end 整个数据单元不能越过的边界
 */
function parseNode(bytes: Uint8Array, offset: number, end: number): DerNode {
	const tagByte = bytes[offset];
	if (tagByte === undefined) {
		throw new DerParseError("数据在标签字段处被截断", offset);
	}
	let tag = tagByte & HIGH_TAG_NUMBER_FLAG;
	let cursor = offset + 1;
	// 多字节标签：低 5 位全是 1 时，标签号从后续字节里继续读（每个字节最高位表示是否还有后续）
	if (tag === HIGH_TAG_NUMBER_FLAG) {
		tag = 0;
		for (;;) {
			const next = bytes[cursor];
			if (next === undefined) {
				throw new DerParseError("数据在多字节标签处被截断", cursor);
			}
			tag = tag * 128 + (next & 0x7f);
			cursor += 1;
			if ((next & 0x80) === 0) {
				break;
			}
		}
	}
	const { length, headerSize } = readLength(bytes, cursor);
	const contentStart = cursor + headerSize;
	const contentEnd = contentStart + length;
	if (contentEnd > end) {
		throw new DerParseError("内容长度超出了数据范围", offset);
	}
	const constructed = (tagByte & CONSTRUCTED_FLAG) !== 0;
	const children: DerNode[] = [];
	if (constructed) {
		let childOffset = contentStart;
		while (childOffset < contentEnd) {
			children.push(parseNode(bytes, childOffset, contentEnd));
			childOffset = children[children.length - 1]?.end ?? contentEnd;
		}
	}
	return {
		class: ((tagByte >> 6) & 0x03) as DerClass,
		tag,
		constructed,
		start: offset,
		end: contentEnd,
		contentStart,
		contentEnd,
		children,
	};
}

/** DER 解析结果：成功时给出根节点，失败时给出原因（不抛异常，签章数据解析失败不应该影响正文） */
export type DerParseResult =
	| { readonly ok: true; readonly root: DerNode }
	| { readonly ok: false; readonly error: string };

/**
 * 解析一段 DER 编码的数据，返回根节点。
 * 只解析最外层的第一个数据单元；签章文件的结构就是「一个最外层的 SEQUENCE」。
 */
export function parseDer(bytes: Uint8Array): DerParseResult {
	if (bytes.length === 0 || bytes.length < 2) {
		return { ok: false, error: "数据为空或过短，不是合法的 DER" };
	}
	try {
		const root = parseNode(bytes, 0, bytes.length);
		// 最外层单元后面不应该还有别的数据；多出来的尾巴直接忽略，不影响使用
		return { ok: true, root };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 取出节点「内容」部分对应的字节（原始数据，没有做拷贝） */
export function nodeContent(bytes: Uint8Array, node: DerNode): Uint8Array {
	return bytes.subarray(node.contentStart, node.contentEnd);
}

/** 判断节点是否是「通用类别下的某个标签」，即标准的 SEQUENCE、INTEGER 等类型 */
export function isUniversal(node: DerNode, tag: number): boolean {
	return node.class === DerClass.UNIVERSAL && node.tag === tag;
}

/** 判断节点是否是「上下文类别」下的 [n]（例如证书里的 [0] 版本号） */
export function isContext(node: DerNode, tag: number): boolean {
	return node.class === DerClass.CONTEXT && node.tag === tag;
}

/** 把节点内容按 UTF-8 解码成字符串；不是文本类节点时返回 undefined */
export function nodeText(bytes: Uint8Array, node: DerNode): string | undefined {
	if (node.constructed) {
		return undefined;
	}
	return new TextDecoder("utf-8").decode(nodeContent(bytes, node));
}

/** 读取 INTEGER 节点的数值；超出安全整数范围或内容为空时返回 undefined */
export function nodeInteger(bytes: Uint8Array, node: DerNode): number | undefined {
	if (!isUniversal(node, UniversalTag.INTEGER) || node.constructed) {
		return undefined;
	}
	const content = nodeContent(bytes, node);
	if (content.length === 0 || content.length > 6) {
		return undefined;
	}
	let value = 0;
	for (let i = 0; i < content.length; i += 1) {
		value = value * 256 + (content[i] ?? 0);
	}
	return value;
}

/**
 * 读取 OBJECT IDENTIFIER（OID）节点，返回点分形式的字符串，例如 "1.2.840.113549.1.1"。
 *
 * OID 的编码规则：
 *   - 前两个弧合并成第一个字节。第 1 个弧只可能是 0、1、2，所以规定：
 *       值小于 40 → (0, 值)；小于 80 → (1, 值 - 40)；否则 → (2, 值 - 80)；
 *     （注意不能简单地用「除以 40」来拆：2.100.3 这种第 2 弧大于 80 的 OID 会算错。）
 *   - 之后每个弧用一个或多个字节表示，每个字节最高位为 1 表示「还没完，接着读下一个字节」。
 */
export function nodeOid(bytes: Uint8Array, node: DerNode): string | undefined {
	if (!isUniversal(node, UniversalTag.OBJECT_IDENTIFIER) || node.constructed) {
		return undefined;
	}
	const content = nodeContent(bytes, node);
	if (content.length === 0) {
		return undefined;
	}
	const arcs: number[] = [];
	const first = content[0] ?? 0;
	if (first < 40) {
		arcs.push(0, first);
	} else if (first < 80) {
		arcs.push(1, first - 40);
	} else {
		arcs.push(2, first - 80);
	}
	let value = 0;
	for (let i = 1; i < content.length; i += 1) {
		const byte = content[i] ?? 0;
		value = value * 128 + (byte & 0x7f);
		if ((byte & 0x80) === 0) {
			arcs.push(value);
			value = 0;
		}
	}
	return arcs.join(".");
}

/**
 * 读取 BIT STRING 节点的内容（去掉开头那个「未使用的比特数」字节）。
 * 签名值就存在 BIT STRING 里，这个字节对我们没用。
 */
export function nodeBitString(bytes: Uint8Array, node: DerNode): Uint8Array | undefined {
	if (!isUniversal(node, UniversalTag.BIT_STRING) || node.constructed) {
		return undefined;
	}
	const content = nodeContent(bytes, node);
	// 开头一个字节表示最后一个字节里有几个比特没用到，其余才是真正的数据
	return content.length === 0 ? content : content.subarray(1);
}

/** 深度优先遍历整棵树（先访问父节点，再依次访问子节点） */
export function walkDer(root: DerNode, visit: (node: DerNode, depth: number) => void): void {
	const recurse = (node: DerNode, depth: number): void => {
		visit(node, depth);
		for (const child of node.children) {
			recurse(child, depth + 1);
		}
	};
	recurse(root, 0);
}
