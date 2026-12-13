/**
 * 核心基础层单元测试：数值解析、矩阵、路径解析、椭圆弧、颜色。
 *
 * 这些函数是后面解析与渲染的地基，所以测试用例刻意覆盖了
 * 「标准写法」与「真实文件里出现过的脏数据」两类输入。
 */
import { describe, expect, it } from "vitest";
import { arcToCubics } from "../src/core/arc";
import {
	channelsToRgba,
	cmykToRgb,
	DEFAULT_COLOR_SPACE,
	parseAlpha,
	parseColorChannels,
	toCssColor,
} from "../src/core/color";
import {
	applyToPoint,
	determinant,
	IDENTITY,
	invert,
	isIdentity,
	multiply,
	parseMatrix,
	rotation,
	scaleFactors,
	scaling,
	translation,
} from "../src/core/matrix";
import type { PathCommand } from "../src/core/path";
import { flattenArcs, parsePathData, pathBounds, toSvgPathData } from "../src/core/path";
import {
	parseBoolean,
	parseBox,
	parseNumber,
	parseNumberArray,
	parsePoint,
} from "../src/core/values";

/** 计算三次贝塞尔曲线在参数 t 处的点 */
function bezierPoint(
	p0: { x: number; y: number },
	p1: { x: number; y: number },
	p2: { x: number; y: number },
	p3: { x: number; y: number },
	t: number,
): { x: number; y: number } {
	const mt = 1 - t;
	return {
		x: mt ** 3 * p0.x + 3 * mt ** 2 * t * p1.x + 3 * mt * t ** 2 * p2.x + t ** 3 * p3.x,
		y: mt ** 3 * p0.y + 3 * mt ** 2 * t * p1.y + 3 * mt * t ** 2 * p2.y + t ** 3 * p3.y,
	};
}

describe("parseNumberArray：ST_Array 解析", () => {
	it("解析普通的空格分隔数组", () => {
		expect(parseNumberArray("10 20 30.5")).toEqual([10, 20, 30.5]);
	});

	it("展开 g 压缩写法（发票 DeltaX 的真实写法）", () => {
		expect(parseNumberArray("g 4 1.5875 3.175 g 2 1.5875")).toEqual([
			1.5875, 1.5875, 1.5875, 1.5875, 3.175, 1.5875, 1.5875,
		]);
	});

	it("兼容换行、制表符与多余空格", () => {
		expect(parseNumberArray(" 1\t2 \n 3  ")).toEqual([1, 2, 3]);
	});

	it("解析 # 开头的十六进制通道值", () => {
		expect(parseNumberArray("#11 #22 #33")).toEqual([17, 34, 51]);
	});

	it("空值返回空数组", () => {
		expect(parseNumberArray("")).toEqual([]);
		expect(parseNumberArray(undefined)).toEqual([]);
	});

	it("g 后面的个数非法时按 1 次处理，个数过大时截断", () => {
		expect(parseNumberArray("g x 5")).toEqual([5]);
		expect(parseNumberArray("g -3 5")).toEqual([5]);
		expect(parseNumberArray("g 9999999 5")).toHaveLength(1_000_000);
	});

	it("非法数字保留为 NaN 以维持数组长度", () => {
		const result = parseNumberArray("1 abc 3");
		expect(result).toHaveLength(3);
		expect(Number.isNaN(result[1])).toBe(true);
	});
});

describe("parseNumber：单个数值", () => {
	it("支持整数、小数、正负号、科学计数法", () => {
		expect(parseNumber("3")).toBe(3);
		expect(parseNumber("-3.25")).toBe(-3.25);
		expect(parseNumber("+1.5")).toBe(1.5);
		expect(parseNumber("1.0E-3")).toBe(0.001);
		expect(parseNumber(".5")).toBe(0.5);
	});

	it("支持 # 十六进制与 0x 前缀", () => {
		expect(parseNumber("#ff")).toBe(255);
		expect(parseNumber("0x10")).toBe(16);
	});

	it("兼容全角数字", () => {
		expect(parseNumber("１２．５")).toBe(12.5);
	});

	it("空值与垃圾值返回 NaN", () => {
		expect(parseNumber("")).toBeNaN();
		expect(parseNumber("abc")).toBeNaN();
		expect(parseNumber(undefined)).toBeNaN();
	});
});

describe("parseBox / parsePoint", () => {
	it("解析 ST_Box", () => {
		expect(parseBox("0 0 210 297")).toEqual({ x: 0, y: 0, width: 210, height: 297 });
		expect(parseBox("10.5 20 -3 4")).toEqual({ x: 10.5, y: 20, width: -3, height: 4 });
	});

	it("数量不足或含非法值时返回 null", () => {
		expect(parseBox("0 0 210")).toBeNull();
		expect(parseBox("0 0 a b")).toBeNull();
		expect(parseBox("")).toBeNull();
		expect(parseBox(undefined)).toBeNull();
	});

	it("解析 ST_Pos", () => {
		expect(parsePoint("10 20")).toEqual({ x: 10, y: 20 });
		expect(parsePoint("10")).toBeNull();
		expect(parsePoint(undefined)).toBeNull();
	});
});

describe("parseBoolean：xs:boolean", () => {
	it("识别标准写法与大小写变体", () => {
		expect(parseBoolean("true")).toBe(true);
		expect(parseBoolean("1")).toBe(true);
		expect(parseBoolean("TRUE")).toBe(true);
		expect(parseBoolean("false")).toBe(false);
		expect(parseBoolean("0")).toBe(false);
	});

	it("无法识别时返回 undefined，让调用方套用各自的默认值", () => {
		expect(parseBoolean("yes")).toBeUndefined();
		expect(parseBoolean("")).toBeUndefined();
		expect(parseBoolean(undefined)).toBeUndefined();
	});
});

describe("矩阵", () => {
	it("parseMatrix 解析六个分量", () => {
		expect(parseMatrix("1 0 0 1 10 20")).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 10, f: 20 });
		expect(parseMatrix("1 0 0 1 10")).toBeUndefined();
		expect(parseMatrix("1 0 0 1 a b")).toBeUndefined();
		expect(parseMatrix(undefined)).toBeUndefined();
	});

	it("行向量约定：x' = a·x + c·y + e，y' = b·x + d·y + f", () => {
		const m = { a: 2, b: 3, c: 4, d: 5, e: 6, f: 7 };
		expect(applyToPoint(m, 1, 0)).toEqual({ x: 8, y: 10 });
		expect(applyToPoint(m, 0, 1)).toEqual({ x: 10, y: 12 });
	});

	it("multiply(left, right) 等价于先应用 left 再应用 right", () => {
		const t = translation(10, 20);
		const s = scaling(2, 3);
		const combined = multiply(t, s);
		// 先平移到 (11, 21)，再放大成 (22, 63)
		expect(applyToPoint(combined, 1, 1)).toEqual({ x: 22, y: 63 });
	});

	it("乘以单位矩阵不变", () => {
		const m = rotation(0.3);
		expect(isIdentity(multiply(m, IDENTITY))).toBe(false);
		expect(multiply(m, IDENTITY)).toEqual(m);
		expect(multiply(IDENTITY, m)).toEqual(m);
	});

	it("旋转 90° 把 x 轴正方向转到 y 轴正方向（屏幕上的顺时针）", () => {
		const p = applyToPoint(rotation(Math.PI / 2), 1, 0);
		expect(p.x).toBeCloseTo(0, 10);
		expect(p.y).toBeCloseTo(1, 10);
	});

	it("scaleFactors 求出缩放因子", () => {
		const { sx, sy } = scaleFactors({ a: 0.3528, b: 0, c: 0, d: 0.3528, e: 0, f: 0 });
		expect(sx).toBeCloseTo(0.3528, 10);
		expect(sy).toBeCloseTo(0.3528, 10);
	});

	it("逆矩阵能还原变换", () => {
		const m = multiply(multiply(translation(10, 20), scaling(2, 3)), rotation(0.5));
		const inv = invert(m);
		expect(inv).toBeDefined();
		const p = applyToPoint(m, 7, -3);
		const back = applyToPoint(inv as typeof m, p.x, p.y);
		expect(back.x).toBeCloseTo(7, 9);
		expect(back.y).toBeCloseTo(-3, 9);
	});

	it("行列式为 0 时不可逆", () => {
		const m = { a: 1, b: 2, c: 2, d: 4, e: 0, f: 0 };
		expect(determinant(m)).toBe(0);
		expect(invert(m)).toBeUndefined();
	});
});

describe("parsePathData：标准操作符", () => {
	it("S 表示开始新子路径，而不是 SVG 的平滑曲线", () => {
		const { commands, issues } = parsePathData("S 5 5 L 9 5 S 1 1 L 2 2");
		expect(issues).toEqual([]);
		expect(commands).toEqual([
			{ op: "M", x: 5, y: 5 },
			{ op: "L", x: 9, y: 5 },
			{ op: "M", x: 1, y: 1 },
			{ op: "L", x: 2, y: 2 },
		]);
	});

	it("M / L / Q / B / A / C 各归其位", () => {
		const { commands } = parsePathData("M 0 0 L 10 0 Q 1 1 2 2 B 1 1 2 2 3 3 A 5 5 0 1 0 10 10 C");
		expect(commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "L", x: 10, y: 0 },
			{ op: "Q", x1: 1, y1: 1, x: 2, y: 2 },
			{ op: "C", x1: 1, y1: 1, x2: 2, y2: 2, x: 3, y: 3 },
			{
				op: "A",
				rx: 5,
				ry: 5,
				rotation: 0,
				largeArc: true,
				sweep: false,
				x: 10,
				y: 10,
			},
			{ op: "Z" },
		]);
	});

	it("弧线操作数的顺序是 rx ry angle large sweep x y", () => {
		const { commands } = parsePathData("A 3 4 30 1 1 50 60");
		// 以弧线起笔的路径没有显式的起点，按 SVG 规则隐含从原点 (0, 0) 出发
		expect(commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{
				op: "A",
				rx: 3,
				ry: 4,
				rotation: 30,
				largeArc: true,
				sweep: true,
				x: 50,
				y: 60,
			},
		]);
	});

	it("真实发票文件里的路径：多段三次贝塞尔加两条对角线", () => {
		const { commands, issues } = parsePathData(
			"M 4.5315 2.493 B 4.5315 1.368 3.618 0.45 2.4885 0.45 B 1.3635 0.45 0.45 1.368 0.45 2.493 M 1.035 1.035 L 3.915 3.915 M 1.035 3.915 L 3.915 1.035",
		);
		expect(issues).toEqual([]);
		expect(commands.map((command) => command.op)).toEqual(["M", "C", "C", "M", "L", "M", "L"]);
	});

	it("兼容不带空格、用负号分隔的写法", () => {
		const { commands } = parsePathData("M0 0L10-5l-3 2");
		expect(commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "L", x: 10, y: -5 },
			{ op: "L", x: 7, y: -3 },
		]);
	});
});

describe("parsePathData：SVG 方言兼容", () => {
	it("小写字母表示相对坐标，H / V 画水平垂直线，Z 闭合", () => {
		const { commands, issues } = parsePathData("m 5 5 l 5 0 h 5 v 5 z");
		expect(issues).toEqual([]);
		expect(commands).toEqual([
			{ op: "M", x: 5, y: 5 },
			{ op: "L", x: 10, y: 5 },
			{ op: "L", x: 15, y: 5 },
			{ op: "L", x: 15, y: 10 },
			{ op: "Z" },
		]);
	});

	it("带四个操作数的 S 按 SVG 平滑三次贝塞尔处理", () => {
		const { commands } = parsePathData("M 0 0 S 1 1 2 2");
		expect(commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "C", x1: 0, y1: 0, x2: 1, y2: 1, x: 2, y: 2 },
		]);
	});

	it("带六个操作数的 C 按 SVG 三次贝塞尔处理，不带操作数的 C 是闭合", () => {
		expect(parsePathData("M 0 0 C 1 1 2 2 3 3").commands[1]).toEqual({
			op: "C",
			x1: 1,
			y1: 1,
			x2: 2,
			y2: 2,
			x: 3,
			y: 3,
		});
		expect(parsePathData("M 0 0 L 1 1 C").commands[2]).toEqual({ op: "Z" });
	});

	it("M 后面重复的坐标对按直线处理，其他操作符按原样重复", () => {
		expect(parsePathData("M 0 0 5 5 9 9").commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "L", x: 5, y: 5 },
			{ op: "L", x: 9, y: 9 },
		]);
		expect(parsePathData("Q 1 1 2 2 3 3 4 4").commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "Q", x1: 1, y1: 1, x: 2, y: 2 },
			{ op: "Q", x1: 3, y1: 3, x: 4, y: 4 },
		]);
	});
});

describe("parsePathData：脏数据不会让解析中断或死循环", () => {
	it("操作数不足时记录问题并结束", () => {
		const { commands, issues } = parsePathData("M 0 0 L 1");
		expect(commands).toEqual([{ op: "M", x: 0, y: 0 }]);
		expect(issues).toHaveLength(1);
	});

	it("未知操作符被跳过，其后的数字不会被误当成别的命令", () => {
		const { commands, issues } = parsePathData("M 0 0 X 7 7 L 3 3");
		expect(issues).toEqual(["忽略无法识别的路径操作符「X」"]);
		expect(commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "L", x: 3, y: 3 },
		]);
	});

	it("空数据返回空结果", () => {
		expect(parsePathData("")).toEqual({ commands: [], issues: [] });
		expect(parsePathData(undefined)).toEqual({ commands: [], issues: [] });
		expect(parsePathData("   ")).toEqual({ commands: [], issues: [] });
	});

	it("开头没有 M 时补一个原点", () => {
		expect(parsePathData("L 3 3").commands).toEqual([
			{ op: "M", x: 0, y: 0 },
			{ op: "L", x: 3, y: 3 },
		]);
	});

	it("大量残缺数据下仍能在有限步内结束", () => {
		const start = Date.now();
		parsePathData("L 1 L 1 L 1 B 2 Q 3 A 4".repeat(5000));
		expect(Date.now() - start).toBeLessThan(2000);
	});
});

describe("toSvgPathData / pathBounds / flattenArcs", () => {
	it("把命令序列输出成合法的 SVG 路径", () => {
		const { commands } = parsePathData("M 1.23456 2 L 3 4 Q 1 1 2 2 B 1 1 2 2 3 3 C");
		expect(toSvgPathData(commands)).toBe("M1.2346 2L3 4Q1 1 2 2C1 1 2 2 3 3Z");
	});

	it("pathBounds 用控制点作为曲线上界", () => {
		const { commands } = parsePathData("M 0 0 B 5 -5 5 15 10 0");
		expect(pathBounds(commands)).toEqual({ minX: 0, minY: -5, maxX: 10, maxY: 15 });
	});

	it("空路径没有包围盒", () => {
		expect(pathBounds([])).toBeNull();
	});

	it("flattenArcs 把圆弧替换为贝塞尔，并保持终点", () => {
		const { commands } = parsePathData("M 0 0 A 5 5 0 0 1 10 0 L 20 0");
		const flat = flattenArcs(commands);
		expect(flat.some((command) => command.op === "A")).toBe(false);
		expect(flat[0]).toEqual({ op: "M", x: 0, y: 0 });
		expect(flat.at(-1)).toEqual({ op: "L", x: 20, y: 0 });
		// 中间全部是三次贝塞尔，共两段（半圆按 90° 拆分），最终停在 (10, 0)
		const curves = flat.filter((command) => command.op === "C") as Extract<
			PathCommand,
			{ op: "C" }
		>[];
		expect(curves).toHaveLength(2);
		expect(curves.at(-1)?.x).toBeCloseTo(10, 9);
		expect(curves.at(-1)?.y).toBeCloseTo(0, 9);
		// 两段曲线在接点处切线连续：第二段的第一个控制点与第一段的终点距离很短
		const joint = curves[0] as Extract<PathCommand, { op: "C" }>;
		const next = curves[1] as Extract<PathCommand, { op: "C" }>;
		expect(Math.hypot(next.x1 - joint.x, next.y1 - joint.y)).toBeLessThan(3);
	});

	it("闭合之后紧跟圆弧时，以子路径起点作为圆弧起点", () => {
		const { commands } = parsePathData("M 50 0 L 100 0 Z A 25 25 0 0 1 100 50");
		const flat = flattenArcs(commands);
		// flat 的结构是 M、L、Z，后面才是圆弧展开出的贝塞尔
		const curves = flat.slice(3) as Extract<PathCommand, { op: "C" }>[];
		expect(curves.length).toBeGreaterThan(0);
		// 从 (50, 0) 到 (100, 50)、半径 25 的弧：两点距离 70.71 大于直径，半径会被放大到 35.36，
		// 圆心落在中点 (75, 25)。起点位于圆心左上方（225°），顺时针走 180°：
		// 第一段（90°）结束在 315°，即 (75 + 25, 25 - 25) = (100, 0)。
		// 如果错误地以闭合前的点 (100, 0) 作为起点，圆心会变成 (100, 25)，第一段终点是 (125, 25)。
		expect(curves[0]?.x).toBeCloseTo(100, 6);
		expect(curves[0]?.y).toBeCloseTo(0, 6);
	});
});

describe("arcToCubics：椭圆弧转贝塞尔", () => {
	it("sweep 为 true 时沿顺时针方向绘制", () => {
		const segments = arcToCubics(0, 0, 10, 10, 0, false, true, 20, 0);
		expect(segments.length).toBe(2);
		// 第一段应该结束在圆的顶点 (10, -10)：y 轴向下，顺时针从最左侧先向上走
		const first = segments[0];
		expect(first?.x).toBeCloseTo(10, 9);
		expect(first?.y).toBeCloseTo(-10, 9);
		// 最后一段结束在终点
		expect(segments.at(-1)?.x).toBeCloseTo(20, 9);
		expect(segments.at(-1)?.y).toBeCloseTo(0, 9);
	});

	it("sweep 为 false 时沿逆时针方向绘制", () => {
		const segments = arcToCubics(0, 0, 10, 10, 0, false, false, 20, 0);
		expect(segments[0]?.x).toBeCloseTo(10, 9);
		expect(segments[0]?.y).toBeCloseTo(10, 9);
	});

	it("贝塞尔曲线严格落在圆弧上（采样误差远小于 1%）", () => {
		const segments = arcToCubics(0, 0, 50, 50, 0, false, true, 100, 0);
		let previous = { x: 0, y: 0 };
		for (const segment of segments) {
			for (let step = 1; step <= 10; step += 1) {
				const point = bezierPoint(
					previous,
					{ x: segment.x1, y: segment.y1 },
					{ x: segment.x2, y: segment.y2 },
					{ x: segment.x, y: segment.y },
					step / 10,
				);
				const distance = Math.hypot(point.x - 50, point.y);
				// 采样点必须在圆心 (50, 0)、半径 50 的圆上，并且经过顶部
				expect(Math.abs(distance - 50)).toBeLessThan(0.05);
				expect(point.y).toBeLessThanOrEqual(0.0001);
			}
			previous = { x: segment.x, y: segment.y };
		}
	});

	it("大于 180° 的弧会拆成更多段并走另一侧", () => {
		// 从 (0,0) 到 (10,0)、半径 10：两个圆心候选在 (5, ±8.66)。
		// 顺时针走小弧（60°）圆心在下方、经过 (5, 10)；走大弧（300°）圆心在上方、经过顶部。
		const large = arcToCubics(0, 0, 10, 10, 0, true, true, 10, 0);
		const small = arcToCubics(0, 0, 10, 10, 0, false, true, 10, 0);
		// 300° 按 75° 拆成 4 段；60° 只需 1 段
		expect(large).toHaveLength(4);
		expect(small).toHaveLength(1);
		// 大弧：圆心在起终点上方 (5, -8.66)，起点角度 120°，顺时针走 300°；
		// 第一段（75°）结束在 195°，即 (5 + 10·cos195°, -8.66 + 10·sin195°) ≈ (-4.66, -11.25)，
		// 位于起终点连线的上方。
		expect(large[0]?.x).toBeCloseTo(-4.66, 2);
		expect(large[0]?.y).toBeCloseTo(-11.25, 2);
		// 小弧：圆心在弦下方 (5, 8.66)，顺时针从 240° 走到 300°，唯一一段的终点就是弧的终点 (10, 0)；
		// 弧经过这个圆的顶点，所以是向上微凸，中点在 (5, 8.66 - 10) = (5, -1.34)。
		expect(small[0]?.x).toBeCloseTo(10, 6);
		expect(small[0]?.y).toBeCloseTo(0, 6);
		const mid = bezierPoint(
			{ x: 0, y: 0 },
			{ x: small[0]?.x1 ?? 0, y: small[0]?.y1 ?? 0 },
			{ x: small[0]?.x2 ?? 0, y: small[0]?.y2 ?? 0 },
			{ x: small[0]?.x ?? 0, y: small[0]?.y ?? 0 },
			0.5,
		);
		expect(mid.x).toBeCloseTo(5, 6);
		expect(mid.y).toBeCloseTo(-1.34, 3);
		// 两段弧的起终点相同
		expect(large.at(-1)?.x).toBeCloseTo(10, 9);
		expect(small.at(-1)?.x).toBeCloseTo(10, 9);
	});

	it("半径太小以致无法经过两点时自动等比放大", () => {
		const segments = arcToCubics(0, 0, 1, 1, 0, false, true, 20, 0);
		// 放大后半径应为 10，弧顶在 (10, -10)
		expect(segments[0]?.x).toBeCloseTo(10, 9);
		expect(segments[0]?.y).toBeCloseTo(-10, 9);
	});

	it("旋转的椭圆仍然经过起点和终点", () => {
		const segments = arcToCubics(0, 0, 30, 10, 45, false, true, 40, 20);
		expect(segments.at(-1)?.x).toBeCloseTo(40, 6);
		expect(segments.at(-1)?.y).toBeCloseTo(20, 6);
	});

	it("起点终点重合时弧被省略，半径为 0 时退化为直线", () => {
		expect(arcToCubics(5, 5, 10, 10, 0, false, true, 5, 5)).toEqual([]);
		expect(arcToCubics(0, 0, 0, 10, 0, false, true, 10, 10)).toEqual([
			{ x1: 10, y1: 10, x2: 10, y2: 10, x: 10, y: 10 },
		]);
	});
});

describe("颜色", () => {
	it("parseColorChannels 支持十进制、分开的十六进制、连写的十六进制", () => {
		expect(parseColorChannels("17 34 51")).toEqual([17, 34, 51]);
		expect(parseColorChannels("#11 #22 #33")).toEqual([17, 34, 51]);
		expect(parseColorChannels("#112233")).toEqual([17, 34, 51]);
		expect(parseColorChannels("")).toEqual([]);
	});

	it("8 位 RGB 直接映射到 0~255", () => {
		expect(channelsToRgba([255, 0, 0], DEFAULT_COLOR_SPACE, 255)).toEqual({
			r: 255,
			g: 0,
			b: 0,
			a: 1,
		});
	});

	it("通道值上限由 BitsPerComponent 决定", () => {
		const fourBit = { type: "RGB" as const, bitsPerComponent: 4, palette: [] };
		expect(channelsToRgba([15, 0, 0], fourBit, 255)).toEqual({ r: 255, g: 0, b: 0, a: 1 });
		const sixteenBit = { type: "RGB" as const, bitsPerComponent: 16, palette: [] };
		expect(channelsToRgba([65535, 0, 32768], sixteenBit, 255)).toEqual({
			r: 255,
			g: 0,
			b: 128,
			a: 1,
		});
	});

	it("灰度颜色空间", () => {
		const gray = { type: "GRAY" as const, bitsPerComponent: 8, palette: [] };
		expect(channelsToRgba([128], gray, 255)).toEqual({ r: 128, g: 128, b: 128, a: 1 });
	});

	it("CMYK 颜色空间", () => {
		const cmyk = { type: "CMYK" as const, bitsPerComponent: 8, palette: [] };
		expect(channelsToRgba([0, 255, 255, 0], cmyk, 255)).toEqual({ r: 255, g: 0, b: 0, a: 1 });
		expect(channelsToRgba([0, 0, 0, 255], cmyk, 255)).toEqual({ r: 0, g: 0, b: 0, a: 1 });
		expect(cmykToRgb(0, 0, 0, 0)).toEqual({ r: 255, g: 255, b: 255 });
	});

	it("通道个数与声明的类型不一致时按通道个数推断", () => {
		const unknown = { type: undefined, bitsPerComponent: 8, palette: [] };
		expect(channelsToRgba([10, 20, 30], unknown, 255)).toEqual({ r: 10, g: 20, b: 30, a: 1 });
		expect(channelsToRgba([10], unknown, 255)).toEqual({ r: 10, g: 10, b: 10, a: 1 });
	});

	it("没有任何通道值时各通道取 0", () => {
		expect(channelsToRgba([], DEFAULT_COLOR_SPACE, 255)).toEqual({ r: 0, g: 0, b: 0, a: 1 });
	});

	it("透明度：标准是 0~255，同时兼容写成 0~1 小数的情况", () => {
		expect(parseAlpha("128")).toBe(128);
		expect(parseAlpha("0.5")).toBeCloseTo(127.5);
		expect(parseAlpha(undefined)).toBe(255);
		expect(parseAlpha("abc")).toBe(255);
		expect(parseAlpha("999")).toBe(255);
	});

	it("输出 CSS 颜色：不透明用十六进制，半透明用 rgba", () => {
		expect(toCssColor({ r: 255, g: 0, b: 16, a: 1 })).toBe("#ff0010");
		expect(toCssColor({ r: 255, g: 0, b: 0, a: 0.5 })).toBe("rgba(255, 0, 0, 0.5)");
	});
});
