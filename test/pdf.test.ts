/**
 * PDF 转换后端的单元测试。
 *
 * 检查输出的 PDF 结构：页数、尺寸、内容流里的操作符、资源字典。
 * 不涉及内嵌字体的用例一律用拉丁字符：这样走的是 PDF 标准字体，测试不依赖机器上装了什么字体。
 * 涉及内嵌字体、兜底字体的用例，字体文件用 test/helpers/fontBuilder.ts 手工拼出来（见「内嵌字体」一组）。
 * 「画出来对不对」由 test/samples 下与参考 PDF 的并排比对话人眼确认。
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fontkit from "@pdf-lib/fontkit";
import {
	decodePDFRawStream,
	PDFArray,
	PDFContentStream,
	PDFDict,
	PDFDocument,
	PDFName,
	PDFNumber,
	type PDFObject,
	type PDFPage,
	PDFRawStream,
	type PDFRef,
} from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfdErrorCode } from "../src/core/errors";
import { fontTableTags } from "../src/core/fontRepair";
import { parseOfd } from "../src/parse/parser";
import { convertOfdToPdf, convertToPdf, type PdfConvertOptions } from "../src/pdf/pdf";
import { registerBuiltinFont, resetBuiltinFont } from "../src/render/builtinFont";
import type { RenderWarning } from "../src/render/warnings";
import {
	buildCff,
	buildOtf,
	buildTtc,
	buildTtf,
	cidsOf,
	tableOffsetOf,
} from "./helpers/fontBuilder";
import {
	buildOfd,
	documentXml,
	type OfdFiles,
	ofdXml,
	PNG_1PX,
	pageAreaXml,
	pageXml,
	resXml,
} from "./helpers/ofdBuilder";

/** 毫米 → 磅 */
const MM_TO_PT = 72 / 25.4;
/** 测试用的中文字体：只有 macOS 自带的 Arial Unicode 含中文字形，没有它的机器上相关用例跳过 */
const CJK_FONT = "/System/Library/Fonts/Supplemental/Arial Unicode.ttf";

const PAGE_0 = "Doc_0/Pages/Page_0/Content.xml";

/** 两页的文档，第一页的内容由各个用例指定 */
function filesOf(pageContent: string, extra: OfdFiles = {}): OfdFiles {
	return {
		"OFD.xml": ofdXml({ title: "测试标题", author: "张三" }),
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
		),
		"Doc_0/PublicRes.xml": resXml(
			'<ofd:MultiMedias><ofd:MultiMedia ID="7" Type="Image"><ofd:MediaFile>image.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>',
		),
		"Doc_0/Res/image.png": PNG_1PX,
		[PAGE_0]: pageXml(pageContent),
		"Doc_0/Pages/Page_1/Content.xml": pageXml(
			'<ofd:TextObject ID="90" Boundary="0 0 50 10" Size="10"><ofd:TextCode X="0" Y="8">Page Two</ofd:TextCode></ofd:TextObject>',
		),
		...extra,
	};
}

/** 转换第一页所在的文档，返回 PDF 与告警 */
async function convert(files: OfdFiles, options: PdfConvertOptions = {}) {
	const doc = await parseOfd(await buildOfd(files));
	const warnings: RenderWarning[] = [];
	const bytes = await convertToPdf(doc, {
		...options,
		onWarning: (warning) => warnings.push(warning),
	});
	// updateMetadata: false——pdf-lib 加载时会重写 Producer 等字段，不关掉就没法检查我们写入的值
	return { pdf: await PDFDocument.load(bytes, { updateMetadata: false }), warnings, bytes };
}

/** 取某一页内容流的文本（已解压） */
function contentOf(page: PDFPage): string {
	const contents = page.node.Contents();
	const streams =
		contents instanceof PDFArray
			? contents.asArray().map((ref) => page.doc.context.lookup(ref))
			: [contents];
	return streams
		.map((stream) => {
			// 保存后的 PDF 里内容流是 flate 压缩的，解压后再比对
			if (stream instanceof PDFContentStream) {
				return stream.getContentsString();
			}
			if (stream instanceof PDFRawStream) {
				return new TextDecoder().decode(decodePDFRawStream(stream).decode());
			}
			return "";
		})
		.join("\n");
}

/** 取页面 Resources 下某个子字典里的某一项 */
function resourceOf(page: PDFPage, category: string, name: string): PDFObject | undefined {
	const sub = page.node.Resources()?.lookupMaybe(PDFName.of(category), PDFDict);
	const value = sub?.get(PDFName.of(name));
	return value === undefined ? undefined : page.node.context.lookup(value);
}

/** 把 PDF 数组读成 JS 数字数组 */
function numbersOf(array: PDFArray): number[] {
	return array.asArray().map((value) => (value as PDFNumber).asNumber());
}

/** 把 PDF 数组读成 JS 布尔数组（Extend 用的是 true / false） */
function booleansOf(array: PDFArray): boolean[] {
	return array.asArray().map((value) => (value as unknown as { asBoolean(): boolean }).asBoolean());
}

/** 一段文字（拉丁字符，走 PDF 标准字体） */
const LATIN_TEXT =
	'<ofd:TextObject ID="t1" Boundary="10 20 30 8" Size="4"><ofd:TextCode X="0" Y="4">Hello</ofd:TextCode></ofd:TextObject>';

describe("PDF：文档结构", () => {
	it("页数、尺寸（毫米换算成磅）、页面开头的坐标变换", async () => {
		const { pdf } = await convert(filesOf(""));
		expect(pdf.getPageCount()).toBe(2);
		const size = pdf.getPage(0).getSize();
		expect(size.width).toBeCloseTo(210 * MM_TO_PT, 2);
		expect(size.height).toBeCloseTo(297 * MM_TO_PT, 2);
		// 毫米 → 磅、y 轴翻转、把页面左上角移到原点
		expect(contentOf(pdf.getPage(0))).toMatch(/^q\n2\.8346 0 0 -2\.8346 0 841\.8898 cm\n/);
	});

	it("多页文档：页面顺序与 OFD 一致（各页转换完成的先后不影响顺序）", async () => {
		// 第一页很小、内容很多；第二页很大。各页是并行转换的，这个用例防止页面按「完成顺序」排列
		const manyObjects = Array.from(
			{ length: 200 },
			(_, index) =>
				`<ofd:PathObject ID="p${index}" Boundary="${index % 50} ${index % 80} 5 5" Stroke="true" LineWidth="0.2"><ofd:AbbreviatedData>M 0 0 L 5 5</ofd:AbbreviatedData></ofd:PathObject>`,
		).join("");
		const files = filesOf(manyObjects);
		files["Doc_0/Document.xml"] = documentXml(
			`<ofd:CommonData>${pageAreaXml("0 0 100 100")}</ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
		);
		// 第二页自己指定了更大的页面区域
		files["Doc_0/Pages/Page_1/Content.xml"] = pageXml(
			LATIN_TEXT,
			"<ofd:Area><ofd:PhysicalBox>0 0 200 150</ofd:PhysicalBox></ofd:Area>",
		);
		const { pdf } = await convert(files);
		// 第一页 100×100，第二页 200×150
		expect(pdf.getPage(0).getSize().width).toBeCloseTo(100 * MM_TO_PT, 1);
		expect(pdf.getPage(1).getSize().width).toBeCloseTo(200 * MM_TO_PT, 1);
	});

	it("把 OFD 的文档信息写进 PDF 属性；metadata: false 时不写", async () => {
		const { pdf } = await convert(filesOf(""));
		expect(pdf.getTitle()).toBe("测试标题");
		expect(pdf.getAuthor()).toBe("张三");
		expect(pdf.getProducer()).toBe("ofd2pdf-ts");
		const plain = await convert(filesOf(""), { metadata: false });
		expect(plain.pdf.getTitle()).toBeUndefined();
	});

	it("convertOfdToPdf：直接传入文件字节", async () => {
		const bytes = await convertOfdToPdf(await buildOfd(filesOf(LATIN_TEXT)));
		const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
		expect(pdf.getPageCount()).toBe(2);
	});
});

describe("PDF：路径、裁剪、透明度", () => {
	const PATH =
		'<ofd:PathObject ID="p1" Boundary="0 0 10 10" Stroke="true" Fill="false" LineWidth="0.5" Cap="Round" DashPattern="1 2" DashOffset="0.5">' +
		'<ofd:StrokeColor Value="255 0 0"/><ofd:AbbreviatedData>M 0 0 Q 2 2 4 0 L 10 0 C</ofd:AbbreviatedData></ofd:PathObject>';

	it("路径：颜色、线宽、线端样式、虚线；二次贝塞尔曲线换成等价的三次曲线", async () => {
		const { pdf } = await convert(filesOf(PATH));
		const content = contentOf(pdf.getPage(0));
		expect(content).toContain(
			"1 0 0 RG\n0.5 w\n1 J\n0 j\n3.528 M\n[1 2] 0.5 d\n0 0 m\n2 2 4 0 v\n10 0 l\nh\nS",
		);
	});

	it("填充：颜色与填充规则；填充和描边都有时用 B 一次画完", async () => {
		const { pdf } = await convert(
			filesOf(
				'<ofd:PathObject ID="p1" Boundary="0 0 10 10" Stroke="true" Fill="true" Rule="Even-Odd" LineWidth="0.2"><ofd:FillColor Value="0 0 255"/><ofd:StrokeColor Value="0 255 0"/><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:PathObject>',
			),
		);
		const content = contentOf(pdf.getPage(0));
		expect(content).toContain(
			"0 0 1 rg\n0 1 0 RG\n0.2 w\n0 J\n0 j\n3.528 M\n0 0 m\n10 0 l\n10 10 l\nh\nB*",
		);
	});

	it("裁剪：相同的连续指令共用一个裁剪组，组用 q / Q 包起来", async () => {
		const clip = (x: number) =>
			`<ofd:Clips><ofd:Clip><ofd:Area><ofd:Path Boundary="${x} 0 5 5"><ofd:AbbreviatedData>M 0 0 L 5 0 L 5 5 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip></ofd:Clips>`;
		const path = (id: string, extra: string) =>
			`<ofd:PathObject ID="${id}" Boundary="0 0 10 10" Stroke="true" LineWidth="0.2"><ofd:AbbreviatedData>M 0 0 L 1 1</ofd:AbbreviatedData>${extra}</ofd:PathObject>`;
		const { pdf } = await convert(
			filesOf(path("a", clip(0)) + path("b", clip(0)) + path("c", clip(3)) + path("d", "")),
		);
		const content = contentOf(pdf.getPage(0));
		// a、b 共用一个裁剪组（b 之前不再重复裁剪路径）；c 自己一组；d 没有裁剪
		expect(content).toContain("q\n0 0 m\n5 0 l\n5 5 l\nh\nW\nn\n");
		expect(content).toContain("q\n3 0 m\n8 0 l\n8 5 l\nh\nW\nn\n");
		expect(content.split("W\nn").length - 1).toBe(2);
		// a 到 b 之间没有闭合裁剪组（共组）；b 到 c 之间先闭合旧组再开新组
		expect(content).toContain("1 1 l\nS\nQ\nQ\nq\nq\n0 0 0 RG");
		expect(content).toContain("1 1 l\nS\nQ\nQ\nQ\nq\n3 0 m");
		// 页面最外层的 Q 之后，裁剪组的 Q 也都闭合了
		expect(content.trimEnd().endsWith("Q\nQ")).toBe(true);
	});

	it("不透明度：颜色自带透明度与图元整体透明度相乘，写进 ExtGState", async () => {
		const { pdf } = await convert(
			filesOf(
				'<ofd:PathObject ID="p1" Boundary="0 0 10 10" Fill="true" Stroke="true" LineWidth="0.2" Alpha="128"><ofd:FillColor Value="0 0 255" Alpha="102"/><ofd:StrokeColor Value="0 0 255"/><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:PathObject>',
			),
		);
		// 填充：0.4 × 0.502 = 0.201；描边：0.502。两者不同，所以分成两遍画
		const content = contentOf(pdf.getPage(0));
		expect(content).toContain("gs\n0 0 1 rg\n0 0 m\n10 0 l\n10 10 l\nh\nf\nQ");
		expect(content).toContain("gs\n0 0 1 RG\n");
		const fillState = resourceOf(pdf.getPage(0), "ExtGState", "GS1");
		expect(fillState).toBeInstanceOf(PDFDict);
		expect(
			Number((fillState as PDFDict).lookup(PDFName.of("ca"), PDFNumber).asNumber()),
		).toBeCloseTo(0.201, 2);
	});
});

describe("PDF：文字、图片、渐变", () => {
	it("拉丁文字用 PDF 标准字体；没有 DeltaX 时按字号逐字定位", async () => {
		// 关掉内置宋体：这段文字没有声明字体，开启内置字体时会跟 HTML 一样落到宋体
		const { pdf, warnings } = await convert(filesOf(LATIN_TEXT), { builtinFont: false });
		const content = contentOf(pdf.getPage(0));
		expect(content).toContain("BT\n0 Tr\n/F1 4 Tf\n");
		// 文字矩阵：上下翻转（d = -1）、平移到 Boundary(10,20) + 首字位置(0,4) = (10, 24)
		expect(content).toMatch(/1 0 0 -1 10 24 Tm\n<48> Tj/);
		// 没写 DeltaX 时字距按字号（4mm）排，比字体里的字宽大，所以每个字母各写一次 Tm
		expect(content.split(" Tm\n").length - 1).toBe(5);
		expect(warnings).toEqual([]);
	});

	it("每个字的位置都对不上字体里的宽度时，逐字定位", async () => {
		const { pdf } = await convert(
			filesOf(
				'<ofd:TextObject ID="t1" Boundary="0 0 50 10" Size="4"><ofd:TextCode X="0" Y="4" DeltaX="8 8 8 8">Hello</ofd:TextCode></ofd:TextObject>',
			),
		);
		// 每个字母的间距被固定成 8（远大于字体里的宽度），所以每个字母各写一次 Tm
		const content = contentOf(pdf.getPage(0));
		expect(content.split(" Tm\n").length - 1).toBe(5);
		expect(content).toContain("1 0 0 -1 8 4 Tm\n");
	});

	afterEach(() => {
		resetBuiltinFont();
	});

	it("中文文字：没给兜底字体时自动使用默认兜底字体写入（Node 探测系统字体）", async () => {
		const files = filesOf(
			'<ofd:TextObject ID="t1" Boundary="0 0 50 10" Size="4"><ofd:TextCode X="0" Y="4">你好</ofd:TextCode></ofd:TextObject>',
		);
		const { pdf, warnings } = await convert(files);
		// 默认兜底字体覆盖了这两个字，不需要回退，也没有缺字告警
		expect(warnings).toEqual([]);
		const type0 = resourceOf(pdf.getPage(0), "Font", "F1");
		expect(type0).toBeInstanceOf(PDFDict);
		const baseFont = type0 instanceof PDFDict ? String(type0.get(PDFName.of("BaseFont"))) : "";
		expect(baseFont).toMatch(/^\/.+/);
		// 内容流里写了两个字（字形编号非 0），说明文字真的用兜底字体画了
		const written = contentOf(pdf.getPage(0)).match(/<([0-9A-F]{4,})>\s*Tj/i)?.[1] ?? "";
		expect(written).toHaveLength(8);
		expect(written).not.toBe("00000000");
	});

	it("中文文字：通过 registerBuiltinFont 注册本地字体路径与按需加载器并缓存", async () => {
		const localFontPath = fileURLToPath(
			new URL("../assets/fonts/NotoSerifSC-Builtin.otf", import.meta.url),
		);
		const files = filesOf(
			'<ofd:TextObject ID="t1" Boundary="0 0 50 10" Size="4"><ofd:TextCode X="0" Y="4">你好</ofd:TextCode></ofd:TextObject>',
		);

		// 1. 直接注册本地字体文件路径（对应本地打包字体场景）
		registerBuiltinFont(localFontPath);
		const byPath = await convert(files);
		expect(byPath.warnings).toEqual([]);
		const type0 = resourceOf(byPath.pdf.getPage(0), "Font", "F1");
		expect(type0 instanceof PDFDict ? String(type0.get(PDFName.of("BaseFont"))) : "").toMatch(
			/NotoSerifCJK/,
		);

		// 2. 注册按需异步加载器：连续转换两份文档只触发一次加载
		const loader = vi.fn(async () => ({
			family: "本地轻量字体",
			data: new Uint8Array(readFileSync(localFontPath)),
		}));
		registerBuiltinFont(loader);
		await convert(files);
		await convert(files);
		expect(loader).toHaveBeenCalledTimes(1);
	});

	it("中文文字：builtinFont: false 且没给兜底字体时报错，而不是生成缺字的 PDF", async () => {
		const files = filesOf(
			'<ofd:TextObject ID="t1" Boundary="0 0 50 10" Size="4"><ofd:TextCode X="0" Y="4">你好</ofd:TextCode></ofd:TextObject>',
		);
		const doc = await parseOfd(await buildOfd(files));
		await expect(convertToPdf(doc, { builtinFont: false })).rejects.toMatchObject({
			code: OfdErrorCode.UnsupportedFeature,
		});
	});

	describe.skipIf(!existsSync(CJK_FONT))("有兜底字体时（需要本机的 Arial Unicode）", () => {
		const fallbackFont = { family: "Fallback", data: new Uint8Array(readFileSync(CJK_FONT)) };

		it("中文文字用兜底字体写入；模拟粗体、斜体", async () => {
			const { pdf, warnings } = await convert(
				filesOf(
					'<ofd:TextObject ID="t1" Boundary="0 0 50 10" Size="4"><ofd:TextCode X="0" Y="4">你好</ofd:TextCode></ofd:TextObject>' +
						'<ofd:TextObject ID="t2" Boundary="0 20 50 10" Size="4" Weight="700" Italic="true"><ofd:TextCode X="0" Y="4">你好</ofd:TextCode></ofd:TextObject>',
				),
				{ fallbackFont },
			);
			const content = contentOf(pdf.getPage(0));
			// 普通文字：只填充
			expect(content).toContain("BT\n0 Tr\n/F1 4 Tf\n1 0 0 -1 0 4 Tm\n");
			// 粗体：填充 + 描边（模式 2），描边宽度 = 0.03 × 字号 4 = 0.12；斜体：文字矩阵里带错切（c = 0.2126）
			expect(content).toContain("BT\n2 Tr\n/F1 4 Tf\n0.12 w\n1 J\n1 j\n1 0 0.2126 -1 0 24 Tm\n");
			expect(warnings).toEqual([]);
		});
	});

	it("图片：嵌入 PNG，用 cm 先垂直翻转再把单位正方形映射到页面上", async () => {
		const { pdf, warnings } = await convert(
			filesOf(
				'<ofd:ImageObject ID="i1" Boundary="20 30 40 20" CTM="40 0 0 20 0 0" ResourceID="7" Alpha="128"/>',
			),
		);
		const content = contentOf(pdf.getPage(0));
		// PDF Image XObject 顶部在 y=1、底部在 y=0，经 FLIP_IMAGE 翻转后映射到 [20..60] × [30..50]
		expect(content).toMatch(/q\n\/GS\d+ gs\n40 0 0 -20 20 50 cm\n\/Im\d+ Do\nQ/);
		// 图片资源登记在页面的 XObject 里
		const xObjects = pdf.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
		expect(xObjects?.keys().length).toBe(1);
		expect(warnings).toEqual([]);
	});

	it("图片：GIF 自动解码转 PNG 后嵌入 PDF（不跳过也不告警）", async () => {
		const gif1px = new Uint8Array([
			0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 255, 200, 200,
			0, 0, 0, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01,
			0x00, 0x3b,
		]);
		const files = filesOf(
			'<ofd:ImageObject ID="i1" Boundary="0 0 40 20" CTM="40 0 0 20 0 0" ResourceID="7"/>',
		);
		files["Doc_0/Res/image.png"] = gif1px;
		const { pdf, warnings } = await convert(files);
		expect(warnings).toEqual([]);
		expect(contentOf(pdf.getPage(0))).toContain("/Im1 Do");
		const xObjects = pdf.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
		expect(xObjects?.keys().length).toBe(1);
	});

	it("读不到的图片：不画并告警", async () => {
		const files = filesOf('<ofd:ImageObject ID="i1" Boundary="0 0 40 40" ResourceID="7"/>');
		delete files["Doc_0/Res/image.png"];
		const { pdf, warnings } = await convert(files);
		expect(contentOf(pdf.getPage(0))).not.toContain(" Do");
		expect(warnings.map((warning) => warning.code)).toEqual(["UNSUPPORTED_IMAGE"]);
	});

	it("轴向渐变：着色图案，坐标是页面坐标，两端延伸", async () => {
		const { pdf } = await convert(
			filesOf(
				'<ofd:PathObject ID="p1" Boundary="5 5 10 10" Fill="true"><ofd:FillColor><ofd:AxialShd StartPoint="0 0" EndPoint="10 0" Extend="3">' +
					'<ofd:Segment Position="0"><ofd:Color Value="255 0 0"/></ofd:Segment><ofd:Segment Position="1"><ofd:Color Value="0 0 255"/></ofd:Segment>' +
					"</ofd:AxialShd></ofd:FillColor><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:PathObject>",
			),
		);
		const content = contentOf(pdf.getPage(0));
		// 图案用来填充；路径的描边是默认值（黑、0.353mm），不透明度相同，所以用 B 一次画完（先填充后描边）
		expect(content).toContain(
			"/Pattern cs\n/P1 scn\n0 0 0 RG\n0.353 w\n0 J\n0 j\n3.528 M\n5 5 m\n15 5 l\n15 15 l\nh\nB",
		);
		const pattern = resourceOf(pdf.getPage(0), "Pattern", "P1");
		expect(pattern).toBeInstanceOf(PDFDict);
		const shading = (pattern as PDFDict).lookup(PDFName.of("Shading"), PDFDict);
		// 起止点 = 图元左上角 (5, 5) + 渐变坐标
		expect(numbersOf(shading.lookup(PDFName.of("Coords"), PDFArray))).toEqual([5, 5, 15, 5]);
		expect(booleansOf(shading.lookup(PDFName.of("Extend"), PDFArray))).toEqual([true, true]);
		// 图案空间相对的是默认用户空间（磅），所以要带上毫米 → 磅的缩放
		expect(numbersOf((pattern as PDFDict).lookup(PDFName.of("Matrix"), PDFArray))).toEqual([
			2.8346, 0, 0, 2.8346, 0, 0,
		]);
	});

	it("径向渐变：起始圆 → 终止圆", async () => {
		const { pdf } = await convert(
			filesOf(
				'<ofd:PathObject ID="p1" Boundary="0 0 50 50" Fill="true"><ofd:FillColor><ofd:RadialShd StartPoint="25 25" StartRadius="0" EndPoint="25 25" EndRadius="25">' +
					'<ofd:Segment Position="0"><ofd:Color Value="255 255 255"/></ofd:Segment><ofd:Segment Position="1"><ofd:Color Value="0 0 255"/></ofd:Segment>' +
					"</ofd:RadialShd></ofd:FillColor><ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:PathObject>",
			),
		);
		const pattern = resourceOf(pdf.getPage(0), "Pattern", "P1") as PDFDict;
		const shading = pattern.lookup(PDFName.of("Shading"), PDFDict);
		expect(shading.lookup(PDFName.of("ShadingType"), PDFNumber).asNumber()).toBe(3);
		expect(numbersOf(shading.lookup(PDFName.of("Coords"), PDFArray))).toEqual([
			25, 25, 0, 25, 25, 25,
		]);
	});
});

describe("PDF：内嵌字体、兜底字体", () => {
	/** 字符编码：人、脸、检、测 */
	const REN = 0x4eba;
	const LIAN = 0x8138;
	const JIAN = 0x68c0;
	const CE = 0x6d4b;

	/** 4 位十六进制：PDF 内容流里每个字形编号的写法（Identity-H 编码） */
	const glyphHex = (id: number): string => id.toString(16).padStart(4, "0").toUpperCase();

	/**
	 * 一段文字，字形编号由文档的字形变换表（CGTransform）逐字指定。
	 * 版式软件嵌子集字体时常常把字体自己的字符对照表（cmap）去掉，靠它来说明哪个字用哪个字形
	 */
	const glyphText = (text: string, glyphs: readonly string[], deltaX: string): string =>
		`<ofd:TextObject ID="t1" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8" DeltaX="${deltaX}">${text}</ofd:TextCode>` +
		glyphs
			.map(
				(glyph, index) =>
					`<ofd:CGTransform CodePosition="${index}" CodeCount="1"><ofd:Glyphs>${glyph}</ofd:Glyphs></ofd:CGTransform>`,
			)
			.join("") +
		"</ofd:TextObject>";

	/** 一段普通文字（不带字形变换表），用的是 ID=5 的字体 */
	const plainText = (text: string, deltaX = "5"): string =>
		`<ofd:TextObject ID="t1" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8" DeltaX="${deltaX}">${text}</ofd:TextCode></ofd:TextObject>`;

	/**
	 * 只有一页的文档：页面内容是 pageContent，上面的文字写着 Font="5"，资源表里登记着 ID=5 的字体。
	 * 给了 fontFile 就把它放进包里；不给则资源表里只有字体、没有字体文件——电子发票都是这样
	 */
	function filesWithFont(
		pageContent: string,
		fontFile?: Uint8Array,
		fontName = "子集宋体",
	): OfdFiles {
		const files: OfdFiles = {
			"OFD.xml": ofdXml(),
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
			),
			"Doc_0/PublicRes.xml": resXml(
				fontFile
					? `<ofd:Fonts><ofd:Font ID="5" FontName="${fontName}"><ofd:FontFile>font.ttf</ofd:FontFile></ofd:Font></ofd:Fonts>`
					: `<ofd:Fonts><ofd:Font ID="5" FontName="${fontName}"/></ofd:Fonts>`,
			),
			"Doc_0/Pages/Page_0/Content.xml": pageXml(pageContent),
		};
		if (fontFile) {
			files["Doc_0/Res/font.ttf"] = fontFile;
		}
		return files;
	}

	/** 一个各张表都齐全的 TrueType 字体，只认识给出的几个字。当兜底字体用 */
	const fallbackWith = (name: string, chars: readonly number[]) => ({
		family: name,
		data: buildTtf({
			glyphCount: chars.length + 1,
			extras: ["post", "name", "OS/2"],
			fontName: name,
			// 字形序号从 1 起，依次对应给出的字符
			cmap: new Map(chars.map((code, index) => [code, index + 1])),
		}),
	});

	/** 把一个 PDF 对象收窄成字典（不是字典时返回 undefined） */
	const asDict = (object: PDFObject | undefined): PDFDict | undefined =>
		object instanceof PDFDict ? object : undefined;

	/**
	 * 取某一页上 /F1 这个字体在 PDF 里的登记结构。
	 * PDF 里一个嵌入字体是三层：Type0 字体 → CIDFont（DescendantFonts[0]）→ 字体描述（FontDescriptor）
	 */
	function fontPartsOf(page: PDFPage) {
		const context = page.doc.context;
		const type0 = asDict(resourceOf(page, "Font", "F1"));
		const descendants = type0?.lookup(PDFName.of("DescendantFonts"), PDFArray);
		const cidFont = asDict(descendants ? context.lookup(descendants.get(0)) : undefined);
		const descriptor = asDict(
			cidFont ? context.lookup(cidFont.get(PDFName.of("FontDescriptor"))) : undefined,
		);
		return { type0, cidFont, descriptor };
	}

	/** 取出 dict 里 key 对应的那个流（保存后的 PDF 里是压缩过的原始流）；不是流时返回 undefined */
	function streamOf(
		page: PDFPage,
		dict: PDFDict | undefined,
		key: string,
	): PDFRawStream | undefined {
		const object = dict ? page.doc.context.lookup(dict.get(PDFName.of(key))) : undefined;
		return object instanceof PDFRawStream ? object : undefined;
	}

	/** 一个流解压之后的内容 */
	const decodedBytesOf = (stream: PDFRawStream | undefined): Uint8Array =>
		stream ? decodePDFRawStream(stream).decode() : new Uint8Array();

	/**
	 * 检查这一页的 /F1 是按 OpenType（CFF 轮廓）登记的，返回嵌进 PDF 的字体程序。
	 * pdf-lib 默认把所有字体都登记成 TrueType（CIDFontType2 + FontFile2），
	 * 而 .otf 实际嵌进去的是 OpenType 文件——两者对不上，严格的阅读器会因此不显示文字
	 */
	function openTypeProgramOf(page: PDFPage) {
		const { cidFont, descriptor } = fontPartsOf(page);
		expect(cidFont?.lookup(PDFName.of("Subtype"))).toEqual(PDFName.of("CIDFontType0"));
		// CIDToGIDMap 只对 TrueType 轮廓有意义
		expect(cidFont?.has(PDFName.of("CIDToGIDMap"))).toBe(false);
		expect(descriptor?.has(PDFName.of("FontFile2"))).toBe(false);
		const file = streamOf(page, descriptor, "FontFile3");
		expect(file?.dict.get(PDFName.of("Subtype"))).toEqual(PDFName.of("OpenType"));
		const bytes = decodedBytesOf(file);
		// CID 字体（思源黑体这类）：嵌进 PDF 的那份，CID 必须与字形序号一致。
		// PDF 规范要求先按字体的 charset 把内容流里的编号换成字形，而 HarfBuzz 裁剪之后两套编号是错开的，
		// 不改写成恒等的话，严格的阅读器（macOS 预览）会显示出别的字形或者空字形
		const cids = cidsOf(bytes);
		if (cids) {
			expect(cids.filter((cid, gid) => cid !== gid)).toEqual([]);
		}
		return fontkit.create(bytes);
	}

	/** 展平 CIDFont 的 /W 数组：[起始字形编号 [宽度 …] …] → 字形编号 → 宽度。没有 /W 时返回空表 */
	function widthsOf(array: PDFArray | undefined): Map<number, number> {
		const widths = new Map<number, number>();
		let first = 0;
		for (const item of array?.asArray() ?? []) {
			if (item instanceof PDFNumber) {
				first = item.asNumber();
			} else if (item instanceof PDFArray) {
				for (const [index, width] of item.asArray().entries()) {
					widths.set(first + index, (width as PDFNumber).asNumber());
				}
			}
		}
		return widths;
	}

	/** 取某一页 /F1 这个字体的文字层（ToUnicode 表解压之后的文本） */
	const toUnicodeOf = (page: PDFPage): string =>
		new TextDecoder().decode(decodedBytesOf(streamOf(page, fontPartsOf(page).type0, "ToUnicode")));

	/**
	 * /F1 这个字体在 PDF 里登记的名字（共三处：Type0 字体、CIDFont、字体描述），返回阅读器读出来的名字：
	 * 不带开头的斜杠，#xx 转义已经还原成对应的字符
	 */
	function fontNamesOf(page: PDFPage): string[] {
		const { type0, cidFont, descriptor } = fontPartsOf(page);
		const names = [
			type0?.get(PDFName.of("BaseFont")),
			cidFont?.get(PDFName.of("BaseFont")),
			descriptor?.get(PDFName.of("FontName")),
		];
		expect(names.every((name) => name instanceof PDFName)).toBe(true);
		// pdf-lib 返回的是名字在文件里的原样写法（带斜杠、带 #xx 转义），这里按 PDF 的规则把转义还原
		return names.map((name) =>
			name instanceof PDFName
				? name
						.value()
						.slice(1)
						.replace(/#([\dA-Fa-f]{2})/g, (_all, hex: string) =>
							String.fromCharCode(Number.parseInt(hex, 16)),
						)
				: "",
		);
	}

	/** PDF 名字的常规字符：除空格外全部可打印 ASCII，也不含斜杠、括号这类分隔符 */
	const PDF_REGULAR_CHARS = /^[\x21-\x7e]+$/;

	it("内嵌字体的名字登记成「符号编码」（fontkit 解不出来）：PDF 里的字体名仍是正常的 ASCII", async () => {
		// 夹具照着一张通行费电子发票里内嵌的楷体子集造：它的 name 表里 Windows 记录登记成
		// 「符号编码」（encodingID = 0）。pdf-lib 用的解析器 fontkit 对这种记录解不出来，
		// 拿到的名字是一串原始字节而不是字符串
		const font = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "ABCDEF+KaiTi",
			nameIds: { encodingId: 0 },
		});
		const { pdf, warnings } = await convert(filesWithFont(plainText("人"), font));
		// 内嵌字体能用上，没有发生任何回退
		expect(warnings).toEqual([]);
		// 名字取自字体里的 PostScript 名，后面是本文件内的序号
		expect(fontNamesOf(pdf.getPage(0))).toEqual([
			"ABCDEF+KaiTi-1",
			"ABCDEF+KaiTi-1",
			"ABCDEF+KaiTi-1",
		]);
	});

	it("字体的名字全是英文以外的字：PDF 里的字体名也只由常规字符组成，没有空字节", async () => {
		// 名字里一旦带进空字节，苹果系统的渲染器（预览、快速预览）会拒绝加载这个字体，
		// 它画的字在 PDF 里全部不显示——而 pdf.js 这类宽松的阅读器又显示正常，很难发现
		const font = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "宋體",
			nameIds: { encodingId: 0 },
		});
		const { pdf } = await convert(filesWithFont(plainText("人"), font));
		const names = fontNamesOf(pdf.getPage(0));
		// 名字里一个能用的字符都没有，三处都退回到固定的名字
		expect(names).toEqual(["Font-1", "Font-1", "Font-1"]);
		for (const name of names) {
			// 只含常规字符：没有空字节、空格和分隔符
			expect(name).toMatch(PDF_REGULAR_CHARS);
		}
	});

	it("字体里读不出 PostScript 名：用一个固定的名字登记，不让 pdf-lib 拿字体的原始字节起名", async () => {
		// name 表齐全，但里面没有 PostScript 名这条记录
		const font = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "TestFont",
		});
		const nameAt = tableOffsetOf(font, "name");
		if (nameAt === undefined) {
			throw new Error("夹具字体里应当有 name 表");
		}
		// name 表头 6 个字节，之后每条记录 12 个字节；把第 0 条记录（PostScript 名）的编号改成规范里没有定义的 250
		new DataView(font.buffer).setUint16(nameAt + 6 + 6, 250, false);

		const { pdf } = await convert(filesWithFont(plainText("人"), font));
		const names = fontNamesOf(pdf.getPage(0));
		expect(names).toEqual(["Font-1", "Font-1", "Font-1"]);
	});

	it("字体的名字特别长：截到 PDF 允许的长度以内，开头的部分保持不变", async () => {
		// name 表里「名字有多长」的字段是 16 位，写得不对的字体可以给出一条特别长的名字。
		// PDF 2.0 规定名字最长 127 个字节，所以要截短之后再写进 PDF
		const head = `Long${"x".repeat(200)}`;
		const font = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: `${head}Tail`,
		});
		const { pdf } = await convert(filesWithFont(plainText("人"), font));
		const names = fontNamesOf(pdf.getPage(0));
		// 三处的名字一致；从名字的开头开始取，后面接「-序号」，连序号一起算不超过 127 个字符
		expect(names).toHaveLength(3);
		expect(names.every((name) => /^Longx+-\d+$/.test(name))).toBe(true);
		expect(new Set(names).size).toBe(1);
		expect((names[0] ?? "").length).toBeLessThanOrEqual(127);
		// 确认确实截过：名字原本的开头比上限还长
		expect((names[0] ?? "").startsWith(head)).toBe(false);
	});

	it("内嵌字体没有字符对照表（cmap）：按文档的字形变换表补上，直接用它写字，不需要兜底字体", async () => {
		// 字体有 6 个字形、没有 cmap；文档的字形变换表说：「人」用 4 号字形，「脸」用 5 号
		const original = buildTtf({ glyphCount: 6 });
		expect(fontTableTags(original)).not.toContain("cmap");
		const { pdf, warnings } = await convert(
			filesWithFont(glyphText("人脸", ["4", "5"], "5"), original),
		);
		// 内嵌字体能用上：没有发生任何回退，所以没有告警
		expect(warnings).toEqual([]);

		// 登记结构：Type0（Identity-H 编码）→ CIDFontType2（TrueType 轮廓）→ 字体描述 → FontFile2
		const { type0, cidFont, descriptor } = fontPartsOf(pdf.getPage(0));
		expect(type0?.lookup(PDFName.of("Subtype"))).toEqual(PDFName.of("Type0"));
		expect(type0?.lookup(PDFName.of("Encoding"))).toEqual(PDFName.of("Identity-H"));
		expect(cidFont?.lookup(PDFName.of("Subtype"))).toEqual(PDFName.of("CIDFontType2"));
		const program = fontkit.create(
			decodedBytesOf(streamOf(pdf.getPage(0), descriptor, "FontFile2")),
		);
		// 裁剪：只带文档用到的字进 PDF——0 号字形（规定留空的字形）加「人」「脸」，其余 3 个字形没带
		expect(program.numGlyphs).toBe(3);
		expect(program.hasGlyphForCodePoint(JIAN)).toBe(false);
		// 裁剪之后字形会重新编号。内容流里写的必须是「嵌进 PDF 的那份字体」里的编号，两边才对得上
		const ren = program.glyphForCodePoint(REN).id;
		const lian = program.glyphForCodePoint(LIAN).id;
		// 两个字自然衔接（间距正好等于字宽 500/1000 × 字号 10 = 5），所以写成一段
		expect(contentOf(pdf.getPage(0))).toContain(`<${glyphHex(ren)}${glyphHex(lian)}> Tj`);
	});

	it("文字层完整：内容流写到的每个字形，ToUnicode 表里有它的字符，字宽表里有它的宽度", async () => {
		const { pdf } = await convert(
			filesWithFont(glyphText("人脸", ["4", "5"], "5"), buildTtf({ glyphCount: 6 })),
		);
		const { type0, cidFont } = fontPartsOf(pdf.getPage(0));
		const toUnicode = new TextDecoder().decode(
			decodedBytesOf(streamOf(pdf.getPage(0), type0, "ToUnicode")),
		);
		const widths = widthsOf(cidFont?.lookup(PDFName.of("W"), PDFArray));
		// 这一段用到的字形编号是 1、2（裁剪后重新编号），对应的字符是人（4EBA）、脸（8138）
		expect(toUnicode).toMatch(/<0001>\s*<4EBA>/i);
		expect(toUnicode).toMatch(/<0002>\s*<8138>/i);
		// 宽度：夹具字体每个字形 500（每 1000 个字体单位），嵌入时原样换算
		expect(widths.get(1)).toBe(500);
		expect(widths.get(2)).toBe(500);
	});

	it("文字层记的是文档里实际写的字符，不是对照表里码点最小的那个", async () => {
		// 字体里「A」和一个控制字符（U+0001）共用 1 号字形。内嵌字体里一个字形被多个字符对到很常见
		// （同一个字既有标准码点，又有排版软件自造的私有码点），按码点最小的不一定是对的
		const own = buildTtf({
			glyphCount: 2,
			cmap: new Map([
				[0x41, 1],
				[0x01, 1],
			]),
		});
		const { pdf } = await convert(filesWithFont(plainText("A"), own));
		const page = pdf.getPage(0);
		expect(contentOf(page)).toContain("<0001> Tj");
		// 写的是 A（U+0041），文字层里就得是 A
		const toUnicode = toUnicodeOf(page);
		expect(toUnicode).toMatch(/<0001>\s*<0041>/i);
		expect(toUnicode).not.toMatch(/<0001>\s*<0001>/i);
		// 文字层只记文档里写到的字：没有写到任何字的字形不出现在表里
		expect(toUnicode.match(/<[0-9A-F]{4}> <[0-9A-F]{4,}>/g)).toHaveLength(1);
		// pdf-lib 自带的那个文字层被就地替换掉了：文件里的文字层只有这一份，没有多余的没人引用的
		const streams = pdf.context
			.enumerateIndirectObjects()
			.filter((entry): entry is [PDFRef, PDFRawStream] => entry[1] instanceof PDFRawStream);
		const cmaps = streams.filter(([, stream]) =>
			new TextDecoder().decode(decodePDFRawStream(stream).decode()).includes("beginbfchar"),
		);
		expect(cmaps).toHaveLength(1);
	});

	it("文字层每 100 条分一组：规范规定一组最多 100 条，全挤在一组时超出的部分阅读器不认", async () => {
		// 230 个不同的字（U+4E00 起），各占一个字形
		const chars = Array.from({ length: 230 }, (_, index) => 0x4e00 + index);
		const own = buildTtf({
			glyphCount: chars.length + 1,
			cmap: new Map(chars.map((code, index) => [code, index + 1])),
		});
		const { pdf } = await convert(filesWithFont(plainText(String.fromCodePoint(...chars)), own));
		const toUnicode = toUnicodeOf(pdf.getPage(0));
		// 分组标题写在每组的开头：「N beginbfchar」表示下面跟着 N 条
		const groupSizes = [...toUnicode.matchAll(/^(\d+) beginbfchar$/gm)].map((match) =>
			Number(match[1]),
		);
		expect(groupSizes).toEqual([100, 100, 30]);
		// 每个字都能在文字层里查到（裁剪之后字形编号不变：1 号对 U+4E00，依次往下）
		for (const [index, code] of chars.entries()) {
			expect(toUnicode).toContain(`<${glyphHex(index + 1)}> <${code.toString(16)}>`.toLowerCase());
		}
	});

	it("字体里没有的空白字符：不往内容流里写，后面的字从它自己的位置接着写", async () => {
		// 内嵌字体只认识「人」（1 号）「民」（2 号），没有六分之一空格（U+2006）
		const MIN = 0x6c11;
		const own = buildTtf({
			glyphCount: 3,
			cmap: new Map([
				[REN, 1],
				[MIN, 2],
			]),
		});
		// 「人」在 x=0，空格占 5，后面的「民」在 x=7
		const content =
			'<ofd:TextObject ID="t1" Boundary="0 0 50 10" Font="5" Size="10">' +
			'<ofd:TextCode X="0" Y="8" DeltaX="5 2">人\u2006民</ofd:TextCode></ofd:TextObject>';
		const { pdf, warnings } = await convert(filesWithFont(content, own));
		// 空白字符本来就不画，不算缺字
		expect(warnings).toEqual([]);
		const page = pdf.getPage(0);
		const stream = contentOf(page);
		// 「人」「民」各写各的，「民」用的是自己位置的文字矩阵（x = 7 毫米），没有因为少了一个字往前挪
		// 内容流里一共写了「人」「民」两个字形，没有 0 号字形（它可能是「缺字符」的方框）
		const written = [...stream.matchAll(/<([0-9A-F]+)>\s*Tj/gi)].flatMap(
			(match) => (match[1] ?? "").match(/[0-9A-F]{4}/g) ?? [],
		);
		expect(written).toEqual(["0001", "0002"]);
		expect(stream).toMatch(/1 0 0 -1 0 8 Tm\s+<0001> Tj/);
		expect(stream).toMatch(/1 0 0 -1 7 8 Tm\s+<0002> Tj/);
		// 文字层里也没有它
		expect(toUnicodeOf(page)).not.toContain("2006");
	});

	it("裸 CFF 的内嵌字体：包一层 OpenType 外壳后嵌入；变换表里写的是 CID，按 CID 换算成字形", async () => {
		// 字形在文件里的序号是 0、1、2、3，对应的 CID 是 0、100、300、205；文档的变换表里写的是 CID（100、300）。
		// 裁剪之后 HarfBuzz 会重排字形序号、留下原来的 CID，两套编号就错开了——openTypeProgramOf 会检查已经对齐
		const { pdf, warnings } = await convert(
			filesWithFont(
				glyphText("人脸", ["100", "300"], "10"),
				buildCff({ cids: [0, 100, 300, 205] }),
			),
		);
		expect(warnings).toEqual([]);
		const program = openTypeProgramOf(pdf.getPage(0));
		// CID 205 对应的字形没带进 PDF
		expect(program.numGlyphs).toBe(3);
		const ren = program.glyphForCodePoint(REN).id;
		const lian = program.glyphForCodePoint(LIAN).id;
		// CFF 夹具的默认字宽是 1000，字距给 10 正好自然衔接
		expect(contentOf(pdf.getPage(0))).toContain(`<${glyphHex(ren)}${glyphHex(lian)}> Tj`);
	});

	it(".otf（CFF 轮廓、自带字符对照表）的内嵌字体：按 OpenType 登记", async () => {
		const otf = buildOtf({
			cmap: new Map([
				[REN, 1],
				[LIAN, 2],
				[JIAN, 3],
			]),
		});
		const { pdf, warnings } = await convert(filesWithFont(plainText("人脸", "10"), otf));
		expect(warnings).toEqual([]);
		const program = openTypeProgramOf(pdf.getPage(0));
		expect(program.numGlyphs).toBe(3);
		const ren = program.glyphForCodePoint(REN).id;
		const lian = program.glyphForCodePoint(LIAN).id;
		expect(contentOf(pdf.getPage(0))).toContain(`<${glyphHex(ren)}${glyphHex(lian)}> Tj`);
	});

	it("纯拉丁文字：等宽声明用 Courier，无衬线用 Helvetica，其余用 Times", async () => {
		// 等宽字体的文字按固定字宽逐字定位，必须用等宽字体；Times 的宽字母会压到下一个字上
		for (const [declared, expected] of [
			["Courier New", "Courier"],
			["Times New Roman", "Times-Roman"],
			["Arial", "Helvetica"],
		] as const) {
			const { pdf } = await convert(filesWithFont(plainText("ABC123"), undefined, declared));
			const font = resourceOf(pdf.getPage(0), "Font", "F1");
			expect(font instanceof PDFDict ? String(font.get(PDFName.of("BaseFont"))) : "").toBe(
				`/${expected}`,
			);
		}
	});

	it("纯拉丁文字：声明的是宋体时用 Times（中文文档里常见的西文搭配）", async () => {
		// 发票里的发票代码、税号等数字就是这种：字体声明为宋体，文字全是拉丁字符
		const { pdf, warnings } = await convert(filesWithFont(plainText("0500017")));
		expect(warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」没有内嵌字体文件，改用兜底字体",
		]);
		const font = resourceOf(pdf.getPage(0), "Font", "F1");
		expect(font instanceof PDFDict ? String(font.get(PDFName.of("BaseFont"))) : "").toBe(
			"/Times-Roman",
		);
	});

	it('latinFont: "courier" 可以把英文数字强制换成等宽字体', async () => {
		const { pdf } = await convert(filesWithFont(plainText("0500017")), { latinFont: "courier" });
		const font = resourceOf(pdf.getPage(0), "Font", "F1");
		expect(font instanceof PDFDict ? String(font.get(PDFName.of("BaseFont"))) : "").toBe(
			"/Courier",
		);
	});

	it("机票场景：宋体声明下的紧排纯英文（0.5 em 字距）自动切等宽 Courier 并水平防叠加压缩", async () => {
		// Size=10、DeltaX=5（0.50 em，典型 Windows SimSun 机票排版）
		const { pdf } = await convert(filesWithFont(plainText("VPR7WNNP", "5"), undefined, "宋体"));
		const font = resourceOf(pdf.getPage(0), "Font", "F1");
		expect(font instanceof PDFDict ? String(font.get(PDFName.of("BaseFont"))) : "").toBe(
			"/Courier",
		);
		// Courier 宽 0.60 em > 0.50 em 格子，Tm 的水平缩放系数 a 应被压到 < 1（约 0.80），避免重叠
		const content = contentOf(pdf.getPage(0));
		expect(content).toMatch(/0\.8 0 0 -1 /);
	});

	it("机票场景：宋体声明下的中英混排紧排文本，英文段切 Courier + 防叠加、中文段保留兜底字体", async () => {
		// 模拟「HGH杭州」：前三个大写字母按 0.50 em (DeltaX=5) 紧排，后两个汉字按 1.0 em (DeltaX=10)
		const mixed =
			'<ofd:TextObject ID="t1" Boundary="0 0 80 12" Font="5" Size="10">' +
			'<ofd:TextCode X="0" Y="8" DeltaX="5 5 5 10">HGH杭州</ofd:TextCode></ofd:TextObject>';
		const { pdf } = await convert(filesWithFont(mixed, undefined, "宋体"));
		const fontsDict = pdf.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
		const baseFonts = (fontsDict?.entries() ?? []).map(([, ref]) => {
			const dict = pdf.context.lookupMaybe(ref, PDFDict);
			return dict ? String(dict.get(PDFName.of("BaseFont"))) : "";
		});
		// 页面同时用到了 Courier（画 HGH）和兜底中文字体（画 杭州）
		expect(baseFonts).toContain("/Courier");
		expect(baseFonts.length).toBeGreaterThanOrEqual(2);
		// H/G 宽 0.60 em > 0.50 em 格子，应触发水平缩放防叠加
		expect(contentOf(pdf.getPage(0))).toMatch(/0\.8 0 0 -1 /);
	});

	it("兜底字体是字体集合（.ttc）：按 family 挑一个字面嵌进 PDF", async () => {
		// 两个字体面：FaceAlpha 认识「人」，FaceBeta 认识「脸」
		const alpha = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "FaceAlpha",
		});
		const beta = buildTtf({
			glyphCount: 3,
			cmap: new Map([[LIAN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "FaceBeta",
		});
		const collection = buildTtc([alpha, beta]);
		const { pdf, warnings } = await convert(filesWithFont(plainText("脸")), {
			fallbackFont: { family: "FaceBeta", data: collection },
		});
		// 文件里只写了字体名、没有字体文件，所以先有一条回退告警；之后用 TTC 里的 FaceBeta 写
		expect(warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」没有内嵌字体文件，改用兜底字体",
		]);
		const { type0, descriptor } = fontPartsOf(pdf.getPage(0));
		// PDF 里的字体名来自挑中的那个字面
		expect(String(type0?.lookup(PDFName.of("BaseFont")))).toMatch(/FaceBeta/);
		const program = fontkit.create(
			decodedBytesOf(streamOf(pdf.getPage(0), descriptor, "FontFile2")),
		);
		expect(program.hasGlyphForCodePoint(LIAN)).toBe(true);
		expect(program.hasGlyphForCodePoint(REN)).toBe(false);
	});

	it("字体集合（.ttc）：family 用简体写法也能挑中繁体命名的字面，并优先常规体", async () => {
		// 名字模拟 macOS 的 Songti.ttc：「宋體-簡 黑體」「宋體-簡 標準體」。
		// 用户传的 family 是简体的「宋体」，要能匹配上，并挑常规体而不是黑体
		const black = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "宋體-簡 黑體",
		});
		const regular = buildTtf({
			glyphCount: 3,
			cmap: new Map([[REN, 1]]),
			extras: ["post", "name", "OS/2"],
			fontName: "宋體-簡 標準體",
		});
		const { pdf } = await convert(filesWithFont(plainText("人")), {
			fallbackFont: { family: "宋体", data: buildTtc([black, regular]) },
		});
		// 看嵌进 PDF 的字体程序里记的名字（PDF 的 BaseFont 只保留可打印 ASCII，中文名会被替换掉）
		const { descriptor } = fontPartsOf(pdf.getPage(0));
		const program = fontkit.create(
			decodedBytesOf(streamOf(pdf.getPage(0), descriptor, "FontFile2")),
		);
		expect(program.postscriptName).toContain("標準體");
	});

	it("坏掉的字体集合（.ttc）：报错并说明原因", async () => {
		// 标识是 ttcf，但字体面偏移指向文件之外
		const broken = new Uint8Array(24);
		broken.set([0x74, 0x74, 0x63, 0x66, 0, 1, 0, 0, 0, 0, 0, 1], 0);
		new DataView(broken.buffer).setUint32(12, 0xffff, false);
		const doc = await parseOfd(await buildOfd(filesWithFont(plainText("人"))));
		await expect(
			convertToPdf(doc, { fallbackFont: { family: "Fallback", data: broken } }),
		).rejects.toMatchObject({
			code: OfdErrorCode.InvalidArgument,
			message:
				"fallbackFont 指定的字体无法嵌入 PDF：这个文件是字体集合（.ttc），但里面没有可用的字体",
		});
	});

	it("兜底字体里没有的字：告警里列出是哪些字", async () => {
		// 兜底字体只认识「人」「脸」，文档里还写了「检」「测」
		const { warnings } = await convert(filesWithFont(plainText("人脸检测")), {
			fallbackFont: fallbackWith("FallbackFont", [REN, LIAN]),
		});
		expect(warnings.map((warning) => warning.message)).toEqual([
			// 先说明文字为什么用兜底字体（资源表里有这个字体，包里没有字体文件）
			"字体「子集宋体」没有内嵌字体文件，改用兜底字体",
			"字体「FallbackFont」里没有「检、测」字的字形，PDF 里这些字显示不出来",
		]);
	});

	it("内嵌字体里没有的字：给了兜底字体时，这段文字改用兜底字体写，而不是留空", async () => {
		// 内嵌字体只认识「人」「脸」；兜底字体四个字都有
		const own = buildTtf({
			glyphCount: 4,
			cmap: new Map([
				[REN, 1],
				[LIAN, 2],
			]),
		});
		const { pdf, warnings } = await convert(filesWithFont(plainText("人脸检测"), own), {
			fallbackFont: fallbackWith("FallbackFont", [REN, LIAN, JIAN, CE]),
		});
		expect(warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」里没有「检、测」字的字形，这段文字改用兜底字体",
		]);
		// 整段四个字都是用兜底字体写的：登记的是兜底字体，字形编号也是兜底字体里的（1、2、3、4）
		const { type0 } = fontPartsOf(pdf.getPage(0));
		expect(String(type0?.lookup(PDFName.of("BaseFont")))).toMatch(/^\/FallbackFont/);
		expect(contentOf(pdf.getPage(0))).toContain("<0001000200030004> Tj");
	});

	it("内嵌字体里没有的字：没给兜底字体、但整段都是拉丁字符时，改用 PDF 标准字体", async () => {
		const own = buildTtf({
			cmap: new Map([
				[0x41, 1],
				[0x42, 2],
			]),
		});
		// 关掉内置宋体，模拟「只有标准字体可换」的情况
		const { pdf, warnings } = await convert(filesWithFont(plainText("ABC", "4"), own), {
			builtinFont: false,
		});
		expect(warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」里没有「C」字的字形，这段文字改用标准字体",
		]);
		expect(contentOf(pdf.getPage(0))).toContain("/F1 10 Tf");
		// 标准字体：一个字符一个字节，按字符编码写（A = 41、C = 43）。
		// Times 里 C 的字宽（722/1000 × 10 = 7.22）不等于给的字距 4，所以三个字各写一次
		expect(contentOf(pdf.getPage(0))).toContain("<41> Tj");
		expect(contentOf(pdf.getPage(0))).toContain("<43> Tj");
	});

	it("内嵌字体里没有的字：没有别的字体可换时，告警里列出画不出来的字", async () => {
		const own = buildTtf({ glyphCount: 3, cmap: new Map([[REN, 1]]) });
		// 关掉内置宋体，模拟「一个能换的字体都没有」
		const { pdf, warnings } = await convert(filesWithFont(plainText("人脸"), own), {
			builtinFont: false,
		});
		expect(warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」里没有「脸」字的字形，PDF 里这些字显示不出来",
		]);
		const page = pdf.getPage(0);
		const stream = contentOf(page);
		// 缺的字用 0 号字形占位（画出来是「缺字符」的方框）
		expect(stream).toContain("<00010000> Tj");
		// 文字层里 0 号字形记的是替换字符（U+FFFD）：画不出来的字都写成 0 号字形，没法一个个说明是哪个字。
		// 记成其中某一个的话，别的缺字在阅读器里都会显示成它
		expect(toUnicodeOf(page)).toMatch(/<0000>\s*<FFFD>/i);
		// 这一段真正的文字用 ActualText 带上了（UTF-16BE，开头的 FEFF 是字节序标记）。
		// 支持它的阅读器复制、搜索时以它为准，缺的「脸」也搜得到
		expect(stream).toMatch(
			/\/Span <<\s*\/ActualText <FEFF4EBA8138>\s*>>\s*BDC\s+1 0 0 -1 0 8 Tm\s+<00010000> Tj\s+EMC/i,
		);
	});

	it("内嵌字体文件是坏的：说明是哪种情况，文字改用兜底字体", async () => {
		const fallbackFont = fallbackWith("FallbackFont", [REN, LIAN]);
		// 字形表是空的（长度为 0）：任何软件都画不出它的字
		const empty = buildTtf({ glyphCount: 2, emptyGlyphs: [0, 1] });
		const hollow = await convert(filesWithFont(plainText("人脸"), empty), { fallbackFont });
		expect(hollow.warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」的内嵌字体文件里没有字形数据，改用兜底字体",
		]);
		// 内容根本不是字体
		const garbage = filesWithFont(plainText("人脸"), new Uint8Array([1, 2, 3, 4, 5]));
		const broken = await convert(garbage, { fallbackFont });
		expect(broken.warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」的内嵌字体文件是无法识别的格式，PDF 嵌入不了，改用兜底字体",
		]);
		// 两种情况文字都写出来了（用兜底字体的编号 1、2）
		for (const { pdf } of [hollow, broken]) {
			expect(contentOf(pdf.getPage(0))).toContain("<00010002> Tj");
		}
	});

	it("没有内嵌字体文件：文字用兜底字体写；一个字体都没有时报错", async () => {
		// 资源表里没有 ID=5 的字体
		const files = filesWithFont(plainText("人脸"));
		const withFallback = await convert(files, {
			fallbackFont: fallbackWith("FallbackFont", [REN, LIAN]),
		});
		expect(withFallback.warnings.map((warning) => warning.message)).toEqual([
			"字体「子集宋体」没有内嵌字体文件，改用兜底字体",
		]);
		expect(contentOf(withFallback.pdf.getPage(0))).toContain("<00010002> Tj");

		const doc = await parseOfd(await buildOfd(files));
		// 关掉内置宋体之后，这种文件一个可用的字体都没有
		await expect(convertToPdf(doc, { builtinFont: false })).rejects.toMatchObject({
			code: OfdErrorCode.UnsupportedFeature,
		});
	});
});
