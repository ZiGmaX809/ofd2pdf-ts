/**
 * 测试辅助：手工拼 DER（ASN.1）编码的数据。
 *
 * 签章数据与数字证书都是 DER 编码的。要测试解析器，就需要能按测试意图
 * 精确构造出各种结构的 DER 数据——包括真实文件里不常见的「不规范结构」。
 * 编码规则见 src/ses/der.ts 文件头的说明。
 */

/** 一段 DER 编码的字节 */
export type DerBytes = Uint8Array;

/** 把多个字节串依次拼接起来 */
export function concat(...parts: readonly Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** 编码「长度」字段：小于 128 用一个字节，否则用「前导字节 + 大端字节」 */
function encodeLength(length: number): Uint8Array {
	if (length < 0x80) {
		return new Uint8Array([length]);
	}
	const bytes: number[] = [];
	let value = length;
	while (value > 0) {
		bytes.unshift(value & 0xff);
		value = Math.floor(value / 256);
	}
	return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

/** 编码一个数据单元：标签字节 + 长度 + 内容 */
export function tlv(tag: number, content: Uint8Array): Uint8Array {
	return concat(new Uint8Array([tag]), encodeLength(content.length), content);
}

const TEXT_ENCODER = new TextEncoder();

/** SEQUENCE（标签 0x30）：子单元依次排列 */
export function sequence(...children: readonly Uint8Array[]): Uint8Array {
	return tlv(0x30, concat(...children));
}

/** SET（标签 0x31） */
export function set(...children: readonly Uint8Array[]): Uint8Array {
	return tlv(0x31, concat(...children));
}

/** 上下文类别的 [n]（复合类型），例如证书里的 [0] 版本号 */
export function context(n: number, ...children: readonly Uint8Array[]): Uint8Array {
	return tlv(0xa0 | n, concat(...children));
}

/** INTEGER：只支持非负整数 */
export function integer(value: number): Uint8Array {
	const bytes: number[] = [];
	let rest = value;
	// 0 也要编码成一个字节 0x00
	do {
		bytes.unshift(rest & 0xff);
		rest = Math.floor(rest / 256);
	} while (rest > 0);
	// 最高位是 1 时要在前面补一个 0x00，否则会被当成负数
	if ((bytes[0] ?? 0) >= 0x80) {
		bytes.unshift(0);
	}
	return tlv(0x02, new Uint8Array(bytes));
}

/** OCTET STRING：一段任意的字节 */
export function octetString(bytes: Uint8Array): Uint8Array {
	return tlv(0x04, bytes);
}

/** BIT STRING：第一个字节是「最后一个字节里没用的比特数」，这里总是 0 */
export function bitString(bytes: Uint8Array): Uint8Array {
	return tlv(0x03, concat(new Uint8Array([0]), bytes));
}

/** UTF8String（标签 12） */
export function utf8String(text: string): Uint8Array {
	return tlv(0x0c, TEXT_ENCODER.encode(text));
}

/** IA5String（标签 22）：ASCII 字符串 */
export function ia5String(text: string): Uint8Array {
	return tlv(0x16, TEXT_ENCODER.encode(text));
}

/** UTCTime（标签 23），例如 "200422021807Z" */
export function utcTime(text: string): Uint8Array {
	return tlv(0x17, TEXT_ENCODER.encode(text));
}

/** GeneralizedTime（标签 24），例如 "20200422020900Z" */
export function generalizedTime(text: string): Uint8Array {
	return tlv(0x18, TEXT_ENCODER.encode(text));
}

/**
 * OBJECT IDENTIFIER（标签 6）。
 * 前两个弧合并成第一个字节：值小于 40 → (0, 值)，小于 80 → (1, 值-40)，否则 → (2, 值-80)；
 * 之后每个弧按「每个字节 7 位、最高位表示还有后续」的规则编码。
 */
export function oid(dotted: string): Uint8Array {
	const arcs = dotted.split(".").map((part) => Number.parseInt(part, 10));
	const first = arcs[0] ?? 0;
	const second = arcs[1] ?? 0;
	// 测试里用到的 OID 前两个弧都在 2.x 以内且第二个弧小于 80，所以合并值一定小于 160，一个字节就够
	if (first > 2 || second >= 80) {
		throw new Error(`测试辅助不支持这种 OID：${dotted}`);
	}
	const bytes: number[] = [first * 40 + second];
	const encodeArc = (arc: number): void => {
		const stack: number[] = [arc & 0x7f];
		let rest = Math.floor(arc / 128);
		while (rest > 0) {
			stack.unshift((rest & 0x7f) | 0x80);
			rest = Math.floor(rest / 128);
		}
		bytes.push(...stack);
	};
	for (const arc of arcs.slice(2)) {
		encodeArc(arc);
	}
	return tlv(0x06, new Uint8Array(bytes));
}

// ---------------------------------------------------------------------------
// 常用的 OID
// ---------------------------------------------------------------------------

/** SM2-with-SM3 签名算法 */
export const OID_SM2_WITH_SM3 = "1.2.156.10197.1.301";
/** commonName */
export const OID_CN = "2.5.4.3";
/** organizationName */
export const OID_O = "2.5.4.10";
/** sha256WithRSAEncryption */
export const OID_SHA256_RSA = "1.2.840.113549.1.1.11";
/** rsaEncryption */
export const OID_RSA = "1.2.840.113549.1.1.1";

/** 名称里的一个属性：SEQUENCE { OID, UTF8String }，外面再包一层 SET */
function namePart(typeOid: string, value: string): Uint8Array {
	return set(sequence(oid(typeOid), utf8String(value)));
}

/**
 * 拼一张 X.509 v3 证书。
 * 只保证结构正确（能被解析器识别并读出字段），签名值等是随便填的，不能用于任何真实验证。
 */
export function certificate(
	options: {
		readonly commonName?: string;
		readonly organization?: string;
		readonly issuerCommonName?: string;
		readonly serial?: number;
		readonly notBefore?: string;
		readonly notAfter?: string;
	} = { commonName: "测试证书" },
): Uint8Array {
	const issuer = sequence(
		namePart(OID_O, "测试签发机构"),
		namePart(OID_CN, options.issuerCommonName ?? "测试根证书"),
	);
	const subject = sequence(
		namePart(OID_O, options.organization ?? "测试组织"),
		namePart(OID_CN, options.commonName ?? "测试证书"),
	);
	const tbs = sequence(
		context(0, integer(2)),
		integer(options.serial ?? 0x01719d2d),
		sequence(oid(OID_SHA256_RSA)),
		issuer,
		sequence(
			utcTime(options.notBefore ?? "200101000000Z"),
			generalizedTime(options.notAfter ?? "20301231235959Z"),
		),
		subject,
		// 主体公钥：算法标识 + 一段占位的公钥字节（把总长度撑过 100 字节，符合识别证书的最低长度）
		sequence(sequence(oid(OID_RSA)), bitString(new Uint8Array(96).fill(0x5a))),
	);
	return sequence(tbs, sequence(oid(OID_SHA256_RSA)), bitString(new Uint8Array(16).fill(0x33)));
}

/**
 * 拼一份「带印章图片」的签章数据，结构参照最常见的 ofdrw V4 写法：
 *   SEQUENCE {
 *     toSign SEQUENCE {
 *       INTEGER 版本号,
 *       sealInfo SEQUENCE {
 *         header SEQUENCE { IA5String "ES", INTEGER 版本, IA5String 厂商 },
 *         IA5String 印章 ID,
 *         propertyInfo SEQUENCE { INTEGER 类型, UTF8String 印章名称, INTEGER 1,
 *                                 SEQUENCE { OCTET STRING 印章证书 }, 时间 × 3 },
 *         picture SEQUENCE { IA5String 类型, OCTET STRING 图片, INTEGER 宽, INTEGER 高 } },
 *       OCTET STRING 签名人证书 },
 *     OBJECT 签名算法,
 *     BIT STRING 签名值 }
 */
export function sealSignature(options: {
	readonly version?: number;
	readonly sealId?: string;
	readonly sealName?: string;
	readonly picture: Uint8Array;
	readonly pictureType?: string;
	readonly signer?: Uint8Array;
}): Uint8Array {
	const picture = sequence(
		ia5String(options.pictureType ?? "PNG"),
		octetString(options.picture),
		integer(40),
		integer(40),
	);
	const sealInfo = sequence(
		sequence(ia5String("ES"), integer(options.version ?? 4), ia5String("ofdrw")),
		ia5String(options.sealId ?? "51f044b76510434e9bc67a1185c2fba5"),
		sequence(
			integer(3),
			utf8String(options.sealName ?? "测试专用章"),
			integer(1),
			sequence(octetString(certificate({ commonName: "印章证书" }))),
			generalizedTime("20200422020900Z"),
			generalizedTime("20200422020900Z"),
			generalizedTime("20220422020900Z"),
		),
		picture,
	);
	const signer =
		options.signer ?? certificate({ commonName: "签名人张三", organization: "某某公司" });
	const toSign = sequence(integer(options.version ?? 4), sealInfo, octetString(signer));
	return sequence(toSign, oid(OID_SM2_WITH_SM3), bitString(new Uint8Array(8).fill(0xab)));
}

/** 拼一个「裸 ECDSA 签名值」：SEQUENCE { INTEGER r, INTEGER s } */
export function rawEcdsaSignature(): Uint8Array {
	return sequence(integer(0x7ae5a205), integer(0x5560e25f));
}

/**
 * 拼一份 PKCS#7 SignedData 形态的数字签名（没有印章图片）：
 *   SEQUENCE { OID 内容类型, [0] { SEQUENCE { INTEGER 版本, SET { 摘要算法 }, SEQUENCE { OID 内容类型 },
 *                                   [0] { 证书, … } } } }
 */
export function pkcs7SignedData(certificates: readonly Uint8Array[]): Uint8Array {
	const signedData = sequence(
		integer(1),
		set(sequence(oid("1.2.156.10197.1.401"))),
		sequence(oid("1.2.156.10197.6.1.4.2.1")),
		context(0, ...certificates),
	);
	return sequence(oid("1.2.156.10197.6.1.4.2.2"), context(0, signedData));
}

/** 把字节串转成 Base64 文本的字节（国标方言把印章图片按 Base64 文本存放） */
export function base64Bytes(bytes: Uint8Array): Uint8Array {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return TEXT_ENCODER.encode(btoa(binary));
}
