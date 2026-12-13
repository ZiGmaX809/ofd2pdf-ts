/**
 * SVG 渲染后端的单元测试。
 *
 * 用 test/helpers/ofdBuilder.ts 现拼的 OFD 包，检查输出的 SVG 里各项属性写对了没有。
 * 「画出来对不对」由 test/samples 下与参考 PDF 的并排比对话人眼确认，这里只管结构。
 */
import { describe, expect, it } from "vitest";
import { parseOfd } from "../src/parse/parser";
import type { RenderWarning } from "../src/render/warnings";
import { renderDocumentSvg, renderPageSvg, type SvgPageOptions } from "../src/svg/svg";
import {
	buildOfd,
	documentXml,
	OFD_NS,
	type OfdFiles,
	ofdXml,
	PNG_1PX,
	pageAreaXml,
	pageXml,
} from "./helpers/ofdBuilder";

const PAGE_0 = "Doc_0/Pages/Page_0/Content.xml";

/** 一页的文档：第一页内容由各个用例自己指定 */
function filesOf(pageContent: string, extra: OfdFiles = {}): OfdFiles {
	return {
		"OFD.xml": ofdXml(),
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
		),
		"Doc_0/PublicRes.xml": `<ofd:Res ${OFD_NS} BaseLoc="Res"><ofd:Fonts><ofd:Font ID="5" FontName="宋体"><ofd:FontFile>font.ttf</ofd:FontFile></ofd:Font></ofd:Fonts><ofd:MultiMedias><ofd:MultiMedia ID="7" Type="Image"><ofd:MediaFile>image.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias></ofd:Res>`,
		"Doc_0/Res/image.png": PNG_1PX,
		[PAGE_0]: pageXml(pageContent),
		"Doc_0/Pages/Page_1/Content.xml": pageXml(
			'<ofd:TextObject ID="90" Boundary="0 0 50 10" Font="5" Size="10"><ofd:TextCode X="0" Y="8">第二页</ofd:TextCode></ofd:TextObject>',
		),
		...extra,
	};
}

/** 解析并渲染第一页，同时收集告警 */
async function render(files: OfdFiles, options: SvgPageOptions = {}) {
	const doc = await parseOfd(await buildOfd(files));
	const page = doc.pages[0];
	if (!page) {
		throw new Error("文档没有页面");
	}
	const warnings: RenderWarning[] = [];
	const svg = await renderPageSvg(doc, page, {
		...options,
		onWarning: (warning) => warnings.push(warning),
	});
	return { doc, svg, warnings };
}

const CLIPPED = (id: string, clip: string) =>
	`<ofd:PathObject ID="${id}" Boundary="0 0 10 10" Stroke="true" LineWidth="0.5" Cap="Round" DashPattern="1 2" DashOffset="0.5"><ofd:StrokeColor Value="255 0 0"/>` +
	`<ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData>${clip}</ofd:PathObject>`;
const CLIP = (x: number) =>
	`<ofd:Clips><ofd:Clip><ofd:Area><ofd:Path Boundary="${x} 0 5 5"><ofd:AbbreviatedData>M 0 0 L 5 0 L 5 5 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip></ofd:Clips>`;

describe("SVG：文档结构", () => {
	it("输出独立的 XML：宽高用毫米，viewBox 取页面的物理区域", async () => {
		const { doc, svg } = await render(filesOf(""));
		expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
		expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
		expect(svg).toContain('width="210mm" height="297mm"');
		expect(svg).toContain('viewBox="0 0 210 297"');
		// 默认画白色背景
		expect(svg).toContain('<rect x="0" y="0" width="210" height="297" fill="#ffffff"/>');
		doc.dispose();
	});

	it("background: false 时不画背景", async () => {
		const { doc, svg } = await render(filesOf(""), { background: false });
		expect(svg).not.toContain("<rect");
		doc.dispose();
	});

	it("页面区域不从 (0,0) 开始时，viewBox 跟着偏移", async () => {
		const files = filesOf("");
		files["Doc_0/Document.xml"] = documentXml(
			`<ofd:CommonData>${pageAreaXml("10 20 100 50")}</ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
		);
		const { doc, svg } = await render(files);
		expect(svg).toContain('width="100mm" height="50mm"');
		expect(svg).toContain('viewBox="10 20 100 50"');
		doc.dispose();
	});

	it("整份文档输出：各页的 id 前缀互不相同", async () => {
		// 两页各放一个带裁剪的路径，这样 SVG 里才会有用到 id 的地方
		const doc = await parseOfd(
			await buildOfd(
				filesOf(CLIPPED("p1", CLIP(0)), {
					"Doc_0/Pages/Page_1/Content.xml": pageXml(CLIPPED("p2", CLIP(0))),
				}),
			),
		);
		const svgs = await renderDocumentSvg(doc);
		expect(svgs.length).toBe(2);
		expect(svgs[0]).toContain('<clipPath id="ofd-p1-c1">');
		expect(svgs[0]).not.toContain("ofd-p2-");
		expect(svgs[1]).toContain('<clipPath id="ofd-p2-c1">');
		expect(svgs[1]).not.toContain("ofd-p1-");
		doc.dispose();
	});
});

describe("SVG：路径、裁剪与分组", () => {
	it("路径：填充、描边、虚线的属性", async () => {
		const { doc, svg } = await render(filesOf(CLIPPED("p1", "")));
		expect(svg).toContain(
			'<path d="M0 0L10 0L10 10Z" fill="none" stroke="#ff0000" stroke-width="0.5" stroke-linecap="round" stroke-linejoin="miter" stroke-miterlimit="3.528" stroke-dasharray="1 2" stroke-dashoffset="0.5"/>',
		);
		doc.dispose();
	});

	it("填充规则、带透明度的颜色、整体不透明度", async () => {
		const { doc, svg } = await render(
			filesOf(
				`<ofd:PathObject ID="p1" Boundary="0 0 10 10" Fill="true" Rule="Even-Odd" Alpha="128"><ofd:FillColor Value="0 0 255" Alpha="102"/><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		);
		expect(svg).toContain('fill="#0000ff" fill-opacity="0.4" fill-rule="evenodd"');
		expect(svg).toContain('opacity="0.502"');
		doc.dispose();
	});

	it("裁剪：相同裁剪区域的连续指令共用一个分组，相同的裁剪路径只定义一次", async () => {
		const { doc, svg } = await render(
			filesOf(CLIPPED("a", CLIP(0)) + CLIPPED("b", CLIP(0)) + CLIPPED("c", CLIP(2))),
		);
		// 两组裁剪 → 两个 clipPath
		expect(svg.split("<clipPath").length - 1).toBe(2);
		// 三条路径分别在两个分组里
		expect(svg).toContain('id="ofd-p1-c1"');
		expect(svg).toContain('id="ofd-p1-c2"');
		// 前两条在第一个分组里，第三条在第二个分组里
		expect(svg).toContain(
			'<g clip-path="url(#ofd-p1-c1)"><path d="M0 0L10 0L10 10Z" fill="none" stroke="#ff0000" stroke-width="0.5" stroke-linecap="round" stroke-linejoin="miter" stroke-miterlimit="3.528" stroke-dasharray="1 2" stroke-dashoffset="0.5"/><path',
		);
		expect(svg).toContain('</g><g clip-path="url(#ofd-p1-c2)"><path');
		expect(svg.endsWith("</g></svg>")).toBe(true);
		doc.dispose();
	});

	it("多个裁剪区域（取交集）用多层分组表达", async () => {
		const twoClips = `<ofd:Clips>${CLIP(0).replace("<ofd:Clips>", "").replace("</ofd:Clips>", "")}${CLIP(3).replace("<ofd:Clips>", "").replace("</ofd:Clips>", "")}</ofd:Clips>`;
		const { doc, svg } = await render(filesOf(CLIPPED("a", twoClips)));
		expect(svg).toContain('<g clip-path="url(#ofd-p1-c1)"><g clip-path="url(#ofd-p1-c2)">');
		doc.dispose();
	});
});

describe("SVG：文字与字体", () => {
	it("一个 text 元素逐字定位；字号、字体回退列表、字重", async () => {
		const { doc, svg } = await render(
			filesOf(
				`<ofd:TextObject ID="t1" Boundary="10 20 30 8" Font="5" Size="4" Weight="700"><ofd:FillColor Value="255 0 0"/><ofd:TextCode X="1" Y="4" DeltaX="4 4">你好吗</ofd:TextCode></ofd:TextObject>`,
			),
		);
		expect(svg).toContain(
			`<text transform="matrix(1 0 0 1 10 20)" font-family="'宋体', SimSun, 宋体, NSimSun, Songti SC, STSong, Noto Serif CJK SC, Source Han Serif SC, serif" font-size="4" font-weight="700" fill="#ff0000" xml:space="preserve" x="1 5 9" y="4">你好吗</text>`,
		);
		doc.dispose();
	});

	it("文字里的特殊字符被转义，非法控制字符被去掉", async () => {
		const { doc, svg } = await render(
			filesOf(
				`<ofd:TextObject ID="t1" Boundary="0 0 100 8" Font="5" Size="4"><ofd:TextCode X="1" Y="4">a&lt;b &amp; c\u0001d</ofd:TextCode></ofd:TextObject>`,
			),
		);
		expect(svg).toContain(">a&lt;b &amp; c" + "d</text>");
		expect(svg).not.toContain("\u0001");
		doc.dispose();
	});

	it("水平缩放 / 字符方向不为默认值时逐字输出", async () => {
		const { doc, svg } = await render(
			filesOf(
				`<ofd:TextObject ID="t1" Boundary="0 0 100 8" Font="5" Size="4" HScale="0.5"><ofd:TextCode X="1" Y="4" DeltaX="2 2">甲乙</ofd:TextCode></ofd:TextObject>`,
			),
		);
		expect(svg).toContain('<g transform="matrix(1 0 0 1 0 0)"');
		expect(svg).toContain('<text transform="translate(1 4) scale(0.5 1)">甲</text>');
		expect(svg).toContain('<text transform="translate(3 4) scale(0.5 1)">乙</text>');
		doc.dispose();
	});

	it("内嵌了 TrueType / OpenType 字体时用 @font-face 嵌入", async () => {
		// 只要文件头像 TrueType 就行（这里不解析字体内容）
		const ttf = new Uint8Array([0, 1, 0, 0, 0, 10, 1, 0, 2, 0]);
		const { doc, svg, warnings } = await render(
			filesOf(
				`<ofd:TextObject ID="t1" Boundary="0 0 100 8" Font="5" Size="4"><ofd:TextCode X="1" Y="4">字</ofd:TextCode></ofd:TextObject>`,
				{ "Doc_0/Res/font.ttf": ttf },
			),
		);
		expect(svg).toContain(
			`@font-face{font-family:'OfdFont-5';src:url(data:font/ttf;base64,${Buffer.from(ttf).toString("base64")}) format('truetype');}`,
		);
		expect(svg).toContain(`font-family="'OfdFont-5', '宋体', SimSun`);
		expect(warnings).toEqual([]);
		doc.dispose();
	});

	it("内嵌的是裸 CFF 时无法嵌入：回退系统字体并告警", async () => {
		const { doc, svg, warnings } = await render(
			filesOf(
				`<ofd:TextObject ID="t1" Boundary="0 0 100 8" Font="5" Size="4"><ofd:TextCode X="1" Y="4">字</ofd:TextCode></ofd:TextObject>`,
				{ "Doc_0/Res/font.ttf": new Uint8Array([0x01, 0x00, 0x04, 0x02, 0, 0]) },
			),
		);
		expect(svg).not.toContain("@font-face");
		expect(warnings.map((warning) => warning.code)).toEqual(["FONT_FALLBACK"]);
		expect(warnings[0]?.message).toContain("裸 CFF");
		doc.dispose();
	});

	it("embedFonts: false 时不嵌入字体", async () => {
		const { doc, svg } = await render(
			filesOf(
				`<ofd:TextObject ID="t1" Boundary="0 0 100 8" Font="5" Size="4"><ofd:TextCode X="1" Y="4">字</ofd:TextCode></ofd:TextObject>`,
				{ "Doc_0/Res/font.ttf": new Uint8Array([0, 1, 0, 0]) },
			),
			{ embedFonts: false },
		);
		expect(svg).not.toContain("@font-face");
		doc.dispose();
	});
});

describe("SVG：图片与渐变", () => {
	it("图片内嵌成 data URI，用矩阵把单位正方形映射到页面", async () => {
		const { doc, svg, warnings } = await render(
			filesOf(
				'<ofd:ImageObject ID="i1" Boundary="20 30 40 20" CTM="40 0 0 20 0 0" ResourceID="7"/>',
			),
		);
		expect(svg).toContain(
			`<image width="1" height="1" preserveAspectRatio="none" transform="matrix(40 0 0 20 20 30)" xlink:href="data:image/png;base64,`,
		);
		expect(warnings).toEqual([]);
		doc.dispose();
	});

	it("JBIG2 等不支持的格式：不画并告警；提供了 decodeImage 时用它解码", async () => {
		// JBIG2 文件格式的文件头
		const jb2 = new Uint8Array([0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
		const files = filesOf(
			'<ofd:ImageObject ID="i1" Boundary="0 0 40 40" CTM="40 0 0 40 0 0" ResourceID="7"/>',
			{
				"Doc_0/Res/image.png": jb2,
			},
		);
		const plain = await render(files);
		expect(plain.svg).not.toContain("<image");
		expect(plain.warnings[0]?.message).toContain("JBIG2");
		plain.doc.dispose();

		const decoded = await render(files, {
			decodeImage: (image) => {
				expect(image.format).toBe("jbig2");
				return PNG_1PX;
			},
		});
		expect(decoded.svg).toContain('xlink:href="data:image/png;base64,');
		expect(decoded.warnings).toEqual([]);
		decoded.doc.dispose();
	});

	it("图片文件缺失时不画并告警", async () => {
		const files = filesOf('<ofd:ImageObject ID="i1" Boundary="0 0 40 40" ResourceID="7"/>');
		delete files["Doc_0/Res/image.png"];
		const { doc, svg, warnings } = await render(files);
		expect(svg).not.toContain("<image");
		expect(warnings[0]?.code).toBe("UNSUPPORTED_IMAGE");
		doc.dispose();
	});

	it("轴向渐变：坐标是页面坐标；用在文字上时带 gradientTransform", async () => {
		const gradient =
			'<ofd:FillColor><ofd:AxialShd StartPoint="0 0" EndPoint="10 0"><ofd:Segment Position="0"><ofd:Color Value="255 0 0"/></ofd:Segment><ofd:Segment Position="1"><ofd:Color Value="0 0 255" Alpha="128"/></ofd:Segment></ofd:AxialShd></ofd:FillColor>';
		const { doc, svg } = await render(
			filesOf(
				`<ofd:PathObject ID="p1" Boundary="5 5 10 10" Fill="true">${gradient}<ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:PathObject>` +
					`<ofd:TextObject ID="t1" Boundary="0 0 50 10" Font="5" Size="8" CTM="2 0 0 2 0 0">${gradient}<ofd:TextCode X="0" Y="8">渐变字</ofd:TextCode></ofd:TextObject>`,
			),
		);
		// 路径上的渐变：起止点 = 图元左上角 (5, 5) + 渐变坐标
		expect(svg).toContain(
			'<linearGradient id="ofd-p1-g1" gradientUnits="userSpaceOnUse" spreadMethod="pad" x1="5" y1="5" x2="15" y2="5">',
		);
		expect(svg).toContain(
			'<stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff" stop-opacity="0.502"/>',
		);
		expect(svg).toContain('fill="url(#ofd-p1-g1)"');
		// 文字自带 2 倍缩放，渐变坐标要乘上逆矩阵（缩小一半）
		expect(svg).toContain('gradientTransform="matrix(0.5 0 0 0.5 0 0)"');
		doc.dispose();
	});

	it("径向渐变映射为「焦点圆 → 外圆」", async () => {
		const { doc, svg } = await render(
			filesOf(
				`<ofd:PathObject ID="p1" Boundary="0 0 50 50" Fill="true"><ofd:FillColor><ofd:RadialShd StartPoint="25 25" StartRadius="0" EndPoint="25 25" EndRadius="25">` +
					'<ofd:Segment Position="0"><ofd:Color Value="255 255 255"/></ofd:Segment><ofd:Segment Position="1"><ofd:Color Value="0 0 255"/></ofd:Segment>' +
					`</ofd:RadialShd></ofd:FillColor><ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		);
		expect(svg).toContain('fx="25" fy="25" fr="0" cx="25" cy="25" r="25"');
		doc.dispose();
	});
});
