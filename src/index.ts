/**
 * OFD（GB/T 33190-2016）解析、SVG 渲染与文字提取的入口。
 *
 * 三类功能各自独立，按需 import：
 *
 *   1. 解析。`parseOfd` 把 OFD 文件的字节变成 `OfdDocument`；
 *      文档对象上有页面、图元、签章、注释、附件、标引等全部结构化数据。
 *
 *   2. 渲染。`renderPageSvg` / `renderDocumentSvg` 把页面画成独立的 SVG 字符串，
 *      可以直接放进网页显示；`buildPageDisplayList` 给出与渲染完全一致的绘制指令，
 *      供自绘（Canvas / WebGL）或文字级定位使用。
 *
 *   3. 文字提取。`pageText` / `documentText` 取纯文本；`pageTextItems` 给出每段文字的坐标。
 *
 * 转 PDF 在另一个入口：`import { convertToPdf } from "ofd2pdf-ts/pdf"`——
 * 它带着 pdf-lib 和 fontkit 两个较大的依赖，用不到 PDF 的场景不必引入。
 *
 * 文件异常分两类：致命问题抛 `OfdError`（可用 `isOfdError` 判断）；
 * 局部问题（某个图元、某个文件坏了）不抛异常，转为 `OfdWarning` 收集在文档对象上。
 */
// ---- 解析 ----

// ---- 基础工具（矩阵、路径、颜色、基础值解析） ----
export type { ColorSpaceInfo, ColorSpaceType, OfdColor, Rgba } from "./core/color";
export { resolveColor, toCssColor } from "./core/color";
export type { OfdErrorCode as OfdErrorCodeType, OfdErrorOptions } from "./core/errors";
// ---- 错误与告警 ----
export { isOfdError, OfdError, OfdErrorCode } from "./core/errors";
export type { Matrix } from "./core/matrix";
export {
	applyToPoint,
	determinant,
	IDENTITY,
	invert,
	isIdentity,
	multiply,
	multiplyAll,
	parseMatrix,
	rotation,
	scaling,
	translation,
} from "./core/matrix";
export type { PathCommand } from "./core/path";
export { parsePathData, toSvgPathData } from "./core/path";
export type { Box, Point } from "./core/values";
export { parseBoolean, parseBox, parseNumberArray, parsePoint, tokenize } from "./core/values";
export type { OfdWarning, WarningDetails } from "./core/warnings";
export { OfdWarningCode, WarningCollector } from "./core/warnings";
// ---- 绘制指令（自绘或文字级定位用） ----
export {
	buildPageDisplayList,
	type DisplayListOptions,
	forEachDrawOp,
} from "./display/displayList";
export type {
	AxialPaint,
	ClipRegion,
	ClipShape,
	ColorPaint,
	DisplayList,
	DisplayPaint,
	DrawOp,
	ImageOp,
	ObjectStrokeStyle,
	PathOp,
	PatternPaint,
	RadialPaint,
	ShadingStop,
	StrokeStyle,
	TextChar,
	TextOp,
	UnsupportedPaint,
} from "./display/types";
export { OfdDocument, type OfdDocumentData, type TagValue } from "./model/document";
export { EMPTY_RESOURCE_CHAIN, OfdResourceChain } from "./model/resourceChain";
export type {
	OfdAnnotation,
	OfdAttachment,
	OfdBookmark,
	OfdClip,
	OfdClipArea,
	OfdClipPath,
	OfdColorSpaceResource,
	OfdCompositeObject,
	OfdCompositeResource,
	OfdCustomTag,
	OfdDest,
	OfdDocInfo,
	OfdDrawParam,
	OfdFontResource,
	OfdGoto,
	OfdGraphicUnit,
	OfdImageBorder,
	OfdImageMask,
	OfdImageObject,
	OfdLayer,
	OfdMediaResource,
	OfdOutline,
	OfdPage,
	OfdPageArea,
	OfdPageBlock,
	OfdPageContent,
	OfdPaint,
	OfdPathObject,
	OfdSealAppearance,
	OfdSealBitmap,
	OfdSealOfd,
	OfdSealPlacement,
	OfdSignature,
	OfdStampAnnot,
	OfdTagNode,
	OfdTagObjectRef,
	OfdTemplatePage,
	OfdTextCode,
	OfdTextObject,
} from "./model/types";
export { type ParseOptions, parseOfd } from "./parse/parser";
// ---- 渲染相关的公共选项 ----
export type { FontFileFormat, FontInput, FontOptions } from "./render/fonts";
export { fontFamilyStack, normalizeFontName, sniffFontFile } from "./render/fonts";
export type {
	ImageDecoder,
	RenderWarning,
	RenderWarningCode,
	UndecodableImage,
} from "./render/warnings";
// ---- SVG 渲染 ----
export { renderDocumentSvg, renderPageSvg, type SvgPageOptions } from "./svg/svg";
// ---- 文字提取 ----
export { documentText, type OfdTextItem, pageText, pageTextItems } from "./text/extract";
