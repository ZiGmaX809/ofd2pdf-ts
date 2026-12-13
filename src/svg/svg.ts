/**
 * SVG 渲染后端：把一页的绘制指令输出成一段独立的 SVG。
 *
 * ## 设计要点
 *
 * 绘制指令（见 display/types.ts）里除了文字和图案单元，所有几何都已经在页面坐标系里
 * （原点在左上角，单位毫米）。所以这个后端只做「翻译」，不做任何坐标计算：
 *   - 页面：viewBox 直接取页面的物理区域，width / height 写成毫米；
 *   - 路径：一条 <path>，不带 transform；
 *   - 图片：<image width="1" height="1"> 加一个 matrix，把单位正方形映射到页面上；
 *   - 文字：<text> 加一个 matrix，用 x / y 列表逐字定位（每个字的位置指令里都算好了）；
 *   - 裁剪：<clipPath> 里是页面坐标的路径，套在一个不带变换的 <g> 上。
 *     连续的指令如果裁剪区域相同，就共用同一个 <g>，避免每条指令包一层；
 *   - 渐变：gradientUnits="userSpaceOnUse"，坐标就是页面坐标。
 *     用在文字上时文字自带变换，所以要用 gradientTransform 乘上这个变换的逆矩阵，把它抵消掉。
 *
 * ## 字体
 *
 * 文件内嵌了字体并且格式可用时，用 @font-face 嵌进 SVG；否则按字体名回退到系统字体
 * （见 render/fonts.ts）。@font-face 只在 SVG 被直接放进网页、或作为独立文档打开时生效；
 * 通过 <img> 标签显示时浏览器不加载字体，会自动改用回退列表里排在后面的系统字体。
 *
 * ## 图片
 *
 * 图片以 data URI 内嵌，所以输出是一段自包含的文本，不依赖外部文件。
 */
import { toBytes } from "../core/bytes";
import { formatAlpha, toCssHex } from "../core/color";
import { fontHasOutlines } from "../core/fontRepair";
import { invert, type Matrix } from "../core/matrix";
import { toSvgPathData } from "../core/path";
import { sniffFormat } from "../core/sniff";
import { formatNumber } from "../core/values";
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
	ObjectStrokeStyle,
	PathOp,
	PatternPaint,
	RadialPaint,
	StrokeStyle,
	TextOp,
} from "../display/types";
import type { OfdDocument } from "../model/document";
import type { OfdFontResource, OfdPage } from "../model/types";
import { bytesToBase64 } from "../render/base64";
import {
	type FontOptions,
	fontDataMime,
	fontFamilyStack,
	isEmbeddableFont,
	sniffFontFile,
} from "../render/fonts";
import {
	bmpToPng,
	imageMime,
	imageToDataUri,
	isSvgSupportedImage,
	jbig2ToPng,
} from "../render/images";
import {
	type RenderOptionsBase,
	type RenderWarningCode,
	RenderWarningSink,
} from "../render/warnings";

/** SVG 渲染的选项 */
export interface SvgPageOptions extends DisplayListOptions, FontOptions, RenderOptionsBase {
	/**
	 * 是否画白色背景，默认 true。
	 * OFD 页面本身没有底色；设为 false 时没画东西的地方是透明的。
	 */
	readonly background?: boolean;
	/**
	 * SVG 内部 id（渐变、裁剪、图案）的前缀。
	 * 多页的 SVG 要放进同一个网页时，各页的前缀必须不同，否则 id 会冲突。
	 */
	readonly idPrefix?: string;
}

/** XML 文件头。输出的 SVG 是独立的 XML 文档，声明编码是为了中文在某些工具里不乱码 */
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';

/**
 * 线宽的下限。SVG 里 stroke-width 为 0 表示「不画」，
 * 而文件里线宽写 0（或者矩阵把线压扁了）的本意是「最细的线」，所以给一个很小的正值。
 */
const MIN_STROKE_WIDTH = 0.01;

/** 一个填充方式在 SVG 属性里的写法，以及这个填充方式自带的不透明度 */
interface PaintRef {
	readonly value: string;
	readonly opacity: number;
}

/** 已嵌入 SVG 的字体 */
interface EmbeddedFont {
	/** @font-face 里声明的家族名（不是文件里原来的字体名，那个只用于系统字体回退） */
	readonly family: string;
}

/** 数字格式化成 4 位小数。单位是毫米，0.1 微米的精度足够了 */
function fmt(value: number): string {
	return formatNumber(value);
}

/** 矩阵写成 SVG 的 "a b c d e f" */
function matrixString(matrix: Matrix): string {
	return `${fmt(matrix.a)} ${fmt(matrix.b)} ${fmt(matrix.c)} ${fmt(matrix.d)} ${fmt(matrix.e)} ${fmt(matrix.f)}`;
}

/** 把数字夹到 0~1（渐变色的位置必须在 0~1 之间） */
function clamp01(value: number): number {
	return Math.min(Math.max(value, 0), 1);
}

/** 文本节点与属性值里的 & < > 必须转义 */
function escapeXml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * 去掉不能出现在 XML 里的字符。
 * XML 1.0 不允许控制字符（制表、换行、回车除外），也不允许单独出现的代理对。
 * 文件里偶尔混进这类字符，不清理的话整段 SVG 都会解析失败。
 */
function cleanText(text: string): string {
	let result = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const isWhitespace = char === "\t" || char === "\n" || char === "\r";
		const isSurrogate = code >= 0xd800 && code <= 0xdfff;
		const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
		if (isWhitespace || (!isSurrogate && !isControl)) {
			result += char;
		}
	}
	return result;
}

/** 元素整体不透明度的属性；完全不透明时不写 */
function opacityAttr(op: DrawOp): string {
	return op.opacity < 1 ? `opacity="${formatAlpha(op.opacity)}"` : "";
}

/** 颜色自带的不透明度（纯色的 Alpha 小于 1 时才写） */
function paintOpacity(name: "fill-opacity" | "stroke-opacity", opacity: number): string {
	return opacity < 1 ? `${name}="${formatAlpha(opacity)}"` : "";
}

/**
 * 生成一页的 SVG。
 *
 * @param doc 文档对象
 * @param page 要渲染的页面
 * @param options 渲染选项
 * @returns 完整的 SVG 文档文本（含 XML 声明）
 *
 * @example
 * ```ts
 * const doc = await parseOfd(bytes);
 * const svg = await renderPageSvg(doc, doc.pages[0]);
 * ```
 */
export async function renderPageSvg(
	doc: OfdDocument,
	page: OfdPage,
	options: SvgPageOptions = {},
): Promise<string> {
	const list = await buildPageDisplayList(doc, page, options);
	const renderer = new SvgPageRenderer(
		doc,
		options.idPrefix ?? `ofd-p${page.index + 1}-`,
		page.id,
		options,
	);
	await renderer.loadResources(list);
	return renderer.render(list);
}

/**
 * 生成整个文档每一页的 SVG。
 * 各页的 id 前缀互不相同，所以可以放心地放进同一个网页。
 *
 * @returns 与 doc.pages 一一对应的 SVG 文本数组
 */
export async function renderDocumentSvg(
	doc: OfdDocument,
	options: SvgPageOptions = {},
): Promise<string[]> {
	const base = options.idPrefix ?? "ofd-";
	return Promise.all(
		doc.pages.map((page) =>
			renderPageSvg(doc, page, { ...options, idPrefix: `${base}p${page.index + 1}-` }),
		),
	);
}

/**
 * 单页的渲染器。
 * 保存 id 计数、已经定义的渐变 / 裁剪 / 图案，以及已经读出来的图片和字体。
 * 每一页用一个新的实例，所以各页的 id 从 1 开始编号也不会冲突（前缀不同）。
 */
class SvgPageRenderer {
	readonly #doc: OfdDocument;
	readonly #prefix: string;
	readonly #pageId: string | undefined;
	readonly #options: SvgPageOptions;
	readonly #warnings: RenderWarningSink;
	/** <defs> 里的内容（渐变、裁剪路径、图案），在写正文的过程中逐步收集 */
	readonly #defs: string[] = [];
	/** @font-face 规则 */
	readonly #fontFaces: string[] = [];
	/** 裁剪区域的路径数据 → id。相同的裁剪区域只定义一次 */
	readonly #clipIds = new Map<string, string>();
	/** 图片指令 → data URI。读不出来的图片不在这个表里，绘制时跳过 */
	readonly #imageUris = new Map<ImageOp, string>();
	/** 同一份图片字节只编码一次 */
	readonly #imageCache = new Map<Uint8Array, string>();
	/** 字体资源 ID → 已嵌入的字体 */
	readonly #fonts = new Map<string, EmbeddedFont>();
	#nextId = 1;

	constructor(
		doc: OfdDocument,
		prefix: string,
		pageId: string | undefined,
		options: SvgPageOptions,
	) {
		this.#doc = doc;
		this.#prefix = prefix;
		this.#pageId = pageId;
		this.#options = options;
		this.#warnings = new RenderWarningSink(options.onWarning);
	}

	/** 分配一个在本页 SVG 内唯一的 id */
	#newId(kind: string): string {
		return `${this.#prefix}${kind}${this.#nextId++}`;
	}

	#warn(code: RenderWarningCode, message: string, objectId?: string): void {
		this.#warnings.add(code, message, { pageId: this.#pageId, objectId });
	}

	// -----------------------------------------------------------------------
	// 资源：图片与字体
	// -----------------------------------------------------------------------

	/** 渲染之前先把要用到的图片和字体读出来。这是整个渲染过程里唯一需要异步的地方 */
	async loadResources(list: DisplayList): Promise<void> {
		const imageOps: ImageOp[] = [];
		const fontResources = new Map<string, OfdFontResource>();
		forEachDrawOp(list.ops, (op) => {
			if (op.op === "image") {
				imageOps.push(op);
			} else if (op.op === "text" && op.font) {
				fontResources.set(op.font.id, op.font);
			}
		});
		const fonts = this.#options.embedFonts === false ? [] : [...fontResources.values()];
		await Promise.all([
			...imageOps.map((op) => this.#loadImage(op)),
			...fonts.map((font) => this.#loadFont(font)),
		]);
		this.#warnings.finish();
	}

	/**
	 * 读一张图片并转成 data URI。
	 * 读不到、或者格式不支持（且调用方没有提供解码器）时记一条告警，这张图不画。
	 */
	async #loadImage(op: ImageOp): Promise<void> {
		let bytes: Uint8Array | undefined;
		if (op.image.kind === "bytes") {
			bytes = op.image.bytes;
		} else {
			bytes = (await this.#doc.loadMediaImage(op.image.medias))?.bytes;
		}
		// 一律按文件头判断格式，不信任 XML 里的声明
		let format = bytes ? sniffFormat(bytes) : undefined;
		// 本库不支持的格式（例如电子发票二维码常用的 JBIG2）：交给调用方提供的解码器
		const decode = this.#options.decodeImage;
		if (bytes && !isSvgSupportedImage(format)) {
			// 先试内置的 JBIG2 解码（发票、行程单的二维码常用，转成灰度 PNG）
			if (format === "jbig2") {
				const png = await jbig2ToPng(bytes);
				if (png) {
					bytes = png;
					format = sniffFormat(png);
				}
			}
			// 内置解不了的（或将来出现的其他格式）：交给调用方提供的解码器
			if (bytes && !isSvgSupportedImage(format) && decode) {
				try {
					const decoded = await decode({ format: format ?? "unknown", bytes });
					if (decoded) {
						bytes = toBytes(decoded);
						format = sniffFormat(bytes);
					}
				} catch (error) {
					this.#warn(
						"UNSUPPORTED_IMAGE",
						`调用方的图片解码器处理失败：${(error as Error).message}`,
						op.id,
					);
					return;
				}
			}
		}
		// BMP：浏览器大多能显示，但 librsvg 这类渲染器不支持。统一转成 PNG，保证输出到处可见
		if (bytes && format === "bmp") {
			const png = await bmpToPng(bytes);
			if (png) {
				bytes = png;
				format = sniffFormat(png);
			} else {
				this.#warn(
					"UNSUPPORTED_IMAGE",
					"BMP 图片无法解码（数据不是支持的 BMP 形态），这张图没有画",
					op.id,
				);
				return;
			}
		}
		if (!bytes || !isSvgSupportedImage(format)) {
			const detail = !bytes
				? "图片内容读不到"
				: format === "jbig2"
					? "图片是 JBIG2 压缩格式但解码失败（数据残缺或用到了不支持的 JBIG2 特性），也可用 decodeImage 选项提供自己的解码器"
					: `不支持的图片格式（${format ?? "无法识别"}）`;
			this.#warn("UNSUPPORTED_IMAGE", `${detail}，这张图没有画`, op.id);
			return;
		}
		let uri = this.#imageCache.get(bytes);
		if (!uri) {
			uri = imageToDataUri(imageMime(format) ?? "application/octet-stream", bytes);
			this.#imageCache.set(bytes, uri);
		}
		this.#imageUris.set(op, uri);
	}

	/** 读一个内嵌字体，生成 @font-face 规则 */
	async #loadFont(font: OfdFontResource): Promise<void> {
		// 读取时文档对象会把字体补完整：没有字符对照表的（对照关系写在页面的字形变换表里）
		// 补上 cmap，裸 CFF 格式的包一层 OpenType 外壳（见 OfdDocument.loadFont）
		const bytes = await this.#doc.loadFont(font);
		const format = bytes ? sniffFontFile(bytes) : "unknown";
		if (!bytes || !isEmbeddableFont(format) || !fontHasOutlines(bytes)) {
			// 没有字形数据的字体浏览器会直接拒收（它的安全检查过不了），所以这里不嵌入，省得白占体积
			const detail = !bytes
				? "没有内嵌字体文件"
				: !fontHasOutlines(bytes)
					? "内嵌的字体文件里没有字形数据"
					: `内嵌的字体文件无法使用（${format === "bare-cff" ? "裸 CFF 格式，且文件里找不到字符与字形的对应关系" : `格式：${format}`}）`;
			this.#warn("FONT_FALLBACK", `字体「${font.fontName}」${detail}，改用系统字体显示`);
			return;
		}
		// 家族名只保留字母、数字、连字符：字体 ID 理论上可以是任意字符串，直接拼进 CSS 不安全
		const family = `OfdFont-${font.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
		const style = `${font.bold ? "font-weight:bold;" : ""}${font.italic ? "font-style:italic;" : ""}`;
		this.#fontFaces.push(
			`@font-face{font-family:'${family}';src:url(data:${fontDataMime(format)};base64,${bytesToBase64(bytes)})` +
				` format('${format === "opentype" ? "opentype" : "truetype"}');${style}}`,
		);
		this.#fonts.set(font.id, { family });
	}

	// -----------------------------------------------------------------------
	// 组装
	// -----------------------------------------------------------------------

	/** 组装最终的 SVG 文档。调用之前要先 loadResources */
	render(list: DisplayList): string {
		const x = fmt(list.offsetX);
		const y = fmt(list.offsetY);
		const width = fmt(list.width);
		const height = fmt(list.height);
		const body: string[] = [];
		if (this.#options.background !== false) {
			body.push(`<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="#ffffff"/>`);
		}
		this.#writeOps(list.ops, body);

		const style = this.#fontFaces.length > 0 ? `<style>${this.#fontFaces.join("")}</style>` : "";
		const defs =
			style || this.#defs.length > 0 ? `<defs>${style}${this.#defs.join("")}</defs>` : "";
		return (
			`${XML_HEAD}<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
			`width="${width}mm" height="${height}mm" viewBox="${x} ${y} ${width} ${height}">` +
			`${defs}${body.join("")}</svg>`
		);
	}

	// -----------------------------------------------------------------------
	// 绘制指令
	// -----------------------------------------------------------------------

	/**
	 * 写一组指令。
	 *
	 * 裁剪区域相同的连续指令放进同一个 <g clip-path>。多个裁剪区域（取交集）用多层嵌套的 <g> 表达——
	 * 这种写法所有渲染器都支持，而 CSS 的 clip-path: url(#a) url(#b) 写法有些工具不认。
	 */
	#writeOps(ops: readonly DrawOp[], out: string[]): void {
		/** 当前打开着的裁剪分组，从外到内 */
		let open: string[] = [];
		/** 把分组关闭到只剩前 keep 层 */
		const closeTo = (keep: number): void => {
			while (open.length > keep) {
				out.push("</g>");
				open = open.slice(0, -1);
			}
		};
		for (const op of ops) {
			if (op.op === "group") {
				closeTo(0);
				this.#writeGroup(op, out);
				continue;
			}
			const clipIds = this.#clipPathIds(op.clip);
			// 与当前分组相同的前几层不用动：多的关掉，缺的打开
			let common = 0;
			while (common < open.length && common < clipIds.length && open[common] === clipIds[common]) {
				common += 1;
			}
			closeTo(common);
			for (let index = common; index < clipIds.length; index += 1) {
				const id = clipIds[index];
				if (id) {
					out.push(`<g clip-path="url(#${id})">`);
					open = [...open, id];
				}
			}
			switch (op.op) {
				case "path":
					this.#writePath(op, out);
					break;
				case "image":
					this.#writeImage(op, out);
					break;
				case "text":
					this.#writeText(op, out);
					break;
				default:
					break;
			}
		}
		closeTo(0);
	}

	/** 取裁剪区域对应的 <clipPath> 的 id（没有定义过的在这里定义） */
	#clipPathIds(clip: readonly ClipRegion[] | undefined): string[] {
		if (!clip) {
			return [];
		}
		return clip.map((region) => {
			const paths = region.shapes.map((shape) => toSvgPathData(shape.commands));
			// 同一个裁剪区域（坐标完全相同）只定义一次
			const key = paths.join("|");
			let id = this.#clipIds.get(key);
			if (!id) {
				id = this.#newId("c");
				this.#defs.push(
					`<clipPath id="${id}">${paths.map((d) => `<path d="${d}"/>`).join("")}</clipPath>`,
				);
				this.#clipIds.set(key, id);
			}
			return id;
		});
	}

	/** 分组：不透明度加在最外层，裁剪按区域逐层嵌套 */
	#writeGroup(op: GroupOp, out: string[]): void {
		const clipIds = this.#clipPathIds(op.clip);
		if (clipIds.length === 0) {
			out.push(`<g${withSpace(opacityAttr(op))}>`);
			this.#writeOps(op.ops, out);
			out.push("</g>");
			return;
		}
		clipIds.forEach((id, index) => {
			out.push(`<g${index === 0 ? withSpace(opacityAttr(op)) : ""} clip-path="url(#${id})">`);
		});
		this.#writeOps(op.ops, out);
		for (let index = 0; index < clipIds.length; index += 1) {
			out.push("</g>");
		}
	}

	#writePath(op: PathOp, out: string[]): void {
		const attrs = [`d="${toSvgPathData(op.commands)}"`];
		if (op.fill) {
			const ref = this.#paintRef(op.fill);
			attrs.push(`fill="${ref.value}"`, paintOpacity("fill-opacity", ref.opacity));
			if (op.fillRule === "Even-Odd") {
				attrs.push('fill-rule="evenodd"');
			}
		} else {
			attrs.push('fill="none"');
		}
		if (op.stroke) {
			attrs.push(...this.#strokeAttrs(op.stroke));
		}
		attrs.push(opacityAttr(op));
		out.push(`<path ${attrs.filter(Boolean).join(" ")}/>`);
	}

	#writeImage(op: ImageOp, out: string[]): void {
		const uri = this.#imageUris.get(op);
		if (!uri) {
			return;
		}
		// 图片内容是单位正方形。preserveAspectRatio="none" 让图片铺满这个正方形（不留边），
		// 再由 matrix 把它映射到页面上，这样宽高比完全由文件决定。
		// 电子印章（seal）经常是不带透明通道的白底 PNG / BMP / JPEG；按国内 OFD 阅读器惯例
		// 用正片叠底（multiply）叠加，白底自动透明、红章透出底层文字
		const blend = op.source === "seal" ? ' style="mix-blend-mode:multiply"' : "";
		out.push(
			`<image width="1" height="1" preserveAspectRatio="none"${withSpace(opacityAttr(op))}${blend} ` +
				`transform="matrix(${matrixString(op.matrix)})" xlink:href="${uri}"/>`,
		);
	}

	#writeText(op: TextOp, out: string[]): void {
		if (op.opacity <= 0) {
			return;
		}
		const style = withSpace(this.#textStyle(op));
		const matrix = ` transform="matrix(${matrixString(op.matrix)})"`;
		if (op.hScale === 1 && op.charDirection === 0) {
			// 常规情况：一个 <text>，用 x / y 列表逐字定位。所有的字在同一行时 y 只写一次，省体积
			const first = op.chars[0];
			const text = escapeXml(cleanText(op.chars.map((char) => char.text).join("")));
			if (!text) {
				return;
			}
			const xs = op.chars.map((char) => fmt(char.x)).join(" ");
			const sameLine = op.chars.every((char) => char.y === first?.y);
			const ys = sameLine ? fmt(first?.y ?? 0) : op.chars.map((char) => fmt(char.y)).join(" ");
			out.push(`<text${matrix}${style} xml:space="preserve" x="${xs}" y="${ys}">${text}</text>`);
			return;
		}
		// 需要逐字变换（水平缩放、字符旋转）时，每个字一个 <text>，外面包一层带矩阵的 <g>
		out.push(`<g${matrix}${style}>`);
		const rotate = op.charDirection === 0 ? "" : ` rotate(${op.charDirection})`;
		const scale = op.hScale === 1 ? "" : ` scale(${fmt(op.hScale)} 1)`;
		for (const char of op.chars) {
			const text = escapeXml(cleanText(char.text));
			if (text) {
				// 变换的顺序：先平移到这个字的位置，再绕字的原点旋转，最后水平缩放
				out.push(
					`<text transform="translate(${fmt(char.x)} ${fmt(char.y)})${rotate}${scale}">${text}</text>`,
				);
			}
		}
		out.push("</g>");
	}

	/** 文字的全部样式属性（不含 transform） */
	#textStyle(op: TextOp): string {
		const attrs = [`font-family="${this.#fontFamily(op.font)}"`, `font-size="${fmt(op.fontSize)}"`];
		// 字重：字体资源声明了粗体，或者文字对象自己写了较大的 Weight
		const weight = op.font?.bold === true ? 700 : op.weight;
		if (Number.isFinite(weight) && weight >= 100 && weight <= 1000 && weight !== 400) {
			attrs.push(`font-weight="${weight}"`);
		}
		if (op.italic || op.font?.italic === true) {
			attrs.push('font-style="italic"');
		}
		if (op.fill) {
			const ref = this.#paintRef(op.fill, op.matrix);
			attrs.push(`fill="${ref.value}"`, paintOpacity("fill-opacity", ref.opacity));
		} else {
			attrs.push('fill="none"');
		}
		if (op.stroke) {
			attrs.push(...this.#strokeAttrs(op.stroke, op.matrix));
		}
		attrs.push(opacityAttr(op));
		return attrs.filter(Boolean).join(" ");
	}

	/** 文字的 font-family：内嵌字体 → 文件里写的字体名 → 兜底字体 → 推断出的系统字体列表 */
	#fontFamily(resource: OfdFontResource | undefined): string {
		const stack = fontFamilyStack(
			resource,
			this.#options.fontFamilies,
			this.#options.fallbackFont?.family,
		);
		const embedded = resource ? this.#fonts.get(resource.id) : undefined;
		return embedded ? `'${embedded.family}', ${stack}` : stack;
	}

	/** 描边的一组属性 */
	#strokeAttrs(stroke: StrokeStyle | ObjectStrokeStyle, textMatrix?: Matrix): string[] {
		const ref = this.#paintRef(stroke.paint, textMatrix);
		const attrs = [
			`stroke="${ref.value}"`,
			paintOpacity("stroke-opacity", ref.opacity),
			`stroke-width="${fmt(Math.max(stroke.width, MIN_STROKE_WIDTH))}"`,
			`stroke-linecap="${stroke.cap.toLowerCase()}"`,
			`stroke-linejoin="${stroke.join.toLowerCase()}"`,
		];
		// 斜接限制（尖角多尖才截断）只对尖角连接有意义
		if (stroke.join === "Miter") {
			attrs.push(`stroke-miterlimit="${fmt(stroke.miterLimit)}"`);
		}
		if (stroke.dashPattern.length > 0) {
			attrs.push(`stroke-dasharray="${stroke.dashPattern.map(fmt).join(" ")}"`);
			if (stroke.dashOffset !== 0) {
				attrs.push(`stroke-dashoffset="${fmt(stroke.dashOffset)}"`);
			}
		}
		return attrs.filter(Boolean);
	}

	// -----------------------------------------------------------------------
	// 填充方式
	// -----------------------------------------------------------------------

	/**
	 * 把填充方式变成 fill / stroke 属性的值。
	 * @param textMatrix 用在文字上时传入文字的矩阵：渐变是页面坐标，要换算到文字自己的坐标系里
	 */
	#paintRef(paint: DisplayPaint, textMatrix?: Matrix): PaintRef {
		switch (paint.kind) {
			case "color":
				return { value: toCssHex(paint.rgba), opacity: paint.rgba.a };
			case "unsupported":
				return { value: toCssHex(paint.fallback), opacity: paint.fallback.a };
			case "axial":
			case "radial":
				if (textMatrix && !invert(textMatrix)) {
					// 文字被压成了一条线（矩阵不可逆），渐变没法换算：用中间那个色标的颜色顶替
					const stop = paint.stops[Math.floor(paint.stops.length / 2)];
					return stop
						? { value: toCssHex(stop.rgba), opacity: stop.rgba.a }
						: { value: "#000000", opacity: 1 };
				}
				return { value: `url(#${this.#gradientId(paint, textMatrix)})`, opacity: 1 };
			case "pattern":
				return { value: `url(#${this.#patternId(paint)})`, opacity: 1 };
		}
	}

	/** 定义一个渐变，返回它的 id */
	#gradientId(paint: AxialPaint | RadialPaint, textMatrix: Matrix | undefined): string {
		const id = this.#newId("g");
		let transform = "";
		if (textMatrix) {
			const inverse = invert(textMatrix);
			if (inverse) {
				transform = ` gradientTransform="matrix(${matrixString(inverse)})"`;
			}
		}
		// Direct：两端之外用首尾的颜色填满；Repeat / Reflect：按周期重复 / 镜像
		const spread =
			paint.mapType === "Repeat" ? "repeat" : paint.mapType === "Reflect" ? "reflect" : "pad";
		const stops = paint.stops
			.map((stop) => {
				const opacity = stop.rgba.a < 1 ? ` stop-opacity="${formatAlpha(stop.rgba.a)}"` : "";
				return `<stop offset="${fmt(clamp01(stop.position))}" stop-color="${toCssHex(stop.rgba)}"${opacity}/>`;
			})
			.join("");
		const common = `id="${id}" gradientUnits="userSpaceOnUse" spreadMethod="${spread}"${transform}`;
		if (paint.kind === "axial") {
			this.#defs.push(
				`<linearGradient ${common} x1="${fmt(paint.start.x)}" y1="${fmt(paint.start.y)}" ` +
					`x2="${fmt(paint.end.x)}" y2="${fmt(paint.end.y)}">${stops}</linearGradient>`,
			);
		} else {
			// SVG 的径向渐变是「焦点圆 → 外圆」：起始圆对应焦点圆，终止圆对应外圆
			this.#defs.push(
				`<radialGradient ${common} fx="${fmt(paint.start.x)}" fy="${fmt(paint.start.y)}" ` +
					`fr="${fmt(Math.max(paint.startRadius, 0))}" cx="${fmt(paint.end.x)}" cy="${fmt(paint.end.y)}" ` +
					`r="${fmt(Math.max(paint.endRadius, 0))}">${stops}</radialGradient>`,
			);
		}
		return id;
	}

	/**
	 * 定义一个图案，返回它的 id。
	 * 平铺单元里的内容保持「单元空间」的坐标，由 patternTransform 把单元空间映射到页面上，
	 * 浏览器会自动按 width / height 平铺。
	 */
	#patternId(paint: PatternPaint): string {
		const id = this.#newId("p");
		// 宽高为 0 的图案在 SVG 里是非法的，按 1 毫米处理
		let width = paint.width > 0 ? paint.width : 1;
		let height = paint.height > 0 ? paint.height : 1;
		const cell: string[] = [];
		this.#writeOps(paint.cellOps, cell);
		const cellSvg = cell.join("");
		/** 平铺单元的一份拷贝。transform 用来摆放镜像出来的那几份 */
		const tile = (transform: string): string => `<g${transform}>${cellSvg}</g>`;

		// 镜像：SVG 的图案不会自动镜像，所以把「原图 + 镜像图」合成一个两倍大的单元
		const mirrorX = paint.reflectMethod === "X" || paint.reflectMethod === "XY";
		const mirrorY = paint.reflectMethod === "Y" || paint.reflectMethod === "XY";
		let content = tile("");
		if (mirrorX) {
			width *= 2;
			content += tile(` transform="translate(${fmt(width)} 0) scale(-1 1)"`);
		}
		if (mirrorY) {
			height *= 2;
			content += tile(` transform="translate(0 ${fmt(height)}) scale(1 -1)"`);
		}
		if (mirrorX && mirrorY) {
			content += tile(` transform="translate(${fmt(width)} ${fmt(height)}) scale(-1 -1)"`);
		}
		this.#defs.push(
			`<pattern id="${id}" patternUnits="userSpaceOnUse" x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" ` +
				`patternTransform="matrix(${matrixString(paint.cellMatrix)})">${content}</pattern>`,
		);
		return id;
	}
}

/** 给一段属性文本加上前面的小空格；空文本原样返回 */
function withSpace(attr: string): string {
	return attr ? ` ${attr}` : "";
}
