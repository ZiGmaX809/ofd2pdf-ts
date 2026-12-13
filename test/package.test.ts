/**
 * 包读取层的单元测试：ZIP 读取、路径定位、文本解码、XML 解析。
 *
 * 全部使用测试内构造的数据，不依赖任何真实 OFD 样本，
 * 所以这些测试在任何机器上都能跑（真样本回归见 test/samples）。
 */
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { isOfdError, OfdErrorCode } from "../src/core/errors";
import {
	dirname,
	joinPath,
	locCandidates,
	resolveLoc,
	resolveLocDetailed,
	resolveResourceFile,
} from "../src/package/locate";
import { normalizePath, OfdPackage, type OfdPackageOptions } from "../src/package/ofdPackage";
import { decodeText } from "../src/package/textDecode";
import { XmlElement } from "../src/package/xmlElement";
import { buildRawZip, crc32, utf8 } from "./helpers/rawZip";
import { registerXmlParseSuite } from "./helpers/xmlParseSuite";

/** 用 jszip 生成一个标准 ZIP 并加载成 OfdPackage */
async function makePackage(
	files: Record<string, string | Uint8Array>,
	options: OfdPackageOptions = {},
): Promise<OfdPackage> {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(files)) {
		zip.file(name, content);
	}
	return OfdPackage.load(await zip.generateAsync({ type: "uint8array" }), options);
}

/** 两个字符的 GBK 编码（手工拼 ZIP 时文件名没法用 TextEncoder 编成 GBK，只能写死字节） */
const GBK_IMAGE_PNG = new Uint8Array([0xcd, 0xbc, 0xc6, 0xac, 0x2e, 0x70, 0x6e, 0x67]); // 图片.png
const GBK_TITLE = new Uint8Array([0xb1, 0xea, 0xcc, 0xe2]); // 标题
const GBK_BODY = new Uint8Array([0xd5, 0xfd, 0xce, 0xc4]); // 正文

/** 当前运行环境是否支持 GB18030 解码（小体积 ICU 的 Node 构建可能不支持） */
const SUPPORTS_GBK: boolean = (() => {
	try {
		return new TextDecoder("gb18030").decode(GBK_TITLE) === "标题";
	} catch {
		return false;
	}
})();

describe("normalizePath / 路径工具", () => {
	it("消解 . 与 ..、统一斜杠、去掉开头斜杠", () => {
		expect(normalizePath("/Doc_0/Pages/Page_0/Content.xml")).toBe("Doc_0/Pages/Page_0/Content.xml");
		expect(normalizePath("Doc_0\\Res\\a.png")).toBe("Doc_0/Res/a.png");
		expect(normalizePath("Doc_0/./Pages//Page_0/../Page_1/Content.xml")).toBe(
			"Doc_0/Pages/Page_1/Content.xml",
		);
		expect(normalizePath("../../outside.txt")).toBe("outside.txt");
	});
});

describe("ZIP 加载", () => {
	it("空内容 / 非 ZIP 内容 / 空包都报 InvalidPackage", async () => {
		const cases: Uint8Array[] = [new Uint8Array(0), utf8("这不是一个压缩包"), buildRawZip([])];
		for (const data of cases) {
			const error = await OfdPackage.load(data).catch((e: unknown) => e);
			expect(isOfdError(error)).toBe(true);
			if (isOfdError(error)) {
				expect(error.code).toBe(OfdErrorCode.InvalidPackage);
			}
		}
	});

	it("支持传入大缓冲区的一个视图（byteOffset 不为 0）", async () => {
		const zip = new JSZip();
		zip.file("OFD.xml", "<OFD/>");
		const whole = await zip.generateAsync({ type: "uint8array" });
		const padded = new Uint8Array(whole.byteLength + 20);
		padded.set(whole, 10);
		const pkg = await OfdPackage.load(padded.subarray(10, 10 + whole.byteLength));
		expect(pkg.fileNames).toEqual(["OFD.xml"]);
	});

	it("目录条目不计入文件列表", async () => {
		const zip = new JSZip();
		zip.folder("Doc_0/Pages");
		zip.file("Doc_0/Document.xml", "<Document/>");
		const pkg = await OfdPackage.load(await zip.generateAsync({ type: "uint8array" }));
		expect(pkg.fileCount).toBe(1);
	});

	it('CRC 校验值算法正确（ZIP 规范测试向量："123456789" → 0xCBF43926）', () => {
		expect(crc32(utf8("123456789"))).toBe(0xcbf43926);
	});
});

describe("路径匹配", () => {
	const files = {
		"OFD.xml": "<OFD/>",
		"Doc_0/Document.xml": "<Document/>",
		"Doc_0/PublicRes.xml": "<Res/>",
		"Doc_0/Pages/Page_0/Content.xml": "<Page/>",
		"Doc_0/Pages/Page_1/Content.xml": "<Page/>",
		"Doc_0/Res/a.png": new Uint8Array([1, 2, 3]),
		"Doc_0/Res/图片.png": new Uint8Array([4, 5, 6]),
		"Doc_1/Signs/seal.png": new Uint8Array([7, 8, 9]),
	};

	it("精确匹配", async () => {
		const pkg = await makePackage(files);
		expect(pkg.resolve("Doc_0/Document.xml")).toBe("Doc_0/Document.xml");
		expect(pkg.resolveDetailed("Doc_0/Document.xml")?.match).toBe("exact");
		expect(pkg.has("Doc_0/Document.xml")).toBe(true);
	});

	it("不区分大小写", async () => {
		const pkg = await makePackage(files);
		const resolved = pkg.resolveDetailed("doc_0/DOCUMENT.XML");
		expect(resolved).toEqual({ name: "Doc_0/Document.xml", match: "case-insensitive" });
	});

	it("按路径后缀兜底（XML 里漏写了目录）", async () => {
		const pkg = await makePackage(files);
		const resolved = pkg.resolveDetailed("Pages/Page_1/Content.xml");
		expect(resolved).toEqual({ name: "Doc_0/Pages/Page_1/Content.xml", match: "fuzzy" });
		expect(pkg.resolve("Document.xml")).toBe("Doc_0/Document.xml");
	});

	it("只按文件名兜底：唯一时才采用，重名时返回 undefined 以免拿错", async () => {
		const pkg = await makePackage(files);
		expect(pkg.resolveDetailed("seal.png")).toEqual({
			name: "Doc_1/Signs/seal.png",
			match: "fuzzy",
		});
		expect(pkg.resolve("a.png")).toBe("Doc_0/Res/a.png");
		expect(pkg.resolve("Content.xml")).toBeUndefined();
	});

	it("反斜杠、URL 百分号编码的路径都能找到同一个文件", async () => {
		const pkg = await makePackage(files);
		expect(pkg.resolve("Doc_0\\Res\\a.png")).toBe("Doc_0/Res/a.png");
		expect(pkg.resolve("%E5%9B%BE%E7%89%87.png")).toBe("Doc_0/Res/图片.png");
		expect(pkg.resolve("Doc_0/Res/%E5%9B%BE%E7%89%87.png")).toBe("Doc_0/Res/图片.png");
	});

	it("不存在的路径返回 undefined，空路径也返回 undefined", async () => {
		const pkg = await makePackage(files);
		expect(pkg.resolve("Doc_0/nothing.xml")).toBeUndefined();
		expect(pkg.resolve("")).toBeUndefined();
	});

	it("GBK 文件名（未设置 UTF-8 标志位）：两种编码读法都能查到同一个文件", async (ctx) => {
		if (!SUPPORTS_GBK) {
			ctx.skip();
			return;
		}
		const pkg = await OfdPackage.load(
			buildRawZip([
				{ nameBytes: GBK_IMAGE_PNG, data: utf8("png-data") },
				{ nameBytes: utf8("OFD.xml"), data: utf8("<OFD/>") },
			]),
		);
		// 这几个 GBK 字节恰好也是合法的 UTF-8，所以主名字按 UTF-8 读出来是两个希腊字母
		expect(pkg.fileCount).toBe(2);
		// 按 GBK 读法「图片.png」查得到（XML 里通常就是这么引用的）
		const byGbk = pkg.resolveDetailed("图片.png");
		expect(byGbk).toEqual({ name: "ͼƬ.png", match: "exact" });
		// 按 UTF-8 读法也查得到
		expect(pkg.resolve("ͼƬ.png")).toBe("ͼƬ.png");
		// 两种写法读到的是同一份内容、共用同一份解压缓存
		const viaGbk = pkg.readBytes("图片.png");
		expect(pkg.readBytes("ͼƬ.png")).toBe(viaGbk);
		expect(new TextDecoder().decode(await viaGbk)).toBe("png-data");
	});

	it("带加密标志位的条目：报 OfdError 而不是未知异常", async () => {
		const data = buildRawZip([
			{ nameBytes: utf8("secret.xml"), data: utf8("hidden"), encrypted: true },
		]);
		const outcome = await (async (): Promise<unknown> => {
			try {
				const pkg = await OfdPackage.load(data);
				return await pkg.readBytes("secret.xml");
			} catch (error) {
				return error;
			}
		})();
		expect(isOfdError(outcome)).toBe(true);
		if (isOfdError(outcome)) {
			expect([OfdErrorCode.EncryptedEntry, OfdErrorCode.InvalidPackage]).toContain(outcome.code);
		}
	});
});

describe("readBytes：缓存、并发、安全上限", () => {
	it("并发读取同一路径只解压一次（返回同一个 Promise）", async () => {
		const pkg = await makePackage({ "OFD.xml": "<OFD/>" });
		const first = pkg.readBytes("OFD.xml");
		const second = pkg.readBytes("OFD.xml");
		expect(first).toBe(second);
		expect(await first).toEqual(utf8("<OFD/>"));
	});

	it("不同写法访问同一个文件，共用同一份解压结果", async () => {
		const pkg = await makePackage({ "Doc_0/Document.xml": "<Document/>" });
		const first = await pkg.readBytes("Doc_0/Document.xml");
		const second = await pkg.readBytes("doc_0/document.xml");
		const third = await pkg.readBytes("Document.xml");
		expect(second).toBe(first);
		expect(third).toBe(first);
	});

	it("超出缓存额度时逐出最久未使用的条目", async () => {
		const content = "x".repeat(60);
		const pkg = await makePackage(
			{ "a.bin": content, "b.bin": content, "c.bin": content },
			{ cacheBytes: 100 },
		);
		const a1 = pkg.readBytes("a.bin");
		await a1;
		const b1 = pkg.readBytes("b.bin");
		await b1;
		// b 入缓存后总量 120 > 100，最久未使用的 a 被逐出，所以再读 a 是一次新的解压
		const a2 = pkg.readBytes("a.bin");
		expect(a2).not.toBe(a1);
		await a2;
		// a 重新入缓存后 b 被逐出；再读 b 应该也是新的一次解压
		const b2 = pkg.readBytes("b.bin");
		expect(b2).not.toBe(b1);
	});

	it("resolveStrict：只认路径本身写得对的匹配，不做模糊匹配", async () => {
		const pkg = await makePackage({ "Doc_0/Res/a.png": new Uint8Array([1]) });
		expect(pkg.resolveStrict("Doc_0/Res/a.png")).toEqual({
			name: "Doc_0/Res/a.png",
			match: "exact",
		});
		expect(pkg.resolveStrict("doc_0/res/A.PNG")).toEqual({
			name: "Doc_0/Res/a.png",
			match: "case-insensitive",
		});
		// 模糊匹配能找到，但 strict 不认
		expect(pkg.resolve("a.png")).toBe("Doc_0/Res/a.png");
		expect(pkg.resolveStrict("a.png")).toBeUndefined();
		expect(pkg.resolveStrict("Res/a.png")).toBeUndefined();
	});

	it("超过解压大小上限时拒绝读取", async () => {
		const pkg = await makePackage({ "big.bin": "x".repeat(1000) }, { maxEntryBytes: 512 });
		await expect(pkg.readBytes("big.bin")).rejects.toMatchObject({
			code: OfdErrorCode.UnsupportedFeature,
		});
	});

	it("恰好等于上限的条目可以读取", async () => {
		const pkg = await makePackage({ "ok.bin": "x".repeat(16) }, { maxEntryBytes: 16 });
		expect((await pkg.readBytes("ok.bin")).byteLength).toBe(16);
	});

	it("读取不存在的文件报 MissingEntry，且不抛同步异常", async () => {
		const pkg = await makePackage({ "OFD.xml": "<OFD/>" });
		await expect(pkg.readBytes("nothing.xml")).rejects.toMatchObject({
			code: OfdErrorCode.MissingEntry,
		});
	});

	it("dispose 之后不能再使用（通过 Promise 拒绝报告，不抛同步异常）", async () => {
		const pkg = await makePackage({ "OFD.xml": "<OFD/>" });
		pkg.dispose();
		await expect(pkg.readBytes("OFD.xml")).rejects.toMatchObject({
			code: OfdErrorCode.InvalidArgument,
		});
	});
});

describe("readXml / tryReadXml", () => {
	it("解析结果会缓存：两次读到的是同一个根元素对象", async () => {
		const pkg = await makePackage({
			"Doc_0/Document.xml": '<Document xmlns="http://www.ofdspec.org/2016"/>',
		});
		const first = await pkg.readXml("Doc_0/Document.xml");
		const second = await pkg.readXml("doc_0/document.xml");
		expect(second).toBe(first);
		expect(first.name).toBe("Document");
	});

	it("XML 损坏时 readXml 抛 MalformedXml，tryReadXml 返回 undefined", async () => {
		const pkg = await makePackage({ "broken.xml": "<a><b></a>" });
		await expect(pkg.readXml("broken.xml")).rejects.toMatchObject({
			code: OfdErrorCode.MalformedXml,
		});
		expect(await pkg.tryReadXml("broken.xml")).toBeUndefined();
	});

	it("tryReadXml 读取不存在的文件返回 undefined", async () => {
		const pkg = await makePackage({ "OFD.xml": "<OFD/>" });
		expect(await pkg.tryReadXml("missing.xml")).toBeUndefined();
	});

	it("tryReadXml 对不规范的 XML 仍然返回结果", async () => {
		const pkg = await makePackage({
			"annot.xml": '<ofd:Annotations ofd:Version="1.0"><ofd:Page/></ofd:Annotations>',
		});
		const result = await pkg.tryReadXml("annot.xml");
		expect(result?.root.name).toBe("Annotations");
		expect(result?.resolved.name).toBe("annot.xml");
	});
});

describe("decodeText：编码识别", () => {
	it("UTF-8", () => {
		expect(decodeText(utf8('<?xml version="1.0"?><标题>正文</标题>'))).toBe(
			'<?xml version="1.0"?><标题>正文</标题>',
		);
	});

	it("UTF-8 BOM 会被去掉", () => {
		expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x3c, 0x61, 0x2f, 0x3e]))).toBe("<a/>");
	});

	it("UTF-16LE BOM", () => {
		expect(
			decodeText(new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e, 0x00])),
		).toBe("<a/>");
	});

	it("声明为 GBK 且内容是 GBK 时按声明解码", (ctx) => {
		if (!SUPPORTS_GBK) {
			ctx.skip();
			return;
		}
		// 夹具必须整体都是 GBK：标签名里的中文也得用 GBK 字节，不能混用两种编码
		const bytes = new Uint8Array([
			...utf8('<?xml version="1.0" encoding="GBK"?><Title>'),
			...GBK_TITLE,
			...utf8("</Title><Body>"),
			...GBK_BODY,
			...utf8("</Body>"),
		]);
		expect(decodeText(bytes)).toBe(
			'<?xml version="1.0" encoding="GBK"?><Title>标题</Title><Body>正文</Body>',
		);
	});

	it("声明是 UTF-8 但实际是 GBK 时，自动改用 GB18030", (ctx) => {
		if (!SUPPORTS_GBK) {
			ctx.skip();
			return;
		}
		const bytes = new Uint8Array([
			...utf8('<?xml version="1.0" encoding="UTF-8"?><Title>'),
			...GBK_TITLE,
			...utf8("</Title>"),
		]);
		expect(decodeText(bytes)).toBe('<?xml version="1.0" encoding="UTF-8"?><Title>标题</Title>');
	});

	it("没有声明、也不是合法 UTF-8 的字节按 GB18030 解码", (ctx) => {
		if (!SUPPORTS_GBK) {
			ctx.skip();
			return;
		}
		expect(decodeText(GBK_TITLE)).toBe("标题");
	});

	it("UTF-8 文件里混了个别坏字节：只把坏字节换成替换字符，其余内容不受影响", () => {
		// 「正文」的 UTF-8 编码被截断成一个孤立的字节，后面跟着一个足够长的合法片段
		const bytes = new Uint8Array([
			...utf8("<Page><TextCode>"),
			0xe6,
			...utf8(`</TextCode><Note>${"正常内容".repeat(20)}</Note></Page>`),
		]);
		const decoded = decodeText(bytes);
		expect(decoded.startsWith("<Page><TextCode>\uFFFD</TextCode><Note>正常内容")).toBe(true);
		expect(decoded.endsWith("</Note></Page>")).toBe(true);
	});

	it("无法按任何编码解出的字节，用替换字符兜底而不是抛异常", () => {
		expect(decodeText(new Uint8Array([0x3c, 0x61, 0x3e, 0x81]))).toBe("<a>\uFFFD");
	});
});

// XML 解析用例单独放在 helpers/xmlParseSuite.ts：同一组用例要在 Node 与浏览器两种环境下各跑一遍
registerXmlParseSuite();

describe("XmlElement", () => {
	const root = new XmlElement("Page", new Map([["BaseLoc", "Res"]]), [
		new XmlElement(
			"PathObject",
			new Map([
				["ID", "1"],
				["LineWidth", "0.5"],
			]),
			[],
			"",
		),
		new XmlElement("PathObject", new Map([["id", "2"]]), [
			new XmlElement("AbbreviatedData", new Map(), [], "M 0 0 L 1 1"),
		]),
	]);

	it("属性读取：精确、不区分大小写、默认值", () => {
		expect(root.attr("BaseLoc")).toBe("Res");
		expect(root.attr("baseloc")).toBe("Res");
		expect(root.attrOr("missing", "fallback")).toBe("fallback");
		expect(root.attrOr("BaseLoc", "fallback")).toBe("Res");
		expect(root.hasAttr("BaseLoc")).toBe(true);
		expect(root.hasAttr("nope")).toBe(false);
	});

	it("子元素查找：child / all / textOf / find", () => {
		expect(root.child("PathObject")?.attr("ID")).toBe("1");
		expect(root.all("pathobject")).toHaveLength(2);
		expect(root.all("PathObject")[1]?.attr("id")).toBe("2");
		expect(root.child("Nope")).toBeUndefined();
		expect(root.find("AbbreviatedData")?.text).toBe("M 0 0 L 1 1");
		expect(root.findAll("PathObject")).toHaveLength(2);
	});

	it("元素与属性名都支持不区分大小写", () => {
		expect(root.child("PATHOBJECT")?.attr("linewidth")).toBe("0.5");
	});
});

describe("ST_Loc 定位", () => {
	it("候选路径按优先级排列", () => {
		expect(locCandidates("Doc_0/Document.xml", "Pages/Page_0/Content.xml")).toEqual([
			"Doc_0/Pages/Page_0/Content.xml",
			"Pages/Page_0/Content.xml",
		]);
		expect(locCandidates("Doc_0/Pages/Page_0/Page.xml", "Content.xml")).toEqual([
			"Doc_0/Pages/Page_0/Content.xml",
			"Content.xml",
		]);
		expect(locCandidates("Doc_0/Document.xml", "/Doc_0/Res/a.png")).toEqual([
			"Doc_0/Res/a.png",
			"Doc_0/Doc_0/Res/a.png",
		]);
		expect(locCandidates("Doc_0/Document.xml", "  ")).toEqual([]);
	});

	it("dirname / joinPath", () => {
		expect(dirname("Doc_0/Document.xml")).toBe("Doc_0");
		expect(dirname("OFD.xml")).toBe("");
		expect(joinPath("", "Doc_0/Document.xml")).toBe("Doc_0/Document.xml");
		expect(joinPath("Doc_0", "../Doc_1/x.xml")).toBe("Doc_1/x.xml");
	});

	it("相对于引用它的 XML 文件解析（OFD.xml → Document.xml → Page → Content）", async () => {
		const pkg = await makePackage({
			"OFD.xml": "<OFD/>",
			"Doc_0/Document.xml": "<Document/>",
			"Doc_0/Pages/Page_0/Page.xml": "<Page/>",
			"Doc_0/Pages/Page_0/Content.xml": "<Content/>",
		});
		expect(resolveLoc(pkg, "OFD.xml", "Doc_0/Document.xml")?.name).toBe("Doc_0/Document.xml");
		expect(resolveLoc(pkg, "Doc_0/Document.xml", "Pages/Page_0/Page.xml")?.name).toBe(
			"Doc_0/Pages/Page_0/Page.xml",
		);
		expect(resolveLoc(pkg, "Doc_0/Pages/Page_0/Page.xml", "Content.xml")?.name).toBe(
			"Doc_0/Pages/Page_0/Content.xml",
		);
	});

	it("文档目录不叫 Doc_0 也能正确解析", async () => {
		const pkg = await makePackage({
			"OFD.xml": "<OFD/>",
			"Doc_1/Document.xml": "<Document/>",
			"Doc_1/Pages/Page_0/Content.xml": "<Content/>",
		});
		expect(resolveLoc(pkg, "OFD.xml", "Doc_1/Document.xml")?.name).toBe("Doc_1/Document.xml");
		expect(resolveLoc(pkg, "Doc_1/Document.xml", "Pages/Page_0/Content.xml")?.name).toBe(
			"Doc_1/Pages/Page_0/Content.xml",
		);
	});

	it("不规范写法：相对路径漏了文档目录前缀 / 绝对路径相对于文档目录，都能靠兜底找到", async () => {
		const pkg = await makePackage({
			"OFD.xml": "<OFD/>",
			"Doc_0/Document.xml": "<Document/>",
			"Doc_0/Res/image.png": new Uint8Array([1]),
		});
		// Document.xml 里写 Doc_0/Res/image.png：按标准应解析为 Doc_0/Doc_0/Res/image.png（不存在），
		// 兜底成相对于包根后命中
		expect(resolveLocDetailed(pkg, "Doc_0/Document.xml", "Doc_0/Res/image.png")).toEqual({
			resolved: { name: "Doc_0/Res/image.png", match: "exact" },
			rule: "fallback",
		});
		// Document.xml 里写 /Res/image.png：按标准应解析为包根下的 Res/image.png（不存在），
		// 兜底成相对于文档目录后命中
		expect(resolveLoc(pkg, "Doc_0/Document.xml", "/Res/image.png")?.name).toBe(
			"Doc_0/Res/image.png",
		);
		// 大小写不一致也能找到
		expect(resolveLoc(pkg, "Doc_0/Document.xml", "res/IMAGE.PNG")?.name).toBe(
			"Doc_0/Res/image.png",
		);
	});

	it("规范写法会被标注为 standard", async () => {
		const pkg = await makePackage({
			"OFD.xml": "<OFD/>",
			"Doc_0/Document.xml": "<Document/>",
			"Doc_0/Res/image.png": new Uint8Array([1]),
		});
		expect(resolveLocDetailed(pkg, "Doc_0/Document.xml", "Res/image.png")?.rule).toBe("standard");
		// 大小写不一致属于轻微不规范，但路径本身是对的，仍算 standard
		expect(resolveLocDetailed(pkg, "Doc_0/Document.xml", "Res/IMAGE.PNG")?.rule).toBe("standard");
		expect(resolveLocDetailed(pkg, "OFD.xml", "/Doc_0/Document.xml")?.rule).toBe("standard");
		// 模糊匹配（漏了目录）算 fallback
		expect(resolveLocDetailed(pkg, "Doc_0/Document.xml", "image.png")?.rule).toBe("fallback");
		expect(resolveLocDetailed(pkg, "Doc_0/Document.xml", "nope.png")).toBeUndefined();
	});

	it("loc 为空时返回 undefined", async () => {
		const pkg = await makePackage({ "OFD.xml": "<OFD/>" });
		expect(resolveLoc(pkg, "OFD.xml", undefined)).toBeUndefined();
		expect(resolveLoc(pkg, "OFD.xml", "")).toBeUndefined();
	});

	it("资源文件定位：标准、BaseLoc、包根兜底三条规则", async () => {
		const pkg = await makePackage({
			"Doc_0/PublicRes.xml": "<Res/>",
			"Doc_0/Res/image.png": new Uint8Array([1]),
			"Doc_0/Image/font.ttf": new Uint8Array([2]),
			"Doc_0/Fonts/simsun.ttf": new Uint8Array([3]),
		});
		// 规则 1：相对于资源文件目录
		expect(resolveResourceFile(pkg, "Doc_0/PublicRes.xml", "Res", "Res/image.png")).toMatchObject({
			rule: "standard",
			resolved: { name: "Doc_0/Res/image.png" },
		});
		// 规则 2：借助 BaseLoc
		expect(resolveResourceFile(pkg, "Doc_0/PublicRes.xml", "./Image", "font.ttf")).toMatchObject({
			rule: "baseLoc",
			resolved: { name: "Doc_0/Image/font.ttf" },
		});
		// 规则 3：包根兜底
		expect(
			resolveResourceFile(pkg, "Doc_0/PublicRes.xml", undefined, "Doc_0/Fonts/simsun.ttf"),
		).toMatchObject({
			rule: "fallback",
			resolved: { name: "Doc_0/Fonts/simsun.ttf" },
		});
		expect(resolveResourceFile(pkg, "Doc_0/PublicRes.xml", "Res", "nope.png")).toBeUndefined();
	});
});
