/**
 * 电子签章数据（SES_Signature / SES_Seal）的解析：从二进制里找出印章图片、证书等信息。
 *
 * ## 背景
 *
 * OFD 文件里的签章由两部分组成：
 *   - Signature.xml：明文的结构信息（谁签的、什么时候签、印章盖在哪一页哪个位置）；
 *   - SignedValue.dat（有时叫 Seal.esl）：二进制的签章数据，DER 编码，里面有印章图片、证书、签名值。
 *
 * ## 为什么「按内容特征识别」而不是「按结构解析」
 *
 * 国密标准 GM/T 0031 定义了 SES_Signature 的结构，而且有 V1、V4、V5 等多个版本；
 * 更麻烦的是，各家厂商的实现并不完全一样（标签的选择、字段的顺序、图片是直接存字节还是存 Base64 文本）。
 * 如果照着某一种结构硬解析，换一家厂商的文件就读不出来了。
 *
 * 但无论哪种结构，下面这些事实是不变的：
 *   - 印章图片是一段字节，开头一定是 PNG / JPEG / BMP 等格式的魔数；
 *   - 证书是一段字节，内容一定是 X.509 证书的 DER 结构；
 *   - 它们最终都被包在 OCTET STRING 里。
 *
 * 所以这里采用的策略是：把 DER 解析成节点树，遍历所有节点，
 * 「内容以图片魔数开头的 OCTET STRING」就是印章图片，「内容是证书结构的 OCTET STRING」就是证书。
 * 这种做法不依赖任何一家的结构定义，自然也就不受方言差异的影响。
 *
 * ## 局限（刻意不做的事）
 *
 * 本模块只「读出信息」，不验证签名。要验证签章是否有效，需要做 SM2 / RSA 运算，
 * 那是密码学库的工作，应该由调用方按需接入。
 */
import { compact } from "../core/object";
import { type SniffedFormat, sniffFormat } from "../core/sniff";
import {
	type DerNode,
	isContext,
	isUniversal,
	nodeBitString,
	nodeContent,
	nodeInteger,
	nodeOid,
	nodeText,
	parseDer,
	UniversalTag,
} from "./der";

/** 印章图片的格式 */
export type SealPictureFormat = "png" | "jpeg" | "gif" | "bmp" | "tiff" | "ofd";

/** 印章图片。ofd 格式表示图片本身又是一个 OFD 文件，需要再解一层 */
export interface SealPicture {
	readonly format: SealPictureFormat;
	readonly data: Uint8Array;
}

/** 签章里带的一个「属性」（国标方言里的 SES_Property） */
export interface SesProperty {
	/** 属性类型的 OID */
	readonly type: string;
	/** 属性名，例如印章名称 */
	readonly name: string;
	/** 属性值 */
	readonly value: string;
}

/** 从签章数据里解析出来的信息 */
export interface SesSignatureInfo {
	/**
	 * seal：找到了印章图片，是「盖章」；
	 * signature：没有印章图片，是「数字签名」（只有签名值或证书）。
	 */
	readonly kind: "seal" | "signature";
	/** SES_Signature 的版本号（1、4、5 等）；结构不符合常规时为 undefined */
	readonly version?: number;
	/** 印章 / 签名制作者的标识（一串十六进制或十进制数字） */
	readonly sealId?: string;
	/** 印章名称。取不到时为 undefined */
	readonly sealName?: string;
	readonly picture?: SealPicture;
	/** 结构里带的全部属性列表 */
	readonly properties: readonly SesProperty[];
	/** 找到的全部 X.509 证书（DER 编码的原始字节）。通常第一张是印章证书、最后一张是签名人的证书 */
	readonly certificates: readonly Uint8Array[];
	/** 结构里出现的全部时间字符串（UTC 时间或广义时间），按出现顺序排列 */
	readonly times: readonly string[];
	/** 结构里出现的全部 OID，按出现顺序排列 */
	readonly oids?: readonly string[];
	/** 签名算法的 OID；纯 PKCS#7 签名时是最外层的内容类型 OID */
	readonly signatureAlgorithm?: string;
	/** 签名值（最外层的那个 BIT STRING） */
	readonly signatureValue?: Uint8Array;
	/** 数据无法按 DER 解析时的原因 */
	readonly error?: string;
}

/** 遍历过程中收集到的内容 */
interface ScanResult {
	strings: { readonly text: string; readonly kind: "utf8" | "ascii" }[];
	oids: string[];
	picture?: SealPicture;
	certificates: Uint8Array[];
	times: string[];
	properties: SesProperty[];
	/** 最外层的签名值（只记录深度为 1 的 BIT STRING） */
	signatureValue?: Uint8Array;
	/** 最外层的签名算法（只记录深度为 1 的 OID）；没有时退而取结构里出现的第一个 OID */
	outerAlgorithmOid?: string;
}

/**
 * 把识别出的字节格式换算成印章图片。
 * OFD 文件本身是 ZIP，所以 zip 按 ofd 处理；认不出、或不适合当印章图片的格式返回 undefined。
 */
function toSealPicture(data: Uint8Array, sniffed: SniffedFormat): SealPicture | undefined {
	switch (sniffed) {
		case "png":
		case "jpeg":
		case "gif":
		case "bmp":
		case "tiff":
			return { format: sniffed, data };
		case "zip":
			return { format: "ofd", data };
		default:
			return undefined;
	}
}

/** 一段字节是否全是 Base64 字母表里的字符 */
function isBase64Text(bytes: Uint8Array): boolean {
	if (bytes.length < 16 || bytes.length % 4 !== 0) {
		return false;
	}
	for (let i = 0; i < bytes.length; i += 1) {
		const code = bytes[i] ?? 0;
		const isLetter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
		const isDigit = code >= 0x30 && code <= 0x39;
		const isSymbol = code === 0x2b || code === 0x2f || code === 0x3d;
		if (!isLetter && !isDigit && !isSymbol) {
			return false;
		}
	}
	return true;
}

/**
 * 解码 Base64 文本。
 * atob 在浏览器、Node 16 以上、各种 Worker 里都是全局可用的，所以直接用它，不引第三方库。
 * @returns 输入不是合法的 Base64 时返回 undefined
 */
function decodeBase64(bytes: Uint8Array): Uint8Array | undefined {
	try {
		// atob 接收的是「每个字符一个字节」的二进制字符串，所以先按 latin1 还原
		let binary = "";
		for (let i = 0; i < bytes.length; i += 1) {
			binary += String.fromCharCode(bytes[i] ?? 0);
		}
		const decoded = atob(binary);
		const result = new Uint8Array(decoded.length);
		for (let i = 0; i < decoded.length; i += 1) {
			result[i] = decoded.charCodeAt(i);
		}
		return result;
	} catch {
		return undefined;
	}
}

/**
 * 判断一个节点是不是证书的「正文」（TBSCertificate）的开头。
 * TBS 的前两个字段固定是「版本号（可选）+ 序列号」，后面紧跟签名算法。
 */
function hasTbsHeader(tbs: DerNode): boolean {
	const [version, serial] = tbs.children;
	if (!version || !serial) {
		return false;
	}
	// 版本号可以是显式的 [0] { INTEGER }，也可以省略（此时第一个字段就是序列号）
	const versionOk = isContext(version, 0)
		? version.children.some((child) => isUniversal(child, UniversalTag.INTEGER))
		: isUniversal(version, UniversalTag.INTEGER);
	return versionOk && isUniversal(serial, UniversalTag.INTEGER);
}

/**
 * 判断一个节点是不是一张 X.509 证书。
 *
 * 证书的固定结构是：
 *   Certificate ::= SEQUENCE {
 *       tbsCertificate SEQUENCE { [0] { INTEGER 版本 }, INTEGER 序列号, SEQUENCE 签名算法, 签发者, 有效期, 主体, 公钥 },
 *       signatureAlgorithm SEQUENCE,
 *       signatureValue BIT STRING }
 * 只用结构特征判断，不依赖任何厂商的定义；这个组合在其他数据里几乎不可能出现。
 */
export function isCertificateNode(node: DerNode): boolean {
	if (!isUniversal(node, UniversalTag.SEQUENCE) || node.children.length !== 3) {
		return false;
	}
	const [tbs, algorithm, signature] = node.children;
	if (!tbs || !algorithm || !signature) {
		return false;
	}
	const algorithmOk =
		isUniversal(algorithm, UniversalTag.SEQUENCE) ||
		isUniversal(algorithm, UniversalTag.OBJECT_IDENTIFIER);
	return (
		isUniversal(tbs, UniversalTag.SEQUENCE) &&
		hasTbsHeader(tbs) &&
		algorithmOk &&
		isUniversal(signature, UniversalTag.BIT_STRING) &&
		!signature.constructed
	);
}

/** 一段字节是不是 X.509 证书（把它当成 DER 解析后判断根节点） */
function looksLikeCertificate(content: Uint8Array): boolean {
	if (content.length < 100 || content[0] !== 0x30) {
		return false;
	}
	const parsed = parseDer(content);
	return parsed.ok && isCertificateNode(parsed.root);
}

/**
 * 深度优先扫描一棵 DER 子树，收集图片、证书、字符串等。
 * @param depth 当前节点相对最外层的深度，用来限制递归的层数
 */
function scan(bytes: Uint8Array, node: DerNode, depth: number, out: ScanResult): void {
	if (node.constructed) {
		// 识别国标方言里的属性：SEQUENCE { OID 类型, UTF8String 名称, UTF8String 值 }
		const [first, second, third] = node.children;
		if (
			isUniversal(node, UniversalTag.SEQUENCE) &&
			node.children.length === 3 &&
			first &&
			second &&
			third &&
			isUniversal(first, UniversalTag.OBJECT_IDENTIFIER) &&
			isUniversal(second, UniversalTag.UTF8_STRING) &&
			isUniversal(third, UniversalTag.UTF8_STRING)
		) {
			out.properties.push({
				type: nodeOid(bytes, first) ?? "",
				name: nodeText(bytes, second) ?? "",
				value: nodeText(bytes, third) ?? "",
			});
			return;
		}
		// PKCS#7 的 SignedData 里，证书是直接嵌在 certificates 集合里的，外面没有 OCTET STRING
		if (isCertificateNode(node)) {
			out.certificates.push(bytes.subarray(node.start, node.end));
			return;
		}
		for (const child of node.children) {
			scan(bytes, child, depth + 1, out);
		}
		return;
	}

	if (isUniversal(node, UniversalTag.OCTET_STRING)) {
		const content = nodeContent(bytes, node);
		if (content.length === 0) {
			return;
		}
		if (looksLikeCertificate(content)) {
			out.certificates.push(content);
			return;
		}
		// 图片：直接存字节，或者存的是 Base64 文本
		let sniffed = sniffFormat(content);
		let data = content;
		if (sniffed === undefined && isBase64Text(content)) {
			const decoded = decodeBase64(content);
			if (decoded) {
				sniffed = sniffFormat(decoded);
				data = decoded;
			}
		}
		if (sniffed !== undefined) {
			// 只认第一个找到的图片：签章数据里只有印章图片，不会有多张
			const picture = toSealPicture(data, sniffed);
			if (picture && out.picture === undefined) {
				out.picture = picture;
			}
			return;
		}
		// OCTET STRING 里还可能包着又一层 DER 结构，有限层数地钻进去继续找
		if (depth < 6 && content[0] === 0x30) {
			const nested = parseDer(content);
			if (nested.ok) {
				scan(content, nested.root, depth + 1, out);
			}
		}
		return;
	}

	if (isUniversal(node, UniversalTag.UTF8_STRING)) {
		const text = nodeText(bytes, node);
		if (text !== undefined) {
			out.strings.push({ text, kind: "utf8" });
		}
		return;
	}
	if (
		isUniversal(node, UniversalTag.IA5_STRING) ||
		isUniversal(node, UniversalTag.PRINTABLE_STRING) ||
		isUniversal(node, UniversalTag.VISIBLE_STRING)
	) {
		const text = nodeText(bytes, node);
		if (text !== undefined) {
			out.strings.push({ text, kind: "ascii" });
		}
		return;
	}
	if (isUniversal(node, UniversalTag.OBJECT_IDENTIFIER)) {
		const oid = nodeOid(bytes, node);
		if (oid) {
			out.oids.push(oid);
			if (depth === 1 && out.outerAlgorithmOid === undefined) {
				out.outerAlgorithmOid = oid;
			}
		}
		return;
	}
	if (
		isUniversal(node, UniversalTag.GENERALIZED_TIME) ||
		isUniversal(node, UniversalTag.UTC_TIME)
	) {
		const time = nodeText(bytes, node);
		if (time) {
			out.times.push(time);
		}
		return;
	}
	// 最外层（深度 1）的 BIT STRING 是对整个待签数据的签名值；
	// 更深层的 BIT STRING 是嵌在里面的其他签名，不关心
	if (depth === 1 && isUniversal(node, UniversalTag.BIT_STRING)) {
		const value = nodeBitString(bytes, node);
		if (value && value.length > 0) {
			out.signatureValue = value;
		}
	}
}

/**
 * 解析一份签章数据（SignedValue.dat 或 Seal.esl 的内容）。
 * 这个函数从不抛异常：读不出任何东西时返回一个 kind 为 "signature" 且带 error 说明的空结果，
 * 因为签章数据有问题不应该导致整份文档打不开。
 */
export function parseSesSignature(bytes: Uint8Array): SesSignatureInfo {
	const parsed = parseDer(bytes);
	if (!parsed.ok) {
		return { kind: "signature", properties: [], certificates: [], times: [], error: parsed.error };
	}
	const root = parsed.root;
	if (!isUniversal(root, UniversalTag.SEQUENCE)) {
		return {
			kind: "signature",
			properties: [],
			certificates: [],
			times: [],
			error: "最外层不是 SEQUENCE，不是签章数据的结构",
		};
	}

	const out: ScanResult = {
		strings: [],
		oids: [],
		certificates: [],
		times: [],
		properties: [],
	};
	for (const child of root.children) {
		scan(bytes, child, 1, out);
	}

	// 版本号
	const toSign = root.children[0];
	let version: number | undefined;
	if (toSign && isUniversal(toSign, UniversalTag.SEQUENCE)) {
		const first = toSign.children[0];
		if (first) {
			version = nodeInteger(bytes, first);
		}
	}

	// 只有找到了印章图片才算「盖章」；印章标识、印章名称这两个字段只对盖章有意义
	if (!out.picture) {
		return compact({
			kind: "signature" as const,
			version,
			properties: out.properties,
			certificates: out.certificates,
			times: out.times,
			oids: out.oids,
			signatureAlgorithm: out.outerAlgorithmOid ?? out.oids[0],
			signatureValue: out.signatureValue,
		});
	}

	// 印章标识：第一个「看起来像编号」的字符串（14~40 位的数字或字母，不会是普通的英文单词）
	const sealId = out.strings.find(
		(entry) => entry.kind === "ascii" && /^[0-9A-Za-z]{14,40}$/.test(entry.text),
	)?.text;
	// 印章名称：优先取属性里名字像「印章名称」的（SealName、印章名称），
	// 其次取任何带「名称」的属性，最后退回到结构里第一个 UTF-8 字符串
	const namedProperty = out.properties.find((property) => /seal/i.test(property.name));
	const sealName =
		namedProperty?.value ??
		out.properties.find((property) => property.name.includes("名称") || /name/i.test(property.name))
			?.value ??
		out.strings.find((entry) => entry.kind === "utf8")?.text;

	return compact({
		kind: "seal" as const,
		version,
		sealId,
		sealName,
		picture: out.picture,
		properties: out.properties,
		certificates: out.certificates,
		times: out.times,
		oids: out.oids,
		signatureAlgorithm: out.outerAlgorithmOid ?? out.oids[0],
		signatureValue: out.signatureValue,
	});
}
