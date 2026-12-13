/**
 * X.509 证书信息的解析：从证书字节里读出主体、签发者、有效期等。
 *
 * 签章数据里带着证书（DER 编码），但光有字节没法直接展示给用户。
 * 这个模块只读取证书里「写在明文上的信息」，不做下面这些事：
 *   - 不验证证书链（证书是不是可信机构签发的）；
 *   - 不验证签章里的签名值。
 * 这些需要密码学运算和可信根证书列表，属于调用方按需接入的能力。
 *
 * ## 证书结构（RFC 5280）
 *
 *   Certificate ::= SEQUENCE {
 *       tbsCertificate SEQUENCE {
 *           [0] 版本号（可选，省略表示 v1）,
 *           序列号 INTEGER,
 *           签名算法 SEQUENCE { OID, 参数 },
 *           签发者 Name,
 *           有效期 SEQUENCE { 起始时间, 结束时间 },
 *           主体 Name,
 *           主体公钥 SEQUENCE { 算法 SEQUENCE { OID }, 公钥 BIT STRING },
 *           ...（可选字段与扩展）
 *       },
 *       签名算法 SEQUENCE,
 *       签名值 BIT STRING }
 *
 * 其中的 Name（名称）是「可分辨名称」，结构是「若干组属性，每组里若干个 键值对」：
 *   Name ::= SEQUENCE OF SET OF SEQUENCE { 类型 OID, 值 }
 * 例如主体的 commonName = 张三、organizationName = 某某公司。
 */
import { compact } from "../core/object";
import {
	type DerNode,
	isContext,
	isUniversal,
	nodeContent,
	nodeOid,
	nodeText,
	parseDer,
	UniversalTag,
} from "./der";
import { isCertificateNode } from "./signature";

/** 名称里的一个属性，例如 commonName = "张三" */
export interface X509NamePart {
	/** 属性类型的 OID，例如 2.5.4.3 表示 commonName */
	readonly type: string;
	/** 属性类型的常用简称（CN、O、OU 等）；不认识的类型没有这一项 */
	readonly shortName?: string;
	/** 属性值 */
	readonly value: string;
}

/** 证书信息 */
export interface X509CertificateInfo {
	/** 版本号：1、2、3 */
	readonly version: number;
	/** 序列号（十六进制字符串） */
	readonly serialNumber: string;
	/** 证书自身的签名算法 OID */
	readonly signatureAlgorithm?: string;
	readonly issuer: readonly X509NamePart[];
	readonly subject: readonly X509NamePart[];
	/** 有效期起始时间，ISO 8601 格式（UTC），例如 2020-04-22T02:09:00Z */
	readonly notBefore?: string;
	/** 有效期结束时间 */
	readonly notAfter?: string;
	/** 公钥算法 OID，例如 1.2.840.113549.1.1.1 是 RSA，1.2.840.10045.2.1 是椭圆曲线 */
	readonly publicKeyAlgorithm?: string;
	/** 主体的通用名称（CN）。最常用的字段，单独拿出来方便直接用 */
	readonly subjectCommonName?: string;
	/** 主体的组织名称（O） */
	readonly subjectOrganization?: string;
}

/** 常见的名称属性 OID 与简称的对照 */
const NAME_OIDS: ReadonlyMap<string, string> = new Map([
	["2.5.4.3", "CN"], // commonName 通用名称
	["2.5.4.4", "SN"], // surname 姓
	["2.5.4.5", "serialNumber"], // 证件号码
	["2.5.4.6", "C"], // countryName 国家
	["2.5.4.7", "L"], // localityName 地区/城市
	["2.5.4.8", "ST"], // stateOrProvinceName 省/州
	["2.5.4.10", "O"], // organizationName 组织名称
	["2.5.4.11", "OU"], // organizationalUnitName 部门名称
	["2.5.4.42", "GN"], // givenName 名
	["1.2.840.113549.1.9.1", "emailAddress"], // 电子邮箱
]);

/**
 * 把 ASN.1 的时间字符串换算成 ISO 8601 格式。
 * 两种写法：
 *   - UTCTime：YYMMDDHHMMSSZ，年份只有后两位，约定 00~49 表示 2000~2049 年、50~99 表示 1950~1999 年；
 *   - GeneralizedTime：YYYYMMDDHHMMSSZ，年份是四位。
 * 换算时只整理格式，不做时区换算（证书里的时间一律是 UTC）。
 */
function formatAsn1Time(raw: string | undefined): string | undefined {
	if (!raw) {
		return undefined;
	}
	let rest = raw.trim();
	let year = "";
	if (rest.length >= 13 && /^\d{13}/.test(rest)) {
		// GeneralizedTime
		year = rest.slice(0, 4);
		rest = rest.slice(4);
	} else if (rest.length >= 11 && /^\d{11}/.test(rest)) {
		// UTCTime
		const two = Number.parseInt(rest.slice(0, 2), 10);
		year = String(two < 50 ? 2000 + two : 1900 + two);
		rest = rest.slice(2);
	} else {
		return raw;
	}
	const month = rest.slice(0, 2);
	const day = rest.slice(2, 4);
	const hour = rest.slice(4, 6);
	const minute = rest.slice(6, 8);
	const second = rest.slice(8, 10);
	return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

/** 读取名称里某个属性的值，处理多种字符编码 */
function readNameValue(bytes: Uint8Array, node: DerNode): string {
	// BMPString 是 UTF-16 大端编码；T61String 是 Latin-1；其余文本类型都是 ASCII 兼容的
	if (isUniversal(node, 30)) {
		const content = nodeContent(bytes, node);
		let result = "";
		for (let i = 0; i + 1 < content.length; i += 2) {
			result += String.fromCharCode(((content[i] ?? 0) << 8) | (content[i + 1] ?? 0));
		}
		return result;
	}
	if (isUniversal(node, 20)) {
		const content = nodeContent(bytes, node);
		let result = "";
		for (let i = 0; i < content.length; i += 1) {
			result += String.fromCharCode(content[i] ?? 0);
		}
		return result;
	}
	return nodeText(bytes, node) ?? "";
}

/** 解析名称（签发者或主体） */
function parseName(bytes: Uint8Array, node: DerNode | undefined): X509NamePart[] {
	const parts: X509NamePart[] = [];
	if (!node) {
		return parts;
	}
	// Name 是「SET 的 SEQUENCE」，每个 SET 里是若干个 SEQUENCE { OID, 值 }
	for (const group of node.children) {
		for (const entry of group.children) {
			const [typeNode, valueNode] = entry.children;
			const type = typeNode ? nodeOid(bytes, typeNode) : undefined;
			if (type && valueNode) {
				const value = readNameValue(bytes, valueNode);
				const shortName = NAME_OIDS.get(type);
				parts.push(shortName ? { type, shortName, value } : { type, value });
			}
		}
	}
	return parts;
}

/** 在名称里找第一个指定简称的属性值 */
function findNamePart(parts: readonly X509NamePart[], shortName: string): string | undefined {
	return parts.find((part) => part.shortName === shortName)?.value;
}

/**
 * 解析一张证书，读出主体、签发者、有效期等信息。
 * 输入不是合法的证书时返回 undefined（不抛异常）。
 */
export function parseX509Certificate(der: Uint8Array): X509CertificateInfo | undefined {
	const parsed = parseDer(der);
	if (!parsed.ok || !isCertificateNode(parsed.root)) {
		return undefined;
	}
	const tbs = parsed.root.children[0];
	if (!tbs) {
		return undefined;
	}
	const nodes = [...tbs.children];
	// 版本号是可选的：有的话是第一个字段（[0] 里包着一个 INTEGER），没有则表示 v1
	let version = 1;
	if (nodes.length > 0 && nodes[0] && isContext(nodes[0], 0)) {
		const versionNode = nodes[0].children.find((child) => isUniversal(child, UniversalTag.INTEGER));
		if (versionNode) {
			// 证书里的版本号从 0 开始记：0 表示 v1、1 表示 v2、2 表示 v3
			const content = nodeContent(der, versionNode);
			version = content.length > 0 ? (content[0] ?? 0) + 1 : 1;
		}
		nodes.shift();
	}

	const [serialNode, signatureNode, issuerNode, validityNode, subjectNode, publicKeyNode] = nodes;
	if (!serialNode || !isUniversal(serialNode, UniversalTag.INTEGER)) {
		return undefined;
	}
	// 序列号可能很大（常见 16 字节，超出 JS 的安全整数范围），所以按十六进制字符串输出
	const serialBytes = nodeContent(der, serialNode);
	let serialNumber = "";
	for (let i = 0; i < serialBytes.length; i += 1) {
		serialNumber += (serialBytes[i] ?? 0).toString(16).padStart(2, "0");
	}

	const [notBeforeNode, notAfterNode] = validityNode?.children ?? [];
	const subject = parseName(der, subjectNode);
	return compact({
		version,
		serialNumber,
		signatureAlgorithm: signatureNode
			? signatureNode.children[0]
				? nodeOid(der, signatureNode.children[0])
				: undefined
			: undefined,
		issuer: parseName(der, issuerNode),
		subject,
		notBefore: formatAsn1Time(notBeforeNode ? nodeText(der, notBeforeNode) : undefined),
		notAfter: formatAsn1Time(notAfterNode ? nodeText(der, notAfterNode) : undefined),
		publicKeyAlgorithm: publicKeyNode?.children[0]?.children[0]
			? nodeOid(der, publicKeyNode.children[0].children[0])
			: undefined,
		subjectCommonName: findNamePart(subject, "CN"),
		subjectOrganization: findNamePart(subject, "O"),
	});
}
