/**
 * 签章底层能力的单元测试：DER 解析、签章数据（SES）识别、X.509 证书解析。
 *
 * 测试数据全部用 test/helpers/der.ts 手工拼出来，不依赖任何真实的签章文件。
 */
import { describe, expect, it } from "vitest";
import {
	type DerNode,
	isUniversal,
	nodeBitString,
	nodeInteger,
	nodeOid,
	nodeText,
	parseDer,
	UniversalTag,
	walkDer,
} from "../src/ses/der";
import { parseSesSignature } from "../src/ses/signature";
import { parseX509Certificate } from "../src/ses/x509";
import {
	base64Bytes,
	bitString,
	certificate,
	context,
	generalizedTime,
	ia5String,
	integer,
	OID_SM2_WITH_SM3,
	octetString,
	oid,
	pkcs7SignedData,
	rawEcdsaSignature,
	sealSignature,
	sequence,
	set,
	utcTime,
	utf8String,
} from "./helpers/der";
import { PNG_1PX } from "./helpers/ofdBuilder";

describe("DER 解析", () => {
	it("解析 SEQUENCE 里的各类型节点", () => {
		const bytes = sequence(
			integer(65536),
			oid("1.2.840.113549.1.1.1"),
			utf8String("你好"),
			ia5String("ES"),
			bitString(new Uint8Array([1, 2])),
		);
		const result = parseDer(bytes);
		if (!result.ok) {
			throw new Error(result.error);
		}
		// 下面几行从 children 里取节点；测试数据是自己拼的，结构确定，所以断言它们一定存在
		const child = (index: number): DerNode => {
			const node = result.root.children[index];
			if (!node) {
				throw new Error(`测试数据缺少第 ${index} 个子节点`);
			}
			return node;
		};
		expect(nodeInteger(bytes, child(0))).toBe(65536);
		expect(nodeOid(bytes, child(1))).toBe("1.2.840.113549.1.1.1");
		expect(nodeText(bytes, child(2))).toBe("你好");
		expect(nodeText(bytes, child(3))).toBe("ES");
		expect(isUniversal(result.root, UniversalTag.SEQUENCE)).toBe(true);
		expect(nodeBitString(bytes, child(4))).toEqual(new Uint8Array([1, 2]));
	});

	it("长格式长度、多字节标签与嵌套结构", () => {
		// 内容超过 127 字节时会用「长格式」编码长度
		const big = octetString(new Uint8Array(300).fill(7));
		const nested = sequence(sequence(context(0, integer(2)), big), set(oid("2.5.4.3")));
		const result = parseDer(nested);
		if (!result.ok) {
			throw new Error(result.error);
		}
		expect(result.root.children).toHaveLength(2);
		const inner = result.root.children[0];
		expect(inner?.children).toHaveLength(2);
		expect(inner?.children[0]?.class).toBe(2);
		expect(inner?.children[1]?.contentEnd).toBeGreaterThan(300);
	});

	it("OID 的前两个弧按规则拆分（2.100.3 不能算成 4.20.3）", () => {
		// 2.100.3 的第一个字节是 2×40+100=180，之后是弧 3
		const bytes = new Uint8Array([0x06, 0x02, 180, 0x03]);
		const result = parseDer(bytes);
		if (!result.ok) {
			throw new Error(result.error);
		}
		expect(nodeOid(bytes, result.root)).toBe("2.100.3");
	});

	it("数据被截断、长度越界、不定长编码都会报告原因而不是抛异常", () => {
		expect(parseDer(new Uint8Array(0)).ok).toBe(false);
		// 声明长度 200，实际只有 2 个字节
		expect(parseDer(new Uint8Array([0x04, 0x81, 0xc8, 0x01])).ok).toBe(false);
		// 不定长编码（长度字节为 0x80）
		expect(parseDer(new Uint8Array([0x30, 0x80, 0x00, 0x00])).ok).toBe(false);
		expect(parseDer(utf8String("x")).ok).toBe(true);
	});

	it("深度优先遍历会访问到每个节点", () => {
		const bytes = sequence(integer(1), sequence(integer(2), sequence(integer(3))));
		const result = parseDer(bytes);
		if (!result.ok) {
			throw new Error(result.error);
		}
		const depths: number[] = [];
		walkDer(result.root, (_node, depth) => {
			depths.push(depth);
		});
		expect(depths).toEqual([0, 1, 1, 2, 2, 3]);
	});
});

describe("签章数据识别", () => {
	it("带印章图片的签章：识别为盖章，读出图片、印章名称、ID、版本、签名算法", () => {
		const signer = certificate({ commonName: "签名人李四" });
		const info = parseSesSignature(
			sealSignature({
				picture: PNG_1PX,
				sealName: "某某公司财务专用章",
				sealId: "33010600000001",
				signer,
			}),
		);
		expect(info.kind).toBe("seal");
		expect(info.picture?.format).toBe("png");
		expect(info.picture?.data).toEqual(PNG_1PX);
		expect(info.sealName).toBe("某某公司财务专用章");
		expect(info.sealId).toBe("33010600000001");
		expect(info.version).toBe(4);
		expect(info.signatureAlgorithm).toBe(OID_SM2_WITH_SM3);
		expect(info.signatureValue).toHaveLength(8);
		// 两张证书：印章证书、签名人证书
		expect(info.certificates).toHaveLength(2);
		expect(info.certificates[1]).toEqual(signer);
	});

	it("印章图片按 Base64 文本存放时也能识别", () => {
		const info = parseSesSignature(sealSignature({ picture: base64Bytes(PNG_1PX) }));
		expect(info.kind).toBe("seal");
		expect(info.picture?.format).toBe("png");
		expect(info.picture?.data).toEqual(PNG_1PX);
	});

	it("印章本身是一个 OFD 文件时识别为 ofd 格式", () => {
		const nestedOfd = new Uint8Array([
			0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
		]);
		const info = parseSesSignature(sealSignature({ picture: nestedOfd, pictureType: "OFD" }));
		expect(info.kind).toBe("seal");
		expect(info.picture?.format).toBe("ofd");
	});

	it("PKCS#7 数字签名：识别为签名（没有印章），读出直接嵌入的证书", () => {
		const cert = certificate({ commonName: "数字签名证书", organization: "某某单位" });
		const info = parseSesSignature(pkcs7SignedData([cert]));
		expect(info.kind).toBe("signature");
		expect(info.picture).toBeUndefined();
		expect(info.sealName).toBeUndefined();
		expect(info.certificates).toEqual([cert]);
		expect(info.signatureAlgorithm).toBe("1.2.156.10197.6.1.4.2.2");
	});

	it("裸 ECDSA 签名值：识别为签名，没有更多信息", () => {
		const info = parseSesSignature(rawEcdsaSignature());
		expect(info.kind).toBe("signature");
		expect(info.certificates).toEqual([]);
		expect(info.error).toBeUndefined();
	});

	it("不是 DER 的数据：不抛异常，返回带原因的空结果", () => {
		const info = parseSesSignature(new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x02]));
		expect(info.kind).toBe("signature");
		expect(info.error).toBeTruthy();
		expect(parseSesSignature(new Uint8Array(0)).error).toBeTruthy();
	});

	it("国标方言的属性（OID + 名称 + 值）会被收集到 properties", () => {
		const properties = set(
			sequence(oid("1.2.156.10197.1.506"), utf8String("HoldName"), utf8String("印章持有人")),
			sequence(oid("1.2.156.10197.1.507"), utf8String("SealName"), utf8String("国标方言印章")),
		);
		const bytes = sequence(
			sequence(integer(1), octetString(new Uint8Array(16)), properties, octetString(PNG_1PX)),
			oid(OID_SM2_WITH_SM3),
			bitString(new Uint8Array(4)),
		);
		const info = parseSesSignature(bytes);
		expect(info.properties.map((property) => `${property.name}=${property.value}`)).toEqual([
			"HoldName=印章持有人",
			"SealName=国标方言印章",
		]);
		// 名称优先取属性里名字像「印章名称」的那个
		expect(info.sealName).toBe("国标方言印章");
	});
});

describe("X.509 证书解析", () => {
	it("读出版本、序列号、签发者、主体、有效期、公钥算法", () => {
		const info = parseX509Certificate(
			certificate({
				commonName: "国家税务总局某某省税务局",
				organization: "某某省税务局",
				issuerCommonName: "税务电子证书管理中心(SM2)",
				serial: 0x0300000112,
				notBefore: "191016000000Z",
				notAfter: "20241016000000Z",
			}),
		);
		expect(info).toBeDefined();
		expect(info?.version).toBe(3);
		expect(info?.serialNumber).toBe("0300000112");
		expect(info?.subjectCommonName).toBe("国家税务总局某某省税务局");
		expect(info?.subjectOrganization).toBe("某某省税务局");
		expect(info?.issuer.find((part) => part.shortName === "CN")?.value).toBe(
			"税务电子证书管理中心(SM2)",
		);
		expect(info?.notBefore).toBe("2019-10-16T00:00:00Z");
		expect(info?.notAfter).toBe("2024-10-16T00:00:00Z");
		expect(info?.publicKeyAlgorithm).toBe("1.2.840.113549.1.1.1");
		expect(info?.signatureAlgorithm).toBe("1.2.840.113549.1.1.11");
	});

	it("UTCTime 的两位年份：00~49 算 2000 年代，50~99 算 1900 年代", () => {
		expect(parseX509Certificate(certificate({ notBefore: "500101000000Z" }))?.notBefore).toBe(
			"1950-01-01T00:00:00Z",
		);
		expect(parseX509Certificate(certificate({ notAfter: "491231235959Z" }))?.notAfter).toBe(
			"2049-12-31T23:59:59Z",
		);
	});

	it("不认识的名称属性只保留 OID，不保留简称", () => {
		const cert = sequence(
			sequence(
				context(0, integer(2)),
				integer(1),
				sequence(oid("1.2.840.113549.1.1.11")),
				sequence(set(sequence(oid("2.5.4.3"), utf8String("签发者")))),
				sequence(utcTime("200101000000Z"), generalizedTime("20301231235959Z")),
				sequence(set(sequence(oid("1.3.6.1.4.1.99999.1"), utf8String("自定义属性值")))),
				sequence(sequence(oid("1.2.840.113549.1.1.1")), bitString(new Uint8Array(96))),
			),
			sequence(oid("1.2.840.113549.1.1.11")),
			bitString(new Uint8Array(16)),
		);
		const info = parseX509Certificate(cert);
		expect(info?.subject).toEqual([{ type: "1.3.6.1.4.1.99999.1", value: "自定义属性值" }]);
		expect(info?.subjectCommonName).toBeUndefined();
	});

	it("不是证书的字节返回 undefined", () => {
		expect(parseX509Certificate(new Uint8Array(128))).toBeUndefined();
		expect(parseX509Certificate(sealSignature({ picture: PNG_1PX }))).toBeUndefined();
	});
});
