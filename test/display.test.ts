/**
 * 绘制指令生成的单元测试。
 *
 * 和解析层的测试一样，全部使用 test/helpers/ofdBuilder.ts 在测试里现拼的 OFD 包。
 * 这里重点验证的是「渲染规则」本身：
 *   坐标怎么变换、线宽怎么缩放、样式按什么优先级取、裁剪矩阵怎么算、各类内容按什么顺序画。
 */
import { describe, expect, it } from "vitest";
import {
	buildPageDisplayList,
	type DisplayListOptions,
	forEachDrawOp,
} from "../src/display/displayList";
import type { DisplayList, DrawOp, PathOp, TextOp } from "../src/display/types";
import { parseOfd } from "../src/parse/parser";
import { sealSignature } from "./helpers/der";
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

/** 一个红色描边、蓝色填充、圆角连接的绘制参数（20 继承 21），另有字体、灰度颜色空间、复合图元 */
const RES_XML = resXml(
	`<ofd:Fonts><ofd:Font ID="5" FontName="宋体"/></ofd:Fonts>` +
		`<ofd:DrawParams>` +
		`<ofd:DrawParam ID="20" LineWidth="2" Relative="21"><ofd:StrokeColor Value="255 0 0"/></ofd:DrawParam>` +
		`<ofd:DrawParam ID="21" LineWidth="1" Join="Round" MiterLimit="2"><ofd:FillColor Value="0 0 255"/></ofd:DrawParam>` +
		`</ofd:DrawParams>` +
		`<ofd:ColorSpaces><ofd:ColorSpace ID="9" Type="GRAY" BitsPerComponent="8"/></ofd:ColorSpaces>` +
		`<ofd:CompositeGraphicUnits><ofd:CompositeGraphicUnit ID="30" Width="100" Height="50"><ofd:Content>` +
		`<ofd:PathObject ID="31" Boundary="0 0 100 50" Fill="true" Stroke="true" LineWidth="1"><ofd:FillColor Value="0 128 0"/><ofd:StrokeColor Value="0 0 255"/><ofd:AbbreviatedData>M 0 0 L 100 0 L 100 50 C</ofd:AbbreviatedData></ofd:PathObject>` +
		`</ofd:Content></ofd:CompositeGraphicUnit></ofd:CompositeGraphicUnits>`,
);

const DOCUMENT_XML = documentXml(
	`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
	'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
);

/** 两页的空文档，各个用例往第一页里放自己要测的内容 */
const BASE: OfdFiles = {
	"OFD.xml": ofdXml(),
	"Doc_0/Document.xml": DOCUMENT_XML,
	"Doc_0/PublicRes.xml": RES_XML,
	"Doc_0/Pages/Page_0/Content.xml": pageXml(""),
	"Doc_0/Pages/Page_1/Content.xml": pageXml(""),
};

const PAGE_0 = "Doc_0/Pages/Page_0/Content.xml";

/** 一个描边路径的 XML */
function pathXml(id: string, boundary: string, attrs = "", extra = ""): string {
	return `<ofd:PathObject ID="${id}" Boundary="${boundary}" Stroke="true" ${attrs}>${extra}<ofd:AbbreviatedData>M 0 0 L 1 0 L 1 1 C</ofd:AbbreviatedData></ofd:PathObject>`;
}

/** 在基础文档的基础上解析，并生成第一页的绘制指令 */
async function build(files: OfdFiles, options: DisplayListOptions = {}) {
	const doc = await parseOfd(await buildOfd({ ...BASE, ...files }));
	const page = doc.pages[0];
	if (!page) {
		throw new Error("文档没有页面");
	}
	const list = await buildPageDisplayList(doc, page, options);
	return { doc, page, list };
}

/** 取出所有路径指令 */
function pathsOf(list: DisplayList): PathOp[] {
	return list.ops.filter((op): op is PathOp => op.op === "path");
}

/** 按 ID 取一条指令 */
function opOf<T extends DrawOp>(list: DisplayList, id: string): T {
	const op = list.ops.find((candidate) => candidate.id === id);
	if (!op) {
		throw new Error(`没有 ID=${id} 的绘制指令`);
	}
	return op as T;
}

/** 取路径里所有直线端点，用来快速比对坐标 */
function pointsOf(commands: PathOp["commands"]): [number, number][] {
	const points: [number, number][] = [];
	for (const command of commands) {
		if (command.op === "M" || command.op === "L") {
			points.push([command.x, command.y]);
		}
	}
	return points;
}

/** 逐个比较两组点（浮点数用 toBeCloseTo） */
function expectPoints(actual: [number, number][], expected: [number, number][]): void {
	expect(actual.length).toBe(expected.length);
	for (let index = 0; index < expected.length; index += 1) {
		const want = expected[index];
		const got = actual[index];
		if (!want || !got) {
			throw new Error("点的数量不一致");
		}
		expect(got[0]).toBeCloseTo(want[0], 6);
		expect(got[1]).toBeCloseTo(want[1], 6);
	}
}

describe("绘制指令：路径与坐标变换", () => {
	it("路径坐标按 Boundary 平移、按 CTM 缩放；线宽和虚线随 CTM 一起缩放", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="41" Boundary="10 20 100 50" CTM="2 0 0 2 0 0" Stroke="true" Fill="false" LineWidth="0.5" Cap="Round" DashPattern="1 2" DashOffset="0.5">` +
					`<ofd:StrokeColor Value="255 0 0"/><ofd:AbbreviatedData>M 5 5 L 15 5 L 15 25 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		});
		expect(list.width).toBe(210);
		expect(list.height).toBe(297);
		expect(list.offsetX).toBe(0);
		expect(list.offsetY).toBe(0);
		const op = opOf<PathOp>(list, "41");
		expect(op.source).toBe("content");
		expect(op.opacity).toBe(1);
		expect(op.clip).toBeUndefined();
		expect(op.fill).toBeUndefined();
		// (10 + 2×5, 20 + 2×5) = (20, 30)
		expectPoints(pointsOf(op.commands), [
			[20, 30],
			[40, 30],
			[40, 70],
		]);
		expect(op.commands.at(-1)?.op).toBe("Z");
		expect(op.stroke?.width).toBeCloseTo(1);
		expect(op.stroke?.dashPattern).toEqual([2, 4]);
		expect(op.stroke?.dashOffset).toBeCloseTo(1);
		expect(op.stroke?.cap).toBe("Round");
		expect(op.stroke?.paint).toEqual({ kind: "color", rgba: { r: 255, g: 0, b: 0, a: 1 } });
		doc.dispose();
	});

	it("scaleStrokeWithCtm: false 时线宽按页面毫米理解，不随 CTM 缩放", async () => {
		const files: OfdFiles = {
			[PAGE_0]: pageXml(
				pathXml("41", "10 20 100 50", 'CTM="2 0 0 2 0 0" LineWidth="0.5" DashPattern="1 2"'),
			),
		};
		const scaled = await build(files);
		expect(opOf<PathOp>(scaled.list, "41").stroke?.width).toBeCloseTo(1);
		scaled.doc.dispose();

		const unscaled = await build(files, { scaleStrokeWithCtm: false });
		const stroke = opOf<PathOp>(unscaled.list, "41").stroke;
		expect(stroke?.width).toBeCloseTo(0.5);
		expect(stroke?.dashPattern).toEqual([1, 2]);
		unscaled.doc.dispose();
	});

	it("非等比缩放时线宽取两个方向的几何平均", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(pathXml("41", "0 0 10 10", 'CTM="4 0 0 1 0 0" LineWidth="1"')),
		});
		// √(4×1) = 2
		expect(opOf<PathOp>(list, "41").stroke?.width).toBeCloseTo(2);
		doc.dispose();
	});

	it("椭圆弧先展开成贝塞尔曲线再做变换，指令里不残留 A", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="42" Boundary="0 0 40 20" CTM="1 0 0 1 5 5" Stroke="true" LineWidth="0.5"><ofd:AbbreviatedData>M 0 10 A 20 10 0 0 1 40 10 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		});
		const commands = opOf<PathOp>(list, "42").commands;
		expect(commands.some((command) => command.op === "A")).toBe(false);
		expect(commands.some((command) => command.op === "C")).toBe(true);
		// 起点是 M (0, 10)，圆弧的终点 (40, 10) 是最后一段贝塞尔曲线的端点；两者都被平移了 (5, 5)。
		// 路径末尾的 C 是 OFD 的「闭合」（已转成 Z），不是贝塞尔曲线
		const first = commands[0];
		const lastCurve = commands.at(-2);
		if (first?.op !== "M" || lastCurve?.op !== "C") {
			throw new Error("展开后应当以 M 开头、闭合之前是贝塞尔曲线");
		}
		expectPoints(
			[
				[first.x, first.y],
				[lastCurve.x, lastCurve.y],
			],
			[
				[5, 15],
				[45, 15],
			],
		);
		expect(commands.at(-1)?.op).toBe("Z");
		doc.dispose();
	});

	it("画不出东西的路径不生成指令", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="43" Boundary="0 0 10 10" Stroke="true" Fill="true"><ofd:AbbreviatedData>M 0 0</ofd:AbbreviatedData></ofd:PathObject>` +
					pathXml("44", "0 0 10 10", 'Visible="false"') +
					pathXml("45", "0 0 10 10", 'Alpha="0" Fill="false"') +
					// 既不填充也不描边
					`<ofd:PathObject ID="46" Boundary="0 0 10 10" Fill="false" Stroke="false"><ofd:AbbreviatedData>M 0 0 L 1 0</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		});
		expect(pathsOf(list).map((op) => op.id)).toEqual([]);
		doc.dispose();
	});
});

describe("绘制指令：样式的就近原则与默认值", () => {
	const PAGE =
		`${XML_HEAD}<ofd:Page ${OFD_NS}><ofd:Content>` +
		pathXml("a", "0 0 10 10", 'LineWidth="0.7" DrawParam="20"') +
		pathXml("b", "0 0 10 10", 'DrawParam="20" Fill="true"') +
		`<ofd:Layer ID="10" DrawParam="20">` +
		pathXml("c", "0 0 10 10", 'Fill="true"') +
		pathXml("d", "0 0 10 10", 'Fill="true" DrawParam="0"') +
		pathXml("e", "0 0 10 10", 'DrawParam="99"') +
		`</ofd:Layer>` +
		`</ofd:Content></ofd:Page>`;

	it("对象自己的属性 > 对象的绘制参数 > 图层的绘制参数 > 默认值", async () => {
		const { doc, list } = await build({ [PAGE_0]: PAGE });
		const red = { kind: "color", rgba: { r: 255, g: 0, b: 0, a: 1 } };
		const blue = { kind: "color", rgba: { r: 0, g: 0, b: 255, a: 1 } };

		// a：线宽取对象自己的 0.7；描边色、连接方式取绘制参数 20（描边色来自 20，连接方式继承自 21）
		const a = opOf<PathOp>(list, "a");
		expect(a.stroke?.width).toBeCloseTo(0.7);
		expect(a.stroke?.paint).toEqual(red);
		expect(a.stroke?.join).toBe("Round");
		expect(a.stroke?.miterLimit).toBeCloseTo(2);
		expect(a.fill).toBeUndefined();

		// b：线宽取绘制参数 20 的 2；填充色是 21 里定义的蓝色（被 20 继承）
		const b = opOf<PathOp>(list, "b");
		expect(b.stroke?.width).toBeCloseTo(2);
		expect(b.stroke?.paint).toEqual(red);
		expect(b.fill).toEqual(blue);

		// c：没写绘制参数，用图层的
		const c = opOf<PathOp>(list, "c");
		expect(c.stroke?.width).toBeCloseTo(2);
		expect(c.fill).toEqual(blue);

		// d：DrawParam="0" 表示用默认值，不继承图层的。路径的默认填充色是透明，所以没有填充
		const d = opOf<PathOp>(list, "d");
		expect(d.stroke?.width).toBeCloseTo(0.353);
		expect(d.stroke?.paint).toEqual({ kind: "color", rgba: { r: 0, g: 0, b: 0, a: 1 } });
		expect(d.stroke?.join).toBe("Miter");
		expect(d.stroke?.cap).toBe("Butt");
		expect(d.stroke?.miterLimit).toBeCloseTo(3.528);
		expect(d.fill).toBeUndefined();

		// e：引用的绘制参数不存在，按默认值处理
		const e = opOf<PathOp>(list, "e");
		expect(e.stroke?.width).toBeCloseTo(0.353);
		doc.dispose();
	});

	it("颜色的默认值：路径填充默认透明、描边默认黑；文字填充默认黑", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				pathXml("p", "0 0 10 10", 'Fill="true"') +
					`<ofd:TextObject ID="t1" Boundary="0 0 10 5" Size="5"><ofd:TextCode X="1" Y="4">默认黑</ofd:TextCode></ofd:TextObject>` +
					`<ofd:TextObject ID="t2" Boundary="0 0 10 5" Size="5" Stroke="true"><ofd:TextCode X="1" Y="4">描边</ofd:TextCode></ofd:TextObject>` +
					`<ofd:TextObject ID="t3" Boundary="0 0 10 5" Size="5" Fill="false"><ofd:TextCode X="1" Y="4">不填充</ofd:TextCode></ofd:TextObject>`,
			),
		});
		// 路径：没有填充色 → 不填充；没有描边色 → 黑
		const p = opOf<PathOp>(list, "p");
		expect(p.fillRule).toBe("NonZero");
		expect(p.fill).toBeUndefined();
		expect(p.stroke?.paint).toEqual({ kind: "color", rgba: { r: 0, g: 0, b: 0, a: 1 } });

		// 文字：没写 Fill、也没有填充色 → 默认填充，颜色是黑；没写 Stroke → 不描边
		const t1 = opOf<TextOp>(list, "t1");
		expect(t1.fill).toEqual({ kind: "color", rgba: { r: 0, g: 0, b: 0, a: 1 } });
		expect(t1.stroke).toBeUndefined();

		// 文字：Stroke="true" 但没有描边色 → 描边色默认黑
		const t2 = opOf<TextOp>(list, "t2");
		expect(t2.stroke?.paint).toEqual({ kind: "color", rgba: { r: 0, g: 0, b: 0, a: 1 } });

		// 文字：明确写了不填充，又没有描边 → 画不出来
		expect(list.ops.some((op) => op.id === "t3")).toBe(false);
		doc.dispose();
	});

	it("完全透明的颜色等于不画", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				pathXml(
					"p",
					"0 0 10 10",
					'Fill="true" Stroke="true"',
					'<ofd:FillColor Value="255 0 0" Alpha="0"/><ofd:StrokeColor Value="0 255 0" Alpha="0"/>',
				),
			),
		});
		expect(pathsOf(list)).toEqual([]);
		doc.dispose();
	});

	it("颜色按它引用的颜色空间解析", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				pathXml("p", "0 0 10 10", "", '<ofd:StrokeColor Value="128" ColorSpace="9"/>'),
			),
		});
		// 灰度颜色空间：单个通道值同时作为 R、G、B
		expect(opOf<PathOp>(list, "p").stroke?.paint).toEqual({
			kind: "color",
			rgba: { r: 128, g: 128, b: 128, a: 1 },
		});
		doc.dispose();
	});
});

describe("绘制指令：裁剪", () => {
	it("裁剪坐标 = 图元左上角 · Area.CTM · 裁剪路径左上角 · Path.CTM，不随图元自己的 CTM 缩放", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="46" Boundary="1 1 10 10" Fill="true" CTM="3 0 0 3 0 0"><ofd:FillColor Value="255 0 0"/>` +
					`<ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData>` +
					`<ofd:Clips>` +
					`<ofd:Clip><ofd:Area CTM="2 0 0 2 0 0"><ofd:Path Boundary="5 6 50 50"><ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip>` +
					`<ofd:Clip><ofd:Area><ofd:Path Boundary="0 0 10 10"><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip>` +
					`</ofd:Clips></ofd:PathObject>`,
			),
		});
		const op = opOf<PathOp>(list, "46");
		// 路径自己放大了 3 倍
		expectPoints(pointsOf(op.commands), [
			[1, 1],
			[31, 1],
			[31, 31],
		]);
		// 两个 Clip 是两个区域（区域之间取交集）
		const clip = op.clip ?? [];
		expect(clip.length).toBe(2);
		// 第一个：(1,1) + 2 × ((5,6) + 路径坐标)
		expectPoints(pointsOf(clip[0]?.shapes[0]?.commands ?? []), [
			[11, 13],
			[111, 13],
			[111, 113],
		]);
		// 第二个：没有 CTM，只平移到图元左上角
		expectPoints(pointsOf(clip[1]?.shapes[0]?.commands ?? []), [
			[1, 1],
			[11, 1],
			[11, 11],
		]);
		doc.dispose();
	});

	it("一个 Clip 里的多个 Area 属于同一个区域（取并集）", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="46" Boundary="0 0 10 10" Fill="true"><ofd:FillColor Value="255 0 0"/><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData>` +
					`<ofd:Clips><ofd:Clip>` +
					`<ofd:Area><ofd:Path Boundary="0 0 5 5"><ofd:AbbreviatedData>M 0 0 L 5 0 L 5 5 C</ofd:AbbreviatedData></ofd:Path></ofd:Area>` +
					`<ofd:Area><ofd:Path Boundary="5 5 5 5"><ofd:AbbreviatedData>M 0 0 L 5 0 L 5 5 C</ofd:AbbreviatedData></ofd:Path></ofd:Area>` +
					`</ofd:Clip></ofd:Clips></ofd:PathObject>`,
			),
		});
		const clip = opOf<PathOp>(list, "46").clip ?? [];
		expect(clip.length).toBe(1);
		expect(clip[0]?.shapes.length).toBe(2);
		doc.dispose();
	});
});

describe("绘制指令：文字", () => {
	it("保留对象空间的坐标和矩阵；逐字累加 DeltaX；字体、颜色、方向、透明度都带在指令上", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:TextObject ID="40" Boundary="10 20 30 8" Font="5" Size="1" CTM="4 0 0 4 0 0" DrawParam="21" Fill="true" Stroke="false" ReadDirection="90" Alpha="128">` +
					`<ofd:FillColor Value="#112233"/><ofd:TextCode X="0" Y="0.8" DeltaX="0.5 0.5">你好</ofd:TextCode><ofd:TextCode>世界</ofd:TextCode></ofd:TextObject>`,
			),
		});
		const op = opOf<TextOp>(list, "40");
		// 矩阵 = 平移到 Boundary 左上角，再乘 CTM
		expect(op.matrix).toEqual({ a: 4, b: 0, c: 0, d: 4, e: 10, f: 20 });
		// 字号是对象空间里的大小
		expect(op.fontSize).toBe(1);
		expect(op.font?.fontName).toBe("宋体");
		expect(op.readDirection).toBe(90);
		expect(op.hScale).toBe(1);
		expect(op.opacity).toBeCloseTo(128 / 255);
		expect(op.fill).toEqual({ kind: "color", rgba: { r: 17, g: 34, b: 51, a: 1 } });
		expect(op.stroke).toBeUndefined();
		// 第二个 TextCode 没写 X / Y / DeltaX，沿用上一个的
		expect(op.chars).toEqual([
			{ x: 0, y: 0.8, text: "你" },
			{ x: 0.5, y: 0.8, text: "好" },
			{ x: 0, y: 0.8, text: "世" },
			{ x: 0.5, y: 0.8, text: "界" },
		]);
		doc.dispose();
	});

	it("换行符不占字位；偏移量不够时沿用最后一个", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:TextObject ID="40" Boundary="0 0 30 8" Size="4"><ofd:TextCode X="1" Y="4" DeltaX="1 2 3">甲乙丙丁</ofd:TextCode></ofd:TextObject>`,
			),
		});
		expect(opOf<TextOp>(list, "40").chars).toEqual([
			{ x: 1, y: 4, text: "甲" },
			{ x: 2, y: 4, text: "乙" },
			{ x: 4, y: 4, text: "丙" },
			// 只给了 3 个偏移量，第 4 个字沿用最后一个 3
			{ x: 7, y: 4, text: "丁" },
		]);
		doc.dispose();
	});

	it("竖排文字：只给 DeltaY 时横向不推进，逐字向下排列", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:TextObject ID="40" Boundary="6.6 32.8 4.11 17.2" Size="3.175"><ofd:TextCode X="0.25" Y="3.15" DeltaY="6.35 6.35">购买方</ofd:TextCode></ofd:TextObject>`,
			),
		});
		// 发票里的竖排标签就是这样写的：只有 DeltaY，没有 DeltaX。
		// 横向必须保持不动，否则三个字会排成斜线
		expect(opOf<TextOp>(list, "40").chars).toEqual([
			{ x: 0.25, y: 3.15, text: "购" },
			{ x: 0.25, y: 9.5, text: "买" },
			{ x: 0.25, y: 15.85, text: "方" },
		]);
		doc.dispose();
	});

	it("文字的描边宽度是对象空间的值，不随 CTM 换算", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:TextObject ID="40" Boundary="0 0 30 8" Size="4" CTM="4 0 0 4 0 0" Stroke="true" LineWidth="0.1"><ofd:StrokeColor Value="255 0 0"/><ofd:TextCode X="1" Y="4">描边字</ofd:TextCode></ofd:TextObject>`,
			),
		});
		const op = opOf<TextOp>(list, "40");
		expect(op.stroke?.width).toBeCloseTo(0.1);
		expect(op.stroke?.paint).toEqual({ kind: "color", rgba: { r: 255, g: 0, b: 0, a: 1 } });
		doc.dispose();
	});

	it("既没有填充色也没有描边色的文字不生成指令", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:TextObject ID="47" Boundary="0 0 10 5" Size="5" Fill="false" Stroke="false"><ofd:TextCode X="1" Y="4">不画</ofd:TextCode></ofd:TextObject>`,
			),
		});
		expect(list.ops).toEqual([]);
		doc.dispose();
	});
});

describe("绘制指令：图片与复合对象", () => {
	it("图片：矩阵把单位正方形映射到页面上；带边框时在后面追加一条描边路径", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:ImageObject ID="42" Boundary="50 60 20 20" CTM="20 0 0 20 0 0" ResourceID="7"/>` +
					`<ofd:ImageObject ID="43" Boundary="50 60 20 20" CTM="20 0 0 20 0 0" ResourceID="7">` +
					`<ofd:Border Width="0.05" HorizontalCornerRadius="0.1" VerticalCornerRadius="0.2"><ofd:BorderColor Value="255 0 0"/></ofd:Border></ofd:ImageObject>`,
			),
		});
		const image = list.ops[0];
		expect(image?.op).toBe("image");
		if (image?.op !== "image") {
			throw new Error("应当是图片指令");
		}
		expect(image.matrix).toEqual({ a: 20, b: 0, c: 0, d: 20, e: 50, f: 60 });
		expect(image.image.kind).toBe("object");
		// 没有边框的图片只占一条指令；带边框的那张占两条（图片 + 边框）
		expect(list.ops.length).toBe(3);

		// 边框：圆角矩形（M L C L C L C L C Z 共 10 条指令），线宽 0.05 × 20 = 1
		const border = list.ops[2];
		expect(border?.op).toBe("path");
		if (border?.op !== "path") {
			throw new Error("应当是路径指令");
		}
		expect(border.commands.length).toBe(10);
		expect(border.stroke?.width).toBeCloseTo(1);
		expect(border.stroke?.paint).toEqual({ kind: "color", rgba: { r: 255, g: 0, b: 0, a: 1 } });
		expect(border.fill).toBeUndefined();
		doc.dispose();
	});

	it("复合对象：内容就地展开，坐标叠加复合对象的位置和 CTM，线宽随之缩放", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:CompositeObject ID="50" Boundary="70 80 10 5" ResourceID="30" CTM="0.1 0 0 0.1 0 0"/>`,
			),
		});
		// 没有裁剪时不产生分组，直接是展开后的路径
		expect(list.ops.length).toBe(1);
		const op = opOf<PathOp>(list, "31");
		expectPoints(pointsOf(op.commands), [
			[70, 80],
			[80, 80],
			[80, 85],
		]);
		expect(op.stroke?.width).toBeCloseTo(0.1);
		expect(op.fill).toEqual({ kind: "color", rgba: { r: 0, g: 128, b: 0, a: 1 } });
		doc.dispose();
	});

	it("复合对象带裁剪时包成一组；透明度传递给内部的图元", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:CompositeObject ID="51" Boundary="0 0 50 50" ResourceID="30" CTM="0.5 0 0 0.5 0 0" Alpha="128">` +
					`<ofd:Clips><ofd:Clip><ofd:Area><ofd:Path Boundary="0 0 50 50"><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:Path></ofd:Area></ofd:Clip></ofd:Clips>` +
					`</ofd:CompositeObject>`,
			),
		});
		const group = list.ops[0];
		expect(group?.op).toBe("group");
		if (group?.op !== "group") {
			throw new Error("应当是分组指令");
		}
		expect(group.opacity).toBe(1);
		expect(group.clip?.length).toBe(1);
		expectPoints(pointsOf(group.clip?.[0]?.shapes[0]?.commands ?? []), [
			[0, 0],
			[10, 0],
			[10, 10],
		]);
		expect(group.ops.length).toBe(1);
		const inner = group.ops[0];
		expect(inner?.op).toBe("path");
		expect(inner?.opacity).toBeCloseTo(128 / 255);
		expect(inner?.clip).toBeUndefined();
		// 内部路径的坐标：0.5 × (0,0)/(100,0)/(100,50)
		expectPoints(pointsOf(inner?.op === "path" ? inner.commands : []), [
			[0, 0],
			[50, 0],
			[50, 25],
		]);
		doc.dispose();
	});

	it("引用的复合图元不存在时不生成指令", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml('<ofd:CompositeObject ID="52" Boundary="0 0 10 10" ResourceID="999"/>'),
		});
		expect(list.ops).toEqual([]);
		doc.dispose();
	});
});

describe("绘制指令：渐变与图案", () => {
	it("轴向渐变：起止点是相对图元左上角的毫米值，不随 CTM 缩放；色标按位置排序", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="60" Boundary="10 10 50 50" CTM="2 0 0 2 0 0" Fill="true"><ofd:FillColor>` +
					`<ofd:AxialShd StartPoint="0 0" EndPoint="25 0" Extend="3">` +
					`<ofd:Segment Position="1"><ofd:Color Value="255 0 0"/></ofd:Segment>` +
					`<ofd:Segment Position="0"><ofd:Color Value="0 0 255"/></ofd:Segment>` +
					`</ofd:AxialShd></ofd:FillColor><ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		});
		const fill = opOf<PathOp>(list, "60").fill;
		expect(fill?.kind).toBe("axial");
		if (fill?.kind !== "axial") {
			throw new Error("应当是轴向渐变");
		}
		// 路径放大了 2 倍，渐变的起止点只平移到图元左上角
		expect(fill.start).toEqual({ x: 10, y: 10 });
		expect(fill.end).toEqual({ x: 35, y: 10 });
		expect(fill.extend).toBe(3);
		expect(fill.stops.map((stop) => [stop.position, stop.rgba.b])).toEqual([
			[0, 255],
			[1, 0],
		]);
		doc.dispose();
	});

	it("径向渐变：圆心平移到图元左上角，半径保持不变", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="60" Boundary="10 10 50 50" CTM="2 0 0 2 0 0" Fill="true"><ofd:FillColor>` +
					`<ofd:RadialShd StartPoint="25 25" StartRadius="0" EndPoint="25 25" EndRadius="25">` +
					`<ofd:Segment Position="0"><ofd:Color Value="255 255 255"/></ofd:Segment>` +
					`<ofd:Segment Position="1"><ofd:Color Value="0 0 255"/></ofd:Segment>` +
					`</ofd:RadialShd></ofd:FillColor><ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		});
		const fill = opOf<PathOp>(list, "60").fill;
		expect(fill?.kind).toBe("radial");
		if (fill?.kind !== "radial") {
			throw new Error("应当是径向渐变");
		}
		expect(fill.start).toEqual({ x: 35, y: 35 });
		expect(fill.end).toEqual({ x: 35, y: 35 });
		expect(fill.startRadius).toBe(0);
		expect(fill.endRadius).toBe(25);
		doc.dispose();
	});

	it("图案填充：平铺单元保持自己的坐标系，cellMatrix 决定它在页面上的位置", async () => {
		const { doc, list } = await build({
			[PAGE_0]: pageXml(
				`<ofd:PathObject ID="60" Boundary="20 30 50 50" Fill="true"><ofd:FillColor>` +
					`<ofd:Pattern Width="5" Height="5" XStep="5" YStep="5" RelativeTo="Object"><ofd:CellContent>` +
					`<ofd:PathObject ID="61" Boundary="0 0 5 5" Fill="true" Stroke="false"><ofd:FillColor Value="255 0 0"/><ofd:AbbreviatedData>M 0 0 L 5 0 L 5 5 C</ofd:AbbreviatedData></ofd:PathObject>` +
					`</ofd:CellContent></ofd:Pattern></ofd:FillColor>` +
					`<ofd:AbbreviatedData>M 0 0 L 50 0 L 50 50 C</ofd:AbbreviatedData></ofd:PathObject>`,
			),
		});
		const fill = opOf<PathOp>(list, "60").fill;
		expect(fill?.kind).toBe("pattern");
		if (fill?.kind !== "pattern") {
			throw new Error("应当是图案填充");
		}
		expect(fill.width).toBe(5);
		expect(fill.xStep).toBe(5);
		expect(fill.reflectMethod).toBe("None");
		// RelativeTo="Object"：单元坐标系挂在图元左上角 (20, 30)
		expect(fill.cellMatrix).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 20, f: 30 });
		expect(fill.cellOps.length).toBe(1);
		expect(fill.cellOps[0]?.source).toBe("pattern");

		// forEachDrawOp 会走进平铺单元
		const visited: string[] = [];
		forEachDrawOp(list.ops, (op) => visited.push(op.id ?? ""));
		expect(visited).toEqual(["60", "61"]);
		doc.dispose();
	});
});

describe("绘制指令：页面级顺序", () => {
	it("背景模板 → 正文 → 前景模板", async () => {
		const { doc, list } = await build({
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData><ofd:TemplatePage ID="2" BaseLoc="Tpls/Tpl_0/Content.xml"/><ofd:TemplatePage ID="3" BaseLoc="Tpls/Tpl_1/Content.xml"/>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
			),
			"Doc_0/Tpls/Tpl_0/Content.xml": pageXml(pathXml("t2", "0 0 10 10")),
			"Doc_0/Tpls/Tpl_1/Content.xml": pageXml(pathXml("t3", "0 0 10 10")),
			[PAGE_0]: pageXml(
				pathXml("p1", "0 0 10 10"),
				'<ofd:Template TemplateID="2"/><ofd:Template TemplateID="3" ZOrder="Foreground"/>',
			),
		});
		expect(list.ops.map((op) => [op.source, op.id])).toEqual([
			["template", "t2"],
			["content", "p1"],
			["template", "t3"],
		]);
		// 关掉模板后只剩正文
		const withoutTemplates = await buildPageDisplayList(doc, doc.pages[0] as never, {
			templates: false,
		});
		expect(withoutTemplates.ops.map((op) => op.id)).toEqual(["p1"]);
		doc.dispose();
	});

	/** 签章文件的开头（SignedInfo 由各个用例自己拼接） */
	const SIGNATURE_XML = `${XML_HEAD}<ofd:Signature ${OFD_NS}><ofd:SignedValue>/Doc_0/Signs/Sign_0/SignedValue.dat</ofd:SignedValue>`;
	const sealFiles: OfdFiles = {
		"OFD.xml": ofdXml({ signatures: "Doc_0/Signs/Signatures.xml" }),
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
			"<ofd:Annotations>Annotations.xml</ofd:Annotations>",
		),
		"Doc_0/Annotations.xml": `${XML_HEAD}<ofd:Annotations ${OFD_NS}><ofd:Page PageID="1"><ofd:FileLoc>Annots/Page_0.xml</ofd:FileLoc></ofd:Page></ofd:Annotations>`,
		"Doc_0/Annots/Page_0.xml": `${XML_HEAD}<ofd:PageAnnot ${OFD_NS}><ofd:Annot Type="Watermark" ID="60"><ofd:Appearance Boundary="10 20 100 100"><ofd:PathObject ID="61" Boundary="0 0 10 10" Stroke="true" LineWidth="1"><ofd:AbbreviatedData>M 0 0 L 10 0 L 10 10 C</ofd:AbbreviatedData></ofd:PathObject></ofd:Appearance></ofd:Annot></ofd:PageAnnot>`,
		"Doc_0/Signs/Signatures.xml": `${XML_HEAD}<ofd:Signatures ${OFD_NS}><ofd:Signature ID="2" Type="Seal" BaseLoc="/Doc_0/Signs/Sign_0/Signature.xml"/></ofd:Signatures>`,
		"Doc_0/Signs/Sign_0/SignedValue.dat": sealSignature({ picture: PNG_1PX }),
		[PAGE_0]: pageXml(pathXml("p1", "0 0 10 10")),
	};

	it("正文 → 注释（外观里的坐标平移到外观的 Boundary）→ 位图印章（含骑缝章裁剪）", async () => {
		const { doc, list } = await build({
			...sealFiles,
			"Doc_0/Signs/Sign_0/Signature.xml": `${SIGNATURE_XML}<ofd:SignedInfo><ofd:StampAnnot ID="s1" Boundary="100 200 40 40" PageRef="1" Clip="0 0 20 40"/></ofd:SignedInfo></ofd:Signature>`,
		});
		expect(list.ops.map((op) => [op.source, op.id])).toEqual([
			["content", "p1"],
			["annotation", "61"],
			["seal", "s1"],
		]);
		// 注释外观 Boundary 是 (10, 20)，外观里的图元坐标要加上这个偏移
		expectPoints(pointsOf(opOf<PathOp>(list, "61").commands), [
			[10, 20],
			[20, 20],
			[20, 30],
		]);
		const seal = list.ops[2];
		if (seal?.op !== "image") {
			throw new Error("印章应当是图片指令");
		}
		// 单位正方形 → 印章在页面上的位置
		expect(seal.matrix).toEqual({ a: 40, b: 0, c: 0, d: 40, e: 100, f: 200 });
		expect(seal.image.kind).toBe("bytes");
		// 骑缝章：Clip 相对于印章左上角，这里只显示左边 20 毫米
		expectPoints(pointsOf(seal.clip?.[0]?.shapes[0]?.commands ?? []), [
			[100, 200],
			[120, 200],
			[120, 240],
			[100, 240],
		]);
		doc.dispose();
	});

	it("选项 annotations / seals 可以关掉注释和印章", async () => {
		const { doc, list } = await build(
			{
				...sealFiles,
				"Doc_0/Signs/Sign_0/Signature.xml": `${SIGNATURE_XML}<ofd:SignedInfo><ofd:StampAnnot ID="s1" Boundary="100 200 40 40" PageRef="1"/></ofd:SignedInfo></ofd:Signature>`,
			},
			{ annotations: false, seals: false },
		);
		expect(list.ops.map((op) => op.id)).toEqual(["p1"]);
		doc.dispose();
	});

	it("嵌套 OFD 印章：小 OFD 的内容整体换算到页面上，线宽随缩放变化、字号不变", async () => {
		const nested = await buildOfd({
			"OFD.xml": ofdXml(),
			"Doc_0/Document.xml": documentXml(
				`<ofd:CommonData>${pageAreaXml("0 0 30 20")}</ofd:CommonData>`,
				'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>',
			),
			"Doc_0/Pages/Page_0/Content.xml": pageXml(
				`<ofd:PathObject ID="n1" Boundary="5 5 20 10" Stroke="true" LineWidth="0.5"><ofd:StrokeColor Value="255 0 0"/><ofd:AbbreviatedData>M 0 0 L 20 0 L 20 10 C</ofd:AbbreviatedData></ofd:PathObject>` +
					`<ofd:TextObject ID="n2" Boundary="1 2 10 4" Size="3"><ofd:TextCode X="0" Y="3">章</ofd:TextCode></ofd:TextObject>`,
			),
		});
		// 小 OFD 的页面是 30×20，印章的 Boundary 是 60×40：放大 2 倍，放到 (90, 8)
		const { doc, list } = await build({
			...sealFiles,
			"Doc_0/Signs/Sign_0/SignedValue.dat": sealSignature({ picture: nested, pictureType: "OFD" }),
			"Doc_0/Signs/Sign_0/Signature.xml": `${SIGNATURE_XML}<ofd:SignedInfo><ofd:StampAnnot ID="s9" Boundary="90 8 60 40" PageRef="1"/></ofd:SignedInfo></ofd:Signature>`,
		});
		const group = list.ops.at(-1);
		if (group?.op !== "group") {
			throw new Error("嵌套 OFD 印章应当是分组指令");
		}
		expect(group.source).toBe("seal");
		expect(group.id).toBe("s9");
		expect(group.clip).toBeUndefined();
		const path = group.ops[0];
		const text = group.ops[1];
		if (path?.op !== "path" || text?.op !== "text") {
			throw new Error("分组里应当是一条路径和一段文字");
		}
		// (90, 8) + 2 × (5, 5) = (100, 18)
		expectPoints(pointsOf(path.commands), [
			[100, 18],
			[140, 18],
			[140, 38],
		]);
		expect(path.stroke?.width).toBeCloseTo(1);
		// 文字：矩阵前面乘上印章的缩放和平移；字号仍是小 OFD 里的 3
		expect(text.matrix).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 92, f: 12 });
		expect(text.fontSize).toBe(3);
		doc.dispose();
	});
});
