/**
 * 绘制指令的生成：把一页的文档模型变成一串自包含的绘制指令（DisplayList）。
 *
 * 这里是整个库在「怎么画」这件事上做决定的地方。后端（SVG、PDF）不再碰 OFD 的规则，
 * 所以下面这些规则都只在这里实现一次：
 *
 *   1. 坐标变换。图元内部的坐标先经过它自己的 CTM，再平移到 Boundary 的左上角：
 *          页面坐标 = translate(Boundary.xy) · CTM · 内部坐标
 *      路径、裁剪、渐变的坐标在这里就全部换算成页面坐标；文字保留内部坐标，由后端用矩阵画。
 *   2. 样式的就近原则（见 style.ts）。
 *   3. 线宽、虚线、字号都定义在图元的内部坐标系里，随 CTM 一起缩放
 *      （与文字字号的处理、PDF 的语义一致；可以用 scaleStrokeWithCtm 选项关闭）。
 *   4. 裁剪区域的坐标约定：
 *          translate(Boundary.xy) · Area.CTM · translate(裁剪Path.Boundary.xy) · Path.CTM · 路径坐标
 *      注意图元自己的 CTM 不参与裁剪，需要缩放时要写在 Area 自己的 CTM 里。
 *   5. 渐变的起止点是「相对于图元左上角的毫米值」，不随图元的 CTM 缩放（与裁剪区同一套约定）。
 *   6. 绘制顺序：背景模板页 → 页面正文 → 前景模板页 → 注释 → 印章。
 *   7. 复合对象：把它引用的复合图元的内容就地展开，坐标系在复合对象的基础上再叠加一层。
 *
 * 生成过程是异步的，但只因为一件事：嵌套 OFD 形式的印章需要先把那个小 OFD 解析出来。
 * 图片和字体的字节不在这里读取，由后端在真正需要时才去读。
 */
import { BLACK, isTransparent, type OfdColor, type Rgba, resolveColor } from "../core/color";
import {
	applyToPoint,
	determinant,
	IDENTITY,
	isIdentity,
	type Matrix,
	multiply,
	scaling,
	translation,
} from "../core/matrix";
import { compact } from "../core/object";
import { flattenArcs, type PathCommand } from "../core/path";
import type { Box, Point } from "../core/values";
import type { OfdDocument } from "../model/document";
import { DEFAULT_MITER_LIMIT, type OfdResourceChain } from "../model/resourceChain";
import type {
	OfdClip,
	OfdCompositeObject,
	OfdGraphicUnitBase,
	OfdImageObject,
	OfdMediaResource,
	OfdPage,
	OfdPageContent,
	OfdPaint,
	OfdPathObject,
	OfdSealPlacement,
	OfdShadingStop,
	OfdTextObject,
} from "../model/types";
import { resolveStrokeAttrs } from "./style";
import type {
	ClipRegion,
	ClipShape,
	DisplayList,
	DisplayPaint,
	DrawOp,
	DrawSource,
	GroupOp,
	ObjectStrokeStyle,
	ShadingStop,
	StrokeMetrics,
	StrokeStyle,
	TextChar,
} from "./types";

/** 生成绘制指令时的选项 */
export interface DisplayListOptions {
	/** 是否绘制注释（水印、便签等），默认 true */
	readonly annotations?: boolean;
	/** 是否绘制印章，默认 true */
	readonly seals?: boolean;
	/** 是否绘制模板页，默认 true */
	readonly templates?: boolean;
	/**
	 * 线宽和虚线长度是否随图元的 CTM 缩放，默认 true。
	 *
	 * 默认值与 PDF 的语义一致（在内部坐标系里描边，再整体变换），文字的字号也是这样处理的。
	 * 个别生成工具把线宽直接按页面毫米写、同时又给路径加了缩放矩阵，这种文件里线条会显得偏细，
	 * 此时把本选项设为 false 可以得到正确的线宽。
	 */
	readonly scaleStrokeWithCtm?: boolean;
}

/**
 * 遍历图元时的「当前环境」。
 * 进入复合对象、模板页、注释外观时环境会变，但变的只是下面这几项。
 */
interface Frame {
	readonly doc: OfdDocument;
	/** 当前内容用来查找资源的资源链 */
	readonly resources: OfdResourceChain;
	/**
	 * 当前内容坐标系的「原点」在页面空间里的位置。
	 * 页面正文是单位矩阵；注释外观是它 Boundary 的左上角；复合对象里是复合对象的变换结果。
	 */
	readonly origin: Matrix;
	/** 所在图层的绘制参数 ID */
	readonly layerDrawParamId: string | undefined;
	readonly source: DrawSource;
	/** 外层累积下来的不透明度（复合对象的透明度会传给它内部的图元） */
	readonly opacity: number;
	readonly scaleStroke: boolean;
	/** 复合对象的嵌套层数，用来防止循环引用导致无限递归 */
	readonly depth: number;
}

/** 复合对象（以及图案套图案）的最大嵌套层数 */
const MAX_COMPOSITE_DEPTH = 16;

/** 标准规定的黑色：路径描边、文字填充的默认颜色 */
const BLACK_PAINT: DisplayPaint = Object.freeze({ kind: "color", rgba: BLACK }) as DisplayPaint;

// ---------------------------------------------------------------------------
// 基础的坐标换算
// ---------------------------------------------------------------------------

/**
 * 图元内部坐标 → 页面坐标的矩阵。
 *
 * multiply 的约定是「左边的先应用」，所以下面的书写顺序就是坐标被处理的先后顺序：
 *   ① 图元自己的 CTM → ② 平移到 Boundary 的左上角 → ③ 当前环境的原点
 * 用数学式写出来是  页面坐标 = CTM · translate(Boundary.xy) · origin · 内部坐标 的转置形式，
 * 与 SVG 的 transform="translate(...) matrix(...)" 是同一个含义。
 */
function matrixOfUnit(frame: Frame, boundary: Box, ctm: Matrix): Matrix {
	return multiply(multiply(ctm, translation(boundary.x, boundary.y)), frame.origin);
}

/** 图元「左上角」在页面空间里的位置（不含它自己的 CTM）。渐变、裁剪的坐标都以它为基准 */
function originOfUnit(frame: Frame, boundary: Box): Matrix {
	return multiply(translation(boundary.x, boundary.y), frame.origin);
}

/**
 * 一个矩阵的「面积缩放率」的平方根。
 * 等比缩放时正好等于缩放倍数；非等比缩放时取两个方向上的几何平均，保证线条宽度一致。
 */
function areaScale(matrix: Matrix): number {
	const det = Math.abs(determinant(matrix));
	return Number.isFinite(det) && det > 0 ? Math.sqrt(det) : 0;
}

/** 描边宽度的缩放倍数（受 scaleStrokeWithCtm 选项控制） */
function strokeScale(matrix: Matrix, frame: Frame): number {
	return frame.scaleStroke ? areaScale(matrix) : 1;
}

/** 把一个点变换到另一个坐标系 */
function mapPoint(matrix: Matrix, point: Point): Point {
	return applyToPoint(matrix, point.x, point.y);
}

/**
 * 把路径指令换算到页面坐标。
 * 椭圆弧在非等比缩放下会变成别的曲线，不能简单地变换两个端点，所以必须先展开成三次贝塞尔曲线。
 */
function toPageSpace(commands: readonly PathCommand[], matrix: Matrix): readonly PathCommand[] {
	const hasArc = commands.some((command) => command.op === "A");
	if (!hasArc && isIdentity(matrix)) {
		return commands;
	}
	const flat = hasArc ? flattenArcs(commands) : commands;
	if (isIdentity(matrix)) {
		return flat;
	}
	const result: PathCommand[] = [];
	for (const command of flat) {
		switch (command.op) {
			case "M":
			case "L": {
				const point = mapPoint(matrix, command);
				result.push({ op: command.op, x: point.x, y: point.y });
				break;
			}
			case "Q": {
				const control = mapPoint(matrix, { x: command.x1, y: command.y1 });
				const end = mapPoint(matrix, command);
				result.push({ op: "Q", x1: control.x, y1: control.y, x: end.x, y: end.y });
				break;
			}
			case "C": {
				const first = mapPoint(matrix, { x: command.x1, y: command.y1 });
				const second = mapPoint(matrix, { x: command.x2, y: command.y2 });
				const end = mapPoint(matrix, command);
				result.push({
					op: "C",
					x1: first.x,
					y1: first.y,
					x2: second.x,
					y2: second.y,
					x: end.x,
					y: end.y,
				});
				break;
			}
			default:
				result.push(command);
		}
	}
	return result;
}

/** 路径里是否有能画出东西的指令（只有 M 的路径画不出任何内容） */
function drawable(commands: readonly PathCommand[]): boolean {
	return commands.some((command) => command.op !== "M");
}

/** 生成一个矩形（顺时针）的路径指令 */
function rectCommands(x: number, y: number, width: number, height: number): PathCommand[] {
	return [
		{ op: "M", x, y },
		{ op: "L", x: x + width, y },
		{ op: "L", x: x + width, y: y + height },
		{ op: "L", x, y: y + height },
		{ op: "Z" },
	];
}

/**
 * 生成圆角矩形（顺时针，从左上角圆角之后开始）的路径指令。
 * 圆角用三次贝塞尔曲线近似：控制点离端点的距离 = 半径 × K，其中 K = 4·(√2 − 1)/3，
 * 这是用三次贝塞尔逼近四分之一圆弧的标准常数。
 */
function roundedRectCommands(
	x: number,
	y: number,
	width: number,
	height: number,
	cornerX: number,
	cornerY: number,
): PathCommand[] {
	// 圆角半径不能超过边长的一半
	const radiusX = Math.max(0, Math.min(cornerX, width / 2));
	const radiusY = Math.max(0, Math.min(cornerY, height / 2));
	if (radiusX === 0 || radiusY === 0) {
		return rectCommands(x, y, width, height);
	}
	const K = 0.552_284_749_8;
	const dx = radiusX * K;
	const dy = radiusY * K;
	const right = x + width;
	const bottom = y + height;
	return [
		{ op: "M", x: x + radiusX, y },
		{ op: "L", x: right - radiusX, y },
		// 右上角
		{
			op: "C",
			x1: right - radiusX + dx,
			y1: y,
			x2: right,
			y2: y + radiusY - dy,
			x: right,
			y: y + radiusY,
		},
		{ op: "L", x: right, y: bottom - radiusY },
		// 右下角
		{
			op: "C",
			x1: right,
			y1: bottom - radiusY + dy,
			x2: right - radiusX + dx,
			y2: bottom,
			x: right - radiusX,
			y: bottom,
		},
		{ op: "L", x: x + radiusX, y: bottom },
		// 左下角
		{
			op: "C",
			x1: x + radiusX - dx,
			y1: bottom,
			x2: x,
			y2: bottom - radiusY + dy,
			x,
			y: bottom - radiusY,
		},
		{ op: "L", x, y: y + radiusY },
		// 左上角
		{ op: "C", x1: x, y1: y + radiusY - dy, x2: x + radiusX - dx, y2: y, x: x + radiusX, y },
		{ op: "Z" },
	];
}

/** 生成一个矩形区域（页面坐标）的裁剪区域 */
function rectClip(x: number, y: number, width: number, height: number): ClipRegion | undefined {
	if (!(width > 0) || !(height > 0)) {
		return undefined;
	}
	return { shapes: [{ commands: rectCommands(x, y, width, height) }] };
}

// ---------------------------------------------------------------------------
// 裁剪
// ---------------------------------------------------------------------------

/**
 * 把图元上的裁剪集合换算成页面坐标下的裁剪区域（每个 Clip 一个区域，区域之间取交集）。
 *
 * 裁剪路径的坐标按下面的先后顺序处理：
 *   ① 裁剪路径自己的 CTM → ② 平移到裁剪路径 Boundary 的左上角
 *   → ③ Area 的 CTM → ④ 平移到图元 Boundary 的左上角 → ⑤ 当前环境的原点
 * 注意图元自己的 CTM 不在其中：裁剪范围不随图元缩放。
 *
 * @param boundary 图元的 Boundary。裁剪坐标是相对它的左上角写的
 */
function buildClip(
	clips: readonly OfdClip[] | undefined,
	frame: Frame,
	boundary: Box,
): readonly ClipRegion[] | undefined {
	if (!clips || clips.length === 0) {
		return undefined;
	}
	const regions: ClipRegion[] = [];
	for (const clip of clips) {
		const shapes: ClipShape[] = [];
		for (const area of clip.areas) {
			const path = area.path;
			// 用文字做裁剪形状的情况极少见，本库不支持：当作没有这一块裁剪，宁可多画也不把内容裁没
			if (!path) {
				continue;
			}
			const matrix = multiply(
				multiply(path.ctm, translation(path.boundary.x, path.boundary.y)),
				multiply(area.ctm, originOfUnit(frame, boundary)),
			);
			const commands = toPageSpace(path.commands, matrix);
			if (drawable(commands)) {
				shapes.push({ commands });
			}
		}
		if (shapes.length > 0) {
			regions.push({ shapes });
		}
	}
	return regions.length > 0 ? regions : undefined;
}

/** 把已经换算好的裁剪区域再整体变换一次（见 mapOps） */
function mapClip(regions: readonly ClipRegion[], matrix: Matrix): readonly ClipRegion[] {
	return regions.map((region) => ({
		shapes: region.shapes.map((shape) => ({ commands: toPageSpace(shape.commands, matrix) })),
	}));
}

// ---------------------------------------------------------------------------
// 填充方式
// ---------------------------------------------------------------------------

/** 把文件里的颜色解析成 RGBA：先按它引用的颜色空间，找不到时按默认的 RGB / 8 位 */
function toRgba(color: OfdColor, frame: Frame): Rgba {
	return resolveColor(color, (id) => {
		const space = frame.resources.colorSpace(id);
		// 资源里的 type 是可选属性，这里补成明确的「有值或 undefined」，与 resolveColor 的参数类型对齐
		return space
			? { type: space.type, bitsPerComponent: space.bitsPerComponent, palette: space.palette }
			: undefined;
	});
}

/** 把渐变的色标解析成 RGBA，并按位置从小到大排好（个别文件里色标是乱序的） */
function buildStops(stops: readonly OfdShadingStop[], frame: Frame): readonly ShadingStop[] {
	return stops
		.map((stop) => ({ position: stop.position, rgba: toRgba(stop.color, frame) }))
		.sort((left, right) => left.position - right.position);
}

/** 完全透明的纯色画不出任何东西，直接去掉，省得后端白画一遍 */
function visiblePaint(paint: DisplayPaint | undefined): DisplayPaint | undefined {
	if (paint?.kind === "color" && isTransparent(paint.rgba)) {
		return undefined;
	}
	return paint;
}

/**
 * 把文件里的填充方式（OfdPaint）变成绘制指令里的填充方式（DisplayPaint）。
 * @param origin 图元左上角在页面空间里的位置，渐变坐标以它为基准
 * @returns 传入 undefined（文件里没指定）时返回 undefined，由调用方决定默认值
 */
function buildPaint(
	paint: OfdPaint | undefined,
	frame: Frame,
	origin: Matrix,
): DisplayPaint | undefined {
	if (!paint) {
		return undefined;
	}
	switch (paint.kind) {
		case "color":
			return { kind: "color", rgba: toRgba(paint.color, frame) };
		case "axial": {
			const stops = buildStops(paint.stops, frame);
			if (stops.length === 0) {
				return undefined;
			}
			return {
				kind: "axial",
				stops,
				start: mapPoint(origin, paint.startPoint),
				end: mapPoint(origin, paint.endPoint),
				mapType: paint.mapType,
				mapUnit: paint.mapUnit,
				extend: paint.extend,
			};
		}
		case "radial": {
			const stops = buildStops(paint.stops, frame);
			if (stops.length === 0) {
				return undefined;
			}
			return {
				kind: "radial",
				stops,
				start: mapPoint(origin, paint.startPoint),
				end: mapPoint(origin, paint.endPoint),
				startRadius: paint.startRadius,
				endRadius: paint.endRadius,
				mapType: paint.mapType,
				mapUnit: paint.mapUnit,
				extend: paint.extend,
			};
		}
		case "pattern": {
			// 平铺单元里的内容在自己的坐标系里；「相对于对象」时这个坐标系挂在图元左上角上。
			// 单元内容不在这里换算，保持「单元空间」的坐标，由后端在 cellMatrix 变换下平铺绘制
			const cellMatrix = paint.relativeTo === "Object" ? multiply(paint.ctm, origin) : paint.ctm;
			const cellFrame: Frame = {
				...frame,
				origin: IDENTITY,
				layerDrawParamId: undefined,
				source: "pattern",
				opacity: 1,
				depth: frame.depth + 1,
			};
			// 单元里的内容如果又引用了图案，会一层层套下去；到达层数上限后不再展开
			const cellOps: DrawOp[] = [];
			if (frame.depth < MAX_COMPOSITE_DEPTH) {
				buildOps(paint.content, cellFrame, cellOps);
			}
			return {
				kind: "pattern",
				width: paint.width,
				height: paint.height,
				xStep: paint.xStep,
				yStep: paint.yStep,
				reflectMethod: paint.reflectMethod,
				cellMatrix,
				cellOps,
			};
		}
		default:
			// 不支持的填充方式（GouraudShd 等）：用黑色顶替，至少能看出这里有东西
			return { kind: "unsupported", type: paint.type, fallback: BLACK };
	}
}

/** 由线型属性和描边颜色拼出「页面坐标」的描边样式：宽度、虚线乘上缩放倍数，换算成页面上的毫米 */
function buildStroke(paint: DisplayPaint, metrics: StrokeMetrics, scale: number): StrokeStyle {
	return {
		paint,
		width: Math.max(metrics.lineWidth * scale, 0),
		cap: metrics.cap,
		join: metrics.join,
		miterLimit: metrics.miterLimit,
		dashOffset: metrics.dashOffset * scale,
		dashPattern: metrics.dashPattern.map((value) => Math.max(value * scale, 0)),
	};
}

/** 文字的描边样式：保持「对象空间」的数值，与字号同一个坐标系，由后端随文字的矩阵一起变换 */
function buildObjectStroke(paint: DisplayPaint, metrics: StrokeMetrics): ObjectStrokeStyle {
	return {
		paint,
		width: Math.max(metrics.lineWidth, 0),
		cap: metrics.cap,
		join: metrics.join,
		miterLimit: metrics.miterLimit,
		dashOffset: metrics.dashOffset,
		dashPattern: metrics.dashPattern,
	};
}

/** 把描边样式里的宽度、虚线按缩放倍数换算（颜色和线型不变） */
function mapStroke(stroke: StrokeStyle, scale: number): StrokeStyle {
	return buildStroke(
		stroke.paint,
		{
			lineWidth: stroke.width,
			cap: stroke.cap,
			join: stroke.join,
			miterLimit: stroke.miterLimit,
			dashOffset: stroke.dashOffset,
			dashPattern: stroke.dashPattern,
		},
		scale,
	);
}

/** 把填充方式里的几何（渐变的起止点、半径，图案的位置）整体变换一次（见 mapOps） */
function mapPaint(
	paint: DisplayPaint | undefined,
	matrix: Matrix,
	scale: number,
): DisplayPaint | undefined {
	if (!paint) {
		return undefined;
	}
	switch (paint.kind) {
		case "axial":
			return { ...paint, start: mapPoint(matrix, paint.start), end: mapPoint(matrix, paint.end) };
		case "radial":
			return {
				...paint,
				start: mapPoint(matrix, paint.start),
				end: mapPoint(matrix, paint.end),
				startRadius: paint.startRadius * scale,
				endRadius: paint.endRadius * scale,
			};
		case "pattern":
			// 单元坐标系跟着一起变换：单元内容换算到新的单元坐标系里，单元的摆放矩阵前面乘上这次变换
			return {
				...paint,
				cellMatrix: multiply(paint.cellMatrix, matrix),
				cellOps: mapOps(paint.cellOps, matrix),
			};
		default:
			return paint;
	}
}

/** 把一条绘制指令整体变换一次（见 mapOps） */
function mapOp(op: DrawOp, matrix: Matrix, scale: number): DrawOp {
	const clip = op.clip ? mapClip(op.clip, matrix) : undefined;
	switch (op.op) {
		case "path":
			return compact({
				op: "path" as const,
				id: op.id,
				opacity: op.opacity,
				clip,
				source: op.source,
				commands: toPageSpace(op.commands, matrix),
				fill: mapPaint(op.fill, matrix, scale),
				fillRule: op.fillRule,
				stroke: op.stroke ? mapStroke(op.stroke, scale) : undefined,
			});
		case "image":
			return compact({
				op: "image" as const,
				id: op.id,
				opacity: op.opacity,
				clip,
				source: op.source,
				matrix: multiply(op.matrix, matrix),
				image: op.image,
			});
		case "text":
			// 文字本来就带矩阵，把这次变换乘到矩阵前面即可；字号、描边宽度仍是对象空间的值，不用动
			return compact({
				op: "text" as const,
				id: op.id,
				opacity: op.opacity,
				clip,
				source: op.source,
				matrix: multiply(op.matrix, matrix),
				fontSize: op.fontSize,
				font: op.font,
				hScale: op.hScale,
				readDirection: op.readDirection,
				charDirection: op.charDirection,
				weight: op.weight,
				italic: op.italic,
				fill: mapPaint(op.fill, matrix, scale),
				stroke: op.stroke,
				chars: op.chars,
			});
		case "group":
			return compact({
				op: "group" as const,
				id: op.id,
				opacity: op.opacity,
				clip,
				source: op.source,
				ops: mapOps(op.ops, matrix),
			});
	}
}

/**
 * 把一组已经生成好的绘制指令整体再变换一次。
 *
 * 用在「嵌套 OFD 形式的印章」上：那个小 OFD 的第一页先生成自己的绘制指令，
 * 再整体缩放、平移到印章在页面上的位置。变换之后所有几何都落在同一个页面坐标系里，
 * 所以后端拿到的指令永远只有一套坐标，不需要再处理「带变换的分组」。
 */
function mapOps(ops: readonly DrawOp[], matrix: Matrix): DrawOp[] {
	if (isIdentity(matrix)) {
		return [...ops];
	}
	const scale = areaScale(matrix);
	return ops.map((op) => mapOp(op, matrix, scale));
}

// ---------------------------------------------------------------------------
// 各类图元
// ---------------------------------------------------------------------------

/** 图元的整体不透明度：外层累积的不透明度 × 图元自己的 Alpha（0~255） */
function opacityOf(unit: OfdGraphicUnitBase, frame: Frame): number {
	return frame.opacity * (unit.alpha / 255);
}

function emitPath(unit: OfdPathObject, frame: Frame, out: DrawOp[]): void {
	const opacity = opacityOf(unit, frame);
	// 完全透明的东西画不出来，直接跳过
	if (opacity <= 0) {
		return;
	}
	const matrix = matrixOfUnit(frame, unit.boundary, unit.ctm);
	const commands = toPageSpace(unit.commands, matrix);
	if (!drawable(commands)) {
		return;
	}
	const attrs = resolveStrokeAttrs(unit, frame.resources, frame.layerDrawParamId);
	const origin = originOfUnit(frame, unit.boundary);
	// 颜色的默认值是标准规定的：路径的填充色默认透明（也就是不填充），描边色默认黑
	const fill = unit.fill
		? visiblePaint(buildPaint(unit.fillColor ?? attrs.fillPaint, frame, origin))
		: undefined;
	const strokePaint = unit.stroke
		? visiblePaint(buildPaint(unit.strokeColor ?? attrs.strokePaint, frame, origin))
		: undefined;
	const stroke = unit.stroke
		? buildStroke(strokePaint ?? BLACK_PAINT, attrs, strokeScale(matrix, frame))
		: undefined;
	if (!fill && !stroke) {
		return;
	}
	out.push(
		compact({
			op: "path" as const,
			id: unit.id,
			opacity,
			clip: buildClip(unit.clips, frame, unit.boundary),
			source: frame.source,
			commands,
			fill,
			fillRule: unit.rule,
			stroke,
		}),
	);
}

/**
 * 结合内嵌字体的 CGTransform，把单个 TextCode 展开为要绘制的字符序列。
 *
 * 当文字对象引用的内嵌字体有 CGTransform 时，OFD 规范规定应按 CGTransform 里的字形编号（Glyphs）
 * 绘制，且 DeltaX / DeltaY 也是按字形序号推进的。这里通过文档汇总好的「字形编号 → 渲染字符」表
 * 把 Glyphs 转成能精确命中修复后 cmap 的字符序列；没有内嵌字体或没有 CGTransform 时直接用原文。
 */
function expandCodeGlyphs(
	text: string,
	glyphTransforms: readonly {
		readonly codePosition: number;
		readonly codeCount: number;
		readonly glyphs: readonly number[];
	}[],
	gidToChar: ReadonlyMap<number, string> | undefined,
): string[] {
	const chars = Array.from(text);
	if (!gidToChar || glyphTransforms.length === 0) {
		return chars;
	}

	const mapGlyphs = (glyphs: readonly number[], fallbackChars: readonly string[]): string[] =>
		glyphs.map((gid, index) => gidToChar.get(gid) ?? fallbackChars[index] ?? "");

	// 常见情况：单个从 0 开始的 CGTransform 覆盖整段文字
	// 包括 TextCode 少字符（如 "合" 对 [2622, 3]）或 TextCode 多插入空格（如 28 字符含 1 空格对 27 个字形）
	if (glyphTransforms.length === 1) {
		const transform = glyphTransforms[0];
		if (transform && transform.codePosition === 0 && transform.glyphs.length > 0) {
			if (chars.length <= transform.codeCount) {
				return mapGlyphs(transform.glyphs, chars);
			}
			const nonSpace = chars.filter((ch) => ch.trim().length > 0);
			if (nonSpace.length === transform.glyphs.length) {
				return mapGlyphs(transform.glyphs, nonSpace);
			}
		}
	}

	// 一般情况：按 codePosition 顺序用 Glyphs 替换对应字符区间
	const sorted = [...glyphTransforms].sort((a, b) => a.codePosition - b.codePosition);
	const result: string[] = [];
	let cursor = 0;
	for (const transform of sorted) {
		const start = Math.max(cursor, transform.codePosition);
		while (cursor < start && cursor < chars.length) {
			const ch = chars[cursor];
			if (ch !== undefined) {
				result.push(ch);
			}
			cursor += 1;
		}
		const replaced = chars.slice(start, start + transform.codeCount);
		result.push(...mapGlyphs(transform.glyphs, replaced));
		cursor = Math.max(cursor, transform.codePosition + transform.codeCount);
	}
	while (cursor < chars.length) {
		const ch = chars[cursor];
		if (ch !== undefined) {
			result.push(ch);
		}
		cursor += 1;
	}
	return result;
}

/**
 * 把文字对象拆成逐字的位置。
 *
 * OFD 给出的是每个字符相对前一个字符的偏移量（DeltaX / DeltaY），所以要从第一个字符出发累加。
 * 偏移量的条数应当等于「字符数 - 1」。如果不够，就沿用最后一个偏移量；完全没有时按「一个字宽」处理
 * （字号乘 1——中文正好是一个字宽，英文会偏宽，但总比所有字符叠在一起强）。
 */
function buildTextChars(
	unit: OfdTextObject,
	gidToChar: ReadonlyMap<number, string> | undefined,
): readonly TextChar[] {
	const chars: TextChar[] = [];
	for (const code of unit.textCodes) {
		let x = code.x ?? 0;
		let y = code.y ?? 0;
		// 按码点（或内嵌字体的 CGTransform 字形序列）展开
		const glyphs = expandCodeGlyphs(code.text, code.glyphTransforms, gidToChar);
		const deltaX = code.deltaX;
		const deltaY = code.deltaY;
		// 偏移量不够时沿用最后一个；连一个都没有时按下一条规则定步长
		const lastDeltaX = deltaX?.[deltaX.length - 1] ?? unit.fontSize;
		const lastDeltaY = deltaY?.[deltaY.length - 1] ?? 0;
		for (let index = 0; index < glyphs.length; index += 1) {
			const glyph = glyphs[index];
			if (glyph === undefined || glyph === "\r" || glyph === "\n") {
				continue;
			}
			// 只给了一种偏移量时，另一个方向不推进：
			//   - 竖排文字（只给 DeltaY）不能额外横向挪「一个字宽」，否则每个字都斜着错开；
			//   - 横排文字（只给 DeltaX）同理不能纵向挪。
			// 两种都没给时才按「一个字宽」横向排（中文正好一个字宽，是唯一能猜的情况）。
			const stepX =
				deltaX !== undefined
					? (deltaX[index] ?? lastDeltaX)
					: deltaY === undefined
						? unit.fontSize
						: 0;
			const stepY = deltaY !== undefined ? (deltaY[index] ?? lastDeltaY) : 0;
			chars.push({ x, y, text: glyph });
			x += stepX;
			y += stepY;
		}
	}
	return chars;
}

function emitText(unit: OfdTextObject, frame: Frame, out: DrawOp[]): void {
	// 字体：页面、模板页、注释里的图元已经登记过资源链；复合图元和图案里的没有，直接按 ID 查当前资源链
	const font = frame.doc.fontOf(unit) ?? frame.resources.font(unit.fontId);
	// 仅对携带内嵌字体文件的字体启用 CGTransform 字形展开（系统字体的 GID 与原内嵌字体无关）
	const gidToChar = font && font.files.length > 0 ? frame.doc.glyphCharsOf(font) : undefined;
	const chars = buildTextChars(unit, gidToChar);
	if (chars.length === 0) {
		return;
	}
	const opacity = opacityOf(unit, frame);
	// 完全透明的文字画不出来，直接跳过
	if (opacity <= 0) {
		return;
	}
	const matrix = matrixOfUnit(frame, unit.boundary, unit.ctm);
	const attrs = resolveStrokeAttrs(unit, frame.resources, frame.layerDrawParamId);
	const origin = originOfUnit(frame, unit.boundary);
	// 文字的颜色默认值与路径相反：填充色默认黑，描边色默认透明（也就是不描边）。
	// 所以只有「明确写了不填充、又不描边」的文字才画不出来
	const fillPaint = unit.fill
		? (visiblePaint(buildPaint(unit.fillColor ?? attrs.fillPaint, frame, origin)) ?? BLACK_PAINT)
		: undefined;
	const strokePaint = unit.stroke
		? (visiblePaint(buildPaint(unit.strokeColor ?? attrs.strokePaint, frame, origin)) ??
			BLACK_PAINT)
		: undefined;
	if (!fillPaint && !strokePaint) {
		return;
	}
	const fontSize = Number.isFinite(unit.fontSize) && unit.fontSize > 0 ? unit.fontSize : 1;
	out.push(
		compact({
			op: "text" as const,
			id: unit.id,
			opacity,
			clip: buildClip(unit.clips, frame, unit.boundary),
			source: frame.source,
			matrix,
			fontSize,
			font,
			hScale: unit.hScale,
			readDirection: unit.readDirection,
			charDirection: unit.charDirection,
			weight: unit.weight,
			italic: unit.italic,
			// 文字的填充色默认黑
			fill: fillPaint ?? BLACK_PAINT,
			stroke: strokePaint ? buildObjectStroke(strokePaint, attrs) : undefined,
			chars,
		}),
	);
}

/**
 * 图片对象可以用的图片资源，按尝试顺序：先是用到的图片，然后是替代图片。
 * 原图片在包里读不出来时，后端会接着尝试替代图片。
 */
function imageMedias(unit: OfdImageObject, frame: Frame): readonly OfdMediaResource[] {
	const medias: OfdMediaResource[] = [];
	for (const resourceId of [unit.resourceId, unit.substitutionId]) {
		if (resourceId === undefined) {
			continue;
		}
		const media = frame.resources.media(resourceId);
		if (media && !medias.includes(media)) {
			medias.push(media);
		}
	}
	return medias;
}

function emitImage(unit: OfdImageObject, frame: Frame, out: DrawOp[]): void {
	const opacity = opacityOf(unit, frame);
	// 完全透明的图片画不出来，直接跳过
	if (opacity <= 0) {
		return;
	}
	const matrix = matrixOfUnit(frame, unit.boundary, unit.ctm);
	const clip = buildClip(unit.clips, frame, unit.boundary);
	// 图片的内容是「单位正方形」，由 matrix 把它映射到页面上。
	// 图片蒙版（ImageMask）极少出现，本库不支持镂空效果，按普通图片处理。
	out.push(
		compact({
			op: "image" as const,
			id: unit.id,
			opacity,
			clip,
			source: frame.source,
			matrix,
			image: { kind: "object" as const, object: unit, medias: imageMedias(unit, frame) },
		}),
	);

	// 图片边框：画在单位正方形的四条边上。圆角半径、线宽都是图像单元坐标系里的值，随 CTM 一起缩放
	const border = unit.border;
	if (!border || !(border.width > 0)) {
		return;
	}
	const attrs = resolveStrokeAttrs(unit, frame.resources, frame.layerDrawParamId);
	const paint =
		visiblePaint(buildPaint(border.borderColor, frame, originOfUnit(frame, unit.boundary))) ??
		BLACK_PAINT;
	const commands = toPageSpace(
		roundedRectCommands(0, 0, 1, 1, border.horizontalCornerRadius, border.verticalCornerRadius),
		matrix,
	);
	out.push(
		compact({
			op: "path" as const,
			id: unit.id,
			opacity,
			clip,
			source: frame.source,
			commands,
			fillRule: "NonZero" as const,
			stroke: buildStroke(
				paint,
				{
					lineWidth: border.width,
					join: attrs.join,
					cap: attrs.cap,
					miterLimit: DEFAULT_MITER_LIMIT,
					dashOffset: border.dashOffset ?? 0,
					dashPattern: border.dashPattern ?? [],
				},
				strokeScale(matrix, frame),
			),
		}),
	);
}

/** 复合对象：把它引用的内容就地展开，展开出来的图元继承复合对象的透明度和裁剪 */
function emitComposite(unit: OfdCompositeObject, frame: Frame, out: DrawOp[]): void {
	const resource = frame.resources.composite(unit.resourceId);
	// 找不到引用的复合图元，或者嵌套太深（多半是循环引用）：跳过
	if (!resource || frame.depth >= MAX_COMPOSITE_DEPTH) {
		return;
	}
	const inner: DrawOp[] = [];
	buildOps(
		resource.content,
		{
			...frame,
			// 复合图元内容的坐标以它自己的左上角为原点，先经过复合对象的 CTM，再落到复合对象的 Boundary 左上角。
			// 注意 multiply 的约定是「左边的先应用」，所以这里的顺序与普通图元完全一样
			origin: matrixOfUnit(frame, unit.boundary, unit.ctm),
			opacity: opacityOf(unit, frame),
			depth: frame.depth + 1,
		},
		inner,
	);
	if (inner.length === 0) {
		return;
	}
	const clip = buildClip(unit.clips, frame, unit.boundary);
	if (!clip) {
		out.push(...inner);
		return;
	}
	// 复合对象自己带裁剪：把展开出来的内容包成一组，裁剪加在这一组上
	const group: GroupOp = compact({
		op: "group" as const,
		id: unit.id,
		opacity: 1,
		clip,
		source: frame.source,
		ops: inner,
	});
	out.push(group);
}

/** 遍历一组页面内容，生成绘制指令 */
function buildOps(content: readonly OfdPageContent[], frame: Frame, out: DrawOp[]): void {
	for (const node of content) {
		switch (node.kind) {
			case "block":
				buildOps(node.children, frame, out);
				break;
			case "layer":
				// 图层可以带一个绘制参数，给图层里没有指定绘制参数的图元用
				buildOps(
					node.children,
					{ ...frame, layerDrawParamId: node.drawParamId ?? frame.layerDrawParamId },
					out,
				);
				break;
			case "path":
				if (node.visible) {
					emitPath(node, frame, out);
				}
				break;
			case "text":
				if (node.visible) {
					emitText(node, frame, out);
				}
				break;
			case "image":
				if (node.visible) {
					emitImage(node, frame, out);
				}
				break;
			case "composite":
				if (node.visible) {
					emitComposite(node, frame, out);
				}
				break;
		}
	}
}

// ---------------------------------------------------------------------------
// 页面级组装
// ---------------------------------------------------------------------------

/** 把页面上的印章追加到绘制指令里 */
async function appendSeals(
	seals: readonly OfdSealPlacement[],
	base: Frame,
	out: DrawOp[],
): Promise<void> {
	for (const seal of seals) {
		const appearance = seal.appearance;
		const boundary = seal.boundary;
		if (!appearance || !boundary) {
			continue;
		}
		// 骑缝章：Clip 是相对于印章左上角的裁剪范围
		const clipRect = seal.clip;
		const clip =
			clipRect && clipRect.width > 0 && clipRect.height > 0
				? rectClip(
						boundary.x + clipRect.x,
						boundary.y + clipRect.y,
						clipRect.width,
						clipRect.height,
					)
				: undefined;
		const clipRegions = clip ? [clip] : undefined;

		if (appearance.kind === "bitmap") {
			// 位图印章：先把单位正方形缩放到 Boundary 的大小，再平移到 Boundary 的位置
			// （multiply 的约定是「左边的先应用」）
			out.push(
				compact({
					op: "image" as const,
					id: seal.id,
					opacity: 1,
					clip: clipRegions,
					source: "seal" as const,
					matrix: multiply(
						scaling(boundary.width, boundary.height),
						translation(boundary.x, boundary.y),
					),
					image: { kind: "bytes" as const, bytes: appearance.bytes, format: appearance.format },
				}),
			);
			continue;
		}

		// 嵌套 OFD 印章：先把那个小 OFD 的第一页变成绘制指令，再整体缩放、平移到印章的位置
		const nested = await appearance.loadDocument();
		const nestedPage = nested?.pages[0];
		if (!nestedPage) {
			continue;
		}
		const nestedList = await buildPageDisplayList(nested, nestedPage, {
			annotations: false,
			seals: false,
			scaleStrokeWithCtm: base.scaleStroke,
		});
		if (nestedList.ops.length === 0) {
			continue;
		}
		// 印章的 Boundary 就是小 OFD 第一页的物理区域。按先后顺序：
		//   ① 把那一页平移到原点 → ② 缩放到 Boundary 的大小 → ③ 平移到 Boundary 的位置
		// （multiply 的约定是「左边的先应用」，所以书写的顺序就是执行的顺序）
		const box = nestedPage.area.physicalBox;
		const scaleX = box.width > 0 ? boundary.width / box.width : 1;
		const scaleY = box.height > 0 ? boundary.height / box.height : 1;
		const matrix = multiply(
			multiply(translation(-box.x, -box.y), scaling(scaleX, scaleY)),
			translation(boundary.x, boundary.y),
		);
		const group: GroupOp = compact({
			op: "group" as const,
			id: seal.id,
			opacity: 1,
			clip: clipRegions,
			source: "seal" as const,
			ops: mapOps(nestedList.ops, matrix),
		});
		out.push(group);
	}
}

/**
 * 生成一页的绘制指令。
 *
 * @param doc 文档对象
 * @param page 要生成的页面
 * @param options 选项，例如转 PDF 时可以用 seals: false 排除印章
 */
export async function buildPageDisplayList(
	doc: OfdDocument,
	page: OfdPage,
	options: DisplayListOptions = {},
): Promise<DisplayList> {
	const base: Frame = {
		doc,
		resources: page.resources,
		origin: IDENTITY,
		layerDrawParamId: undefined,
		source: "content",
		opacity: 1,
		scaleStroke: options.scaleStrokeWithCtm !== false,
		depth: 0,
	};

	// 模板页分「背景」和「前景」两种，分别画在正文的下面和上面
	const background: DrawOp[] = [];
	const foreground: DrawOp[] = [];
	if (options.templates !== false) {
		for (const ref of page.templates) {
			const template = doc.templatePages.get(ref.templateId);
			if (!template) {
				continue;
			}
			buildOps(
				template.content,
				{ ...base, resources: template.resources, source: "template" },
				ref.zOrder === "Foreground" ? foreground : background,
			);
		}
	}

	const content: DrawOp[] = [];
	buildOps(page.content, base, content);

	const ops: DrawOp[] = [...background, ...content, ...foreground];

	if (options.annotations !== false) {
		for (const annotation of page.annotations) {
			const appearance = annotation.appearance;
			if (!appearance || appearance.content.length === 0) {
				continue;
			}
			// 注释外观里的图元坐标，以外观 Boundary 的左上角为原点。
			// 注释没有自己的资源，其中引用的绘制参数、颜色空间、字体都到所属页面的资源里去找
			const boundary = appearance.boundary;
			buildOps(
				appearance.content,
				{
					...base,
					source: "annotation",
					origin: boundary ? translation(boundary.x, boundary.y) : IDENTITY,
				},
				ops,
			);
		}
	}

	if (options.seals !== false) {
		await appendSeals(page.seals, base, ops);
	}

	const box = page.area.physicalBox;
	return { page, width: box.width, height: box.height, offsetX: box.x, offsetY: box.y, ops };
}

/**
 * 按绘制顺序访问所有绘制指令，包括分组里的指令和图案填充的平铺单元里的指令。
 * 后端在绘制之前可以用它把需要用到的图片、字体一次性收集起来。
 */
export function forEachDrawOp(ops: readonly DrawOp[], visit: (op: DrawOp) => void): void {
	for (const op of ops) {
		visit(op);
		switch (op.op) {
			case "group":
				forEachDrawOp(op.ops, visit);
				break;
			case "path":
			case "text":
				forEachCellOp(op.fill, visit);
				if (op.stroke) {
					forEachCellOp(op.stroke.paint, visit);
				}
				break;
			default:
				break;
		}
	}
}

/** 如果是一种图案填充，访问它平铺单元里的指令 */
function forEachCellOp(paint: DisplayPaint | undefined, visit: (op: DrawOp) => void): void {
	if (paint?.kind === "pattern") {
		forEachDrawOp(paint.cellOps, visit);
	}
}
