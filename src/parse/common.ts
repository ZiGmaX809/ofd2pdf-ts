/**
 * 解析图元对象时的公共部分。
 *
 * 文字、路径、图片、复合对象四种图元在 XML 上有一大块相同的属性
 * （ID、Boundary、CTM、线型、透明度、裁剪、动作），统一在这里解析。
 * 另外还包含「填充方式」（纯色 / 渐变 / 图案）的解析，它是 FillColor / StrokeColor 元素的内容。
 *
 * ## 容错原则
 *
 * 标准里写「必填」的属性，真实文件里照样可能缺失或写成非法值。
 * 这里的每个读取函数都遵守同一个约定：
 *   - 值正常 → 返回解析结果；
 *   - 值缺失或非法 → 记一条告警，返回一个合理的默认值，绝不让整份文档解析失败。
 */
import type { OfdColor } from "../core/color";
import { parseAlpha, parseColorChannels } from "../core/color";
import { IDENTITY, type Matrix, parseMatrix } from "../core/matrix";
import { compact } from "../core/object";
import { parsePathData } from "../core/path";
import {
	type Box,
	type Point,
	parseBooleanOr,
	parseBox,
	parseIntegerOr,
	parseNumber,
	parseNumberArray,
	parseNumberOr,
	parsePoint,
} from "../core/values";
import { OfdWarningCode } from "../core/warnings";
import type {
	DestType,
	FillRule,
	LineCap,
	LineJoin,
	OfdAction,
	OfdAxialShading,
	OfdClip,
	OfdClipArea,
	OfdDest,
	OfdGoto,
	OfdGraphicUnitBase,
	OfdPageContent,
	OfdPaint,
	OfdPatternFill,
	OfdRadialShading,
	OfdShadingStop,
	OfdStrokeAttrs,
	OfdTextObject,
	PatternReflectMethod,
	PatternRelativeTo,
	ShadingMapType,
	TextDirection,
} from "../model/types";
import type { XmlElement } from "../package/xmlElement";
import type { ParseContext } from "./context";

/** 所有字段都缺失时使用的矩形：左上角在页面原点，宽高为 0 */
const ZERO_BOX: Box = Object.freeze({ x: 0, y: 0, width: 0, height: 0 });

/** 把空字符串也当作「没写」，方便后面统一用 undefined 表示缺失 */
export function nonEmpty(value: string | undefined): string | undefined {
	return value === undefined || value.trim().length === 0 ? undefined : value;
}

/** parseBox / parsePoint 返回的是 null，这里统一转换成 undefined */
export function toBox(raw: string | undefined): Box | undefined {
	return parseBox(raw) ?? undefined;
}

export function toPoint(raw: string | undefined): Point | undefined {
	return parsePoint(raw) ?? undefined;
}

// ---------------------------------------------------------------------------
// 枚举类属性
// ---------------------------------------------------------------------------

function readLineJoin(raw: string | undefined): LineJoin | undefined {
	const value = raw?.trim().toLowerCase();
	return value === "miter"
		? "Miter"
		: value === "round"
			? "Round"
			: value === "bevel"
				? "Bevel"
				: undefined;
}

function readLineCap(raw: string | undefined): LineCap | undefined {
	const value = raw?.trim().toLowerCase();
	return value === "butt"
		? "Butt"
		: value === "round"
			? "Round"
			: value === "square"
				? "Square"
				: undefined;
}

/** 读填充规则。个别文件写成 EvenOdd / Even-Odd，都认 */
export function readFillRule(raw: string | undefined, fallback: FillRule = "NonZero"): FillRule {
	const value = raw?.replaceAll("-", "").trim().toLowerCase();
	return value === "evenodd" ? "Even-Odd" : value === "nonzero" ? "NonZero" : fallback;
}

/**
 * 读方向类属性（ReadDirection / CharDirection），合法取值是 0、90、180、270。
 * 出现其他数值时四舍五入到最接近的直角，避免渲染出歪掉的字。
 */
export function readDirection(raw: string | undefined, fallback: TextDirection = 0): TextDirection {
	const value = parseNumber(raw);
	if (!Number.isFinite(value)) {
		return fallback;
	}
	const quadrant = ((Math.round(value / 90) % 4) + 4) % 4;
	return (quadrant * 90) as TextDirection;
}

function readMapType(raw: string | undefined): ShadingMapType {
	const value = raw?.trim();
	return value === "Repeat" || value === "Reflect" ? value : "Direct";
}

function readReflectMethod(raw: string | undefined): PatternReflectMethod {
	const value = raw?.trim();
	return value === "X" || value === "Y" || value === "XY" ? value : "None";
}

function readRelativeTo(raw: string | undefined): PatternRelativeTo {
	return raw?.trim().toLowerCase() === "object" ? "Object" : "Page";
}

// ---------------------------------------------------------------------------
// 矩形、矩阵、线型
// ---------------------------------------------------------------------------

/** 读取图元对象的 Boundary。缺失或非法时告警，并按 (0,0,0,0) 处理 */
export function readBoundary(ctx: ParseContext, el: XmlElement, path: string): Box {
	const raw = el.attr("Boundary");
	const box = parseBox(raw);
	if (box) {
		return box;
	}
	const id = nonEmpty(el.attr("ID"));
	ctx.warnings.add(
		OfdWarningCode.InvalidValue,
		`元素 <${el.name}>${id ? `(ID=${id})` : ""} 的 Boundary 属性${raw ? `「${raw}」不合法` : "缺失"}，已按 (0,0,0,0) 处理`,
		compact({ path, objectId: id }),
	);
	return ZERO_BOX;
}

/** 读取 CTM 属性；缺失或非法时为单位矩阵 */
export function readCtm(el: XmlElement, attr = "CTM"): Matrix {
	return parseMatrix(el.attr(attr)) ?? IDENTITY;
}

/** 读取线型属性（图元对象和 DrawParam 共用同一组属性名） */
export function readStrokeAttrs(el: XmlElement): OfdStrokeAttrs {
	const rawWidth = nonEmpty(el.attr("LineWidth"));
	const rawMiter = nonEmpty(el.attr("MiterLimit"));
	const rawDashOffset = nonEmpty(el.attr("DashOffset"));
	const rawDashPattern = nonEmpty(el.attr("DashPattern"));
	const dashPattern = rawDashPattern ? parseNumberArray(rawDashPattern) : undefined;
	return compact({
		lineWidth: rawWidth ? parseNumber(rawWidth) : undefined,
		join: readLineJoin(el.attr("Join")),
		cap: readLineCap(el.attr("Cap")),
		miterLimit: rawMiter ? parseNumber(rawMiter) : undefined,
		dashOffset: rawDashOffset ? parseNumber(rawDashOffset) : undefined,
		dashPattern:
			dashPattern && dashPattern.length > 0 && dashPattern.some((value) => value > 0)
				? dashPattern
				: undefined,
	});
}

// ---------------------------------------------------------------------------
// 颜色与填充方式
// ---------------------------------------------------------------------------

/**
 * 解析一个「颜色元素」（FillColor / StrokeColor / Color）上的颜色属性。
 * 元素上没有任何颜色信息时返回空对象，表示「各通道取 0」。
 */
export function parseColorAttrs(el: XmlElement): OfdColor {
	const value = parseColorChannels(el.attr("Value"));
	const rawIndex = nonEmpty(el.attr("Index"));
	return compact({
		value: value.length > 0 ? value : undefined,
		index: rawIndex ? parseNumber(rawIndex) : undefined,
		// 没写 Alpha 就保持 undefined（渲染时按 255 处理），避免把「没写」和「写了 255」混为一谈
		alpha: el.hasAttr("Alpha") ? parseAlpha(el.attr("Alpha")) : undefined,
		colorSpaceId: nonEmpty(el.attr("ColorSpace")),
	});
}

/** 解析渐变里的色标序列 */
function parseShadingStops(el: XmlElement): OfdShadingStop[] {
	const stops: OfdShadingStop[] = [];
	for (const segment of el.all("Segment")) {
		const colorEl = segment.child("Color");
		stops.push({
			position: parseNumberOr(segment.attr("Position"), 0),
			color: colorEl ? parseColorAttrs(colorEl) : {},
		});
	}
	return stops;
}

/**
 * 解析图案填充（Pattern）。
 * 平铺单元（CellContent）里是一组普通的图元，所以需要借助外部传入的图元解析函数；
 * 用「传回调」的方式是为了让模块之间的依赖保持单向（见 graphicUnits.ts 末尾的说明）。
 */
function parsePattern(
	el: XmlElement,
	deps: GraphicUnitDeps,
	ctx: ParseContext,
	path: string,
): OfdPatternFill {
	const width = parseNumberOr(el.attr("Width"), 0);
	const height = parseNumberOr(el.attr("Height"), 0);
	const cell = el.child("CellContent");
	return {
		kind: "pattern",
		width,
		height,
		// XStep / YStep 未写时等于单元尺寸（单元之间不留空隙）
		xStep: parseNumberOr(el.attr("XStep"), width),
		yStep: parseNumberOr(el.attr("YStep"), height),
		reflectMethod: readReflectMethod(el.attr("ReflectMethod")),
		relativeTo: readRelativeTo(el.attr("RelativeTo")),
		ctm: readCtm(el),
		content: cell ? deps.parseContent(cell, ctx, path) : [],
	};
}

/**
 * 解析填充方式。
 *
 * FillColor / StrokeColor 元素有两种形态：
 *   - 纯色：颜色写在它自己的属性上，例如 `<ofd:FillColor Value="255 0 0"/>`；
 *   - 渐变 / 图案：它自己不带颜色，内容是一个 AxialShd、RadialShd 或 Pattern 子元素。
 * 一个色标也没有的渐变没法画，此时退回成纯色（取 FillColor 元素自身的属性）。
 */
export function parsePaint(
	el: XmlElement | undefined,
	ctx: ParseContext,
	path: string,
	deps: GraphicUnitDeps,
): OfdPaint | undefined {
	if (!el) {
		return undefined;
	}
	const axial = el.child("AxialShd");
	if (axial) {
		const stops = parseShadingStops(axial);
		if (stops.length > 0) {
			const shading: OfdAxialShading = {
				kind: "axial",
				mapType: readMapType(axial.attr("MapType")),
				mapUnit: parseNumberOr(axial.attr("MapUnit"), 1),
				extend: parseIntegerOr(axial.attr("Extend"), 0),
				startPoint: toPoint(axial.attr("StartPoint")) ?? { x: 0, y: 0 },
				endPoint: toPoint(axial.attr("EndPoint")) ?? { x: 0, y: 0 },
				stops,
			};
			return shading;
		}
	}
	const radial = el.child("RadialShd");
	if (radial) {
		const stops = parseShadingStops(radial);
		if (stops.length > 0) {
			const shading: OfdRadialShading = {
				kind: "radial",
				mapType: readMapType(radial.attr("MapType")),
				mapUnit: parseNumberOr(radial.attr("MapUnit"), 1),
				extend: parseIntegerOr(radial.attr("Extend"), 0),
				startPoint: toPoint(radial.attr("StartPoint")) ?? { x: 0, y: 0 },
				endPoint: toPoint(radial.attr("EndPoint")) ?? { x: 0, y: 0 },
				startRadius: parseNumberOr(radial.attr("StartRadius"), 0),
				endRadius: parseNumberOr(radial.attr("EndRadius"), 0),
				stops,
			};
			return shading;
		}
	}
	const pattern = el.child("Pattern");
	if (pattern) {
		return parsePattern(pattern, deps, ctx, path);
	}
	// GouraudShd（三角面片着色）、LaBShd（LaB 色彩空间渐变）在真实文件里几乎没有，本库不支持
	const unsupported = el.children.find((child) => {
		const name = child.name.toLowerCase();
		return name.endsWith("shd") && name !== "axialshd" && name !== "radialshd";
	});
	if (unsupported) {
		return { kind: "unsupported", type: unsupported.name };
	}
	return { kind: "color", color: parseColorAttrs(el) };
}

// ---------------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------------

const DEST_TYPES: readonly DestType[] = ["XYZ", "Fit", "FitH", "FitV", "FitR", "FitB"];

/** 读跳转目标的定位方式；无法识别时返回 undefined（渲染器按 XYZ 处理） */
function readDestType(raw: string | undefined): DestType | undefined {
	return DEST_TYPES.find((type) => type === raw);
}

function parseDest(el: XmlElement): OfdDest {
	const zoom = nonEmpty(el.attr("Zoom"));
	return compact({
		type: readDestType(nonEmpty(el.attr("Type"))),
		pageId: nonEmpty(el.attr("PageID")) ?? nonEmpty(el.attr("PageRef")),
		left: toNumberOrUndefined(el.attr("Left")),
		top: toNumberOrUndefined(el.attr("Top")),
		right: toNumberOrUndefined(el.attr("Right")),
		bottom: toNumberOrUndefined(el.attr("Bottom")),
		zoom: zoom ? parseNumber(zoom) : undefined,
	});
}

function toNumberOrUndefined(raw: string | undefined): number | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const value = parseNumber(raw);
	return Number.isFinite(value) ? value : undefined;
}

/**
 * 解析 Actions 元素里的全部动作。
 * 结构：`<ofd:Actions><ofd:Action Event="CLICK"><ofd:Goto><ofd:Dest .../></ofd:Goto></ofd:Action></ofd:Actions>`
 */
export function parseActions(el: XmlElement | undefined): readonly OfdAction[] | undefined {
	if (!el) {
		return undefined;
	}
	const actions: OfdAction[] = [];
	for (const actionEl of el.all("Action")) {
		const gotoEl = actionEl.child("Goto");
		let goto: OfdGoto | undefined;
		if (gotoEl) {
			const destEl = gotoEl.child("Dest");
			goto = compact({
				dest: destEl ? parseDest(destEl) : undefined,
				// 书签跳转：Bookmark 属性指向书签 ID
				bookmark: nonEmpty(gotoEl.attr("Bookmark")),
				pageId: nonEmpty(gotoEl.attr("PageRef")) ?? nonEmpty(gotoEl.attr("PageID")),
			});
		}
		// 外部链接：标准写法是 URI 子元素，个别文件写成 URI 属性
		const uriEl = actionEl.child("URI");
		const uri = nonEmpty(uriEl?.text) ?? nonEmpty(actionEl.attr("URI"));
		actions.push(compact({ event: nonEmpty(actionEl.attr("Event")), goto, uri }));
	}
	return actions.length > 0 ? actions : undefined;
}

// ---------------------------------------------------------------------------
// 裁剪
// ---------------------------------------------------------------------------

/**
 * 解析一个裁剪区域（Area）。
 * 坐标约定见 OfdClipArea 的注释。
 */
function parseClipArea(
	areaEl: XmlElement,
	ctx: ParseContext,
	path: string,
	deps: GraphicUnitDeps,
): OfdClipArea | undefined {
	const ctm = readCtm(areaEl);
	const pathEl = areaEl.child("Path");
	if (pathEl) {
		const dataEl = pathEl.child("AbbreviatedData");
		const data = dataEl ? dataEl.text : nonEmpty(pathEl.attr("AbbreviatedData"));
		const parsed = parsePathData(data);
		if (parsed.issues.length > 0 || parsed.commands.length === 0) {
			ctx.warnings.add(
				OfdWarningCode.InvalidValue,
				`裁剪区域的路径数据有问题（${parsed.issues.length} 处），该裁剪可能不准确`,
				{ path },
			);
		}
		return {
			ctm,
			path: {
				boundary: readBoundary(ctx, pathEl, path),
				ctm: readCtm(pathEl),
				commands: parsed.commands,
			},
		};
	}
	const textEl = areaEl.child("Text");
	if (textEl) {
		const text = deps.parseTextObject(textEl, ctx, path);
		if (text) {
			return { ctm, text };
		}
	}
	ctx.warnings.add(OfdWarningCode.InvalidValue, "裁剪区域 Area 里既没有 Path 也没有 Text，已忽略", {
		path,
	});
	return undefined;
}

/**
 * 解析图元对象上的 Clips 元素。
 *
 * 标准结构：`Clips > Clip > Area > Path > AbbreviatedData`。
 * 个别文件少写了 Clip 这一层（Area 直接挂在 Clips 下），这里一并兼容。
 */
export function parseClips(
	clipsEl: XmlElement | undefined,
	ctx: ParseContext,
	path: string,
	deps: GraphicUnitDeps,
): readonly OfdClip[] | undefined {
	if (!clipsEl) {
		return undefined;
	}
	const clipEls = clipsEl.all("Clip");
	const groups = clipEls.length > 0 ? clipEls : [clipsEl];
	const clips: OfdClip[] = [];
	for (const group of groups) {
		const areas: OfdClipArea[] = [];
		for (const areaEl of group.all("Area")) {
			const area = parseClipArea(areaEl, ctx, path, deps);
			if (area) {
				areas.push(area);
			}
		}
		if (areas.length > 0) {
			clips.push({ areas });
		}
	}
	return clips.length > 0 ? clips : undefined;
}

// ---------------------------------------------------------------------------
// 图元对象的公共属性
// ---------------------------------------------------------------------------

/**
 * 图元对象公共属性的解析依赖项。
 * 和 parsePaint、parseClips 一样通过参数传入，原因相同：避免模块之间循环 import。
 */
export interface GraphicUnitDeps {
	parseContent: (
		container: XmlElement | undefined,
		ctx: ParseContext,
		path: string,
	) => readonly OfdPageContent[];
	parseTextObject: (el: XmlElement, ctx: ParseContext, path: string) => OfdTextObject;
}

/** 解析四种图元对象共有的那部分属性 */
export function readGraphicUnitBase(
	el: XmlElement,
	ctx: ParseContext,
	path: string,
	deps: GraphicUnitDeps,
): OfdGraphicUnitBase {
	const alphaRaw = el.attr("Alpha");
	// kind 先随便给一个占位值，各个具体的解析函数会用各自的 kind 覆盖它。
	// as const 是为了让 TypeScript 保留字面量类型，而不是把它放宽成 string。
	return compact({
		kind: "path" as const,
		...readStrokeAttrs(el),
		id: nonEmpty(el.attr("ID")),
		attrs: el.attrs,
		boundary: readBoundary(ctx, el, path),
		ctm: readCtm(el),
		drawParamId: nonEmpty(el.attr("DrawParam")),
		alpha: alphaRaw === undefined ? 255 : parseAlpha(alphaRaw),
		blendMode: nonEmpty(el.attr("BlendMode")),
		visible: parseBooleanOr(el.attr("Visible"), true),
		clips: parseClips(el.child("Clips"), ctx, path, deps),
		actions: parseActions(el.child("Actions")),
	});
}
