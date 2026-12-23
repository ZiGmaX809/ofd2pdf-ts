/**
 * 解析层的单元测试。
 *
 * 全部使用 test/helpers/ofdBuilder.ts 在测试里现拼的 OFD 包，不依赖任何真实样本——
 * 测试想验证哪种结构，就只写哪种结构。内嵌字体文件用 test/helpers/fontBuilder.ts 现拼。
 */
import fontkit from "@pdf-lib/fontkit";
import { describe, expect, it } from "vitest";
import { isOfdError, OfdErrorCode } from "../src/core/errors";
import { fontTableTags } from "../src/core/fontRepair";
import type { OfdWarning } from "../src/core/warnings";
import { parseOfd } from "../src/parse/parser";
import { certificate, pkcs7SignedData, rawEcdsaSignature, sealSignature } from "./helpers/der";
import { buildTtf } from "./helpers/fontBuilder";
import {
	buildOfd,
	documentXml,
	OFD_NS,
	type OfdFiles,
	ofdXml,
	PNG_1PX,
	pageAreaXml,
	pageXml,
	resXml,
	XML_HEAD,
} from "./helpers/ofdBuilder";

/** 字体、图片、绘制参数、颜色空间、复合图元各定义了一个的资源文件 */
const RES_XML = resXml(
	`<ofd:Fonts><ofd:Font ID="5" FontName="宋体" FamilyName="宋体" Bold="true"><ofd:FontFile>font.ttf</ofd:FontFile></ofd:Font></ofd:Fonts>` +
		`<ofd:MultiMedias><ofd:MultiMedia ID="7" Type="Image" Format="PNG"><ofd:MediaFile>image.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>` +
		`<ofd:DrawParams>` +
		`<ofd:DrawParam ID="20" LineWidth="2" Relative="21"><ofd:StrokeColor Value="255 0 0"/></ofd:DrawParam>` +
		`<ofd:DrawParam ID="21" LineWidth="1" Join="Round" MiterLimit="2"><ofd:FillColor Value="0 0 255"/></ofd:DrawParam>` +
		`</ofd:DrawParams>` +
		`<ofd:ColorSpaces><ofd:ColorSpace ID="9" Type="CMYK" BitsPerComponent="8"><ofd:Palette><ofd:CV>0 0 0 100</ofd:CV><ofd:CV>0 100 100 0</ofd:CV></ofd:Palette></ofd:ColorSpace></ofd:ColorSpaces>` +
		`<ofd:CompositeGraphicUnits><ofd:CompositeGraphicUnit ID="30" Width="100" Height="50"><ofd:Content>` +
		`<ofd:PathObject ID="31" Boundary="0 0 100 50" Fill="true" Stroke="false"><ofd:AbbreviatedData>M 0 0 L 100 0 L 100 50 C</ofd:AbbreviatedData></ofd:PathObject>` +
		`</ofd:Content></ofd:CompositeGraphicUnit></ofd:CompositeGraphicUnits>`,
);

/** 一页内容：文字、路径、图片、复合对象、页块各一个，外加一个带裁剪和动作的路径 */
const PAGE_CONTENT =
	`<ofd:TextObject ID="40" Boundary="10 20 30 8" Font="5" Size="1" CTM="4 0 0 4 0 0" DrawParam="21" Fill="true" Stroke="false" ReadDirection="90" Alpha="128">` +
	`<ofd:FillColor Value="#112233"/><ofd:TextCode X="0" Y="0.8" DeltaX="0.5 0.5">你好</ofd:TextCode><ofd:TextCode>世界</ofd:TextCode></ofd:TextObject>` +
	`<ofd:PathObject ID="41" Boundary="0 0 210 297" Stroke="true" Fill="false" LineWidth="0.5" Cap="Round" Rule="Even-Odd">` +
	`<ofd:AbbreviatedData>M 1 1 L 2 2 S 3 3 B 1 1 2 2 3 3 C</ofd:AbbreviatedData></ofd:PathObject>` +
	`<ofd:ImageObject ID="42" Boundary="50 60 20 20" ResourceID="7" Substitution="8"/>` +
	`<ofd:CompositeObject ID="43" Boundary="70 80 10 5" ResourceID="30"/>` +
	`<ofd:PageBlock ID="44"><ofd:TextObject ID="45" Boundary="0 0 10 5" Font="5" Size="5"><ofd:TextCode X="1" Y="4">块</ofd:TextCode></ofd:TextObject></ofd:PageBlock>` +
	`<ofd:PathObject ID="46" Boundary="1 1 10 10" Visible="false" Alpha="51" Fill="true"><ofd:AbbreviatedData>M 0 0 L 1 1</ofd:AbbreviatedData>` +
	`<ofd:Clips><ofd:Clip><ofd:Area CTM="2 0 0 2 0 0"><ofd:Path Boundary="5 6 50 50"><ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip>` +
	`<ofd:Clip><ofd:Area><ofd:Path Boundary="0 0 10 10"><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip></ofd:Clips>` +
	`<ofd:Actions><ofd:Action Event="CLICK"><ofd:Goto><ofd:Dest Type="XYZ" PageID="1" Left="0" Top="0" Zoom="1.5"/></ofd:Goto></ofd:Action></ofd:Actions>` +
	`</ofd:PathObject>`;

/** 两页的基础文档：第一页是完整内容，第二页只有一行文字 */
const BASIC_FILES: OfdFiles = {
	"OFD.xml": ofdXml(),
	"Doc_0/Document.xml": documentXml(
		`<ofd:CommonData><ofd:MaxUnitID>100</ofd:MaxUnitID>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
		'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
	),
	"Doc_0/PublicRes.xml": RES_XML,
	"Doc_0/Res/font.ttf": new Uint8Array([0, 1, 2, 3, 4]),
	"Doc_0/Res/image.png": PNG_1PX,
	"Doc_0/Pages/Page_0/Content.xml": pageXml(PAGE_CONTENT),
	"Doc_0/Pages/Page_1/Content.xml": pageXml(
		'<ofd:TextObject ID="50" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">第二页</ofd:TextCode></ofd:TextObject>',
	),
};

/** 取某个图元对象的字号（只有文字对象有字号）；对象不是文字对象时报错 */
function fontSizeOf(
	doc: Awaited<ReturnType<typeof parseOfd>>,
	objectId: string,
): number | undefined {
	const unit = doc.getObjectById(objectId);
	if (unit?.kind !== "text") {
		throw new Error(`ID=${objectId} 应当是文字对象`);
	}
	return unit.fontSize;
}

/** 取某个图元对象的路径问题数量 */
function pathIssuesOf(
	doc: Awaited<ReturnType<typeof parseOfd>>,
	objectId: string,
): number | undefined {
	const unit = doc.getObjectById(objectId);
	if (unit?.kind !== "path") {
		throw new Error(`ID=${objectId} 应当是路径对象`);
	}
	return unit.pathIssues;
}

/** 在基础文档的基础上增删文件后解析 */
async function parseWith(override: OfdFiles, remove: readonly string[] = []) {
	const files: OfdFiles = { ...BASIC_FILES, ...override };
	for (const name of remove) {
		delete files[name];
	}
	return parseOfd(await buildOfd(files));
}

describe("解析：文档整体", () => {
	it("读出文档信息、版本、页面数量、默认页面区域", async () => {
		const doc = await parseWith({});
		expect(doc.version).toBe("1.0");
		expect(doc.entryFile).toBe("OFD.xml");
		expect(doc.documentFile).toBe("Doc_0/Document.xml");
		expect(doc.info.title).toBe("测试文档");
		expect(doc.info.docId).toBe("0123456789abcdef0123456789abcdef");
		expect(doc.maxUnitId).toBe(100);
		expect(doc.pageCount).toBe(2);
		expect(doc.defaultPageArea?.physicalBox).toEqual({ x: 0, y: 0, width: 210, height: 297 });
		expect(doc.pages.map((page) => page.id)).toEqual(["1", "2"]);
		expect(doc.getPage(1)?.index).toBe(1);
		expect(doc.findPageById("2")?.index).toBe(1);
		expect(doc.findPageById("nope")).toBeUndefined();
		expect(doc.warnings).toEqual([]);
		doc.dispose();
	});

	it("文档目录不叫 Doc_0、OFD.xml 里的路径写法不规范也能找到", async () => {
		const files: OfdFiles = {
			"OFD.xml": ofdXml({ docRoot: "Doc_1/Document.xml" }),
			"Doc_1/Document.xml": BASIC_FILES["Doc_0/Document.xml"] ?? "",
			"Doc_1/PublicRes.xml": RES_XML,
			"Doc_1/Res/font.ttf": new Uint8Array([0]),
			"Doc_1/Res/image.png": PNG_1PX,
			"Doc_1/Pages/Page_0/Content.xml": pageXml(PAGE_CONTENT),
			"Doc_1/Pages/Page_1/Content.xml": BASIC_FILES["Doc_0/Pages/Page_1/Content.xml"] ?? "",
		};
		const doc = await parseOfd(await buildOfd(files));
		expect(doc.documentFile).toBe("Doc_1/Document.xml");
		expect(doc.pageCount).toBe(2);
		expect(doc.pages[0]?.resources.font("5")?.files[0]?.name).toBe("Doc_1/Res/font.ttf");
		doc.dispose();
	});

	it("页面区域：页面可以覆盖文档默认值，没覆盖的沿用默认值", async () => {
		const doc = await parseWith({
			"Doc_0/Pages/Page_0/Content.xml": pageXml(
				PAGE_CONTENT,
				"<ofd:Area><ofd:PhysicalBox>10 20 400 300</ofd:PhysicalBox><ofd:ContentBox>15 25 390 290</ofd:ContentBox></ofd:Area>",
			),
		});
		const first = doc.pages[0]?.area;
		expect(first?.physicalBox).toEqual({ x: 10, y: 20, width: 400, height: 300 });
		expect(first?.contentBox).toEqual({ x: 15, y: 25, width: 390, height: 290 });
		// 页面没写应用区域：沿用文档的（文档也没写，所以等于页面的物理尺寸）
		expect(first?.applicationBox).toEqual({ x: 10, y: 20, width: 400, height: 300 });
		expect(doc.pages[1]?.area?.physicalBox).toEqual({ x: 0, y: 0, width: 210, height: 297 });
		doc.dispose();
	});

	it("文档和页面都没有页面尺寸时按 A4 处理并告警", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				"<ofd:CommonData/>",
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
			),
		});
		expect(doc.defaultPageArea).toBeUndefined();
		expect(doc.pages[0]?.area?.physicalBox).toEqual({ x: 0, y: 0, width: 210, height: 297 });
		expect(doc.warnings.map((warning) => warning.code)).toContain("INVALID_VALUE");
		doc.dispose();
	});
});

describe("解析：页面内容", () => {
	it("页面内容是一个图层，里面是各种图元和页块", async () => {
		const doc = await parseWith({});
		const page = doc.pages[0];
		expect(page?.file).toBe("Doc_0/Pages/Page_0/Content.xml");
		expect(page?.content).toHaveLength(1);
		const layer = page?.content[0];
		expect(layer?.kind).toBe("layer");
		if (layer?.kind !== "layer") {
			throw new Error("应当是图层");
		}
		expect(layer.id).toBe("10");
		expect(layer.type).toBe("Body");
		expect(layer.children).toHaveLength(6);
		expect(layer.children.map((node) => node.kind)).toEqual([
			"text",
			"path",
			"image",
			"composite",
			"block",
			"path",
		]);
		doc.dispose();
	});

	it("文字对象：字体、字号、变换、颜色、TextCode 的位置继承", async () => {
		const doc = await parseWith({});
		const text = doc.getObjectById("40");
		if (text?.kind !== "text") {
			throw new Error("ID=40 应当是文字对象");
		}
		expect(text.boundary).toEqual({ x: 10, y: 20, width: 30, height: 8 });
		expect(text.ctm).toEqual({ a: 4, b: 0, c: 0, d: 4, e: 0, f: 0 });
		expect(text.fontId).toBe("5");
		expect(text.fontSize).toBe(1);
		expect(text.fill).toBe(true);
		expect(text.stroke).toBe(false);
		expect(text.readDirection).toBe(90);
		expect(text.charDirection).toBe(0);
		expect(text.hScale).toBe(1);
		expect(text.weight).toBe(400);
		expect(text.drawParamId).toBe("21");
		expect(text.alpha).toBe(128);
		expect(text.visible).toBe(true);
		// #112233 这种连写的十六进制要拆成三个通道
		expect(text.fillColor).toEqual({ kind: "color", color: { value: [0x11, 0x22, 0x33] } });
		expect(text.strokeColor).toBeUndefined();
		expect(text.textCodes).toHaveLength(2);
		expect(text.textCodes[0]).toMatchObject({ x: 0, y: 0.8, deltaX: [0.5, 0.5], text: "你好" });
		// 第二个 TextCode 没写 X / Y / DeltaX：继承上一个
		expect(text.textCodes[1]).toMatchObject({ x: 0, y: 0.8, deltaX: [0.5, 0.5], text: "世界" });
		// 原始属性保留，标准之外的自定义属性可以从这里取
		expect(text.attrs.get("ReadDirection")).toBe("90");
		doc.dispose();
	});

	it("路径对象：路径指令、线型、填充规则", async () => {
		const doc = await parseWith({});
		const path = doc.getObjectById("41");
		if (path?.kind !== "path") {
			throw new Error("ID=41 应当是路径对象");
		}
		// S 是 OFD 的「起点」指令；B 是三次贝塞尔曲线；单独的 C 是闭合
		expect(path.commands.map((command) => command.op)).toEqual(["M", "L", "M", "C", "Z"]);
		expect(path.commands[2]).toEqual({ op: "M", x: 3, y: 3 });
		expect(path.commands[3]).toEqual({ op: "C", x1: 1, y1: 1, x2: 2, y2: 2, x: 3, y: 3 });
		expect(path.stroke).toBe(true);
		expect(path.fill).toBe(false);
		expect(path.rule).toBe("Even-Odd");
		expect(path.lineWidth).toBe(0.5);
		expect(path.cap).toBe("Round");
		expect(path.pathIssues).toBe(0);
		doc.dispose();
	});

	it("图片对象：资源 ID、替代资源，能找到图片并读出字节", async () => {
		const doc = await parseWith({});
		const image = doc.getObjectById("42");
		if (image?.kind !== "image") {
			throw new Error("ID=42 应当是图片对象");
		}
		expect(image.resourceId).toBe("7");
		expect(image.substitutionId).toBe("8");
		const media = doc.mediaOf(image);
		expect(media?.type).toBe("Image");
		expect(media?.format).toBe("PNG");
		expect(media?.file?.name).toBe("Doc_0/Res/image.png");
		const loaded = await doc.loadImage(image);
		// 格式以文件头为准，而不是 XML 里声明的 Format
		expect(loaded?.format).toBe("png");
		expect(loaded?.bytes).toEqual(PNG_1PX);
		expect(loaded?.resourceId).toBe("7");
		doc.dispose();
	});

	it("原图片读不到时改用替代资源", async () => {
		const doc = await parseWith(
			{
				"Doc_0/PublicRes.xml": RES_XML.replace(
					"</ofd:MultiMedias>",
					'<ofd:MultiMedia ID="8" Type="Image"><ofd:MediaFile>backup.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>',
				),
				"Doc_0/Res/backup.png": PNG_1PX,
			},
			["Doc_0/Res/image.png"],
		);
		const image = doc.getObjectById("42");
		if (image?.kind !== "image") {
			throw new Error("ID=42 应当是图片对象");
		}
		expect(await doc.loadImage(image)).toMatchObject({
			format: "png",
			resourceId: "8",
			file: "Doc_0/Res/backup.png",
		});
		// 资源文件缺失要有告警
		expect(
			doc.warnings.some(
				(warning) => warning.code === "MISSING_FILE" && warning.message.includes("image.png"),
			),
		).toBe(true);
		doc.dispose();
	});

	it("复合对象与页块", async () => {
		const doc = await parseWith({});
		const composite = doc.getObjectById("43");
		expect(composite?.kind).toBe("composite");
		if (composite?.kind === "composite") {
			expect(composite.resourceId).toBe("30");
		}
		const definition = doc.pages[0]?.resources.composite("30");
		expect(definition?.width).toBe(100);
		expect(definition?.height).toBe(50);
		expect(definition?.content[0]?.id).toBe("31");
		const block = doc.pages[0]?.content[0];
		if (block?.kind !== "layer") {
			throw new Error("第一层应当是图层");
		}
		const pageBlock = block.children[4];
		expect(pageBlock?.kind).toBe("block");
		if (pageBlock?.kind !== "block") {
			throw new Error("第 5 个节点应当是页块");
		}
		expect(pageBlock.id).toBe("44");
		expect(pageBlock.children[0]?.id).toBe("45");
		doc.dispose();
	});

	it("裁剪、动作、可见性、透明度", async () => {
		const doc = await parseWith({});
		const path = doc.getObjectById("46");
		expect(path?.visible).toBe(false);
		expect(path?.alpha).toBe(51);
		// 两个 Clip 之间取交集，每个 Clip 里有若干 Area
		expect(path?.clips).toHaveLength(2);
		expect(path?.clips?.[0]?.areas[0]?.ctm).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
		const clipPath = path?.clips?.[0]?.areas[0]?.path;
		expect(clipPath?.boundary).toEqual({ x: 5, y: 6, width: 50, height: 50 });
		expect(clipPath?.commands).toHaveLength(4);
		expect(path?.clips?.[1]?.areas[0]?.path?.boundary).toEqual({
			x: 0,
			y: 0,
			width: 10,
			height: 10,
		});
		expect(path?.actions).toEqual([
			{ event: "CLICK", goto: { dest: { type: "XYZ", pageId: "1", left: 0, top: 0, zoom: 1.5 } } },
		]);
		doc.dispose();
	});

	it("Area 直接挂在 Clips 下（少了 Clip 这一层）也能解析", async () => {
		const doc = await parseWith({
			"Doc_0/Pages/Page_0/Content.xml": pageXml(
				'<ofd:PathObject ID="80" Boundary="0 0 10 10"><ofd:AbbreviatedData>M 0 0 L 1 1</ofd:AbbreviatedData><ofd:Clips><ofd:Area><ofd:Path Boundary="0 0 10 10"><ofd:AbbreviatedData>M 0 0 L 10 10</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clips></ofd:PathObject>',
			),
		});
		expect(doc.getObjectById("80")?.clips).toHaveLength(1);
		doc.dispose();
	});
});

/**
 * 只有一页、一个资源文件的最小文档：用来测「资源文件缺失」这类只与资源表有关的问题。
 * 包里不带任何资源文件，由测试决定页面上引用哪些资源。
 */
function singlePageFiles(res: string, content: string): OfdFiles {
	return {
		"OFD.xml": ofdXml(),
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
		),
		"Doc_0/PublicRes.xml": resXml(res),
		"Doc_0/Pages/Page_0/Content.xml": pageXml(content),
	};
}

describe("解析：资源", () => {
	it("登记了但没被引用的图片资源缺文件：不告警；被引用的缺文件才告警", async () => {
		// 模仿全电发票的资源表：登记了 3 个签章图片，页面只引用其中 1 个，包里 1 个都没带
		const doc = await parseOfd(
			await buildOfd(
				singlePageFiles(
					"<ofd:MultiMedias>" +
						'<ofd:MultiMedia ID="1" Type="Image"><ofd:MediaFile>seal-a.png</ofd:MediaFile></ofd:MultiMedia>' +
						'<ofd:MultiMedia ID="2" Type="Image"><ofd:MediaFile>seal-b.png</ofd:MediaFile></ofd:MultiMedia>' +
						'<ofd:MultiMedia ID="3" Type="Image"><ofd:MediaFile>seal-c.png</ofd:MediaFile></ofd:MultiMedia>' +
						"</ofd:MultiMedias>",
					'<ofd:ImageObject ID="42" Boundary="0 0 10 10" ResourceID="2"/>',
				),
			),
		);
		const missing = doc.warnings.filter((warning) => warning.code === "MISSING_FILE");
		// 只报被引用的那个（seal-b.png），另外两个不影响显示
		expect(missing).toHaveLength(1);
		expect(missing[0]?.message).toContain("seal-b.png");
		expect(missing[0]?.path).toBe("Doc_0/PublicRes.xml");
		// 资源本身仍然登记在案，调用方需要的话可以自己检查文件在不在
		expect(doc.pages[0]?.resources.media("1")?.file).toBeUndefined();
		doc.dispose();
	});

	it("登记了但没被引用的字体资源缺文件：不告警；被引用的缺文件才告警", async () => {
		const doc = await parseOfd(
			await buildOfd(
				singlePageFiles(
					"<ofd:Fonts>" +
						'<ofd:Font ID="5" FontName="宋体"><ofd:FontFile>song.ttf</ofd:FontFile></ofd:Font>' +
						'<ofd:Font ID="6" FontName="楷体"><ofd:FontFile>kai.ttf</ofd:FontFile></ofd:Font>' +
						"</ofd:Fonts>",
					'<ofd:TextObject ID="40" Boundary="0 0 50 10" Font="6" Size="10"><ofd:TextCode X="0" Y="8">字</ofd:TextCode></ofd:TextObject>',
				),
			),
		);
		const missing = doc.warnings.filter((warning) => warning.code === "MISSING_FILE");
		expect(missing).toHaveLength(1);
		expect(missing[0]?.message).toContain("楷体");
		expect(missing[0]?.message).toContain("kai.ttf");
		doc.dispose();
	});

	it("缺文件的告警是解析结束时补发的，onWarning 回调同样能收到", async () => {
		const seen: OfdWarning[] = [];
		const doc = await parseOfd(
			await buildOfd(
				singlePageFiles(
					'<ofd:MultiMedias><ofd:MultiMedia ID="7" Type="Image"><ofd:MediaFile>image.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>',
					'<ofd:ImageObject ID="42" Boundary="0 0 10 10" ResourceID="7"/>',
				),
			),
			{ onWarning: (warning) => seen.push(warning) },
		);
		expect(seen).toEqual(doc.warnings);
		expect(seen.map((warning) => warning.code)).toEqual(["MISSING_FILE"]);
		doc.dispose();
	});

	it("字体：名称、文件路径，能读出字体字节", async () => {
		const doc = await parseWith({});
		const text = doc.getObjectById("40");
		const font = text?.kind === "text" ? doc.fontOf(text) : undefined;
		expect(font?.fontName).toBe("宋体");
		expect(font?.familyName).toBe("宋体");
		expect(font?.bold).toBe(true);
		expect(font?.fileLocs).toEqual(["font.ttf"]);
		// 字体文件是借助资源文件的 BaseLoc 找到的
		expect(font?.files.map((file) => file.name)).toEqual(["Doc_0/Res/font.ttf"]);
		if (!font || text?.kind !== "text") {
			throw new Error("应当能找到字体");
		}
		// 传字体资源或传文字对象都可以
		expect(await doc.loadFont(font)).toEqual(new Uint8Array([0, 1, 2, 3, 4]));
		expect(await doc.loadFont(text)).toEqual(new Uint8Array([0, 1, 2, 3, 4]));
		doc.dispose();
	});

	/** 一个登记了字体文件 a.ttf 的资源表片段（文件由各用例放进包里） */
	const FONT_RES =
		'<ofd:Fonts><ofd:Font ID="5" FontName="子集宋体"><ofd:FontFile>a.ttf</ofd:FontFile></ofd:Font></ofd:Fonts>';

	/**
	 * 一段文字，字形编号由字形变换表（CGTransform）逐字指定：glyphs 与 text 逐字对应。
	 * 版式软件嵌子集字体时常把字体自己的字符对照表（cmap）去掉，改在页面上这样写明哪个字用哪个字形
	 */
	const glyphTextXml = (text: string, glyphs: readonly string[]): string =>
		`<ofd:TextObject ID="40" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">${text}</ofd:TextCode>` +
		glyphs
			.map(
				(glyph, index) =>
					`<ofd:CGTransform CodePosition="${index}" CodeCount="1"><ofd:Glyphs>${glyph}</ofd:Glyphs></ofd:CGTransform>`,
			)
			.join("") +
		"</ofd:TextObject>";

	/** 字符编码：人、脸、检 */
	const REN = 0x4eba;
	const LIAN = 0x8138;
	const JIAN = 0x68c0;

	/** 读出 ID=5 这个字体的文件并用 fontkit 打开（它会校验结构） */
	async function openFont(doc: Awaited<ReturnType<typeof parseOfd>>) {
		const font = doc.pages[0]?.resources.font("5");
		const bytes = font ? await doc.loadFont(font) : undefined;
		if (!bytes) {
			throw new Error("应当能读出字体文件");
		}
		return fontkit.create(bytes);
	}

	it("内嵌字体没有字符对照表时：按文档的字形变换表补上一张，包里的原文件不动", async () => {
		// 夹具字体有 6 个字形、没有 cmap，也没有 post、name、OS/2 这几张基础表
		const original = buildTtf({ glyphCount: 6 });
		expect(fontTableTags(original)).toEqual(["glyf", "head", "hhea", "hmtx", "loca", "maxp"]);
		const doc = await parseOfd(
			await buildOfd({
				...singlePageFiles(FONT_RES, glyphTextXml("人脸", ["4", "5"])),
				"Doc_0/Res/a.ttf": original,
			}),
		);
		const font = doc.pages[0]?.resources.font("5");
		const bytes = font ? await doc.loadFont(font) : undefined;
		if (!bytes) {
			throw new Error("应当能读出字体文件");
		}
		// 原有的表都在，另外补上了 cmap 和三张基础表
		expect(fontTableTags(bytes)).toEqual([
			"OS/2",
			"cmap",
			"glyf",
			"head",
			"hhea",
			"hmtx",
			"loca",
			"maxp",
			"name",
			"post",
		]);
		// 文档说「人」用 4 号字形、「脸」用 5 号：补出来的 cmap 就是这个对照
		const repaired = fontkit.create(bytes);
		expect(repaired.glyphForCodePoint(REN).id).toBe(4);
		expect(repaired.glyphForCodePoint(LIAN).id).toBe(5);
		expect(repaired.numGlyphs).toBe(6);
		// 包里的原文件没有被动过
		expect(await doc.readFile("Doc_0/Res/a.ttf")).toEqual(original);
		doc.dispose();
	});

	it("同一个字体在文档各处（各页、模板页）给出的字形对照，汇总成一张表", async () => {
		const doc = await parseOfd(
			await buildOfd({
				"OFD.xml": ofdXml(),
				"Doc_0/Document.xml": documentXml(
					`<ofd:CommonData><ofd:TemplatePage ID="2" BaseLoc="Tpls/Tpl_0/Content.xml"/>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
					'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="3" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				),
				"Doc_0/PublicRes.xml": resXml(FONT_RES),
				"Doc_0/Res/a.ttf": buildTtf({ glyphCount: 6 }),
				// 模板页上写了「脸」的字形编号
				"Doc_0/Tpls/Tpl_0/Content.xml": pageXml(glyphTextXml("脸", ["5"])),
				// 第一页自己写了「人」的字形编号，并引用了模板页
				"Doc_0/Pages/Page_0/Content.xml": pageXml(
					`${glyphTextXml("人", ["4"])}<ofd:Template TemplateID="2" ZOrder="Background"/>`,
				),
				// 第二页写了「检」的字形编号
				"Doc_0/Pages/Page_1/Content.xml": pageXml(glyphTextXml("检", ["6"])),
			}),
		);
		const font = await openFont(doc);
		expect(font.glyphForCodePoint(REN).id).toBe(4);
		expect(font.glyphForCodePoint(LIAN).id).toBe(5);
		expect(font.glyphForCodePoint(JIAN).id).toBe(6);
		doc.dispose();
	});

	it("字形对照只作用于它所指定的那个字体", async () => {
		const doc = await parseOfd(
			await buildOfd({
				...singlePageFiles(
					"<ofd:Fonts>" +
						'<ofd:Font ID="5" FontName="子集宋体"><ofd:FontFile>a.ttf</ofd:FontFile></ofd:Font>' +
						'<ofd:Font ID="6" FontName="子集黑体"><ofd:FontFile>b.ttf</ofd:FontFile></ofd:Font>' +
						"</ofd:Fonts>",
					// 两段文字的字形编号不同，各自说的是自己那个字体里的字形
					glyphTextXml("人", ["4"]) +
						glyphTextXml("脸", ["5"]).replace('ID="40"', 'ID="41"').replace('Font="5"', 'Font="6"'),
				),
				"Doc_0/Res/a.ttf": buildTtf({ glyphCount: 6 }),
				"Doc_0/Res/b.ttf": buildTtf({ glyphCount: 6 }),
			}),
		);
		const song = doc.pages[0]?.resources.font("5");
		const hei = doc.pages[0]?.resources.font("6");
		const songBytes = song ? await doc.loadFont(song) : undefined;
		const heiBytes = hei ? await doc.loadFont(hei) : undefined;
		if (!songBytes || !heiBytes) {
			throw new Error("应当能读出两个字体文件");
		}
		expect(fontkit.create(songBytes).hasGlyphForCodePoint(REN)).toBe(true);
		expect(fontkit.create(songBytes).hasGlyphForCodePoint(LIAN)).toBe(false);
		expect(fontkit.create(heiBytes).hasGlyphForCodePoint(LIAN)).toBe(true);
		expect(fontkit.create(heiBytes).hasGlyphForCodePoint(REN)).toBe(false);
		doc.dispose();
	});

	it("同一资源文件含多个同名容器（Fonts / MultiMedias）时全部收集", async () => {
		const doc = await parseOfd(
			await buildOfd({
				...singlePageFiles(
					'<ofd:Fonts><ofd:Font ID="6" FontName="KaiTi"><ofd:FontFile>a.ttf</ofd:FontFile></ofd:Font></ofd:Fonts>' +
						'<ofd:Fonts><ofd:Font ID="104" FontName="Courier New"/><ofd:Font ID="106" FontName="simsun"/></ofd:Fonts>' +
						'<ofd:MultiMedias><ofd:MultiMedia ID="76" Type="Image"><ofd:MediaFile>a.jpg</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>' +
						'<ofd:MultiMedias><ofd:MultiMedia ID="103" Type="Image" Format="PNG"><ofd:MediaFile>qr.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>',
					"",
				),
				"Doc_0/Res/a.ttf": buildTtf({ glyphCount: 6 }),
				"Doc_0/Res/a.jpg": new Uint8Array([0xff, 0xd8, 0xff]),
				"Doc_0/Res/qr.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
			}),
		);
		const res = doc.pages[0]?.resources;
		expect(res?.font("6")?.fontName).toBe("KaiTi");
		expect(res?.font("104")?.fontName).toBe("Courier New");
		expect(res?.font("106")?.fontName).toBe("simsun");
		expect(res?.media("76")?.file?.name).toBe("Doc_0/Res/a.jpg");
		expect(res?.media("103")?.file?.name).toBe("Doc_0/Res/qr.png");
		doc.dispose();
	});

	it("CGTransform 遇到 TextCode 多空格或空格倒序时：不污染 cmap 且按字形序列还原", async () => {
		const doc = await parseOfd(
			await buildOfd({
				...singlePageFiles(
					FONT_RES,
					// 正常 1:1：人=4, 脸=5, 检=6
					'<ofd:TextObject ID="40" Boundary="0 0 50 10" Font="5" Size="10">' +
						'<ofd:CGTransform CodePosition="0" CodeCount="3" GlyphCount="3"><ofd:Glyphs>4 5 6</ofd:Glyphs></ofd:CGTransform>' +
						'<ofd:TextCode X="0" Y="8" DeltaX="10 10">人脸检</ofd:TextCode></ofd:TextObject>' +
						// TextCode 多塞了一个空格（4 字符 vs 3 字形）
						'<ofd:TextObject ID="41" Boundary="0 12 50 10" Font="5" Size="10">' +
						'<ofd:CGTransform CodePosition="0" CodeCount="3" GlyphCount="3"><ofd:Glyphs>4 5 6</ofd:Glyphs></ofd:CGTransform>' +
						'<ofd:TextCode X="0" Y="8" DeltaX="10 10 30">人 脸检</ofd:TextCode></ofd:TextObject>' +
						// TextCode 与 Glyphs 空格顺序颠倒（"检 " 对 [3, 6]）
						'<ofd:TextObject ID="42" Boundary="0 24 50 10" Font="5" Size="10">' +
						'<ofd:CGTransform CodePosition="0" CodeCount="2" GlyphCount="2"><ofd:Glyphs>3 6</ofd:Glyphs></ofd:CGTransform>' +
						'<ofd:TextCode X="0" Y="8" DeltaX="6">检 </ofd:TextCode></ofd:TextObject>',
				),
				"Doc_0/Res/a.ttf": buildTtf({ glyphCount: 7 }),
			}),
		);
		const font = await openFont(doc);
		expect(font.glyphForCodePoint(REN).id).toBe(4);
		expect(font.glyphForCodePoint(LIAN).id).toBe(5);
		expect(font.glyphForCodePoint(JIAN).id).toBe(6);
		// 空格通过残余唯一配对绑定到 3 号字形，不覆盖「检」
		expect(font.glyphForCodePoint(0x20).id).toBe(3);

		const resFont = doc.pages[0]?.resources.font("5");
		expect(resFont ? doc.glyphCharsOf(resFont)?.get(3) : undefined).toBe(" ");
		expect(resFont ? doc.glyphCharsOf(resFont)?.get(6) : undefined).toBe("检");
		doc.dispose();
	});

	it("字体文件本来就完整、文档也没写字形变换表时：原样返回，不改动", async () => {
		const original = buildTtf({
			extras: ["post", "name", "OS/2"],
			cmap: new Map([[REN, 1]]),
		});
		const doc = await parseOfd(
			await buildOfd({
				...singlePageFiles(
					FONT_RES,
					'<ofd:TextObject ID="40" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">人</ofd:TextCode></ofd:TextObject>',
				),
				"Doc_0/Res/a.ttf": original,
			}),
		);
		const font = doc.pages[0]?.resources.font("5");
		expect(font ? await doc.loadFont(font) : undefined).toEqual(original);
		doc.dispose();
	});

	it("字体列了几个候选文件：按顺序找，用第一个读得到的；全都读不到才告警", async () => {
		const fonts = (second: boolean) =>
			`<ofd:Fonts><ofd:Font ID="5" FontName="子集宋体"><ofd:FontFile>a.ttf</ofd:FontFile>${
				second ? "<ofd:FontFile>b.ttf</ofd:FontFile>" : ""
			}</ofd:Font></ofd:Fonts>`;
		const text =
			'<ofd:TextObject ID="40" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">人</ofd:TextCode></ofd:TextObject>';
		const second = buildTtf({ extras: ["post", "name", "OS/2"], cmap: new Map([[REN, 1]]) });

		const doc = await parseOfd(
			await buildOfd({
				...singlePageFiles(fonts(true), text),
				// a.ttf 不在包里，只有 b.ttf
				"Doc_0/Res/b.ttf": second,
			}),
		);
		const font = doc.pages[0]?.resources.font("5");
		// 有一个文件读得到就不算缺
		expect(doc.warnings.map((warning) => warning.code)).toEqual([]);
		expect(font?.files.map((file) => file.name)).toEqual(["Doc_0/Res/b.ttf"]);
		expect(font ? await doc.loadFont(font) : undefined).toEqual(second);
		doc.dispose();

		const missing = await parseOfd(await buildOfd(singlePageFiles(fonts(false), text)));
		expect(missing.warnings.filter((warning) => warning.code === "MISSING_FILE")).toHaveLength(1);
		missing.dispose();
	});

	it("绘制参数：Relative 继承，自己的属性覆盖被继承的", async () => {
		const doc = await parseWith({});
		const chain = doc.pages[0]?.resources;
		expect(chain?.drawParam("20")?.relativeId).toBe("21");
		const resolved = chain?.resolveDrawParam("20");
		// 线宽：自己写了 2，不用继承的 1
		expect(resolved?.lineWidth).toBe(2);
		// 拐角、斜接限制：自己没写，继承 21 的
		expect(resolved?.join).toBe("Round");
		expect(resolved?.miterLimit).toBe(2);
		expect(resolved?.cap).toBe("Butt");
		expect(resolved?.dashPattern).toEqual([]);
		// 填充色继承自 21，描边色是自己的
		expect(resolved?.fillColor).toEqual({ kind: "color", color: { value: [0, 0, 255] } });
		expect(resolved?.strokeColor).toEqual({ kind: "color", color: { value: [255, 0, 0] } });
		// 21 自己没有被继承的对象：没写的字段就是标准默认值
		const plain = chain?.resolveDrawParam("21");
		expect(plain?.lineWidth).toBe(1);
		expect(plain?.miterLimit).toBe(2);
		expect(plain?.cap).toBe("Butt");
		expect(plain?.strokeColor).toBeUndefined();
		// 不存在的 ID
		expect(chain?.resolveDrawParam("nope")).toBeUndefined();
		doc.dispose();
	});

	it("绘制参数的 Relative 出现循环引用时不会死循环", async () => {
		const doc = await parseWith(
			{
				"Doc_0/PublicRes.xml": resXml(
					'<ofd:DrawParams><ofd:DrawParam ID="1" Relative="2" LineWidth="9"/><ofd:DrawParam ID="2" Relative="1" Cap="Square"/></ofd:DrawParams>',
				),
			},
			["Doc_0/Pages/Page_1/Content.xml"],
		);
		const resolved = doc.pages[0]?.resources.resolveDrawParam("1");
		expect(resolved?.lineWidth).toBe(9);
		expect(resolved?.cap).toBe("Square");
		doc.dispose();
	});

	it("颜色空间与调色板", async () => {
		const doc = await parseWith({});
		const space = doc.pages[0]?.resources.colorSpace("9");
		expect(space?.type).toBe("CMYK");
		expect(space?.bitsPerComponent).toBe(8);
		expect(space?.palette).toEqual([
			[0, 0, 0, 100],
			[0, 100, 100, 0],
		]);
		doc.dispose();
	});

	it("页面自己的资源优先于文档级资源", async () => {
		const doc = await parseWith({
			"Doc_0/Pages/Page_0/Content.xml": pageXml(
				PAGE_CONTENT,
				'<ofd:PageRes BaseLoc="PageRes.xml"/>',
			),
			"Doc_0/Pages/Page_0/PageRes.xml": resXml(
				'<ofd:Fonts><ofd:Font ID="5" FontName="页面专用字体"/></ofd:Fonts>',
			),
		});
		const text = doc.getObjectById("40");
		expect(text?.kind === "text" ? doc.fontOf(text)?.fontName : undefined).toBe("页面专用字体");
		expect(doc.pages[0]?.resources.sourcePaths).toEqual([
			"Doc_0/Pages/Page_0/PageRes.xml",
			"Doc_0/PublicRes.xml",
		]);
		// 第二页没有页面级资源，仍然能找到文档级的
		const second = doc.pages[1]?.content[0];
		expect(
			second?.kind === "layer" && second.children[0]?.kind === "text"
				? doc.fontOf(second.children[0])?.fontName
				: undefined,
		).toBe("宋体");
		doc.dispose();
	});

	it("没有内嵌字体文件时 files 为空，loadFont 返回 undefined", async () => {
		const doc = await parseWith({
			"Doc_0/PublicRes.xml": resXml('<ofd:Fonts><ofd:Font ID="5" FontName="楷体"/></ofd:Fonts>'),
		});
		const text = doc.getObjectById("40");
		const font = text?.kind === "text" ? doc.fontOf(text) : undefined;
		expect(font?.files).toEqual([]);
		expect(font ? await doc.loadFont(font) : "no font").toBeUndefined();
		doc.dispose();
	});
});

describe("解析：模板页", () => {
	const TEMPLATE_FILES: OfdFiles = {
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData><ofd:TemplatePage ID="2" BaseLoc="Tpls/Tpl_0/Content.xml" ZOrder="Foreground" Name="信纸"/>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
		),
		// 包里的目录名大小写与 XML 里写的不一样
		"Doc_0/TPLS/TPL_0/Content.xml": pageXml(
			'<ofd:TextObject ID="11" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">模板页内容</ofd:TextCode></ofd:TextObject>',
		),
		"Doc_0/Pages/Page_0/Content.xml": pageXml(
			'<ofd:TextObject ID="40" Boundary="0 0 10 5" Font="5" Size="5"><ofd:TextCode X="0" Y="4">正文</ofd:TextCode></ofd:TextObject>',
			'<ofd:Template TemplateID="2" ZOrder="Background"/><ofd:Template TemplateID="99"/>',
		),
	};

	it("读出模板页定义与页面上的引用；引用了不存在的模板会告警", async () => {
		const doc = await parseWith(TEMPLATE_FILES, ["Doc_0/Pages/Page_1/Content.xml"]);
		const template = doc.templatePages.get("2");
		expect(template?.name).toBe("信纸");
		expect(template?.zOrder).toBe("Foreground");
		expect(template?.file).toBe("Doc_0/TPLS/TPL_0/Content.xml");
		// pageXml 把内容包在了一个图层（ID=10）里
		expect(template?.content[0]?.kind).toBe("layer");
		// 模板页里的图元也登记了资源链
		const templateText =
			template?.content[0]?.kind === "layer" ? template.content[0].children[0] : undefined;
		expect(templateText?.id).toBe("11");
		expect(templateText?.kind === "text" ? doc.fontOf(templateText)?.fontName : undefined).toBe(
			"宋体",
		);
		// 页面引用时自己指定了 Background，覆盖模板页的默认值；不存在的 99 被过滤掉
		const refs = doc.pages[0]?.templates;
		expect(refs).toEqual([{ templateId: "2", zOrder: "Background" }]);
		expect(
			doc.warnings.some(
				(warning) => warning.code === "MISSING_RESOURCE" && warning.message.includes("99"),
			),
		).toBe(true);
		doc.dispose();
	});
});

describe("解析：注释", () => {
	const ANNOT_FILES: OfdFiles = {
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
			"<ofd:Annotations>Annotations.xml</ofd:Annotations>",
		),
		"Doc_0/Annotations.xml": `${XML_HEAD}<ofd:Annotations ${OFD_NS}><ofd:Page PageID="2"><ofd:FileLoc>Annots/Page_1.xml</ofd:FileLoc></ofd:Page></ofd:Annotations>`,
		"Doc_0/Annots/Page_1.xml": `${XML_HEAD}<ofd:PageAnnot ${OFD_NS}><ofd:Annot Type="Watermark" ID="60" Subtype="Watermark" Creator="张三" ReadOnly="true"><ofd:Parameters><ofd:Parameter Name="Rotate">-45</ofd:Parameter><ofd:Parameter Name="Step">20 40</ofd:Parameter></ofd:Parameters><ofd:Appearance Boundary="0 0 210 297"><ofd:TextObject ID="61" Boundary="0 0 100 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">水印文字</ofd:TextCode></ofd:TextObject></ofd:Appearance></ofd:Annot><ofd:Annot Type="Stamp" ID="62"><ofd:Appearance Boundary="0 0 10 10"><ofd:PathObject ID="63" Boundary="0 0 10 10"><ofd:AbbreviatedData>M 0 0 L 1 1</ofd:AbbreviatedData></ofd:PathObject></ofd:Appearance></ofd:Annot></ofd:PageAnnot>`,
		"Doc_0/Annots/Orphan.xml": `${XML_HEAD}<ofd:PageAnnot ${OFD_NS}><ofd:Annot Type="Text" ID="64"/></ofd:PageAnnot>`,
	};

	it("注释文件可以套两层；按页面 ID 归属；读出参数与外观", async () => {
		const doc = await parseWith(ANNOT_FILES);
		// 外观为空的 Stamp 注释：没有等待配对的印章时，它只是个没有外观的普通注释，不会被当成印章
		const annotations = doc.pages[1]?.annotations ?? [];
		expect(annotations.map((annotation) => annotation.id)).toEqual(["60", "62"]);
		const watermark = annotations[0];
		expect(watermark?.type).toBe("Watermark");
		expect(watermark?.subtype).toBe("Watermark");
		expect(watermark?.creator).toBe("张三");
		expect(watermark?.readOnly).toBe(true);
		expect(watermark?.pageId).toBe("2");
		expect(watermark?.parameters.get("Rotate")).toBe("-45");
		expect(watermark?.parameters.get("Step")).toBe("20 40");
		expect(watermark?.appearance?.boundary).toEqual({ x: 0, y: 0, width: 210, height: 297 });
		expect(watermark?.appearance?.content[0]?.id).toBe("61");
		// 有外观内容的 Stamp 注释保持为注释，不会被改成印章
		expect(annotations[1]?.appearance?.content[0]?.id).toBe("63");
		expect(doc.pages[1]?.seals).toEqual([]);
		expect(doc.pages[0]?.annotations).toEqual([]);
		doc.dispose();
	});

	it("归属页面未知的注释挂到第一页", async () => {
		const doc = await parseWith({
			...ANNOT_FILES,
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				"<ofd:Annotations>Annots/Orphan.xml</ofd:Annotations>",
			),
		});
		expect(doc.pages[0]?.annotations.map((annotation) => annotation.id)).toEqual(["64"]);
		expect(doc.pages[1]?.annotations).toEqual([]);
		doc.dispose();
	});

	it("注释直接写在 Document.xml 里", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				'<ofd:Annotations><ofd:Annot Type="Link" ID="70" PageRef="2"><ofd:Appearance Boundary="1 1 5 5"/></ofd:Annot></ofd:Annotations>',
			),
		});
		expect(
			doc.pages[1]?.annotations.map((annotation) => `${annotation.id}:${annotation.type}`),
		).toEqual(["70:Link"]);
		doc.dispose();
	});

	it("注释文件不存在时告警，不影响其他内容", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				"<ofd:Annotations>nothing.xml</ofd:Annotations>",
			),
		});
		expect(doc.pageCount).toBe(2);
		expect(
			doc.warnings.some(
				(warning) => warning.code === "MISSING_FILE" && warning.message.includes("nothing.xml"),
			),
		).toBe(true);
		doc.dispose();
	});
});

describe("解析：签章", () => {
	const SIGNATURE_XML = (stamps: string, extraInfo = "") =>
		`${XML_HEAD}<ofd:Signature ${OFD_NS}><ofd:SignedValue>/Doc_0/Signs/Sign_0/SignedValue.dat</ofd:SignedValue><ofd:SignedInfo>` +
		`<ofd:Provider ProviderName="测试签章" Company="某某公司" Version="1.0"/>` +
		`<ofd:SignatureMethod>SM3withSM2</ofd:SignatureMethod><ofd:SignatureDateTime>2024-01-02 03:04:05</ofd:SignatureDateTime>` +
		`<ofd:References CheckMethod="SM3"><ofd:Reference ID="1" FileRef="/Doc_0/Document.xml"><ofd:CheckValue>abc==</ofd:CheckValue></ofd:Reference></ofd:References>` +
		`${stamps}${extraInfo}</ofd:SignedInfo></ofd:Signature>`;

	const signFiles = (
		signatureXml: string,
		signedValue: Uint8Array,
		extra: OfdFiles = {},
	): OfdFiles => ({
		"OFD.xml": ofdXml({ signatures: "Doc_0/Signs/Signatures.xml" }),
		"Doc_0/Signs/Signatures.xml": `${XML_HEAD}<ofd:Signatures ${OFD_NS}><ofd:MaxSignId>2</ofd:MaxSignId><ofd:Signature ID="2" Type="Seal" BaseLoc="/Doc_0/Signs/Sign_0/Signature.xml"/></ofd:Signatures>`,
		"Doc_0/Signs/Sign_0/Signature.xml": signatureXml,
		"Doc_0/Signs/Sign_0/SignedValue.dat": signedValue,
		...extra,
	});

	it("读出签章的结构信息、印章画面与证书，印章归到对应页面", async () => {
		const signer = certificate({ commonName: "签名人王五", organization: "某某科技有限公司" });
		const doc = await parseWith(
			signFiles(
				SIGNATURE_XML(
					'<ofd:StampAnnot ID="s1" Boundary="100 200 40 40" PageRef="1" Clip="0 0 20 40"/><ofd:StampAnnot ID="s2" Boundary="100 200 40 40" PageRef="2"/>',
				),
				sealSignature({ picture: PNG_1PX, sealName: "某某科技有限公司公章", signer }),
			),
		);
		expect(doc.signatures).toHaveLength(1);
		const signature = doc.signatures[0];
		expect(signature?.id).toBe("2");
		expect(signature?.type).toBe("Seal");
		expect(signature?.file).toBe("Doc_0/Signs/Sign_0/Signature.xml");
		expect(signature?.provider).toEqual({ name: "测试签章", company: "某某公司", version: "1.0" });
		expect(signature?.signatureMethod).toBe("SM3withSM2");
		expect(signature?.signatureDateTime).toBe("2024-01-02 03:04:05");
		expect(signature?.checkMethod).toBe("SM3");
		expect(signature?.references).toEqual([
			{ id: "1", fileRef: "/Doc_0/Document.xml", checkValue: "abc==" },
		]);
		expect(signature?.stampAnnots).toHaveLength(2);
		expect(signature?.seal?.kind).toBe("seal");
		expect(signature?.seal?.sealName).toBe("某某科技有限公司公章");
		expect(signature?.seal?.picture?.format).toBe("png");
		expect(signature?.certificates?.map((cert) => cert.subjectCommonName)).toEqual([
			"印章证书",
			"签名人王五",
		]);
		expect(signature?.certificates?.[1]?.subjectOrganization).toBe("某某科技有限公司");
		expect(signature?.sealError).toBeUndefined();
		// 骑缝章：同一个章盖在两页的不同位置，第一页只显示左半边
		const first = doc.pages[0]?.seals;
		expect(first).toHaveLength(1);
		expect(first?.[0]?.id).toBe("s1");
		expect(first?.[0]?.pageIndex).toBe(0);
		expect(first?.[0]?.boundary).toEqual({ x: 100, y: 200, width: 40, height: 40 });
		expect(first?.[0]?.clip).toEqual({ x: 0, y: 0, width: 20, height: 40 });
		expect(first?.[0]?.appearance).toMatchObject({ kind: "bitmap", format: "png" });
		expect((first?.[0]?.appearance as { bytes?: Uint8Array })?.bytes).toEqual(PNG_1PX);
		expect(doc.pages[1]?.seals.map((seal) => seal.id)).toEqual(["s2"]);
		expect(doc.pages[1]?.seals[0]?.clip).toBeUndefined();
		doc.dispose();
	});

	it("数字签名（PKCS#7）：没有印章画面，页面上没有印章", async () => {
		const doc = await parseWith(
			signFiles(SIGNATURE_XML(""), pkcs7SignedData([certificate({ commonName: "数字签名证书" })])),
		);
		expect(doc.signatures[0]?.seal?.kind).toBe("signature");
		expect(doc.signatures[0]?.certificates?.[0]?.subjectCommonName).toBe("数字签名证书");
		expect(doc.pages.every((page) => page.seals.length === 0)).toBe(true);
		doc.dispose();
	});

	it("签章信息里没有摆放位置时，用外观为空的 Stamp 注释作为印章位置", async () => {
		const doc = await parseWith(
			signFiles(SIGNATURE_XML(""), sealSignature({ picture: PNG_1PX }), {
				"Doc_0/Document.xml": documentXml(
					`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
					'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
					"<ofd:Annotations>Annots/Page_1.xml</ofd:Annotations>",
				),
				"Doc_0/Annots/Page_1.xml": `${XML_HEAD}<ofd:PageAnnot ${OFD_NS}><ofd:Annot Type="Stamp" ID="90" Subtype="SignatureInFile"><ofd:Appearance Boundary="4.5 104 115 20"/></ofd:Annot></ofd:PageAnnot>`,
			}),
		);
		// 注释文件和注释自己都没写页面，所以归到第一页
		const seals = doc.pages[0]?.seals;
		expect(seals).toHaveLength(1);
		expect(seals?.[0]?.id).toBe("90");
		expect(seals?.[0]?.boundary).toEqual({ x: 4.5, y: 104, width: 115, height: 20 });
		expect(seals?.[0]?.pageIndex).toBe(0);
		// 这个注释已经被当成印章位置用掉了，不再出现在注释列表里
		expect(doc.pages[0]?.annotations).toEqual([]);
		doc.dispose();
	});

	it("印章是嵌套的 OFD 文档时，摆放位置从嵌套文档的 Document.xml 里取", async () => {
		// 嵌套的印章文档：一个 30×20 的小页面，带一个 StampAnnot
		const nested = await buildOfd({
			"OFD.xml": ofdXml({ docRoot: "Doc_0/Document.xml" }),
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml("0 0 30 20")}</ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
				'<ofd:StampAnnot ID="s9" Boundary="90 8 30 20" PageRef="2"/>',
			),
			"Doc_0/Pages/Page_0/Content.xml": pageXml(
				'<ofd:TextObject ID="3" Boundary="0 0 20 4" Font="4" Size="2"><ofd:FillColor Value="255 0 0"/><ofd:TextCode X="0" Y="3">监制章</ofd:TextCode></ofd:TextObject>',
			),
		});
		const doc = await parseWith(
			signFiles(SIGNATURE_XML(""), sealSignature({ picture: nested, pictureType: "OFD" })),
		);
		const seal = doc.pages[1]?.seals[0];
		expect(seal?.boundary).toEqual({ x: 90, y: 8, width: 30, height: 20 });
		expect(seal?.appearance?.kind).toBe("ofd");
		if (seal?.appearance?.kind !== "ofd") {
			throw new Error("应当是嵌套 OFD 印章");
		}
		const nestedDoc = await seal.appearance.loadDocument();
		expect(nestedDoc?.pageCount).toBe(1);
		expect(nestedDoc?.pages[0]?.area?.physicalBox).toEqual({ x: 0, y: 0, width: 30, height: 20 });
		expect(nestedDoc?.pages[0]?.content[0]).toBeDefined();
		// 第二次加载拿到的是同一个对象（只解析一次）
		expect(await seal.appearance.loadDocument()).toBe(nestedDoc);
		// 释放外层文档时，嵌套文档一起释放
		doc.dispose();
		expect(nestedDoc?.isDisposed).toBe(true);
	});

	it("印章单独存成 Seal.esl：签章数据里没有画面时用它", async () => {
		const doc = await parseWith(
			signFiles(
				SIGNATURE_XML(
					'<ofd:StampAnnot ID="s1" Boundary="10 10 40 40" PageRef="1"/>',
					"<ofd:Seal><ofd:BaseLoc>/Doc_0/Signs/Sign_0/Seal.esl</ofd:BaseLoc></ofd:Seal>",
				),
				rawEcdsaSignature(),
				{
					"Doc_0/Signs/Sign_0/Seal.esl": sealSignature({ picture: PNG_1PX, sealName: "独立印章" }),
				},
			),
		);
		expect(doc.signatures[0]?.seal?.kind).toBe("seal");
		expect(doc.signatures[0]?.seal?.sealName).toBe("独立印章");
		expect(doc.pages[0]?.seals[0]?.appearance?.kind).toBe("bitmap");
		doc.dispose();
	});

	it("签章数据文件缺失或损坏：签章仍然存在，但没有印章画面，并给出告警", async () => {
		const files: OfdFiles = {
			...BASIC_FILES,
			...signFiles(SIGNATURE_XML(""), sealSignature({ picture: PNG_1PX })),
		};
		delete files["Doc_0/Signs/Sign_0/SignedValue.dat"];
		const missing = await parseOfd(await buildOfd(files));
		expect(missing.signatures).toHaveLength(1);
		expect(missing.signatures[0]?.seal).toBeUndefined();
		expect(missing.signatures[0]?.sealError).toContain("SignedValue.dat");
		expect(missing.warnings.some((warning) => warning.code === "MISSING_FILE")).toBe(true);
		missing.dispose();

		const broken = await parseWith(
			signFiles(SIGNATURE_XML(""), new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
		);
		expect(broken.signatures).toHaveLength(1);
		expect(broken.signatures[0]?.seal).toBeUndefined();
		expect(broken.signatures[0]?.sealError).toBeTruthy();
		expect(broken.warnings.some((warning) => warning.code === "SIGNATURE_PARSE_FAILED")).toBe(true);
		broken.dispose();
	});

	it("有印章画面但找不到摆放位置时告警", async () => {
		const doc = await parseWith(
			signFiles(SIGNATURE_XML(""), sealSignature({ picture: PNG_1PX, sealName: "无处安放的章" })),
		);
		expect(doc.pages.every((page) => page.seals.length === 0)).toBe(true);
		expect(doc.warnings.some((warning) => warning.message.includes("无处安放的章"))).toBe(true);
		doc.dispose();
	});
});

describe("解析：大纲、书签、附件、标引", () => {
	it("大纲可以嵌套，带跳转动作", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				`<ofd:Outlines><ofd:OutlineElem Title="第一章" Expanded="true"><ofd:Actions><ofd:Action Event="CLICK"><ofd:Goto><ofd:Dest Type="XYZ" PageID="1" Top="10"/></ofd:Goto></ofd:Action></ofd:Actions>` +
					`<ofd:OutlineElem Title="第一节"><ofd:Actions><ofd:Action Event="CLICK"><ofd:Goto Bookmark="bm1"/></ofd:Action></ofd:Actions></ofd:OutlineElem>` +
					`</ofd:OutlineElem></ofd:Outlines>`,
				'<ofd:Bookmarks><ofd:Bookmark Name="bm1" PageRef="2" XY="10 20" Zoom="1.2"/></ofd:Bookmarks>',
			),
		});
		expect(doc.outlines).toHaveLength(1);
		expect(doc.outlines[0]?.title).toBe("第一章");
		expect(doc.outlines[0]?.expanded).toBe(true);
		expect(doc.outlines[0]?.actions[0]?.goto?.dest?.pageId).toBe("1");
		expect(doc.outlines[0]?.children[0]?.title).toBe("第一节");
		expect(doc.outlines[0]?.children[0]?.actions[0]?.goto?.bookmark).toBe("bm1");
		expect(doc.bookmarks).toEqual([{ name: "bm1", pageId: "2", xy: { x: 10, y: 20 }, zoom: 1.2 }]);
		doc.dispose();
	});

	it("附件清单外置成文件；能读出附件字节", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				"<ofd:Attachments>Attachs/Attachments.xml</ofd:Attachments>",
			),
			"Doc_0/Attachs/Attachments.xml": `${XML_HEAD}<ofd:Attachments ${OFD_NS}><ofd:Attachment ID="70" Name="原始凭证" Format="xml" CreationDate="2024-01-01" Size="12.5" Visible="false"><ofd:FileLoc>source.xml</ofd:FileLoc></ofd:Attachment><ofd:Attachment ID="71" Name="缺失的附件"><ofd:FileRef>missing.bin</ofd:FileRef></ofd:Attachment></ofd:Attachments>`,
			"Doc_0/Attachs/source.xml": "<root/>",
		});
		expect(doc.attachments).toHaveLength(2);
		const first = doc.attachments[0];
		expect(first?.name).toBe("原始凭证");
		expect(first?.format).toBe("xml");
		expect(first?.size).toBe(12.5);
		expect(first?.visible).toBe(false);
		expect(first?.file?.name).toBe("Doc_0/Attachs/source.xml");
		if (!first) {
			throw new Error("应当有第一个附件");
		}
		expect(await doc.loadAttachment(first)).toEqual(new TextEncoder().encode("<root/>"));
		// 找不到文件的附件：保留定义，但没有 file
		expect(doc.attachments[1]?.file).toBeUndefined();
		const missing = doc.attachments[1];
		if (!missing) {
			throw new Error("应当有第二个附件");
		}
		expect(await doc.loadAttachment(missing)).toBeUndefined();
		doc.dispose();
	});

	it("标引：ObjectRef 指向页面上的文字；空命名空间前缀的标引文件会被修复", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				'<ofd:CustomTags><ofd:CustomTag ID="80" Type="Invoice"><ofd:FileLoc>Tags/Tag.xml</ofd:FileLoc></ofd:CustomTag></ofd:CustomTags>',
			),
			// 注意根元素是 <:eInvoice xmlns:=""> —— 空前缀，不是合法 XML
			"Doc_0/Tags/Tag.xml": `${XML_HEAD}<:eInvoice xmlns:=""><InvoiceCode><ofd:ObjectRef PageRef="1">40</ofd:ObjectRef></InvoiceCode><Buyer><BuyerName>张三</BuyerName></Buyer><Amount>¥100.00</Amount><Item>A4纸</Item><Item>签字笔</Item></:eInvoice>`,
		});
		const tag = doc.customTags[0];
		expect(tag?.type).toBe("Invoice");
		expect(tag?.id).toBe("80");
		expect(tag?.file?.name).toBe("Doc_0/Tags/Tag.xml");
		expect(tag?.root?.name).toBe("eInvoice");
		// ObjectRef 的对象 ID 写在文本里（另一种写法是写在 PageRef 属性上）
		expect(tag?.root?.children[0]?.objectRefs).toEqual([
			{ pageRef: "1", objectRefText: "40", text: "你好世界" },
		]);
		// 转成便于使用的对象：重名字段汇总成数组
		expect(doc.customTagData("Invoice")).toEqual({
			InvoiceCode: "你好世界",
			Buyer: { BuyerName: "张三" },
			Amount: "¥100.00",
			Item: ["A4纸", "签字笔"],
		});
		expect(doc.customTagData("不存在的类型")).toBeUndefined();
		doc.dispose();
	});

	it("标引数据文件无法解析时保留标引定义并告警", async () => {
		const doc = await parseWith({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
				'<ofd:CustomTags><ofd:CustomTag ID="80" Type="Invoice"><ofd:FileLoc>Tags/Tag.xml</ofd:FileLoc></ofd:CustomTag></ofd:CustomTags>',
			),
			"Doc_0/Tags/Tag.xml": "<a><b></a>",
		});
		expect(doc.customTags[0]?.root).toBeUndefined();
		expect(doc.customTags[0]?.file?.name).toBe("Doc_0/Tags/Tag.xml");
		expect(doc.customTagData("Invoice")).toBeUndefined();
		expect(doc.warnings.some((warning) => warning.code === "XML_PARSE_FAILED")).toBe(true);
		doc.dispose();
	});
});

describe("解析：容错与告警", () => {
	it("图元缺少 Boundary / Size / Font 时按默认值处理并告警", async () => {
		const doc = await parseWith({
			"Doc_0/Pages/Page_0/Content.xml": pageXml(
				'<ofd:TextObject ID="40" Size="10"><ofd:TextCode X="0" Y="5">没有边界和字体</ofd:TextCode></ofd:TextObject>' +
					'<ofd:TextObject ID="41" Boundary="0 0 30 8" Font="5" CTM="9 0 0 9 0 0"><ofd:TextCode X="0" Y="1">没有字号</ofd:TextCode></ofd:TextObject>' +
					'<ofd:TextObject ID="42" Boundary="0 0 30 10" Font="5"><ofd:TextCode X="0" Y="8">没有字号也没有缩放</ofd:TextCode></ofd:TextObject>' +
					'<ofd:ImageObject ID="43" Boundary="0 0 10 10"/>' +
					'<ofd:PathObject ID="44" Boundary="0 0 10 10" Stroke="false" Fill="false"><ofd:AbbreviatedData>M 0 0 L ? ? Q 1</ofd:AbbreviatedData></ofd:PathObject>',
			),
		});
		// 缺 Boundary：按 (0,0,0,0)
		expect(doc.getObjectById("40")?.boundary).toEqual({ x: 0, y: 0, width: 0, height: 0 });
		// 缺 Size，但 CTM 放大明显（9 倍）：按最常见的写法 Size=1 处理
		expect(fontSizeOf(doc, "41")).toBe(1);
		// 缺 Size 且没有缩放：按外接矩形高度的 0.8 倍估算
		expect(fontSizeOf(doc, "42")).toBe(8);
		// 路径数据有无法识别的片段：跳过它们，记录问题数量
		expect(pathIssuesOf(doc, "44")).toBeGreaterThan(0);
		const messages = doc.warnings.map((warning) => warning.message);
		expect(messages.some((message) => message.includes("Boundary"))).toBe(true);
		expect(messages.some((message) => message.includes("Size"))).toBe(true);
		expect(messages.some((message) => message.includes("Font"))).toBe(true);
		expect(messages.some((message) => message.includes("ResourceID"))).toBe(true);
		// 每条告警都带有出问题的文件路径和对象 ID
		const withContext = doc.warnings.filter(
			(warning) => warning.path === "Doc_0/Pages/Page_0/Content.xml",
		);
		expect(withContext.length).toBe(doc.warnings.length);
		expect(withContext.every((warning) => warning.objectId !== undefined)).toBe(true);
		doc.dispose();
	});

	it("某一页的内容文件读不出来时，这一页按空白页保留，页数不变", async () => {
		const doc = await parseWith({}, ["Doc_0/Pages/Page_1/Content.xml"]);
		expect(doc.pageCount).toBe(2);
		expect(doc.pages[1]?.content).toEqual([]);
		expect(doc.pages[1]?.area?.physicalBox).toEqual({ x: 0, y: 0, width: 210, height: 297 });
		expect(doc.warnings.some((warning) => warning.code === "MISSING_FILE")).toBe(true);
		doc.dispose();
	});

	it("onWarning 回调实时收到每一条告警；maxWarnings 限制保存数量", async () => {
		// 30 个页面，每个都引用一个不存在的模板页，这样每个页面都会产生一条告警
		const pageEntries = Array.from(
			{ length: 30 },
			(_, index) => `<ofd:Page ID="${index + 1}" BaseLoc="Pages/Page_${index}/Content.xml"/>`,
		).join("");
		const files: OfdFiles = { ...BASIC_FILES };
		files["Doc_0/Document.xml"] = documentXml(
			`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			`<ofd:Pages>${pageEntries}</ofd:Pages>`,
		);
		for (let index = 0; index < 30; index += 1) {
			files[`Doc_0/Pages/Page_${index}/Content.xml`] = pageXml(
				"",
				`<ofd:Template TemplateID="missing-${index}"/>`,
			);
		}
		const received: OfdWarning[] = [];
		const doc = await parseOfd(await buildOfd(files), {
			onWarning: (warning) => received.push(warning),
			maxWarnings: 10,
		});
		// 回调能收到全部 30 条；文档对象上只保存了 10 条，外加一条「另有 N 条未收录」
		expect(received).toHaveLength(30);
		expect(doc.warnings).toHaveLength(11);
		expect(doc.pageCount).toBe(30);
		doc.dispose();
	});

	it("版本号不是 1.x 时提示按 1.0 解析；包含多个 DocBody 时只取第一个", async () => {
		// 在第一个 DocBody 后面再并排放一个 DocBody
		const ofdWithTwoBodies = ofdXml().replace(
			"</ofd:DocBody>",
			"</ofd:DocBody><ofd:DocBody><ofd:DocRoot>Doc_1/Document.xml</ofd:DocRoot></ofd:DocBody>",
		);
		const doc = await parseWith({
			"OFD.xml": ofdWithTwoBodies.replace('Version="1.0"', 'Version="2.0"'),
		});
		expect(doc.version).toBe("2.0");
		const codes = doc.warnings.map((warning) => warning.code);
		expect(codes).toContain("UNSUPPORTED");
		expect(doc.warnings.some((warning) => warning.message.includes("2 个文档"))).toBe(true);
		doc.dispose();
	});
});

describe("解析：必须失败的情况", () => {
	async function expectError(data: Uint8Array, code: OfdErrorCode): Promise<void> {
		const error = await parseOfd(data).catch((e: unknown) => e);
		expect(isOfdError(error)).toBe(true);
		if (isOfdError(error)) {
			expect(error.code).toBe(code);
		}
	}

	it("不是 ZIP 包", async () => {
		await expectError(new TextEncoder().encode("这不是一个 OFD 文件"), OfdErrorCode.InvalidPackage);
		await expectError(new Uint8Array(0), OfdErrorCode.InvalidPackage);
	});

	it("ZIP 包里没有 OFD.xml", async () => {
		await expectError(await buildOfd({ "readme.txt": "hello" }), OfdErrorCode.MissingEntry);
	});

	it("OFD.xml 里没有 DocBody", async () => {
		await expectError(
			await buildOfd({ "OFD.xml": `${XML_HEAD}<ofd:OFD ${OFD_NS}/>` }),
			OfdErrorCode.InvalidPackage,
		);
	});

	it("OFD.xml 里没有 DocRoot，或 DocRoot 指向的文件不存在", async () => {
		const noRoot = ofdXml().replace("<ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>", "");
		await expectError(await buildOfd({ "OFD.xml": noRoot }), OfdErrorCode.MissingRequiredField);
		await expectError(
			await buildOfd({ "OFD.xml": ofdXml({ docRoot: "Doc_0/Nothing.xml" }) }),
			OfdErrorCode.MissingEntry,
		);
	});

	it("Document.xml 彻底无法解析", async () => {
		await expectError(
			await buildOfd({ "OFD.xml": ofdXml(), "Doc_0/Document.xml": "<ofd:Document><ofd:Pages>" }),
			OfdErrorCode.MalformedXml,
		);
	});

	it("解析失败后不会留下未处理的异常", async () => {
		const error = await parseOfd(new Uint8Array([1, 2, 3])).catch((e: unknown) => e);
		expect(isOfdError(error)).toBe(true);
	});
});
