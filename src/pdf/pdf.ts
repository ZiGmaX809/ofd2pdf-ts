/**
 * PDF 转换后端：把 OFD 文档的每一页画进一个新的 PDF 文档（基于 pdf-lib）。
 *
 * ## 为什么直接写 PDF 操作符
 *
 * pdf-lib 的高层绘图接口（drawLine / drawRectangle / drawSvgPath）只覆盖最简单的情况，
 * 而版式文档必须用到裁剪、渐变、透明度分组、逐字定位的文字，这些它都没有接口。
 * 好在 pdf-lib 把底层的操作符（PDFOperator）、字典、内容流都开放了出来，
 * 所以这个后端的做法是：把绘制指令逐条翻译成 PDF 内容流操作符。
 *
 * ## 坐标系
 *
 * 绘制指令里的几何都在「页面空间」：原点在左上角，x 向右，y 向下，单位毫米（见 display/types.ts）。
 * PDF 的坐标原点在左下角、y 向上、单位是磅（1 磅 = 1/72 英寸）。
 * 这里没有逐点换算，而是在每页内容流的开头用一个 cm 统一变换：
 *
 *     q  S 0 0 -S  -ox·S  (oy+h)·S  cm        （S = 72 / 25.4，即 1 毫米等于多少磅）
 *
 * 它同时完成三件事：毫米 → 磅、y 轴翻转、把页面物理区域的左上角平移到原点。
 * 之后所有坐标、线宽、渐变位置都可以原样使用毫米值。
 *
 * 需要特殊处理的只有文字和图案：
 *   - 文字：PDF 的字形是按 y 向上定义的，而现在的用户空间是 y 向下。
 *     所以文字矩阵（Tm）里要先做一个上下翻转，字形才是正立的；
 *   - 图案：PDF 规定图案空间相对的是「默认用户空间」，不受 cm 影响。
 *     所以每个图案自己的 Matrix 里要带上毫米 → 磅的缩放。
 *
 * ## 字体
 *
 * PDF 必须把字体程序嵌进文件，不能像 SVG 那样「交给系统字体显示」。取字体的顺序：
 *   1. 文字对象引用的、文件内嵌的字体；
 *   2. 调用方给的兜底字体（fallbackFont）；
 *   3. 纯拉丁字符的文字用 PDF 标准字体：等宽声明用 Courier、无衬线声明用 Helvetica，
 *      其余用 Times；latinFont 可强制指定。
 * 三者都没有时这段文字写不进 PDF。这种情况会直接报错，而不是悄悄生成一份缺字的 PDF。
 * 内嵌字体嵌不进 PDF、或者它缺这段文字里的个别字时，这段文字同样改用第 2、3 项，并给出告警。
 *
 * 因为要按「整份文档用到的字」裁剪字体（见 fontSubset.ts），一份文档的转换分四步：
 *   ① 生成所有页面的绘制指令 → ② 给每段文字选定字体、统计每个字体要画哪些字
 *   → ③ 裁剪并嵌入字体 → ④ 并行写入各个页面。
 * 不能像以前那样每页边画边嵌字体：那样裁剪时还不知道别的页面要画什么字。
 *
 * ## 这个模块不做什么
 *
 * 不做签章验证，也不把 OFD 的数字签名带到 PDF 里（PDF 的签名体系与 OFD 不通用）。
 */
import fontkit, { type Font } from "@pdf-lib/fontkit";
import pdfLib, {
	type PDFDict,
	type PDFDocument,
	type PDFFont,
	type PDFHexString,
	type PDFImage,
	type PDFName,
	type PDFObject,
	type PDFOperator,
	type PDFPage,
	type PDFRef,
} from "pdf-lib";
import { toBytes } from "../core/bytes";
import { blendColors, type Rgba, WHITE } from "../core/color";
import { OfdError, OfdErrorCode } from "../core/errors";
import { fontPostscriptName } from "../core/fontName";
import { fontHasOutlines, makeCffCharsetIdentity } from "../core/fontRepair";
import { IDENTITY, type Matrix, multiply, rotation, scaling, translation } from "../core/matrix";
import { type PathCommand, toSvgPathData } from "../core/path";
import { sniffFormat } from "../core/sniff";
import { roundTo } from "../core/values";
import {
	buildPageDisplayList,
	type DisplayListOptions,
	forEachDrawOp,
} from "../display/displayList";
import type {
	AxialPaint,
	ClipRegion,
	DisplayList,
	DisplayPaint,
	DrawOp,
	GroupOp,
	ImageOp,
	PathOp,
	PatternPaint,
	RadialPaint,
	ShadingStop,
	StrokeStyle,
	TextOp,
} from "../display/types";
import type { OfdDocument } from "../model/document";
import type { OfdFontResource, OfdPage } from "../model/types";
import { type ParseOptions, parseOfd } from "../parse/parser";
import { loadBuiltinFont } from "../render/builtinFont";
import { extractFaceFromCollection } from "../render/fontCollection";
import {
	type FontFileFormat,
	type FontOptions,
	isEmbeddableFont,
	sniffFontFile,
} from "../render/fonts";
import { bmpToPng, gifToPng, isPdfSupportedImage, jbig2ToPng } from "../render/images";
import {
	type RenderOptionsBase,
	type RenderWarningCode,
	RenderWarningSink,
} from "../render/warnings";
import { subsetFont } from "./fontSubset";
// fontkit 处理「连字、上下文替换」这类排版特性时，需要 regenerator 编译出来的代码，
// 运行时依赖一个叫 regeneratorRuntime 的全局对象，但它自己发布的构建里没有带上，
// 用到时会抛出 "regeneratorRuntime is not defined"。这是上游的缺陷，这里把运行时补上。
// 写成「只为副作用」的导入是安全的：regenerator-runtime 自己的 package.json 里声明了 sideEffects，
// 打包工具不会因为本库声明了 sideEffects: false 就把这行导入删掉
import "regenerator-runtime/runtime.js";

/** PDF 转换的选项 */
export interface PdfConvertOptions extends DisplayListOptions, FontOptions, RenderOptionsBase {
	/**
	 * 没有传 fallbackFont 时，是否使用包里内置的宋体（Noto Serif CJK SC 的 GB2312 子集）来写缺字体的文字。
	 * 默认 true——绝大多数电子发票不内嵌字体，内置字体让「装上就能导出 PDF」成立。
	 * 设为 false 后行为与旧版一致：没有 fallbackFont 时，这类文字没有可用字体，转换报错。
	 */
	readonly builtinFont?: boolean;
	/**
	 * 纯英文数字用哪种字体，默认 "auto"：
	 *   - "auto"：声明等宽字体（Courier New 等）时用 Courier（必须等宽，否则宽字母会重叠），
	 *     声明无衬线字体（Arial、黑体等）时用 Helvetica，其余（宋体、楷体、未声明等）用 Times；
	 *   - "times" / "helvetica" / "courier"：忽略声明，纯英文数字一律用这一款 PDF 标准字体。
	 * 注意：声明为等宽字体的文字是按固定字宽逐字定位的，强制用 Times 这类比例字体会出现重叠。
	 * 传了 fallbackFont 时，纯英文数字在 "auto" 下仍用 fallbackFont；显式指定本选项则本选项优先。
	 */
	readonly latinFont?: "auto" | "times" | "helvetica" | "courier";
	/** 是否把 OFD 的文档信息（标题、作者、主题、关键字、时间）写进 PDF 的属性里，默认 true */
	readonly metadata?: boolean;
	/** 覆盖 PDF 属性里的「生成程序」字段，默认是本库的名字 */
	readonly producer?: string;
}

/** 传入 OFD 文件的字节直接转换时的选项 */
export interface ConvertOptions {
	/** 解析选项 */
	readonly parse?: ParseOptions;
	/** 转 PDF 的选项 */
	readonly pdf?: PdfConvertOptions;
}

/** 1 毫米等于多少磅 */
const MM_TO_PT = 72 / 25.4;

/** 模拟粗体时的描边宽度，按字号的比例 */
const FAUX_BOLD_WIDTH = 0.03;

/** 模拟斜体时的倾斜程度（横向错切量） */
const FAUX_ITALIC_SKEW = Math.tan((12 * Math.PI) / 180);

/** 判断「相邻两个字是不是自然衔接」时允许的位置误差，按字号的比例 */
const ADVANCE_TOLERANCE = 0.02;

/** 非内嵌替代字体：字宽超出相邻字距该比例时触发水平压缩防叠加 */
const OVERFLOW_TOLERANCE = 1.03;

/** 触发防叠加压缩时保留一点字符间隙（占可用间距的比例），避免相邻字形紧贴粘连 */
const FIT_PADDING = 0.96;

/** 防叠加压缩的最小水平缩放下限，防止异常重复坐标把字形压成一条线 */
const MIN_FIT_SCALE = 0.35;

/**
 * 判断拉丁字母是否按「半角紧排」（如 Windows 宋体 SimSun 的 0.50 em 等宽）布局的间距阈值：
 * 比例字体里大部分大写字母宽度在 0.67~1.05 em，间距低于 0.65 em 时必然叠加。
 */
const TIGHT_LATIN_RATIO = 0.65;

/** 文字用的上下翻转矩阵。PDF 的字形按 y 向上定义，翻转之后在 y 向下的页面空间里才是正立的 */
const FLIP_Y: Matrix = { a: 1, b: 0, c: 0, d: -1, e: 0, f: 0 };

/** 图片用的上下翻转矩阵。PDF 的 Image XObject 以 (0, 1) 为顶部、(0, 0) 为底部，需先翻转再映射到页面空间 */
const FLIP_IMAGE: Matrix = { a: 1, b: 0, c: 0, d: -1, e: 0, f: 1 };

/**
 * 一段文字的「字体来源」——决定它最终用哪个字体文件：
 *   - 文字对象自己引用的、文件里内嵌的字体：直接用那个字体资源对象作键；
 *   - 下面几个常量：调用方给的兜底字体、只含拉丁字符的 PDF 标准字体（三种）。
 */
type FontKey = OfdFontResource | "fallback" | "latin-serif" | "latin-sans" | "latin-mono";

/** 字体来源：调用方给的兜底字体（没给时是包里内置的宋体） */
const FALLBACK: FontKey = "fallback";

/** 字体来源：PDF 标准字体里带衬线的那款（Times Roman） */
const LATIN_SERIF = "latin-serif";
/** 字体来源：PDF 标准字体里不带衬线的那款（Helvetica） */
const LATIN_SANS = "latin-sans";
/** 字体来源：PDF 标准字体里的等宽那款（Courier） */
const LATIN_MONO = "latin-mono";

/** 三种 PDF 标准字体；写页面时按这个顺序检查有没有用到 */
const LATIN_KEYS = [LATIN_SERIF, LATIN_SANS, LATIN_MONO] as const;
type LatinKey = (typeof LATIN_KEYS)[number];

/** 这个字体来源是不是「文件里内嵌的字体」 */
function isOwnFont(key: FontKey): key is OfdFontResource {
	// 内嵌字体用资源对象作键，另外几个来源都是字符串常量
	return typeof key !== "string";
}

/**
 * 纯拉丁文字用哪种 PDF 标准字体：
 *   - 声明等宽字体（Courier New、Consolas…）→ Courier。这类文字是按固定字宽（0.6em）
 *     逐字定位的，必须用等宽字体；换成 Times 后 M、G 这些宽字母会压到下一个字上；
 *   - 声明无衬线字体（Arial、黑体、雅黑…）→ Helvetica（与 Arial 宽度、字形接近）；
 *   - 其余（宋体、仿宋、楷体、Times 系、没写字体）→ undefined，由调用方用 Times。
 * 调用方还可以用 latinFont 选项强制指定，见 PdfConvertOptions。
 */
function latinStandardKey(textOp: TextOp): LatinKey | undefined {
	const resource = textOp.font;
	if (!resource) {
		return undefined;
	}
	const names = `${resource.fontName} ${resource.familyName ?? ""}`.toLowerCase();
	if (
		["courier", "consolas", "monaco", "monospace", "mono", "等宽"].some((hint) =>
			names.includes(hint),
		)
	) {
		return LATIN_MONO;
	}
	if (
		[
			"arial",
			"helvetica",
			"calibri",
			"segoe",
			"verdana",
			"tahoma",
			"gothic",
			"din",
			"sans",
			"黑体",
			"黑體",
			"雅黑",
			"等线",
			"等線",
			"苹方",
			"pingfang",
			"heiti",
		].some((hint) => names.includes(hint))
	) {
		return LATIN_SANS;
	}
	if (
		["times", "georgia", "garamond", "palatino", "cambria", "serif"].some((hint) =>
			names.includes(hint),
		) &&
		!["notoserif", "sourcehanserif", "思源宋体", "思源宋體"].some((cjk) =>
			names.replace(/\s+/g, "").includes(cjk),
		)
	) {
		return LATIN_SERIF;
	}
	// 中文字体（宋体、仿宋、楷体等）或认不出来的字体名：返回 undefined，由调用方按字距决定 Times 或 Courier
	return undefined;
}

/**
 * 说明一个嵌入不了的字体文件是什么格式，用在告警和报错信息里。
 * 能嵌入的只有 TrueType 和 OpenType 两种，这里列的都是其余情况。
 */
function describeUnusableFont(format: FontFileFormat): string {
	switch (format) {
		case "collection":
			return "字体集合文件（.ttc，一个文件里装了多个字体）";
		case "bare-cff":
			return "裸 CFF 格式的字体（没有 TrueType / OpenType 容器）";
		case "unknown":
			return "无法识别的格式";
		default:
			return "PDF 嵌入不支持的字体格式";
	}
}

/** 线端点的样式：PDF 里用数字表示 */
const LINE_CAP: Readonly<Record<string, number>> = { Butt: 0, Round: 1, Square: 2 };
/** 线连接处的样式：PDF 里用数字表示 */
const LINE_JOIN: Readonly<Record<string, number>> = { Miter: 0, Round: 1, Bevel: 2 };

// ---------------------------------------------------------------------------
// 操作符与字典的小工具
// ---------------------------------------------------------------------------

/**
 * pdf-lib 的大部分构建里，操作符名是普通字符串；个别构建里是 PDFName 对象。
 * 这里看它自己的常量表是哪种，就按哪种传，两种构建都能正常工作。
 */
const OPERATOR_NAMES_ARE_STRINGS =
	typeof (pdfLib.PDFOperatorNames as unknown as Record<string, unknown>).BeginText === "string";

/** 生成一个 PDF 操作符。参数可以是 PDF 对象，也可以是按 PDF 语法写好的字符串（例如虚线的 "[1 2]"） */
function operator(name: string, args: readonly (PDFObject | string)[] = []): PDFOperator {
	const operatorName = OPERATOR_NAMES_ARE_STRINGS ? name : pdfLib.PDFName.of(name);
	return pdfLib.PDFOperator.of(operatorName as never, [...args] as never);
}

/**
 * 生成一个「名字 + 若干数字」的操作符。
 * 数字先保留 4 位小数：pdf-lib 会原样输出浮点数，不处理的话内容流里会出现十几位的小数。
 */
function op(name: string, ...args: number[]): PDFOperator {
	return operator(
		name,
		args.map((value) => pdfLib.PDFNumber.of(roundTo(value, 4))),
	);
}

/** 生成一个带矩阵参数的操作符（cm、Tm） */
function opMatrix(name: string, matrix: Matrix): PDFOperator {
	return op(name, matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
}

/** 生成一个带资源名的操作符（gs、Do、Tf、scn） */
function opName(name: string, ...names: PDFName[]): PDFOperator {
	return operator(name, names);
}

/** 把颜色写成分量在 0~1 之间的三元组（PDF 的 rg / RG 操作符用） */
function rgbComponents(color: Rgba): [number, number, number] {
	return [color.r / 255, color.g / 255, color.b / 255];
}

/** 把数字夹到 0~1 */
function clamp01(value: number): number {
	return Math.min(Math.max(value, 0), 1);
}

/** 文字是不是只含 PDF 标准字体（WinAnsi 编码）能表示的字符。
 * 包括拉丁字母、数字、常用标点，以及几个常用符号（引号、破折号、省略号、欧元符号）。
 */
function isLatinText(text: string): boolean {
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const printableLatin1 = code <= 0xff && !(code >= 0x80 && code <= 0x9f);
		const commonSymbol =
			code === 0x20ac ||
			(code >= 0x2013 && code <= 0x2014) ||
			(code >= 0x2018 && code <= 0x201d) ||
			code === 0x2026;
		if (!printableLatin1 && !commonSymbol) {
			return false;
		}
	}
	return true;
}

/** 单个字符是否为基本 ASCII 可打印字符（用于中英混排时切分连续的英文/数字片段） */
function isAsciiPrintable(text: string): boolean {
	if (text.length !== 1) {
		return false;
	}
	const code = text.charCodeAt(0);
	return code >= 0x20 && code <= 0x7e;
}

/** 是否为在比例字体里容易超出 0.50 em 的宽拉丁字母（除 I 以外的大写字母及小写 m/w） */
function isWideLatinLetter(text: string): boolean {
	return /^[A-HJ-Zmw]$/.test(text);
}

/** 按 latinFont 选项取对应的 PDF 标准字体键；"auto" 或未指定时返回 undefined */
function forcedLatinKey(latinFont: PdfConvertOptions["latinFont"]): LatinKey | undefined {
	if (latinFont === undefined || latinFont === "auto") {
		return undefined;
	}
	return latinFont === "times" ? LATIN_SERIF : latinFont === "courier" ? LATIN_MONO : LATIN_SANS;
}

/**
 * 找出文字对象中所有连续的 ASCII 子串区间（去掉首尾空白，且至少含 1 个英文字母或数字）。
 * 用于中英混排的替代字体场景，把「Q/BUDEQIANZHUAN不得签转」里的英文段单独拆出。
 */
function asciiSegmentsOf(textOp: TextOp): Array<{ start: number; end: number }> {
	const chars = textOp.chars;
	const segments: Array<{ start: number; end: number }> = [];
	let index = 0;
	while (index < chars.length) {
		if (!isAsciiPrintable(chars[index]?.text ?? "")) {
			index += 1;
			continue;
		}
		let start = index;
		while (index < chars.length && isAsciiPrintable(chars[index]?.text ?? "")) {
			index += 1;
		}
		let end = index;
		// 去掉子串首尾的空白，避免把中英文之间的空格并进英文段
		while (start < end && (chars[start]?.text ?? "").trim() === "") {
			start += 1;
		}
		while (end > start && (chars[end - 1]?.text ?? "").trim() === "") {
			end -= 1;
		}
		if (start < end) {
			let hasAlphaNum = false;
			for (let i = start; i < end; i += 1) {
				if (/[A-Za-z0-9]/.test(chars[i]?.text ?? "")) {
					hasAlphaNum = true;
					break;
				}
			}
			if (hasAlphaNum) {
				segments.push({ start, end });
			}
		}
	}
	return segments;
}

/**
 * 判断 [start, end) 区间里的英文是否按「半角紧排」（如 Windows 宋体 0.50 em）定位：
 * 含至少一个英文字母，且存在宽字母与同一行下一字符的间距小于字号的 65%。
 */
function hasTightLatinSpacing(textOp: TextOp, start: number, end: number): boolean {
	const chars = textOp.chars;
	let hasLetter = false;
	for (let i = start; i < end; i += 1) {
		if (/[A-Za-z]/.test(chars[i]?.text ?? "")) {
			hasLetter = true;
			break;
		}
	}
	if (!hasLetter) {
		return false;
	}
	const tolerance = textOp.fontSize * ADVANCE_TOLERANCE;
	const tightLimit = textOp.fontSize * textOp.hScale * TIGHT_LATIN_RATIO;
	for (let i = start; i < end - 1; i += 1) {
		const current = chars[i];
		const next = chars[i + 1];
		if (!current || !next) {
			continue;
		}
		if (!isWideLatinLetter(current.text)) {
			continue;
		}
		const dx = next.x - current.x;
		if (Math.abs(next.y - current.y) <= tolerance && dx > 0 && dx < tightLimit) {
			return true;
		}
	}
	return false;
}

/** 解析 OFD 文档信息里的时间（例如 "2021-07-23" 或 "2021-07-23 10:20:30"）；解析不了时返回 undefined */
function parseDate(value: string | undefined): Date | undefined {
	if (!value) {
		return undefined;
	}
	const date = new Date(value.replace(" ", "T"));
	return Number.isNaN(date.getTime()) ? undefined : date;
}

// ---------------------------------------------------------------------------
// 内容流的「写入目标」
// ---------------------------------------------------------------------------

/**
 * 内容流的一个写入目标。有三种：
 *   - 页面本身；
 *   - 透明度分组的表单对象（Form XObject）；
 *   - 图案填充的平铺单元。
 * 每种目标都有自己的 Resources 字典（字体、图片、透明度、图案都登记在里面）和操作符列表。
 */
interface Target {
	readonly operators: PDFOperator[];
	readonly resources: PDFDict;
	/**
	 * 图案空间 → 「默认用户空间」的变换。
	 * 页面目标是「毫米 → 磅」（因为页面开头的 cm 不作用于图案）；其余目标是单位矩阵。
	 */
	readonly patternMatrix: Matrix;
	/** 这个目标的范围（毫米，页面空间）：表单对象的 BBox 要用 */
	readonly box: readonly [number, number, number, number];
	/** 各类资源已经分配到的编号 */
	readonly counters: Record<string, number>;
	/** 已经创建过的透明度状态（ExtGState），按参数缓存 */
	readonly extGStates: Map<string, PDFName>;
	/** 已经登记过的字体 */
	readonly fonts: Map<PDFFont, PDFName>;
	/** 已经登记过的图片 */
	readonly images: Map<PDFImage, PDFName>;
	/** 已经创建过的图案，按填充方式对象缓存（同一种填充既用来填充又用来描边时不重复创建） */
	readonly patterns: Map<DisplayPaint, { fill?: PDFName; stroke?: PDFName }>;
}

function newTarget(
	resources: PDFDict,
	patternMatrix: Matrix,
	box: readonly [number, number, number, number],
): Target {
	return {
		operators: [],
		resources,
		patternMatrix,
		box,
		counters: {},
		extGStates: new Map(),
		fonts: new Map(),
		images: new Map(),
		patterns: new Map(),
	};
}

/** 一段文字编码成内容流用的形式之后的结果 */
interface EncodedText {
	/** 字形编号串（Identity-H 编码：每个字形编号 2 个字节） */
	readonly hex: PDFHexString;
	/** 这段文字实际编出了几个字形。字体里没有的空白字符不编（见 encodeGlyphIds），所以可能比字符数少，甚至为 0 */
	readonly glyphCount: number;
	/** 这段文字里有没有字体画不出来的字（写进内容流的是 0 号字形，见 #actualTextOp） */
	readonly hasMissing: boolean;
}

/** 一段文字最终使用的字体 */
interface TextFont {
	/** 嵌入 PDF 的字体：量字宽、往页面资源里登记用 */
	readonly font: PDFFont;
	/**
	 * 把一段文字编码成 PDF 内容流里的字形编号串。
	 * 自己嵌入的字体按「字符 → 字形编号」逐字查字符表（见 encodeGlyphIds）；PDF 标准字体用它自带的编码
	 */
	readonly encode: (text: string) => EncodedText;
	/**
	 * 文字层（ToUnicode）的数据：字形编号 → 文档里用这个字形写的字符（码点）。
	 * 写页面的过程中由 encode 逐字记下来，页面全部写完之后统一生成（见 toUnicodeCMap）。
	 * PDF 标准字体没有这一项：它的编码就是 ASCII / Latin-1，pdf-lib 自带的文字层已经够用
	 */
	readonly textLayer: Map<number, readonly number[]> | undefined;
	/** 是不是只含拉丁字符的 PDF 标准字体（它表示不了的字符不能写） */
	readonly latinOnly: boolean;
	/** 是不是文字对象自己引用的那个内嵌字体（决定了粗体、斜体要不要模拟） */
	readonly ownEmbedded: boolean;
	/** 字体里有没有某个字符的字形（按 Unicode 编码问） */
	readonly hasGlyph: (code: number) => boolean;
	/** 单个字符的宽度（字号为 1 时），按字符缓存，避免重复计算 */
	readonly widths: Map<string, number>;
}

/**
 * 一个字符是不是「不需要画出来」的：控制字符（制表符、换行等）和空白字符（各种宽度的空格、零宽字符）。
 * 这些字符字体里本来就不必有字形，判断「缺不缺字」时要把它们排除掉。
 */
function isInvisibleChar(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	return (
		code < 0x20 ||
		(code >= 0x7f && code <= 0xa0) ||
		code === 0x200b ||
		code === 0xfeff ||
		/\s/u.test(char)
	);
}

/**
 * 把一段文字按「字符 → 字形编号」逐字编码（Identity-H 编码：每个字形编号占 2 个字节，写成 4 位十六进制），
 * 同时把「这个字形编号写的是哪个字符」记进 textLayer（生成文字层用，见 toUnicodeCMap）。
 *
 * 不用 pdf-lib 自带的 encodeText，因为它会做连字之类的排版替换（例如把 f 和 i 换成一个连字字形）。
 * OFD 的文字是逐字给出坐标的：连字之后字宽变了，同一段里后面的字会跟着错位；
 * 而且连字字形在字符表里没有对应的字符，从 PDF 里复制出来的文字会缺字。
 *
 * @param textLayer 字形编号 → 码点。同一个字形只记第一次：那通常就是文档里写它的那个字符
 */
function encodeGlyphIds(
	font: Font,
	text: string,
	textLayer: Map<number, readonly number[]>,
): EncodedText {
	let hex = "";
	let glyphCount = 0;
	let hasMissing = false;
	for (const glyph of font.glyphsForString(text)) {
		// 字体里没有的空白字符（例如某种特殊宽度的空格、制表符）查出来是 0 号字形。
		// 这些字符本来就不画，写进内容流反而可能画出「缺字符」的方框，所以跳过
		if (glyph.id === 0 && isInvisibleChar(String.fromCodePoint(glyph.codePoints[0] ?? 0))) {
			continue;
		}
		glyphCount += 1;
		hex += glyph.id.toString(16).padStart(4, "0");
		if (glyph.id === 0) {
			// 画不出来的字写进内容流的都是 0 号字形，文字层没法说明每一个各是哪个字。
			// 统一记成「替换字符」（U+FFFD），表示「这里有个字，但说不清是什么」；真正的文字由 ActualText 带上。
			// （记成其中某一个字的话，不支持 ActualText 的阅读器会把别的缺字都显示成它，误导人）
			hasMissing = true;
			textLayer.set(0, NOTDEF_CODE_POINTS);
		} else if (!textLayer.has(glyph.id)) {
			textLayer.set(glyph.id, glyph.codePoints);
		}
	}
	return { hex: pdfLib.PDFHexString.of(hex), glyphCount, hasMissing };
}

/** 文字层里给 0 号字形记的字符：替换字符 U+FFFD（见 encodeGlyphIds） */
const NOTDEF_CODE_POINTS: readonly number[] = [0xfffd];

/** 一个码点在 ToUnicode 里写的形式：UTF-16BE，每个码元 4 位十六进制（超出基本平面的字符是两个码元） */
function utf16BeHex(codePoint: number): string {
	if (codePoint > 0xffff) {
		const offset = codePoint - 0x10000;
		return utf16BeHex(0xd800 + (offset >> 10)) + utf16BeHex(0xdc00 + (offset & 0x3ff));
	}
	return codePoint.toString(16).padStart(4, "0");
}

/** ToUnicode 里一组（beginbfchar 到 endbfchar 之间）最多放多少条（见 toUnicodeCMap 的说明） */
const BFCHAR_GROUP_SIZE = 100;

/**
 * 生成一个字体的文字层（ToUnicode CMap）：字形编号 → 字符的对照表。
 * 阅读器靠它把 PDF 里的字形编号还原成字符，复制、搜索、提取文字都离不开它。
 *
 * 不用 pdf-lib 自带的，因为它的两处做法在这里不合适：
 *   1. 它给每个字形记的是「字体对照表里码点最小的那个字符」。内嵌字体里一个字形被多个字符对到的情况
 *      很常见（同一个字既有标准码点，又有排版软件自造的私有码点），码点最小的未必是文档里写的那个字，
 *      复制出来就是别的字。这里记的是写字的时候实际用的字符；
 *   2. 它把全部条目放在同一组 bfchar 里。CMap 规范（Adobe 技术说明 #5014、#5099，ToUnicode 沿用）规定
 *      每组最多 100 条，「101 beginbfchar」是不合法的；字多的文档会超出，阅读器多出来的那部分不认。
 *      这里每 100 条分一组。
 *
 * 写出来的格式与 pdf-lib 的一致（参考 PDF 规范 9.10.3「ToUnicode CMaps」）：
 *
 *     /CIDInit /ProcSet findresource begin
 *     12 dict begin
 *     begincmap
 *     …（字体信息、编码范围）…
 *     2 beginbfchar            ← 下面有 2 条
 *     <0001> <0041>             ← 1 号字形是字符 U+0041
 *     <0002> <0042>
 *     endbfchar
 *     endcmap
 *     CMapName currentdict /CMap defineresource pop
 *     end
 *     end
 */
function toUnicodeCMap(textLayer: ReadonlyMap<number, readonly number[]>): string {
	const entries = [...textLayer]
		.sort(([left], [right]) => left - right)
		.map(
			([glyphId, codePoints]) =>
				`<${glyphId.toString(16).padStart(4, "0")}> <${codePoints.map(utf16BeHex).join("")}>`,
		);
	const groups: string[] = [];
	for (let at = 0; at < entries.length; at += BFCHAR_GROUP_SIZE) {
		const group = entries.slice(at, at + BFCHAR_GROUP_SIZE);
		groups.push(`${group.length} beginbfchar\n${group.join("\n")}\nendbfchar`);
	}
	return [
		"/CIDInit /ProcSet findresource begin",
		"12 dict begin",
		"begincmap",
		"/CIDSystemInfo <<",
		"  /Registry (Adobe)",
		"  /Ordering (UCS)",
		"  /Supplement 0",
		">> def",
		"/CMapName /Adobe-Identity-UCS def",
		"/CMapType 2 def",
		"1 begincodespacerange",
		"<0000> <ffff>",
		"endcodespacerange",
		...groups,
		"endcmap",
		"CMapName currentdict /CMap defineresource pop",
		"end",
		"end",
	].join("\n");
}

/**
 * PDF 名字的最大长度（按字节算）。PostScript 的名字最长 127 个字符，PDF 2.0 也规定名字不超过 127 个字节
 */
const PDF_NAME_MAX_LENGTH = 127;

/**
 * 名字后面还要接「-序号」来保证文档内互不相同（见 #tryEmbed），序号最多按 6 位数字算。
 * 这里是留给它的位置；名字本身取到的长度 = 最大长度 − 这个数
 */
const NAME_SERIAL_LENGTH = 7;

/**
 * 取字体的 PostScript 名，整理成能直接当 PDF 名字用的形式；字体里没有、或者读不出来时返回 undefined。
 * PDF 用它作为字体资源的名字（BaseFont），阅读器「文档属性 → 字体」里显示的就是它。
 *
 * 这里不用 fontkit 读：它对「登记成符号编码」的名字记录解不出来，交回来的不是字符串而是原始字节
 * （见 core/fontName.ts 的说明）。
 */
function postscriptNameOf(bytes: Uint8Array): string | undefined {
	// PDF 的名字只能可靠地表示可打印 ASCII：空字节、空格、斜杠这类分隔符和中文都要换掉
	// （PDF 名字里的中文只能按字节转义，阅读器显示出来是乱码）。子集字体名里的加号（ABCDEF+Name）是合法的，保留。
	// 写坏的字体可能带着一条特别长的名字，从开头截到上限为止
	const cleaned = fontPostscriptName(bytes)
		?.replace(/[^\x21-\x7e]/g, "-")
		.replace(/[/#%()[\]<>{}]/g, "-")
		.slice(0, PDF_NAME_MAX_LENGTH - NAME_SERIAL_LENGTH);
	// 整理之后一个字母数字都没剩下（比如名字整体是中文）：这样的名字没有意义，按「没有名字」处理
	return cleaned && /[A-Za-z0-9]/.test(cleaned) ? cleaned : undefined;
}

/** 一页的转换任务：这一页用到的图片、每段文字用的字体，以及当前正在写入的目标 */
interface Job {
	readonly images: ReadonlyMap<ImageOp, PDFImage>;
	readonly fonts: ReadonlyMap<TextOp, TextFont | undefined>;
	target: Target;
}

/**
 * 一页的「字体计划」：第 ② 步算出来、第 ③ 步按内嵌字体的嵌入结果修正过的东西。
 * 写页面时按它把每段文字换成嵌入好的字体（见 pageFonts）。
 */
interface FontPlan {
	/** 这一页（只用来给告警定位）；页面没有建立时为 undefined */
	readonly page: OfdPage | undefined;
	/** 每段文字用的字体来源；undefined 表示没有可用的字体 */
	readonly sources: Map<TextOp, FontKey | undefined>;
}

// ---------------------------------------------------------------------------
// 渐变的颜色函数
// ---------------------------------------------------------------------------

/** 把 JS 字面量转成 PDF 字典所需的最小接口（pdf-lib 的 PDFContext 满足它） */
interface PdfContextLike {
	obj(literal: Record<string, unknown>): PDFObject;
}

/** 一个整理好的色标：位置在 0~1 之间，颜色是不透明的 */
interface NormalizedStop {
	readonly position: number;
	readonly color: [number, number, number];
}

/**
 * 生成渐变的颜色函数。
 *
 * PDF 的渐变（Shading）颜色不能带透明度，所以带透明度的色标先按白色背景折算成不透明的颜色。
 * 多个色标用「拼接函数」（FunctionType 3）表达：相邻两个色标之间是一段线性函数（FunctionType 2）。
 *
 * @returns 一个函数对象；首尾各保证有一个色标
 */
function shadingFunction(context: PdfContextLike, stops: readonly ShadingStop[]): PDFObject {
	const flattened: NormalizedStop[] = stops.map((stop) => ({
		position: clamp01(stop.position),
		color: rgbComponents(stop.rgba.a < 1 ? blendColors(stop.rgba, WHITE) : stop.rgba),
	}));
	// 一个色标都没有（理论上不会出现）：按黑色处理
	if (flattened.length === 0) {
		flattened.push({ position: 0, color: [0, 0, 0] }, { position: 1, color: [0, 0, 0] });
	}
	// 首尾必须各有一个色标，否则两端会出现颜色没有定义的区间
	const firstColor = flattened[0]?.color ?? [0, 0, 0];
	const lastColor = flattened.at(-1)?.color ?? [0, 0, 0];
	if ((flattened[0]?.position ?? 1) > 0) {
		flattened.unshift({ position: 0, color: firstColor });
	}
	if ((flattened.at(-1)?.position ?? 0) < 1) {
		flattened.push({ position: 1, color: lastColor });
	}
	// 首尾色标位置重合：没有渐变可言，整段都是同一个颜色
	if (flattened.length < 2 || flattened[0]?.position === flattened.at(-1)?.position) {
		return context.obj({
			FunctionType: 2,
			Domain: [0, 1],
			C0: firstColor,
			C1: firstColor,
			N: 1,
		});
	}
	const segments: PDFObject[] = [];
	const bounds: number[] = [];
	for (let index = 1; index < flattened.length; index += 1) {
		const from = flattened[index - 1];
		const to = flattened[index];
		if (!from || !to) {
			continue;
		}
		segments.push(
			context.obj({ FunctionType: 2, Domain: [0, 1], C0: from.color, C1: to.color, N: 1 }),
		);
		bounds.push(to.position);
	}
	return context.obj({
		FunctionType: 3,
		Domain: [0, 1],
		Functions: segments,
		// 中间各个色标的位置（首尾两个不用写）
		Bounds: bounds.slice(0, -1),
		// 每一段线性函数都映射到它所在的那一段区间
		Encode: segments.flatMap(() => [0, 1]),
	});
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/**
 * 把一份 OFD 文档转换成 PDF。
 *
 * @param doc 文档对象
 * @param options 转换选项
 * @returns PDF 文件的字节
 * @throws OfdError code 为 UnsupportedFeature：有文字因为找不到可用的字体而无法写入 PDF。
 *         此时请通过 fallbackFont 选项提供一个字体文件
 * @throws OfdError code 为 InvalidArgument：fallbackFont 给的字体文件用不了
 *         （不是单个字体的 TTF / OTF 文件，例如 .ttc 字体集合）
 *
 * @example
 * ```ts
 * const doc = await parseOfd(bytes);
 * // 绝大多数电子发票不内嵌字体，转 PDF 时必须给一个中文字体文件。
 * // 推荐用开源字体（例如思源黑体 SourceHanSansSC-Regular.otf），它只有文档里用到的字会被嵌进 PDF
 * const pdf = await convertToPdf(doc, {
 *   fallbackFont: { family: "思源黑体", data: sourceHanSansBytes },
 * });
 * ```
 */
export async function convertToPdf(
	doc: OfdDocument,
	options: PdfConvertOptions = {},
): Promise<Uint8Array> {
	return new PdfConverter(doc, options, await pdfLib.PDFDocument.create()).convert();
}

/**
 * 把 OFD 文件的字节直接转换成 PDF（解析 + 转换一步完成）。
 * 解析选项放在 parse 里，转换选项放在 pdf 里；告警通过各自的 onWarning 回调接收。
 *
 * @param data OFD 文件的字节
 * @param options 解析选项与转换选项
 * @returns PDF 文件的字节
 */
export async function convertOfdToPdf(
	data: Uint8Array,
	options: ConvertOptions = {},
): Promise<Uint8Array> {
	const doc = await parseOfd(data, options.parse);
	try {
		return await convertToPdf(doc, options.pdf);
	} finally {
		// 调用方拿到的是 PDF 字节，不再需要文档对象，顺手把它占用的内存释放掉
		doc.dispose();
	}
}

// ---------------------------------------------------------------------------
// 转换器
// ---------------------------------------------------------------------------

/**
 * 一份文档的转换器。
 * 各页是并行转换的，所以这里的字段要么只在创建时写入，要么是以「键 → Promise」的形式缓存的：
 * 同一个字体、同一张图片被多页用到时，也只会读取、嵌入一次。
 */
class PdfConverter {
	readonly #ofd: OfdDocument;
	readonly #options: PdfConvertOptions;
	readonly #pdf: PDFDocument;
	readonly #warnings: RenderWarningSink;
	/**
	 * 文件里内嵌的字体：字体资源 → 读出并校验过的字体文件。
	 * 结果里的 undefined 表示这个字体用不了（没有文件、格式不支持），按「Promise」缓存，多页共用
	 */
	readonly #ownFonts = new Map<OfdFontResource, Promise<Uint8Array | undefined>>();
	/** 每个字体来源要显示的全部文字（裁剪字体时用），按字符去重 */
	readonly #texts = new Map<FontKey, Set<string>>();
	/** 已经嵌进 PDF 的字体：字体来源 → 嵌入结果 */
	readonly #embedded = new Map<FontKey, Promise<TextFont>>();
	/** 已就绪的 PDF 标准字体（中英混排时给紧凑英文子串按需切换用） */
	readonly #latinFonts = new Map<LatinKey, TextFont>();
	/** 告警定位用：每个内嵌字体第一次出现所在的页面 */
	readonly #fontPages = new Map<OfdFontResource, OfdPage | undefined>();
	/** 图片：字节 → 嵌入过程（结果里的 undefined 表示这张图嵌不进去） */
	readonly #imageEmbeds = new Map<Uint8Array, Promise<PDFImage | undefined>>();
	/** 没有可用字体、没能写进 PDF 的文字段数 */
	#undrawnTexts = 0;
	/** 自己给 PDF 里的字体起名时用的序号（见 #tryEmbed） */
	#fontSerial = 0;

	constructor(ofd: OfdDocument, options: PdfConvertOptions, pdf: PDFDocument) {
		this.#ofd = ofd;
		this.#pdf = pdf;
		this.#options = options;
		this.#pdf.registerFontkit(fontkit);
		this.#warnings = new RenderWarningSink(options.onWarning);
	}

	async convert(): Promise<Uint8Array> {
		const pages = this.#ofd.pages;
		// ① 生成全部页面的绘制指令。
		//    字体要按「整份文档用到的字」裁剪，所以必须先把所有页面的文字都过一遍，不能边画边嵌字体
		const lists = await Promise.all(
			pages.map((page) => buildPageDisplayList(this.#ofd, page, this.#options)),
		);
		// ② 给每段文字选定字体来源，顺便统计每个字体要显示哪些字
		const sources = await Promise.all(
			lists.map((list, index) => this.#planFonts(list, pages[index])),
		);
		// ③ 裁剪并嵌入字体
		await this.#embedFonts(sources);
		// ④ 写页面。先按文档顺序把所有页面建好：各页的内容是并行写的，完成的先后不确定，
		//    如果等某一页写完再建这一页，页面在 PDF 里的顺序就会乱掉
		const pdfPages = lists.map(() => this.#pdf.addPage());
		await Promise.all(
			sources.map((plan, index) => this.#writePage(lists[index], pdfPages[index], plan)),
		);
		// 页面全部写完才知道每个字体到底写了哪些字，这时候才能生成文字层
		await this.#writeTextLayers();
		this.#warnings.finish();
		// 缺字体的文字宁可报错，也不悄悄生成一份缺字的 PDF
		if (this.#undrawnTexts > 0) {
			throw new OfdError(
				OfdErrorCode.UnsupportedFeature,
				`有 ${this.#undrawnTexts} 段文字因为没有可用的字体而无法写入 PDF。` +
					"PDF 必须嵌入字体程序：请通过 fallbackFont 选项提供一个字体文件（单个字体的 TTF / OTF，包含文档里用到的文字），或者不要关闭内置字体（builtinFont: false）",
				{ path: this.#ofd.documentFile },
			);
		}
		if (this.#options.metadata !== false) {
			this.#writeMetadata();
		}
		return this.#pdf.save();
	}

	/** 把 OFD 的文档信息写进 PDF 的属性 */
	#writeMetadata(): void {
		const info = this.#ofd.info;
		if (info.title) {
			this.#pdf.setTitle(info.title);
		}
		if (info.author) {
			this.#pdf.setAuthor(info.author);
		}
		if (info.subject) {
			this.#pdf.setSubject(info.subject);
		}
		if (info.keywords.length > 0) {
			this.#pdf.setKeywords([...info.keywords]);
		}
		if (info.creator) {
			this.#pdf.setCreator(
				`${info.creator}${info.creatorVersion ? ` ${info.creatorVersion}` : ""}`,
			);
		}
		this.#pdf.setProducer(this.#options.producer ?? "ofd2pdf-ts");
		// OFD 里的时间是不带时区的字符串（例如 "2021-07-23"），按本地时间解释
		const created = parseDate(info.creationDate);
		if (created) {
			this.#pdf.setCreationDate(created);
		}
		const modified = parseDate(info.modDate);
		if (modified) {
			this.#pdf.setModificationDate(modified);
		}
	}

	// -----------------------------------------------------------------------
	// 单页
	// -----------------------------------------------------------------------

	/**
	 * 把一页的绘制指令写进 PDF 页面。
	 *
	 * @param list 这一页的绘制指令
	 * @param pdfPage PDF 里对应的页面（已经建好）；没有页面时什么都不写
	 * @param plan 这一页每段文字的字体来源（第 ② 步算出来的）
	 */
	async #writePage(
		list: DisplayList | undefined,
		pdfPage: PDFPage | undefined,
		plan: FontPlan,
	): Promise<void> {
		if (!pdfPage || !list) {
			return;
		}
		pdfPage.setSize(list.width * MM_TO_PT, list.height * MM_TO_PT);
		const target = newTarget(
			pdfPage.node.normalizedEntries().Resources,
			// 页面开头的 cm 不作用于图案，所以页面上的图案要自己带上毫米 → 磅的缩放
			scaling(MM_TO_PT, MM_TO_PT),
			[list.offsetX, list.offsetY, list.offsetX + list.width, list.offsetY + list.height],
		);
		const job: Job = {
			images: await this.#loadImages(list, plan.page),
			fonts: await this.#pageFonts(plan),
			target,
		};
		// 页面变换：毫米 → 磅、y 轴翻转、把页面物理区域的左上角移到原点（见文件开头的「坐标系」）
		target.operators.push(
			op("q"),
			op(
				"cm",
				MM_TO_PT,
				0,
				0,
				-MM_TO_PT,
				-list.offsetX * MM_TO_PT,
				(list.offsetY + list.height) * MM_TO_PT,
			),
		);
		this.#writeOps(job, list.ops);
		target.operators.push(op("Q"));
		// 每页一个内容流
		pdfPage.pushOperators(...target.operators);
	}

	// -----------------------------------------------------------------------
	// 资源：图片
	// -----------------------------------------------------------------------

	/** 读出这一页用到的所有图片并嵌入 PDF，返回「图片指令 → 嵌入后的图片」 */
	async #loadImages(list: DisplayList, page: OfdPage | undefined): Promise<Map<ImageOp, PDFImage>> {
		const imageOps: ImageOp[] = [];
		forEachDrawOp(list.ops, (drawOp) => {
			if (drawOp.op === "image") {
				imageOps.push(drawOp);
			}
		});
		const images = new Map<ImageOp, PDFImage>();
		await Promise.all(
			imageOps.map(async (imageOp) => {
				const image = await this.#loadImage(imageOp, page);
				if (image) {
					images.set(imageOp, image);
				}
			}),
		);
		return images;
	}

	/** 读一张图片并嵌入；读不到、格式不支持时记一条告警，返回 undefined */
	async #loadImage(imageOp: ImageOp, page: OfdPage | undefined): Promise<PDFImage | undefined> {
		let bytes: Uint8Array | undefined;
		if (imageOp.image.kind === "bytes") {
			bytes = imageOp.image.bytes;
		} else {
			bytes = (await this.#ofd.loadMediaImage(imageOp.image.medias))?.bytes;
		}
		// 一律按文件头判断格式，不信任 XML 里的声明
		let format = bytes ? sniffFormat(bytes) : undefined;
		// 本库不支持的格式（例如电子发票二维码常用的 JBIG2）：交给调用方提供的解码器
		const decode = this.#options.decodeImage;
		if (bytes && !isPdfSupportedImage(format)) {
			// 先试内置的 JBIG2 解码（发票、行程单的二维码常用，转成灰度 PNG）
			if (format === "jbig2") {
				const png = await jbig2ToPng(bytes);
				if (png) {
					bytes = png;
					format = sniffFormat(png);
				}
			}
			// 内置解不了的（或将来出现的其他格式）：交给调用方提供的解码器
			if (bytes && !isPdfSupportedImage(format) && decode) {
				try {
					const decoded = await decode({ format: format ?? "unknown", bytes });
					if (decoded) {
						bytes = toBytes(decoded);
						format = sniffFormat(bytes);
					}
				} catch (error) {
					this.#warn(
						page,
						imageOp.id,
						"UNSUPPORTED_IMAGE",
						`调用方的图片解码器处理失败：${(error as Error).message}`,
					);
					return undefined;
				}
			}
		}
		// BMP / GIF：pdf-lib 只认 PNG / JPEG，转成 PNG 再嵌入
		if (bytes && format === "bmp") {
			const png = await bmpToPng(bytes);
			if (png) {
				bytes = png;
				format = sniffFormat(png);
			} else {
				this.#warn(
					page,
					imageOp.id,
					"UNSUPPORTED_IMAGE",
					"BMP 图片无法解码（数据不是支持的 BMP 形态），这张图没有画",
				);
				return undefined;
			}
		}
		if (bytes && format === "gif") {
			const png = await gifToPng(bytes);
			if (png) {
				bytes = png;
				format = sniffFormat(png);
			} else {
				this.#warn(
					page,
					imageOp.id,
					"UNSUPPORTED_IMAGE",
					"GIF 图片无法解码（数据残缺或格式异常），这张图没有画",
				);
				return undefined;
			}
		}
		if (!bytes || !isPdfSupportedImage(format)) {
			const detail = !bytes
				? "图片内容读不到"
				: format === "jbig2"
					? "图片是 JBIG2 压缩格式但解码失败（数据残缺或用到了不支持的 JBIG2 特性），也可用 decodeImage 选项提供自己的解码器"
					: `不支持的图片格式（${format ?? "无法识别"}）`;
			this.#warn(page, imageOp.id, "UNSUPPORTED_IMAGE", `${detail}，这张图没有画`);
			return undefined;
		}
		// 同一份字节（同一张图被多次引用）只嵌入一次
		let embed = this.#imageEmbeds.get(bytes);
		if (!embed) {
			embed = this.#embedImage(bytes, page, imageOp.id);
			this.#imageEmbeds.set(bytes, embed);
		}
		return embed;
	}

	/** 把 PNG / JPEG 字节嵌入 PDF */
	async #embedImage(
		bytes: Uint8Array,
		page: OfdPage | undefined,
		objectId: string | undefined,
	): Promise<PDFImage | undefined> {
		try {
			return sniffFormat(bytes) === "jpeg"
				? await this.#pdf.embedJpg(bytes)
				: await this.#pdf.embedPng(bytes);
		} catch (error) {
			this.#warn(
				page,
				objectId,
				"UNSUPPORTED_IMAGE",
				`图片无法嵌入 PDF（${(error as Error).message}），这张图没有画`,
			);
			return undefined;
		}
	}

	// -----------------------------------------------------------------------
	// 资源：字体（第 ②、③ 步，流程见文件开头的「字体」一节）
	// ---------------------------------------------------------------------------

	/**
	 * 第 ② 步：为这一页的每段文字选定字体来源，并把每个字体要显示的字登记到 #texts。
	 * 内嵌字体在这一步只是「读出文件并检查格式」，真正的嵌入在第 ③ 步。
	 */
	async #planFonts(list: DisplayList, page: OfdPage | undefined): Promise<FontPlan> {
		const resources = new Map<string, OfdFontResource>();
		forEachDrawOp(list.ops, (drawOp) => {
			if (drawOp.op === "text" && drawOp.font) {
				resources.set(drawOp.font.id, drawOp.font);
			}
		});
		// 内嵌字体能不能用，要看它的文件。结果按字体资源缓存：多个页面共用同一个字体时只读一次
		const usable = new Map<OfdFontResource, Uint8Array | undefined>();
		await Promise.all(
			[...resources.values()].map(async (resource) => {
				if (!this.#fontPages.has(resource)) {
					this.#fontPages.set(resource, page);
				}
				usable.set(resource, await this.#loadOwnFont(resource, page));
			}),
		);

		const sources = new Map<TextOp, FontKey | undefined>();
		forEachDrawOp(list.ops, (drawOp) => {
			if (drawOp.op !== "text") {
				return;
			}
			// 顺序：文字自己引用的内嵌字体 → 调用方的兜底字体 → 纯拉丁文字用标准字体
			const own = drawOp.font;
			const key = own && usable.get(own) ? own : this.#fallbackKeyFor(drawOp);
			sources.set(drawOp, key);
			if (key !== undefined) {
				this.#collectText(key, drawOp);
			}
		});
		return { page, sources };
	}

	/**
	 * 一段文字在内嵌字体用不了时的去处：调用方给了兜底字体就用它；
	 * 没给的话，纯拉丁字符的文字按声明的字体选一种 PDF 标准字体（见 latinStandardKey）；
	 * 其余文字用包里内置的宋体（除非显式关掉）；再不行就没有可用的字体（undefined）。
	 */
	#fallbackKeyFor(textOp: TextOp): FontKey | undefined {
		const latin = textOp.chars.every((char) => isLatinText(char.text));
		// 显式指定了纯英文数字用哪款标准字体时，它的优先级最高
		const forced = forcedLatinKey(this.#options.latinFont);
		if (latin && forced !== undefined) {
			return forced;
		}
		// 调用方给了兜底字体就用它
		if (this.#options.fallbackFont !== undefined) {
			return FALLBACK;
		}
		if (latin) {
			// 纯拉丁文字：按声明的字体选一款 PDF 标准字体；声明的是宋体这类中文字体、
			// 或者干脆没写字体时：如果英文字母是按半角紧排（如 Windows 宋体 0.50 em）定位的，
			// 用 Times 会让宽字母（W/M/Q/G/H/N）严重叠加，改用等宽 Courier；其余用 Times
			const byDeclared = latinStandardKey(textOp);
			if (byDeclared !== undefined) {
				return byDeclared;
			}
			return hasTightLatinSpacing(textOp, 0, textOp.chars.length) ? LATIN_MONO : LATIN_SERIF;
		}
		return this.#options.builtinFont !== false ? FALLBACK : undefined;
	}

	/**
	 * 中英混排文字在使用非内嵌兜底字体时，是否需要额外准备一款 PDF 标准字体
	 * 给其中的 ASCII 英文子串用（见 #textRunsOps 里的混排切分逻辑）。
	 */
	#mixedLatinKeyNeeded(textOp: TextOp): LatinKey | undefined {
		const segments = asciiSegmentsOf(textOp);
		if (segments.length === 0) {
			return undefined;
		}
		const forced = forcedLatinKey(this.#options.latinFont);
		if (forced !== undefined) {
			return forced;
		}
		if (segments.some((seg) => hasTightLatinSpacing(textOp, seg.start, seg.end))) {
			return LATIN_MONO;
		}
		return undefined;
	}

	/** 把一段文字里的每个字登记到某个字体来源名下（裁剪字体时要把它们全部保留） */
	#collectText(key: FontKey, textOp: TextOp): void {
		const texts = this.#texts.get(key) ?? new Set<string>();
		for (const char of textOp.chars) {
			texts.add(char.text);
		}
		this.#texts.set(key, texts);
	}

	/** 把一个字体来源名下登记的全部文字拼成一个字符串（字符不重复，顺序无所谓） */
	#textOf(key: FontKey): string {
		return [...(this.#texts.get(key) ?? [])].join("");
	}

	/**
	 * 读出文件里内嵌的一个字体文件，并检查是不是 PDF 能嵌的格式。
	 * 结果缓存在 #ownFonts 里；undefined 表示这个字体用不了（会记一条告警，文字改走兜底字体）
	 */
	#loadOwnFont(
		resource: OfdFontResource,
		page: OfdPage | undefined,
	): Promise<Uint8Array | undefined> {
		const existing = this.#ownFonts.get(resource);
		if (existing) {
			return existing;
		}
		const promise = (async (): Promise<Uint8Array | undefined> => {
			const bytes = await this.#ofd.loadFont(resource).catch(() => undefined);
			if (!bytes) {
				this.#warn(
					page,
					undefined,
					"FONT_FALLBACK",
					`字体「${resource.fontName}」没有内嵌字体文件，改用兜底字体`,
				);
				return undefined;
			}
			const format = sniffFontFile(bytes);
			// pdf-lib 只能嵌入 TrueType / OpenType 这两种带 sfnt 容器的单个字体文件。
			// 字体集合（.ttc）也接受：嵌入时会从中取出一个字体面（见 #embedFontFile）
			if (!isEmbeddableFont(format) && format !== "collection") {
				this.#warn(
					page,
					undefined,
					"FONT_FALLBACK",
					`字体「${resource.fontName}」的内嵌字体文件是${describeUnusableFont(format)}，PDF 嵌入不了，改用兜底字体`,
				);
				return undefined;
			}
			// 个别文件里的字体带着一张空的字形表：任何软件都画不出它的字。与其嵌进去让文字整段消失，
			// 不如当成不可用，让文字改走兜底字体
			if (!fontHasOutlines(bytes)) {
				this.#warn(
					page,
					undefined,
					"FONT_FALLBACK",
					`字体「${resource.fontName}」的内嵌字体文件里没有字形数据，改用兜底字体`,
				);
				return undefined;
			}
			return bytes;
		})();
		this.#ownFonts.set(resource, promise);
		return promise;
	}

	/**
	 * 第 ③ 步：裁剪并嵌入所有用到的字体。
	 *
	 * 内嵌字体先嵌；嵌不进去的，原本打算用它的文字改走兜底字体（或标准字体）。
	 * 嵌进去了但缺个别字的也一样——留在内嵌字体上这几个字是画不出来的，换字体才能画出来。
	 * 所以兜底字体必须等内嵌字体全部处理完再嵌——那时才知道它到底要画哪些字。
	 * 这一步结束时 #embedded 里的结果都已经就绪，后面写页面时直接取用。
	 */
	async #embedFonts(plans: readonly FontPlan[]): Promise<void> {
		const ownKeys = [...this.#texts.keys()].filter(isOwnFont);
		await Promise.all(ownKeys.map((resource) => this.#embedOwnFont(resource)));

		// 留给各个内嵌字体画的字（检查完之后剩下的），后面按它报告「字体里缺哪些字」
		const kept = new Map<FontKey, Set<string>>();
		/** 记下「这段文字留给这个内嵌字体画」 */
		const keep = (key: FontKey, textOp: TextOp): void => {
			const chars = kept.get(key) ?? new Set<string>();
			for (const char of textOp.chars) {
				chars.add(char.text);
			}
			kept.set(key, chars);
		};
		for (const plan of plans) {
			for (const [textOp, key] of plan.sources) {
				if (key === undefined || !isOwnFont(key)) {
					continue;
				}
				const font = await this.#embedded.get(key);
				const missing = font ? this.#missingGlyphs(font, textOp) : [];
				const replacement = this.#fallbackKeyFor(textOp);
				// 字体嵌进去了，而且它的字都齐——或者没有别的字体可换（缺的字只能空着）：这段文字留给它画
				if (font && (missing.length === 0 || replacement === undefined)) {
					keep(key, textOp);
					continue;
				}
				plan.sources.set(textOp, replacement);
				if (replacement !== undefined) {
					this.#collectText(replacement, textOp);
				}
				// 嵌入失败的那条告警在 #embedOwnFont 里已经报过了；这里只报「缺字、换字体」的
				if (font && missing.length > 0) {
					this.#warn(
						plan.page,
						textOp.id,
						"FONT_FALLBACK",
						`字体「${key.fontName}」里没有「${missing.join("、")}」字的字形，这段文字改用${
							replacement === FALLBACK ? "兜底字体" : "标准字体"
						}`,
					);
				}
			}
		}
		// 没有别的字体可换时，缺的字只能空着。这种缺字在 PDF 里是静默的，所以在这里明确告诉调用方
		for (const [key, chars] of kept) {
			const font = await this.#embedded.get(key);
			if (font && isOwnFont(key)) {
				this.#warnMissingGlyphs(key.fontName, font, [...chars].join(""));
			}
		}

		// 检查所有落到兜底字体的中英混排文字，把它们可能用到的 PDF 标准字体提前登记
		for (const plan of plans) {
			for (const [textOp, key] of plan.sources) {
				if (key !== FALLBACK) {
					continue;
				}
				const extraLatin = this.#mixedLatinKeyNeeded(textOp);
				if (extraLatin !== undefined && !this.#texts.has(extraLatin)) {
					this.#texts.set(extraLatin, new Set());
				}
			}
		}

		if (this.#texts.has(FALLBACK)) {
			// 兜底字体是调用方给的：它嵌不进去属于传参问题，这里直接抛错，整份转换失败
			const fallback = this.#embedFallbackFont(this.#textOf(FALLBACK));
			this.#embedded.set(FALLBACK, fallback);
			await fallback;
		}
		for (const key of LATIN_KEYS) {
			if (this.#texts.has(key)) {
				const embedded = this.#embedLatinFont(key);
				this.#embedded.set(key, embedded);
				this.#latinFonts.set(key, await embedded);
			}
		}
	}

	/** 这段文字里 font 画不出来的字（去重；不需要画的空白、控制字符不算） */
	#missingGlyphs(font: TextFont, textOp: TextOp): string[] {
		const missing = new Set<string>();
		for (const char of textOp.chars) {
			if (!isInvisibleChar(char.text) && !font.hasGlyph(char.text.codePointAt(0) ?? 0)) {
				missing.add(char.text);
			}
		}
		return [...missing];
	}

	/** 嵌入文件里内嵌的一个字体。失败不抛错：记一条告警，文字在第 ③ 步里改走兜底字体 */
	async #embedOwnFont(resource: OfdFontResource): Promise<void> {
		const bytes = await this.#ownFonts.get(resource);
		if (!bytes) {
			return;
		}
		try {
			const font = await this.#embedFontFile(
				resource.fontName,
				bytes,
				this.#textOf(resource),
				true,
				resource.fontName,
			);
			this.#embedded.set(resource, Promise.resolve(font));
		} catch (error) {
			this.#warn(
				this.#fontPages.get(resource),
				undefined,
				"FONT_FALLBACK",
				`字体「${resource.fontName}」无法嵌入 PDF（${(error as Error).message}），改用兜底字体`,
			);
		}
	}

	/**
	 * 嵌入调用方提供的兜底字体；用不了时抛出 InvalidArgument。
	 * 兜底字体是最后一道防线，它缺的字没有别的字体能补，所以嵌完就按要画的字检查一遍、报告缺字
	 */
	async #embedFallbackFont(text: string): Promise<TextFont> {
		const input = this.#options.fallbackFont;
		try {
			// 没传 fallbackFont 时用包里内置的宋体（见 render/builtinFont.ts）。
			// 内置字体也是「兜底字体」，缺字时同样会列进告警
			const source = input ?? (await loadBuiltinFont());
			const font = await this.#embedFontFile(
				source.family,
				toBytes(source.data),
				text,
				false,
				source.family,
			);
			this.#warnMissingGlyphs(source.family, font, text);
			return font;
		} catch (error) {
			throw new OfdError(
				OfdErrorCode.InvalidArgument,
				input
					? `fallbackFont 指定的字体无法嵌入 PDF：${(error as Error).message}`
					: `内置字体无法嵌入 PDF：${(error as Error).message}`,
				{ cause: error },
			);
		}
	}

	/** 嵌入一种 PDF 标准字体（只含拉丁字符）。声明了哪种字体就选最接近的那一款，见 latinStandardKey */
	async #embedLatinFont(key: LatinKey): Promise<TextFont> {
		const face =
			key === LATIN_SANS
				? pdfLib.StandardFonts.Helvetica
				: key === LATIN_MONO
					? pdfLib.StandardFonts.Courier
					: pdfLib.StandardFonts.TimesRoman;
		const font = await this.#pdf.embedFont(face);
		return {
			font,
			encode: (text) => ({
				hex: font.encodeText(text),
				glyphCount: text.length,
				hasMissing: false,
			}),
			textLayer: undefined,
			latinOnly: true,
			ownEmbedded: false,
			hasGlyph: (code) => isLatinText(String.fromCodePoint(code)),
			widths: new Map(),
		};
	}

	/**
	 * 把一个字体文件嵌进 PDF：先裁剪到只含 text 里出现的字，再原样嵌入。
	 *
	 * 裁剪失败（运行环境不支持 WebAssembly 等）不算致命：改为嵌入完整字体，只是 PDF 会大很多。
	 * 嵌入本身失败则抛错，由调用方决定是告警降级（内嵌字体）还是直接报错（兜底字体）。
	 *
	 * @param label 字体的名字，只用于告警信息
	 * @param ownEmbedded 是不是文字对象自己引用的内嵌字体（决定粗体、斜体要不要模拟）
	 * @throws Error 字体文件的格式嵌入不了，或者 pdf-lib 打不开它
	 */
	async #embedFontFile(
		label: string,
		bytes: Uint8Array,
		text: string,
		ownEmbedded: boolean,
		familyHint: string,
	): Promise<TextFont> {
		// 字体集合（.ttc）：先按字体名挑一个字面，拼成独立的字体文件。PDF 只能嵌入单个字体
		if (sniffFontFile(bytes) === "collection") {
			const face = extractFaceFromCollection(bytes, familyHint);
			if (!face) {
				throw new Error("这个文件是字体集合（.ttc），但里面没有可用的字体");
			}
			bytes = face;
		}
		const format = sniffFontFile(bytes);
		if (!isEmbeddableFont(format)) {
			throw new Error(`这个文件是${describeUnusableFont(format)}，请提供单个字体的 TTF / OTF 文件`);
		}

		// 1. 裁剪到只保留这份文档用到的字（几 MB 的中文字体 → 几十 KB）。
		//    裁剪可能把字体的 PostScript 名精简掉（macOS 系统字体常只把它写在一种命名记录里），所以先记下来
		const originalName = postscriptNameOf(bytes);
		let data = bytes;
		try {
			data = await subsetFont(bytes, text);
			// 裁剪会把 CID 字体（思源黑体这类）的两套编号弄错开，嵌进 PDF 之前要对齐，
			// 否则严格的阅读器会显示出别的字形（见 makeCffCharsetIdentity 的说明）
			data = makeCffCharsetIdentity(data);
		} catch (error) {
			this.#warnings.add(
				"FONT_FALLBACK",
				`字体「${label}」裁剪失败（${(error as Error).message}），改为嵌入完整字体，PDF 体积会偏大`,
			);
		}

		// 2. 嵌入。不打开 pdf-lib 自带的 subset 选项，原因见 fontSubset.ts。
		//    embedFont 只是「登记」字体，真正嵌入要等到保存文档时才做，那时出错已经来不及换字体了，
		//    所以这里立刻调用 embed()，让问题在还能回退的时候暴露出来。
		//    PDF 里的名字用字体自己的 PostScript 名；裁剪之后名字没了的话，用裁剪之前的
		const pdfName = postscriptNameOf(data) ?? originalName;
		let embedded: PDFFont | undefined;
		let failure: unknown;
		try {
			embedded = await this.#tryEmbed(data, pdfName);
		} catch (error) {
			failure = error;
		}
		if (!embedded && data !== bytes) {
			// 个别字体裁剪之后结构不规范、pdf-lib 打不开：退一步，原样嵌入整个字体
			try {
				embedded = await this.#tryEmbed(makeCffCharsetIdentity(bytes), pdfName);
				// 嵌进去的是完整的字体，后面编码文字也要按它的字形编号来（裁剪前后字形编号是不同的）
				data = bytes;
			} catch {
				// 两种都失败时报告第一次的错误（它与裁剪结果有关，更有参考价值）
			}
		}
		if (!embedded) {
			throw failure instanceof Error ? failure : new Error(String(failure));
		}

		// 3. 编码文字用的就是裁剪后的字体：内容流里写的字形编号必须与嵌进 PDF 的那份字体一致。
		//    字体里缺的字在第 ③ 步统一检查（那时才知道这段文字最终是不是留在自己嵌入的字体上）。
		//    写页面时每写一个字就往 textLayer 里记一笔，页面全部写完之后拿它生成文字层（见 #writeTextLayers）
		const kitFont = fontkit.create(data);
		const textLayer = new Map<number, readonly number[]>();
		return {
			font: embedded,
			encode: (text) => encodeGlyphIds(kitFont, text, textLayer),
			textLayer,
			latinOnly: false,
			ownEmbedded,
			hasGlyph: (code) => kitFont.hasGlyphForCodePoint(code),
			widths: new Map(),
		};
	}

	/**
	 * 登记一个字体并立刻嵌入；嵌入失败时把它从文档里撤掉，再把错误抛出去。
	 * CFF 轮廓的 OpenType 字体（.otf）嵌入之后还要修正一下登记方式（见 #markOpenTypeFont）
	 *
	 * @param name 这个字体在 PDF 里用的名字（整理过的 PostScript 名）；读不出来时传 undefined，统一叫 "Font"。
	 *             不管有没有名字，都由这里起好名字显式交给 pdf-lib，不让它自己起（原因见函数体）
	 * @throws Error pdf-lib 打不开这个字体
	 */
	async #tryEmbed(data: Uint8Array, name: string | undefined): Promise<PDFFont> {
		// 名字一律由这里起好、显式传给 pdf-lib。不传的话它会自己起：取 fontkit 读出的 PostScript 名，
		// 再拼一个内部伪随机数发生器给的后缀。问题出在前半段——
		// fontkit 对「登记成符号编码」的名字记录解不出来，交回来的不是字符串而是原始字节
		// （UTF-16：每个字母前面一个空字节），它照原样拼成了名字。空字节不是 PDF 名字里的合法字符
		// （只能转义成 #00 写进去）：pdf.js 这类宽松的阅读器照样能显示，
		// 苹果系统的渲染器（预览、快速预览）不认这种名字，拒绝加载这个字体，它画的字在 PDF 里一个都不显示。
		// 读不出名字的字体统一叫 Font；名字后面接本文件内的序号，保证文档里各字体的名字互不相同
		const font = await this.#pdf.embedFont(data, {
			customName: `${name ?? "Font"}-${++this.#fontSerial}`,
		});
		try {
			await font.embed();
		} catch (error) {
			this.#forgetFont(font);
			throw error;
		}
		if (sniffFontFile(data) === "opentype") {
			this.#markOpenTypeFont(font);
		}
		return font;
	}

	/**
	 * 修正 CFF 轮廓的 OpenType 字体（.otf）在 PDF 里的登记方式。
	 *
	 * pdf-lib 靠 fontkit 的 cff 属性判断字体是不是 CFF 轮廓，而这个版本的 fontkit 根本没有这个属性，
	 * 结果所有 .otf 字体都被它登记成 TrueType（CIDFontType2 + FontFile2），
	 * 而实际写进去的是 OpenType 文件。两者对不上，阅读器会报「字体类型与字体文件不一致」，
	 * 个别严格的阅读器干脆不显示文字。按 PDF 规范，.otf 应当登记成 CIDFontType0 + FontFile3 / OpenType，
	 * 这里在字体嵌入之后把登记项改过来。
	 *
	 * 字体在 PDF 里是三层结构，要改的东西在后两层：
	 *   Type0 字体 → DescendantFonts[0]（CIDFont）→ FontDescriptor → FontFile（字体文件流）
	 */
	#markOpenTypeFont(font: PDFFont): void {
		const context = this.#pdf.context;
		const name = pdfLib.PDFName.of;
		const type0 = context.lookup(font.ref);
		const descendants =
			type0 instanceof pdfLib.PDFDict ? type0.get(name("DescendantFonts")) : undefined;
		const cidFont =
			descendants instanceof pdfLib.PDFArray ? context.lookup(descendants.get(0)) : undefined;
		const descriptor =
			cidFont instanceof pdfLib.PDFDict
				? context.lookup(cidFont.get(name("FontDescriptor")))
				: undefined;
		// pdf-lib 把字体文件挂在 FontFile2（TrueType 专用）下
		const fileRef =
			descriptor instanceof pdfLib.PDFDict ? descriptor.get(name("FontFile2")) : undefined;
		const file = fileRef ? context.lookup(fileRef) : undefined;
		// 结构与预期不符时不动它：字体照常能嵌入，只是登记方式不够规范
		if (
			!(cidFont instanceof pdfLib.PDFDict) ||
			!(descriptor instanceof pdfLib.PDFDict) ||
			!(file instanceof pdfLib.PDFRawStream)
		) {
			return;
		}
		// CIDFont：CFF 轮廓对应的类型是 CIDFontType0。
		// CIDToGIDMap 只对 TrueType 轮廓有意义（把字符编号映射到字形编号），这里删掉
		cidFont.set(name("Subtype"), name("CIDFontType0"));
		cidFont.delete(name("CIDToGIDMap"));
		// 字体文件：从 FontFile2 挪到 FontFile3，并把子类型标成 OpenType（带容器的完整 OpenType 字体）
		descriptor.delete(name("FontFile2"));
		descriptor.set(name("FontFile3"), fileRef ?? file);
		file.dict.set(name("Subtype"), name("OpenType"));
	}

	/**
	 * 给所有自己嵌入的字体换上自己生成的文字层（ToUnicode）。
	 * pdf-lib 嵌入字体时已经挂了一个，它的问题见 toUnicodeCMap 的说明；这里把它换成我们生成的。
	 * 必须等页面全部写完再调用：textLayer 是写页面的过程中一笔一笔记下来的。
	 */
	async #writeTextLayers(): Promise<void> {
		const name = pdfLib.PDFName.of;
		const context = this.#pdf.context;
		for (const pending of this.#embedded.values()) {
			const { font, textLayer } = await pending;
			if (!textLayer) {
				continue;
			}
			// PDF 标准字体已经带好了文字层；自己嵌入的字体在 pdf-lib 里是一个 Type0 字体字典
			const type0 = context.lookup(font.ref);
			if (!(type0 instanceof pdfLib.PDFDict)) {
				continue;
			}
			const cmap = context.flateStream(toUnicodeCMap(textLayer));
			// pdf-lib 保存文档时会把上下文里登记过的对象全部写出来，没人引用的也照样写。
			// 所以要在原来的编号上就地替换：直接改字体字典里的引用会留下一个没人用的旧文字层
			const previous = type0.get(name("ToUnicode"));
			if (previous instanceof pdfLib.PDFRef) {
				context.assign(previous, cmap);
			} else {
				type0.set(name("ToUnicode"), context.register(cmap));
			}
		}
	}

	/** 字体里缺少 text 中某些字的字形时记一条告警，列出缺的字 */
	#warnMissingGlyphs(label: string, font: TextFont, text: string): void {
		const missing: string[] = [];
		for (const char of new Set(text)) {
			if (!isInvisibleChar(char) && !font.hasGlyph(char.codePointAt(0) ?? 0)) {
				missing.push(char);
			}
		}
		if (missing.length === 0) {
			return;
		}
		// 缺得很多时只列前 20 个，免得一条告警占满屏幕
		const shown = missing.slice(0, 20).join("、");
		const rest = missing.length > 20 ? ` 等 ${missing.length} 个` : "";
		this.#warnings.add(
			"FONT_FALLBACK",
			`字体「${label}」里没有「${shown}」${rest}字的字形，PDF 里这些字显示不出来`,
		);
	}

	/** 把这一页每段文字的字体来源换成嵌入好的字体（undefined 表示没有可用的字体） */
	async #pageFonts(plan: FontPlan): Promise<Map<TextOp, TextFont | undefined>> {
		const fonts = new Map<TextOp, TextFont | undefined>();
		let missing = 0;
		for (const [textOp, key] of plan.sources) {
			const font = key === undefined ? undefined : await this.#embedded.get(key);
			if (!font) {
				missing += 1;
			}
			fonts.set(textOp, font);
		}
		if (missing > 0) {
			this.#warn(
				plan.page,
				undefined,
				"FONT_FALLBACK",
				`这一页有 ${missing} 段文字没有可用的字体（文件没有内嵌字体文件，调用方没有提供 fallbackFont，内置字体也被关闭了）`,
			);
		}
		return fonts;
	}

	/**
	 * 把一个嵌入失败的字体从文档里撤掉，免得保存文档时又去嵌入它、再失败一次。
	 * pdf-lib 没有公开「移除字体」的接口，这里只能直接改它内部的字体列表（字段名 fonts）。
	 * pdf-lib 把它声明成了私有字段，但实际实现里就是一个普通数组。
	 */
	#forgetFont(font: PDFFont): void {
		const fonts = (this.#pdf as unknown as { fonts: PDFFont[] }).fonts;
		const index = fonts.indexOf(font);
		if (index >= 0) {
			fonts.splice(index, 1);
		}
	}

	/** pdf-lib 的上下文，只暴露「字面量转 PDF 字典」这一个用法 */
	get #ctx(): PdfContextLike {
		return this.#pdf.context as unknown as PdfContextLike;
	}

	// -----------------------------------------------------------------------
	// 告警
	// -----------------------------------------------------------------------

	#warn(
		page: OfdPage | undefined,
		objectId: string | undefined,
		code: RenderWarningCode,
		message: string,
	): void {
		this.#warnings.add(code, message, { pageId: page?.id, objectId });
	}

	// -----------------------------------------------------------------------
	// 资源登记
	// -----------------------------------------------------------------------

	/** 取（必要时创建）Resources 下的某个子字典，例如 Font、XObject、ExtGState、Pattern */
	#subDict(dict: PDFDict, category: string): PDFDict {
		const existing = dict.get(pdfLib.PDFName.of(category));
		if (existing instanceof pdfLib.PDFDict) {
			return existing;
		}
		const created = pdfLib.PDFDict.withContext(this.#pdf.context);
		dict.set(pdfLib.PDFName.of(category), created);
		return created;
	}

	/** 在目标的 Resources 里登记一项资源，返回它在内容流里使用的名字 */
	#register(target: Target, category: string, prefix: string, value: PDFObject | PDFRef): PDFName {
		const sub = this.#subDict(target.resources, category);
		for (;;) {
			const next = (target.counters[category] ?? 0) + 1;
			const name = pdfLib.PDFName.of(`${prefix}${next}`);
			target.counters[category] = next;
			if (!sub.has(name)) {
				sub.set(name, value);
				return name;
			}
		}
	}

	/**
	 * 取（必要时创建）一个透明度 / 混合模式状态（ExtGState）：
	 * ca 是填充的不透明度，CA 是描边的不透明度，BM 是混合模式（如印章的 Multiply 正片叠底）。
	 * 全部为默认值（完全不透明且无混合模式）时返回 undefined，表示不需要设置。
	 */
	#extGState(
		target: Target,
		fillOpacity: number,
		strokeOpacity: number,
		blendMode?: "Multiply",
	): PDFName | undefined {
		const fill = clamp01(fillOpacity);
		const stroke = clamp01(strokeOpacity);
		if (fill >= 1 && stroke >= 1 && blendMode === undefined) {
			return undefined;
		}
		const key = `${fill.toFixed(4)}/${stroke.toFixed(4)}/${blendMode ?? "Normal"}`;
		let name = target.extGStates.get(key);
		if (!name) {
			const dict: Record<string, unknown> = { Type: "ExtGState", ca: fill, CA: stroke };
			if (blendMode !== undefined) {
				dict.BM = pdfLib.PDFName.of(blendMode);
			}
			name = this.#register(target, "ExtGState", "GS", this.#ctx.obj(dict));
			target.extGStates.set(key, name);
		}
		return name;
	}

	/** 建一个带内容流的 PDF 对象（表单对象或平铺图案），返回它的引用 */
	#streamObject(dict: Record<string, unknown>, operators: PDFOperator[]): PDFRef {
		const dictionary = this.#ctx.obj(dict) as PDFDict;
		return this.#pdf.context.register(pdfLib.PDFContentStream.of(dictionary, operators));
	}

	// -----------------------------------------------------------------------
	// 绘制指令
	// -----------------------------------------------------------------------

	/**
	 * 写一组绘制指令。
	 * 裁剪区域相同的连续指令放在同一个 q … Q 里（裁剪只在其中有效），避免每条指令都重复一遍裁剪路径。
	 */
	#writeOps(job: Job, ops: readonly DrawOp[]): void {
		const out = job.target.operators;
		/** 当前打开着的裁剪组的标识；undefined 表示现在没有打开的裁剪组 */
		let openClip: string | undefined;
		const closeClip = (): void => {
			if (openClip !== undefined) {
				out.push(op("Q"));
				openClip = undefined;
			}
		};
		for (const drawOp of ops) {
			if (drawOp.op === "group") {
				closeClip();
				this.#writeGroup(job, drawOp);
				continue;
			}
			const clipKey = this.#clipKey(drawOp.clip);
			if (clipKey !== openClip) {
				closeClip();
				if (drawOp.clip && drawOp.clip.length > 0) {
					out.push(op("q"));
					this.#clipPath(out, drawOp.clip);
				}
				openClip = clipKey;
			}
			if (drawOp.op === "path") {
				this.#writePath(job, drawOp);
			} else if (drawOp.op === "image") {
				this.#writeImage(job, drawOp);
			} else if (drawOp.op === "text") {
				this.#writeText(job, drawOp);
			}
		}
		closeClip();
	}

	/** 裁剪区域的标识：坐标完全相同的两个裁剪区域得到相同的标识 */
	#clipKey(clip: readonly ClipRegion[] | undefined): string | undefined {
		return clip
			?.map((region) => region.shapes.map((shape) => toSvgPathData(shape.commands)).join("|"))
			.join("||");
	}

	/** 把裁剪区域写进内容流：每个区域一条裁剪路径，多个区域之间取交集 */
	#clipPath(out: PDFOperator[], regions: readonly ClipRegion[]): void {
		for (const region of regions) {
			for (const shape of region.shapes) {
				this.#pathOps(out, shape.commands);
			}
			// W 把刚才的路径设为裁剪路径，n 结束这条路径（不填充也不描边）
			out.push(op("W"), op("n"));
		}
	}

	/** 把路径指令写成 PDF 的路径构造操作符 */
	#pathOps(out: PDFOperator[], commands: readonly PathCommand[]): void {
		for (const command of commands) {
			switch (command.op) {
				case "M":
					out.push(op("m", command.x, command.y));
					break;
				case "L":
					out.push(op("l", command.x, command.y));
					break;
				case "Q":
					// 二次贝塞尔曲线：v 操作符表示「第一个控制点就是当前点」的三次贝塞尔曲线，两者等价
					out.push(op("v", command.x1, command.y1, command.x, command.y));
					break;
				case "C":
					out.push(op("c", command.x1, command.y1, command.x2, command.y2, command.x, command.y));
					break;
				case "Z":
					out.push(op("h"));
					break;
				default:
					// 椭圆弧（A）在生成绘制指令时已经展开成贝塞尔曲线，这里不会出现
					break;
			}
		}
	}

	/**
	 * 一种填充方式的「设置颜色」操作符。
	 * @returns 操作符，以及这种填充方式自带的不透明度（图案恒为 1）
	 */
	#colorOps(job: Job, paint: DisplayPaint, stroke: boolean): { ops: PDFOperator[]; alpha: number } {
		switch (paint.kind) {
			case "color":
				return {
					ops: [op(stroke ? "RG" : "rg", ...rgbComponents(paint.rgba))],
					alpha: paint.rgba.a,
				};
			case "unsupported":
				return {
					ops: [op(stroke ? "RG" : "rg", ...rgbComponents(paint.fallback))],
					alpha: paint.fallback.a,
				};
			case "axial":
			case "radial":
			case "pattern": {
				const name = this.#patternName(job, paint, stroke);
				if (!name) {
					// 图案建不出来（例如平铺单元的尺寸非法）：用黑色顶替
					return { ops: [op(stroke ? "RG" : "rg", 0, 0, 0)], alpha: 1 };
				}
				return {
					ops: [
						opName(stroke ? "CS" : "cs", pdfLib.PDFName.of("Pattern")),
						opName(stroke ? "SCN" : "scn", name),
					],
					alpha: 1,
				};
			}
		}
	}

	/** 取（必要时创建）一种填充方式对应的图案资源 */
	#patternName(job: Job, paint: DisplayPaint, stroke: boolean): PDFName | undefined {
		const target = job.target;
		const cached = target.patterns.get(paint);
		const existing = stroke ? cached?.stroke : cached?.fill;
		if (existing) {
			return existing;
		}
		const created = this.#createPattern(job, paint);
		if (created) {
			target.patterns.set(paint, { ...cached, [stroke ? "stroke" : "fill"]: created });
		}
		return created;
	}

	#createPattern(job: Job, paint: DisplayPaint): PDFName | undefined {
		if (paint.kind === "axial" || paint.kind === "radial") {
			return this.#shadingPattern(job.target, paint);
		}
		if (paint.kind === "pattern") {
			return this.#tilingPattern(job, paint);
		}
		return undefined;
	}

	/** 渐变 → 「着色图案」（PatternType 2）。坐标是页面空间的毫米值 */
	#shadingPattern(target: Target, paint: AxialPaint | RadialPaint): PDFName {
		// Extend 按位取值：1 表示起点一侧向外延伸，2 表示终点一侧向外延伸
		const extend: [boolean, boolean] = [(paint.extend & 1) !== 0, (paint.extend & 2) !== 0];
		const fn = shadingFunction(this.#ctx, paint.stops);
		const shading =
			paint.kind === "axial"
				? this.#ctx.obj({
						ShadingType: 2,
						ColorSpace: "DeviceRGB",
						Coords: [paint.start.x, paint.start.y, paint.end.x, paint.end.y],
						Function: fn,
						Extend: extend,
					})
				: this.#ctx.obj({
						// 径向渐变：从起始圆过渡到终止圆，圆心和半径都可以不同
						ShadingType: 3,
						ColorSpace: "DeviceRGB",
						Coords: [
							paint.start.x,
							paint.start.y,
							Math.max(paint.startRadius, 0),
							paint.end.x,
							paint.end.y,
							Math.max(paint.endRadius, 0),
						],
						Function: fn,
						Extend: extend,
					});
		const pattern = this.#ctx.obj({
			Type: "Pattern",
			PatternType: 2,
			Shading: shading,
			Matrix: matrixNumbers(target.patternMatrix),
		});
		return this.#register(target, "Pattern", "P", pattern);
	}

	/** 图案填充 → 「平铺图案」（PatternType 1）。平铺单元的内容是它自己的一段内容流 */
	#tilingPattern(job: Job, paint: PatternPaint): PDFName | undefined {
		// 宽高为 0 的图案在 PDF 里是非法的，按 1 毫米处理
		const width = paint.width > 0 ? paint.width : 1;
		const height = paint.height > 0 ? paint.height : 1;
		// 相邻单元之间的间距没写时等于单元尺寸（单元之间不留空）
		const stepX = paint.xStep > 0 ? paint.xStep : width;
		const stepY = paint.yStep > 0 ? paint.yStep : height;
		if (!Number.isFinite(stepX) || !Number.isFinite(stepY)) {
			return undefined;
		}
		// 镜像：把「原图 + 镜像图」合成一个两倍大的单元，间距也相应翻倍
		const mirrorX = paint.reflectMethod === "X" || paint.reflectMethod === "XY";
		const mirrorY = paint.reflectMethod === "Y" || paint.reflectMethod === "XY";
		const tileWidth = width * (mirrorX ? 2 : 1);
		const tileHeight = height * (mirrorY ? 2 : 1);

		const resources = pdfLib.PDFDict.withContext(this.#pdf.context);
		const cell = newTarget(resources, IDENTITY, [0, 0, tileWidth, tileHeight]);
		const cellJob: Job = { images: job.images, fonts: job.fonts, target: cell };
		const cellOut = cell.operators;
		const tile = (transform: Matrix | undefined): void => {
			if (transform) {
				cellOut.push(op("q"), opMatrix("cm", transform));
			}
			this.#writeOps(cellJob, paint.cellOps);
			if (transform) {
				cellOut.push(op("Q"));
			}
		};
		tile(undefined);
		if (mirrorX) {
			tile(multiply(scaling(-1, 1), translation(tileWidth, 0)));
		}
		if (mirrorY) {
			tile(multiply(scaling(1, -1), translation(0, tileHeight)));
		}
		if (mirrorX && mirrorY) {
			tile(multiply(scaling(-1, -1), translation(tileWidth, tileHeight)));
		}

		const ref = this.#streamObject(
			{
				Type: "Pattern",
				PatternType: 1,
				// PaintType 1：图案自带颜色（彩色图案）
				PaintType: 1,
				// TilingType 1：允许为了效果更好而做微小的变形
				TilingType: 1,
				BBox: [0, 0, tileWidth, tileHeight],
				XStep: stepX * (mirrorX ? 2 : 1),
				YStep: stepY * (mirrorY ? 2 : 1),
				Resources: resources,
				Matrix: matrixNumbers(multiply(paint.cellMatrix, job.target.patternMatrix)),
			},
			cellOut,
		);
		return this.#register(job.target, "Pattern", "P", ref);
	}

	// -----------------------------------------------------------------------
	// 路径
	// -----------------------------------------------------------------------

	#writePath(job: Job, drawOp: PathOp): void {
		const out = job.target.operators;
		const fill = drawOp.fill ? this.#colorOps(job, drawOp.fill, false) : undefined;
		const strokeStyle = drawOp.stroke;
		const stroke = strokeStyle ? this.#colorOps(job, strokeStyle.paint, true) : undefined;
		const fillOpacity = drawOp.opacity * (fill?.alpha ?? 1);
		const strokeOpacity = drawOp.opacity * (stroke?.alpha ?? 1);
		out.push(op("q"));
		if (fill && stroke && strokeStyle && fillOpacity === strokeOpacity) {
			// 既填充又描边，且不透明度相同：一个操作符 B 一次画完（先填充后描边，与 SVG 的顺序一致）
			const gs = this.#extGState(job.target, fillOpacity, strokeOpacity);
			if (gs) {
				out.push(opName("gs", gs));
			}
			out.push(...fill.ops, ...stroke.ops, ...strokeStyleOps(strokeStyle));
			this.#pathOps(out, drawOp.commands);
			out.push(op(drawOp.fillRule === "Even-Odd" ? "B*" : "B"));
		} else {
			// 只填充、只描边，或者两边的不透明度不同：分开画，各自带自己的透明度状态
			if (fill) {
				const gs = this.#extGState(job.target, fillOpacity, fillOpacity);
				out.push(op("q"));
				if (gs) {
					out.push(opName("gs", gs));
				}
				out.push(...fill.ops);
				this.#pathOps(out, drawOp.commands);
				out.push(op(drawOp.fillRule === "Even-Odd" ? "f*" : "f"), op("Q"));
			}
			if (stroke && strokeStyle) {
				const gs = this.#extGState(job.target, strokeOpacity, strokeOpacity);
				out.push(op("q"));
				if (gs) {
					out.push(opName("gs", gs));
				}
				out.push(...stroke.ops, ...strokeStyleOps(strokeStyle));
				this.#pathOps(out, drawOp.commands);
				out.push(op("S"), op("Q"));
			}
		}
		out.push(op("Q"));
	}

	// -----------------------------------------------------------------------
	// 图片
	// -----------------------------------------------------------------------

	#writeImage(job: Job, drawOp: ImageOp): void {
		const image = job.images.get(drawOp);
		if (!image || drawOp.opacity <= 0) {
			return;
		}
		const out = job.target.operators;
		let name = job.target.images.get(image);
		if (!name) {
			name = this.#register(job.target, "XObject", "Im", image.ref);
			job.target.images.set(image, name);
		}
		// 图片内容在 PDF Image XObject 中以 (0,1) 为顶部、(0,0) 为底部，与 y 向下的页面空间相反，
		// 因此先经 FLIP_IMAGE 垂直翻转，再由 drawOp.matrix 映射到页面上。
		// 电子印章（seal）常见无透明通道的白底 PNG / BMP / JPEG；使用 Multiply（正片叠底）
		// 让白底自然透出底层背景与文字，符合国内主流 OFD 阅读器渲染效果
		out.push(op("q"));
		const blendMode = drawOp.source === "seal" ? "Multiply" : undefined;
		const gs = this.#extGState(job.target, drawOp.opacity, drawOp.opacity, blendMode);
		if (gs) {
			out.push(opName("gs", gs));
		}
		out.push(opMatrix("cm", multiply(FLIP_IMAGE, drawOp.matrix)), opName("Do", name), op("Q"));
	}

	// -----------------------------------------------------------------------
	// 分组
	// -----------------------------------------------------------------------

	#writeGroup(job: Job, group: GroupOp): void {
		const out = job.target.operators;
		out.push(op("q"));
		if (group.clip) {
			this.#clipPath(out, group.clip);
		}
		if (group.opacity >= 1) {
			// 不需要整体半透明：直接在当前位置画
			this.#writeOps(job, group.ops);
		} else {
			// 整体半透明：先把内容画进一个「透明度分组」（表单对象），再带着不透明度把它贴到页面上。
			// 只有这样，分组内部重叠的部分才不会因为各自半透明而透出更深的颜色
			const resources = pdfLib.PDFDict.withContext(this.#pdf.context);
			const inner = newTarget(resources, job.target.patternMatrix, job.target.box);
			this.#writeOps({ images: job.images, fonts: job.fonts, target: inner }, group.ops);
			const form = this.#streamObject(
				{
					Type: "XObject",
					Subtype: "Form",
					BBox: [...inner.box],
					Group: { S: "Transparency", CS: "DeviceRGB", I: true },
					Resources: resources,
				},
				inner.operators,
			);
			const formName = this.#register(job.target, "XObject", "Fm", form);
			const gs = this.#register(
				job.target,
				"ExtGState",
				"GS",
				this.#ctx.obj({
					Type: "ExtGState",
					BM: "Normal",
					ca: clamp01(group.opacity),
					CA: clamp01(group.opacity),
				}),
			);
			out.push(opName("gs", gs), opName("Do", formName));
		}
		out.push(op("Q"));
	}

	// -----------------------------------------------------------------------
	// 文字
	// -----------------------------------------------------------------------

	#writeText(job: Job, drawOp: TextOp): void {
		if (drawOp.opacity <= 0) {
			return;
		}
		const textFont = job.fonts.get(drawOp);
		if (!textFont) {
			// 没有可用字体：记数，整份文档转换完之后统一报错
			this.#undrawnTexts += 1;
			return;
		}
		const out = job.target.operators;
		const { fauxBold } = this.#fauxStyles(drawOp, textFont);
		const hasStroke = drawOp.stroke !== undefined || fauxBold;
		const fill = drawOp.fill ? this.#colorOps(job, drawOp.fill, false) : undefined;
		// 描边颜色：文字自己的描边色；模拟粗体时描边色就是填充色
		const stroke = drawOp.stroke
			? this.#colorOps(job, drawOp.stroke.paint, true)
			: drawOp.fill
				? this.#colorOps(job, drawOp.fill, true)
				: undefined;
		if (!fill && !stroke) {
			return;
		}
		const fillOpacity = drawOp.opacity * (fill?.alpha ?? 1);
		const strokeOpacity = drawOp.opacity * (stroke?.alpha ?? 1);

		// 文字渲染模式：0 只填充，1 只描边，2 先填充后描边。
		// 填充和描边的不透明度不同时没法用一个模式表达，就分成两遍画
		const passes =
			fill && hasStroke
				? fillOpacity === strokeOpacity
					? [{ mode: 2, opacity: fillOpacity }]
					: [
							{ mode: 0, opacity: fillOpacity },
							{ mode: 1, opacity: strokeOpacity },
						]
				: fill
					? [{ mode: 0, opacity: fillOpacity }]
					: [{ mode: 1, opacity: strokeOpacity }];
		const textOps = this.#textRunsOps(job, drawOp, textFont);
		if (textOps.length === 0) {
			return;
		}
		for (const pass of passes) {
			out.push(op("q"));
			const gs = this.#extGState(job.target, pass.opacity, pass.opacity);
			if (gs) {
				out.push(opName("gs", gs));
			}
			if (pass.mode !== 1 && fill) {
				out.push(...fill.ops);
			}
			if (pass.mode !== 0 && stroke) {
				out.push(...stroke.ops);
			}
			out.push(op("BT"), op("Tr", pass.mode), ...textOps, op("ET"), op("Q"));
		}
	}

	/**
	 * 这段文字要不要「模拟」粗体 / 斜体。
	 *
	 * PDF 里一个字体文件就是一个字面，不像 SVG 那样可以由浏览器自动加粗、倾斜。
	 * 文字要求的粗体 / 斜体，只有当它自己引用的内嵌字体恰好就是粗体 / 斜体字面时才是「真的」；
	 * 其他情况（用的是兜底字体，或者内嵌的是常规字面）只能手动模拟：
	 * 粗体 = 给字形描一圈边，斜体 = 把字形横向错切。
	 */
	#fauxStyles(drawOp: TextOp, textFont: TextFont): { fauxBold: boolean; fauxItalic: boolean } {
		const wantBold = drawOp.weight >= 600 || drawOp.font?.bold === true;
		const wantItalic = drawOp.italic || drawOp.font?.italic === true;
		return {
			fauxBold: wantBold && !(textFont.ownEmbedded && drawOp.font?.bold === true),
			fauxItalic: wantItalic && !(textFont.ownEmbedded && drawOp.font?.italic === true),
		};
	}

	/** 缓存并返回一个单字符在字体里的归一化宽度（字号 1 时的前进宽度） */
	#charWidth(textFont: TextFont, char: string): number {
		let width = textFont.widths.get(char);
		if (width === undefined) {
			width = textFont.font.widthOfTextAtSize(char, 1);
			textFont.widths.set(char, width);
		}
		return width;
	}

	/**
	 * 检查 [start, end) 区间里是否有字符在 textFont 下的实际绘制宽度超过 OFD 给的相邻字距。
	 * 若用户传入了原版 Windows SimSun（半角严格 0.50 em），这里会返回 false，不触发额外切换。
	 */
	#segmentOverflows(drawOp: TextOp, textFont: TextFont, start: number, end: number): boolean {
		const chars = drawOp.chars;
		const tolerance = drawOp.fontSize * ADVANCE_TOLERANCE;
		for (let i = start; i < end - 1; i += 1) {
			const current = chars[i];
			const next = chars[i + 1];
			if (!current || !next || current.text.trim() === "") {
				continue;
			}
			const dx = next.x - current.x;
			if (Math.abs(next.y - current.y) <= tolerance && dx > 0) {
				const rendered = this.#charWidth(textFont, current.text) * drawOp.fontSize * drawOp.hScale;
				if (rendered > dx * OVERFLOW_TOLERANCE) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * 为每个字符决定最终使用的字体：
	 * 非内嵌兜底字体画中英混排文字时，若显式指定了 latinFont、或某段连续 ASCII 英文按半角紧排
	 * 且在当前兜底字体下确实会发生字形溢出叠加，则把该英文段切换为对应的 PDF 标准字体（默认等宽 Courier）。
	 */
	#resolveCharFonts(drawOp: TextOp, textFont: TextFont): readonly TextFont[] {
		const chars = drawOp.chars;
		const fonts = new Array<TextFont>(chars.length).fill(textFont);
		if (textFont.ownEmbedded || textFont.latinOnly) {
			return fonts;
		}
		const segments = asciiSegmentsOf(drawOp);
		if (segments.length === 0) {
			return fonts;
		}
		const forcedKey = forcedLatinKey(this.#options.latinFont);
		const forcedFont = forcedKey ? this.#latinFonts.get(forcedKey) : undefined;
		const monoFont = this.#latinFonts.get(LATIN_MONO);
		for (const seg of segments) {
			let override: TextFont | undefined;
			if (forcedFont) {
				override = forcedFont;
			} else if (
				monoFont &&
				hasTightLatinSpacing(drawOp, seg.start, seg.end) &&
				this.#segmentOverflows(drawOp, textFont, seg.start, seg.end)
			) {
				override = monoFont;
			}
			if (override) {
				for (let i = seg.start; i < seg.end; i += 1) {
					fonts[i] = override;
				}
			}
		}
		return fonts;
	}

	/**
	 * 计算第 index 个字符的防叠加水平缩放比（1 表示不需要压缩）。
	 * 仅对非内嵌替代字体生效：当字形真实宽度超过同一行下一字符的间距时，
	 * 把该字符按比例压进 OFD 给定的格子内（保留少量缝隙），避免字形互相覆盖。
	 */
	#fitScaleFor(drawOp: TextOp, charFont: TextFont, index: number): number {
		if (charFont.ownEmbedded) {
			return 1;
		}
		const current = drawOp.chars[index];
		const next = drawOp.chars[index + 1];
		if (!current || !next || current.text.trim() === "") {
			return 1;
		}
		const tolerance = drawOp.fontSize * ADVANCE_TOLERANCE;
		if (Math.abs(next.y - current.y) > tolerance) {
			return 1;
		}
		const available = next.x - current.x;
		if (available <= 0) {
			return 1;
		}
		const rendered = this.#charWidth(charFont, current.text) * drawOp.fontSize * drawOp.hScale;
		if (rendered <= available * OVERFLOW_TOLERANCE) {
			return 1;
		}
		return Math.max(MIN_FIT_SCALE, (available * FIT_PADDING) / rendered);
	}

	/**
	 * 文字的内容（BT 与 ET 之间的部分，不含渲染模式和颜色）。
	 *
	 * 每个字的位置指令里都有，但逐字输出又大又不方便复制。所以先把「自然衔接」的相邻字合并成一段：
	 * 如果下一个字使用同一字体、都不需要防叠加压缩，且位置正好等于「这个字的位置 + 字体里这个字的宽度」，
	 * 就作为一整串文字输出；否则从下一个字开始新的一段。
	 */
	#textRunsOps(job: Job, drawOp: TextOp, textFont: TextFont): PDFOperator[] {
		const ops: PDFOperator[] = [];
		const ensureFontName = (font: TextFont): PDFName => {
			let name = job.target.fonts.get(font.font);
			if (!name) {
				name = this.#register(job.target, "Font", "F", font.font.ref);
				job.target.fonts.set(font.font, name);
			}
			return name;
		};
		const charFonts = this.#resolveCharFonts(drawOp, textFont);
		const fitScales = drawOp.chars.map((_, index) =>
			this.#fitScaleFor(drawOp, charFonts[index] ?? textFont, index),
		);
		let activeFont: TextFont = charFonts[0] ?? textFont;
		ops.push(
			operator("Tf", [
				ensureFontName(activeFont),
				pdfLib.PDFNumber.of(roundTo(drawOp.fontSize, 4)),
			]),
		);
		// 水平缩放（HScale）：PDF 的 Tz 操作符正好就是这个含义
		if (drawOp.hScale !== 1) {
			ops.push(op("Tz", drawOp.hScale * 100));
		}
		const { fauxBold, fauxItalic } = this.#fauxStyles(drawOp, textFont);
		if (drawOp.stroke || fauxBold) {
			// 文字描边的线宽与文字矩阵在同一个坐标系（对象空间，单位毫米），直接使用。
			// 注意它不随字号变化——这一点实测验证过（规范里写得含糊）。
			// 模拟粗体时按「字号的比例」给一个很细的描边
			const width = drawOp.stroke ? drawOp.stroke.width : FAUX_BOLD_WIDTH * drawOp.fontSize;
			ops.push(op("w", width), op("J", 1), op("j", 1));
		}
		const chars = drawOp.chars;
		let start = 0;
		const flush = (end: number): void => {
			const first = chars[start];
			if (!first) {
				return;
			}
			const runFont = charFonts[start] ?? textFont;
			const scaleX = fitScales[start] ?? 1;
			let text = "";
			for (let index = start; index < end; index += 1) {
				text += chars[index]?.text ?? "";
			}
			// PDF 标准字体只认拉丁字符：遇到它表示不了的字符，这一段整个不写
			if (runFont.latinOnly && !isLatinText(text)) {
				start = end;
				return;
			}
			const encoded = runFont.encode(text);
			// 这一段里全是字体中没有的空白字符：什么都没编出来，不用写
			if (encoded.glyphCount === 0) {
				start = end;
				return;
			}
			if (runFont !== activeFont) {
				activeFont = runFont;
				ops.push(
					operator("Tf", [
						ensureFontName(activeFont),
						pdfLib.PDFNumber.of(roundTo(drawOp.fontSize, 4)),
					]),
				);
			}
			// 这一段里有字体画不出来的字：把真正的文字附上（见 #actualTextOp）
			if (encoded.hasMissing) {
				ops.push(this.#actualTextOp(text));
			}
			ops.push(
				opMatrix("Tm", this.#textMatrix(drawOp, first.x, first.y, fauxItalic, scaleX)),
				operator("Tj", [encoded.hex]),
			);
			if (encoded.hasMissing) {
				ops.push(op("EMC"));
			}
			start = end;
		};
		for (let index = 1; index <= chars.length; index += 1) {
			if (
				index === chars.length ||
				charFonts[index] !== charFonts[index - 1] ||
				(fitScales[index - 1] ?? 1) !== 1 ||
				(fitScales[index] ?? 1) !== 1 ||
				!this.#joinsNaturally(drawOp, charFonts[index - 1] ?? textFont, index - 1)
			) {
				flush(index);
			}
		}
		return ops;
	}

	/**
	 * 第 index 个字与第 index + 1 个字是不是「自然衔接」：
	 * 后一个字的位置，与前一个字的位置加上它在字体里的宽度（乘以水平缩放）相差不到字号的 2%。
	 *
	 * 字体里没有的空白字符不算：它写不进内容流（见 encodeGlyphIds），如果把它和后一个字并成一段，
	 * 后一个字就会往前挪「一个不存在的字形的宽度」。
	 */
	#joinsNaturally(drawOp: TextOp, textFont: TextFont, index: number): boolean {
		const current = drawOp.chars[index];
		const next = drawOp.chars[index + 1];
		if (!current || !next) {
			return false;
		}
		if (isInvisibleChar(current.text) && !textFont.hasGlyph(current.text.codePointAt(0) ?? 0)) {
			return false;
		}
		const width = this.#charWidth(textFont, current.text);
		const tolerance = drawOp.fontSize * ADVANCE_TOLERANCE;
		return (
			Math.abs(next.x - current.x - width * drawOp.fontSize * drawOp.hScale) <= tolerance &&
			Math.abs(next.y - current.y) <= tolerance
		);
	}

	/**
	 * 「标记内容」的开始指令：给紧随其后的一段文字附上它真正的文字（ActualText）。写出来是这样：
	 *
	 *     /Span << /ActualText <FEFF4EBA8138> >> BDC   ← 到 EMC 为止画的内容，实际的文字是「人脸」
	 *     1 0 0 -1 0 8 Tm
	 *     <00010000> Tj                                ← 「脸」字体里没有，写的是 0 号字形
	 *     EMC
	 *
	 * 用于字体画不出个别字的文字段。画不出来的字写进内容流的都是 0 号字形（见 encodeGlyphIds），
	 * 而文字层（ToUnicode）是按字形编号查的，没法说明每一个 0 号字形各是哪个字——
	 * 不加 ActualText 的话，复制、搜索时缺的字只能查到其中一个。
	 * ActualText 是 PDF 规范给这种情况准备的标准做法（9.10.4「标记内容里的 ActualText」）：
	 * 阅读器以它为准，不管这一段实际用的是哪个字形。
	 */
	#actualTextOp(text: string): PDFOperator {
		// 实际文字按 UTF-16BE 写，每个码元 4 位十六进制。
		// 开头的 FEFF 是字节序标记：PDF 的文本字符串默认按单字节的 PDFDocEncoding 读，带了它才按 UTF-16 读
		let hex = "FEFF";
		for (const char of text) {
			hex += utf16BeHex(char.codePointAt(0) ?? 0);
		}
		const properties = this.#ctx.obj({ ActualText: pdfLib.PDFHexString.of(hex) });
		return operator("BDC", [pdfLib.PDFName.of("Span"), properties]);
	}

	/**
	 * 某一个字的文字矩阵：文字空间（y 向上）→ 页面空间（毫米）。
	 *
	 * PDF 的 Tm 与本库的矩阵数值格式完全一致（x' = a·x + c·y + e），可以直接使用。
	 * multiply 的约定是「左边的先应用」，所以从字形坐标出发，变换的先后顺序是：
	 *   ① 防叠加水平缩放（scaleX ≠ 1 时）、② 模拟斜体的错切、③ 绕字的原点旋转（均先于翻转）
	 *   ④ 上下翻转（PDF 的字形按 y 向上定义，翻到 y 向下的对象空间里才是正立的）
	 *   ⑤ 平移到这个字的位置（对象空间坐标）
	 *   ⑥ 文字对象自己的矩阵（对象空间 → 页面空间）
	 */
	#textMatrix(drawOp: TextOp, x: number, y: number, fauxItalic: boolean, scaleX = 1): Matrix {
		let matrix = FLIP_Y;
		if (drawOp.charDirection !== 0) {
			matrix = multiply(rotation((drawOp.charDirection * Math.PI) / 180), matrix);
		}
		if (fauxItalic) {
			matrix = multiply({ a: 1, b: 0, c: FAUX_ITALIC_SKEW, d: 1, e: 0, f: 0 }, matrix);
		}
		if (scaleX !== 1) {
			matrix = multiply(scaling(scaleX, 1), matrix);
		}
		return multiply(multiply(matrix, translation(x, y)), drawOp.matrix);
	}
}

/** 线型属性的操作符：线宽、线端样式、连接样式、斜接限制、虚线 */
function strokeStyleOps(stroke: StrokeStyle): PDFOperator[] {
	const ops = [
		op("w", stroke.width),
		op("J", LINE_CAP[stroke.cap] ?? 0),
		op("j", LINE_JOIN[stroke.join] ?? 0),
	];
	if (stroke.join === "Miter") {
		ops.push(op("M", stroke.miterLimit));
	}
	if (stroke.dashPattern.length > 0) {
		const pattern = stroke.dashPattern.map((value) => roundTo(Math.max(value, 0), 4));
		const total = pattern.reduce((sum, value) => sum + value, 0);
		// 虚线的起始偏移要落在虚线周期之内
		const phase = total > 0 ? ((stroke.dashOffset % total) + total) % total : 0;
		ops.push(operator("d", [`[${pattern.join(" ")}]`, pdfLib.PDFNumber.of(roundTo(phase, 4))]));
	}
	return ops;
}

/** 矩阵写成 PDF 数组用的 6 个数字（与内容流里的操作符一样保留 4 位小数） */
function matrixNumbers(matrix: Matrix): number[] {
	return [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f].map((value) =>
		roundTo(value, 4),
	);
}
