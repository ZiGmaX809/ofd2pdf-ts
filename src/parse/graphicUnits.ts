/**
 * 图元对象与容器的解析：文字、路径、图片、复合对象，以及图层（Layer）和页块（PageBlock）。
 *
 * 页面内容的组织结构（标准 8.1 / 8.4）：
 *
 *   Page
 *    └─ Content                  页面内容
 *        ├─ Layer                图层：一组图元
 *        │   ├─ TextObject       文字
 *        │   ├─ PathObject       路径
 *        │   ├─ ImageObject      图片
 *        │   ├─ CompositeObject  复合对象（引用资源里预先定义好的一组图元）
 *        │   └─ PageBlock        页块：图元的分组，可以嵌套
 *        └─ ...（图元也可以不经过 Layer / PageBlock，直接放在 Content 下）
 *
 * 这个函数族只负责「XML → 类型化对象」，涉及到的数值一律原样保留：
 * 坐标不换算、样式不解析、资源不查找，这些都留到绘制阶段。
 */
import { scaleFactors } from "../core/matrix";
import { compact } from "../core/object";
import { parsePathData } from "../core/path";
import { parseBooleanOr, parseNumber, parseNumberArray, parseNumberOr } from "../core/values";
import { OfdWarningCode } from "../core/warnings";
import type {
	LayerType,
	OfdCompositeObject,
	OfdGlyphTransform,
	OfdGraphicUnitBase,
	OfdImageBorder,
	OfdImageMask,
	OfdImageObject,
	OfdLayer,
	OfdPageBlock,
	OfdPageContent,
	OfdPathObject,
	OfdTextCode,
	OfdTextObject,
} from "../model/types";
import { XmlElement } from "../package/xmlElement";
import {
	type GraphicUnitDeps,
	nonEmpty,
	parsePaint,
	readDirection,
	readFillRule,
	readGraphicUnitBase,
} from "./common";
import type { ParseContext } from "./context";

// ---------------------------------------------------------------------------
// 文字
// ---------------------------------------------------------------------------

/** 生成告警时常用的「对象标识」前缀，例如 "(ID=12) " */
function objectLabel(base: OfdGraphicUnitBase): string {
	return base.id ? `(ID=${base.id})` : "";
}

/**
 * 读取字号 Size。
 * 标准规定必填，但个别文件不写。缺失时只能估一个：
 *   - CTM 带有明显放大（倍数大于 2）：按最常见的写法 Size="1" 配 CTM 放大处理；
 *   - 否则：按「文字外接矩形的高度约为字号的 1.25 倍」反推。
 */
function readFontSize(
	el: XmlElement,
	ctx: ParseContext,
	path: string,
	base: OfdGraphicUnitBase,
): number {
	const raw = nonEmpty(el.attr("Size"));
	const value = raw ? parseNumber(raw) : Number.NaN;
	if (Number.isFinite(value) && value > 0) {
		return value;
	}
	const factors = scaleFactors(base.ctm);
	const fallback = factors.sx > 2 || factors.sy > 2 ? 1 : Math.max(base.boundary.height * 0.8, 1);
	ctx.warnings.add(
		OfdWarningCode.InvalidValue,
		`文字对象${objectLabel(base)} 的 Size 属性${raw ? `「${raw}」不合法` : "缺失"}，已按 ${fallback.toFixed(3)} 估算`,
		compact({ path, objectId: base.id }),
	);
	return fallback;
}

/**
 * 解析 TextCode 序列。
 *
 * 标准（表 26）：X、Y、DeltaX、DeltaY 都是可选的，缺省时继承「上一个 TextCode」的值。
 * 所以必须带着状态按顺序处理，不能每个 TextCode 各解析各的。
 * glyphTransforms 挂在文字对象上，对所有 TextCode 生效，这里给每一份都带上，
 * 渲染时就不用再回头去找所属的文字对象。
 */
function parseTextCodes(
	el: XmlElement,
	glyphTransforms: readonly OfdGlyphTransform[],
): readonly OfdTextCode[] {
	const codes: OfdTextCode[] = [];
	let lastX: number | undefined;
	let lastY: number | undefined;
	let lastDeltaX: readonly number[] | undefined;
	let lastDeltaY: readonly number[] | undefined;
	for (const codeEl of el.all("TextCode")) {
		const rawX = nonEmpty(codeEl.attr("X"));
		const rawY = nonEmpty(codeEl.attr("Y"));
		const parsedX = rawX ? parseNumber(rawX) : Number.NaN;
		const parsedY = rawY ? parseNumber(rawY) : Number.NaN;
		const x = Number.isFinite(parsedX) ? parsedX : lastX;
		const y = Number.isFinite(parsedY) ? parsedY : lastY;
		const rawDeltaX = nonEmpty(codeEl.attr("DeltaX"));
		const rawDeltaY = nonEmpty(codeEl.attr("DeltaY"));
		const deltaX = rawDeltaX ? parseNumberArray(rawDeltaX) : lastDeltaX;
		const deltaY = rawDeltaY ? parseNumberArray(rawDeltaY) : lastDeltaY;
		lastX = x;
		lastY = y;
		lastDeltaX = deltaX;
		lastDeltaY = deltaY;
		codes.push(compact({ x, y, deltaX, deltaY, text: codeEl.text, glyphTransforms }));
	}
	return codes;
}

/** 解析字形变换（CGTransform）：一段连续字符 → 对应的字形编号 */
function parseGlyphTransforms(el: XmlElement): readonly OfdGlyphTransform[] {
	const transforms: OfdGlyphTransform[] = [];
	for (const transformEl of el.all("CGTransform")) {
		const glyphsEl = transformEl.child("Glyphs");
		const glyphs = parseNumberArray(glyphsEl ? glyphsEl.text : transformEl.text);
		if (glyphs.length === 0) {
			continue;
		}
		transforms.push({
			codePosition: parseNumberOr(transformEl.attr("CodePosition"), 0),
			codeCount: parseNumberOr(transformEl.attr("CodeCount"), glyphs.length),
			glyphs,
		});
	}
	return transforms;
}

/** 解析文字图元 */
export function parseTextObject(el: XmlElement, ctx: ParseContext, path: string): OfdTextObject {
	const base = readGraphicUnitBase(el, ctx, path, DEPS);
	// 字体引用：标准写法是 Font 属性；个别老文件写成 CGTransform 属性
	const fontId = nonEmpty(el.attr("Font")) ?? nonEmpty(el.attr("CGTransform"));
	if (!fontId) {
		ctx.warnings.add(
			OfdWarningCode.InvalidValue,
			`文字对象${objectLabel(base)} 没有指定字体（Font 属性缺失），将使用默认字体`,
			compact({ path, objectId: base.id }),
		);
	}
	// 登记这个字体「被用到了」：它引用的字体文件如果不在包里，解析结束时才决定要不要告警
	// （没被任何文字引用的字体缺文件不影响显示，不报；见 resourceUse.ts）
	ctx.resourceUse.useFont(fontId);
	const glyphTransforms = parseGlyphTransforms(el);
	return compact({
		...base,
		kind: "text" as const,
		fontId,
		fontSize: readFontSize(el, ctx, path, base),
		// 默认值与路径正好相反（标准对两种对象的规定就是相反的）：
		// 文字默认「填充、不描边」。真实文件里绝大多数文字都不写这两个属性
		// （65 个样本的 8112 个文字对象里有 8073 个没写 Fill），按错默认值会让整页文字消失
		fill: parseBooleanOr(el.attr("Fill"), true),
		stroke: parseBooleanOr(el.attr("Stroke"), false),
		rule: readFillRule(el.attr("Rule")),
		hScale: parseNumberOr(el.attr("HScale"), 1),
		readDirection: readDirection(el.attr("ReadDirection")),
		charDirection: readDirection(el.attr("CharDirection")),
		weight: parseNumberOr(el.attr("Weight"), 400),
		italic: parseBooleanOr(el.attr("Italic"), false),
		fillColor: parsePaint(el.child("FillColor"), ctx, path, DEPS),
		strokeColor: parsePaint(el.child("StrokeColor"), ctx, path, DEPS),
		glyphTransforms,
		textCodes: parseTextCodes(el, glyphTransforms),
	});
}

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

/** 解析路径图元 */
export function parsePathObject(el: XmlElement, ctx: ParseContext, path: string): OfdPathObject {
	const base = readGraphicUnitBase(el, ctx, path, DEPS);
	// 路径数据：标准是子元素 AbbreviatedData，个别文件写成同名属性
	const dataEl = el.child("AbbreviatedData");
	const data = dataEl ? dataEl.text : nonEmpty(el.attr("AbbreviatedData"));
	const parsed = parsePathData(data);
	if (parsed.issues.length > 0) {
		ctx.warnings.add(
			OfdWarningCode.InvalidValue,
			`路径对象${objectLabel(base)} 的路径数据有 ${parsed.issues.length} 处无法识别，已跳过这些片段：${parsed.issues[0] ?? ""}`,
			compact({ path, objectId: base.id }),
		);
	} else if (parsed.commands.length === 0) {
		ctx.warnings.add(
			OfdWarningCode.InvalidValue,
			`路径对象${objectLabel(base)} 没有路径数据，不会画出任何内容`,
			compact({ path, objectId: base.id }),
		);
	}
	return compact({
		...base,
		kind: "path" as const,
		// 路径默认「描边、不填充」：只写了路径数据的对象，按标准画成一条线
		fill: parseBooleanOr(el.attr("Fill"), false),
		stroke: parseBooleanOr(el.attr("Stroke"), true),
		rule: readFillRule(el.attr("Rule")),
		fillColor: parsePaint(el.child("FillColor"), ctx, path, DEPS),
		strokeColor: parsePaint(el.child("StrokeColor"), ctx, path, DEPS),
		commands: parsed.commands,
		pathIssues: parsed.issues.length,
	});
}

// ---------------------------------------------------------------------------
// 图片
// ---------------------------------------------------------------------------

/** 解析图片边框。标准是 Border 子元素；个别文件写成 Border 属性（三个数：宽、水平圆角、垂直圆角） */
function parseImageBorder(
	el: XmlElement,
	ctx: ParseContext,
	path: string,
): OfdImageBorder | undefined {
	const borderEl = el.child("Border");
	if (!borderEl) {
		const raw = nonEmpty(el.attr("Border"));
		if (!raw) {
			return undefined;
		}
		const [width = 0, horizontalCornerRadius = 0, verticalCornerRadius = 0] = parseNumberArray(raw);
		return { width, horizontalCornerRadius, verticalCornerRadius };
	}
	const patternEl = borderEl.child("DashPattern");
	const rawPattern = patternEl ? patternEl.text : nonEmpty(borderEl.attr("DashPattern"));
	const dashPattern = rawPattern ? parseNumberArray(rawPattern) : undefined;
	const rawDashOffset = nonEmpty(borderEl.attr("DashOffset"));
	return compact({
		width: parseNumberOr(borderEl.attr("Width"), 0),
		horizontalCornerRadius: parseNumberOr(borderEl.attr("HorizontalCornerRadius"), 0),
		verticalCornerRadius: parseNumberOr(borderEl.attr("VerticalCornerRadius"), 0),
		dashOffset: rawDashOffset ? parseNumber(rawDashOffset) : undefined,
		dashPattern: dashPattern && dashPattern.length > 0 ? dashPattern : undefined,
		borderColor: parsePaint(borderEl.child("BorderColor"), ctx, path, DEPS),
	});
}

/** 解析图片蒙版 */
function parseImageMask(el: XmlElement, ctx: ParseContext, path: string): OfdImageMask | undefined {
	const maskEl = el.child("ImageMask");
	if (!maskEl) {
		return undefined;
	}
	const optionalNumber = (attr: string): number | undefined => {
		const raw = nonEmpty(maskEl.attr(attr));
		return raw ? parseNumber(raw) : undefined;
	};
	return compact({
		imageId: nonEmpty(maskEl.attr("ImageID")),
		expansions: optionalNumber("Expansions"),
		startX: optionalNumber("StartX"),
		startY: optionalNumber("StartY"),
		width: optionalNumber("Width"),
		height: optionalNumber("Height"),
		fillColor: parsePaint(maskEl.child("FillColor"), ctx, path, DEPS),
	});
}

/** 解析图片图元 */
export function parseImageObject(el: XmlElement, ctx: ParseContext, path: string): OfdImageObject {
	const base = readGraphicUnitBase(el, ctx, path, DEPS);
	const resourceId = nonEmpty(el.attr("ResourceID"));
	if (!resourceId) {
		ctx.warnings.add(
			OfdWarningCode.InvalidValue,
			`图片对象${objectLabel(base)} 没有指定资源（ResourceID 属性缺失），无法显示`,
			compact({ path, objectId: base.id }),
		);
	}
	// 登记这个图片资源「被用到了」，理由同文字图元处的 useFont（见 resourceUse.ts）
	ctx.resourceUse.useMedia(resourceId);
	return compact({
		...base,
		kind: "image" as const,
		resourceId,
		substitutionId: nonEmpty(el.attr("Substitution")),
		imageMask: parseImageMask(el, ctx, path),
		border: parseImageBorder(el, ctx, path),
	});
}

// ---------------------------------------------------------------------------
// 复合对象
// ---------------------------------------------------------------------------

/** 解析复合对象图元 */
export function parseCompositeObject(
	el: XmlElement,
	ctx: ParseContext,
	path: string,
): OfdCompositeObject {
	const base = readGraphicUnitBase(el, ctx, path, DEPS);
	const resourceId = nonEmpty(el.attr("ResourceID"));
	if (!resourceId) {
		ctx.warnings.add(
			OfdWarningCode.InvalidValue,
			`复合对象${objectLabel(base)} 没有指定资源（ResourceID 属性缺失），无法显示`,
			compact({ path, objectId: base.id }),
		);
	}
	return compact({ ...base, kind: "composite" as const, resourceId });
}

// ---------------------------------------------------------------------------
// 容器
// ---------------------------------------------------------------------------

/** 解析页块：图元的分组容器 */
function parsePageBlock(el: XmlElement, ctx: ParseContext, path: string): OfdPageBlock {
	return compact({
		kind: "block" as const,
		id: nonEmpty(el.attr("ID")),
		attrs: el.attrs,
		children: parseContent(el, ctx, path),
	});
}

/** 读图层类型：Body（正文）、Background（背景）、Foreground（前景），默认 Body */
function readLayerType(raw: string | undefined): LayerType {
	const value = raw?.trim().toLowerCase();
	return value === "background" ? "Background" : value === "foreground" ? "Foreground" : "Body";
}

/** 解析图层 */
function parseLayer(el: XmlElement, ctx: ParseContext, path: string): OfdLayer {
	return compact({
		kind: "layer" as const,
		id: nonEmpty(el.attr("ID")),
		type: readLayerType(el.attr("Type")),
		text: nonEmpty(el.child("Text")?.text) ?? nonEmpty(el.attr("Text")),
		drawParamId: nonEmpty(el.attr("DrawParam")),
		children: parseContent(el, ctx, path),
	});
}

/** 属于「页面内容」的元素名（统一小写） */
const CONTENT_ELEMENT_NAMES = new Set([
	"textobject",
	"pathobject",
	"imageobject",
	"compositeobject",
	"pageblock",
	"layer",
]);

/**
 * 解析一个容器元素（Content、Layer、PageBlock、CellContent 等）里的全部内容。
 * 不认识的子元素直接忽略——它们要么是 Actions 这类非绘制内容，要么是标准之外的东西。
 */
export function parseContent(
	container: XmlElement | undefined,
	ctx: ParseContext,
	path: string,
): readonly OfdPageContent[] {
	if (!container) {
		return [];
	}
	const result: OfdPageContent[] = [];
	for (const child of container.children) {
		switch (child.name.toLowerCase()) {
			case "textobject":
				result.push(parseTextObject(child, ctx, path));
				break;
			case "pathobject":
				result.push(parsePathObject(child, ctx, path));
				break;
			case "imageobject":
				result.push(parseImageObject(child, ctx, path));
				break;
			case "compositeobject":
				result.push(parseCompositeObject(child, ctx, path));
				break;
			case "pageblock":
				result.push(parsePageBlock(child, ctx, path));
				break;
			case "layer":
				result.push(parseLayer(child, ctx, path));
				break;
			default:
				break;
		}
	}
	return result;
}

/**
 * 从「页面内容文档」的根元素里取出要绘制的内容。
 *
 * 标准结构是根元素下有一个 Content 子元素；但真实文件里有变体需要兼容：
 * 图元没有包在 Content 里，而是直接挂在根元素下（与 PageRes、Template 等混在一起）。
 * 这时只挑出属于页面内容的那些子元素。
 */
export function parsePageRootContent(
	root: XmlElement,
	ctx: ParseContext,
	path: string,
): readonly OfdPageContent[] {
	const content = root.child("Content");
	if (content) {
		return parseContent(content, ctx, path);
	}
	const nodes = root.children.filter((child) =>
		CONTENT_ELEMENT_NAMES.has(child.name.toLowerCase()),
	);
	return nodes.length === 0
		? []
		: parseContent(new XmlElement(root.name, new Map(), nodes), ctx, path);
}

/**
 * 本模块内部的解析函数互相引用：readGraphicUnitBase 解析填充、裁剪时需要回调
 * 「解析内容」「解析文字对象」，而这两个函数就定义在本文件里，所以打包成一个对象传回去。
 * 用「传回调」而不是在两个模块之间互相 import，是为了让依赖方向始终是单向的。
 */
const DEPS: GraphicUnitDeps = {
	parseContent: (container, ctx, path) => parseContent(container, ctx, path),
	parseTextObject: (el, ctx, path) => parseTextObject(el, ctx, path),
};
