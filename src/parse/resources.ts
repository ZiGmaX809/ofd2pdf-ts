/**
 * 资源文件（Res）与页面区域的解析。
 *
 * 资源文件的根节点是 ofd:Res，里面分五类资源：
 *   Fonts                字体
 *   MultiMedias          多媒体（图片也在这里）
 *   DrawParams           绘制参数
 *   ColorSpaces          颜色空间
 *   CompositeGraphicUnits 复合图元
 *
 * 解析时只登记「有什么、在哪里」：字体和图片的实际文件路径在这一步就解析好，
 * 但文件内容（字体数据、图片字节）不读取——它们可能很大，应该等到真正要用时再读。
 */

import type { ColorSpaceType } from "../core/color";
import { parseColorChannels } from "../core/color";
import { compact } from "../core/object";
import { parseBoolean, parseIntegerOr, parseNumberOr } from "../core/values";
import { OfdWarningCode } from "../core/warnings";
import type {
	OfdColorSpaceResource,
	OfdCompositeResource,
	OfdDrawParam,
	OfdFontResource,
	OfdMediaResource,
	OfdPageArea,
	OfdResourceBag,
} from "../model/types";
import { resolveLocDetailed, resolveResourceFile } from "../package/locate";
import type { ResolvedPath } from "../package/ofdPackage";
import type { XmlElement } from "../package/xmlElement";
import { type GraphicUnitDeps, nonEmpty, parsePaint, readStrokeAttrs, toBox } from "./common";
import type { ParseContext } from "./context";
import { parseContent, parseTextObject } from "./graphicUnits";

/**
 * 解析绘制参数里的渐变 / 图案填充时需要的回调。
 * 绘制参数里只有纯色和渐变，正常情况下用不到它们；
 * 但图案填充的平铺单元里是可以放任意图元的，所以仍然要把完整的解析能力传进去。
 */
const RESOURCE_DEPS: GraphicUnitDeps = {
	parseContent: (container, ctx, path) => parseContent(container, ctx, path),
	parseTextObject: (el, ctx, path) => parseTextObject(el, ctx, path),
};

// ---------------------------------------------------------------------------
// 页面区域
// ---------------------------------------------------------------------------

/**
 * 解析页面区域（PageArea 或页面里的 Area 元素）。
 * 四个盒子都是「x y 宽 高」的形式；只有 PhysicalBox 是必填的，没有它整个区域视为无效。
 */
export function parsePageArea(el: XmlElement | undefined): OfdPageArea | undefined {
	if (!el) {
		return undefined;
	}
	// 盒子通常写成子元素的文本，个别文件写成同名属性，两种都认
	const readBox = (name: string) => toBox(nonEmpty(el.child(name)?.text) ?? el.attr(name));
	const physicalBox = readBox("PhysicalBox");
	if (!physicalBox) {
		return undefined;
	}
	return compact({
		physicalBox,
		applicationBox: readBox("ApplicationBox"),
		contentBox: readBox("ContentBox"),
		bleedBox: readBox("BleedBox"),
	});
}

/** A4 纸的尺寸（毫米），页面尺寸信息完全缺失时的最后兜底 */
const A4_BOX = Object.freeze({ x: 0, y: 0, width: 210, height: 297 });

/**
 * 求一个页面最终生效的页面区域。
 *
 * 页面可以自己指定区域（页面文件里的 ofd:Area），也可以完全沿用文档的默认值（CommonData 里的 PageArea）。
 * 两者的合并规则是「页面写了的用页面的，没写的用文档的，文档也没写就层层兜底」：
 *   物理尺寸：页面的 → 文档的 → A4
 *   应用区域：页面的 → 文档的 → 物理尺寸
 *   内容区域：页面的 → 文档的 → 应用区域
 */
export function mergePageArea(
	pageArea: OfdPageArea | undefined,
	defaultArea: OfdPageArea | undefined,
	ctx: ParseContext,
	path: string,
): OfdPageArea {
	const physicalBox = pageArea?.physicalBox ?? defaultArea?.physicalBox;
	if (!physicalBox) {
		ctx.warnings.add(
			OfdWarningCode.InvalidValue,
			"文档和页面都没有指定页面尺寸（PhysicalBox），已按 A4 纸处理",
			{ path },
		);
		return { physicalBox: A4_BOX, applicationBox: A4_BOX, contentBox: A4_BOX };
	}
	const applicationBox = pageArea?.applicationBox ?? defaultArea?.applicationBox ?? physicalBox;
	const contentBox = pageArea?.contentBox ?? defaultArea?.contentBox ?? applicationBox;
	return compact({
		physicalBox,
		applicationBox,
		contentBox,
		bleedBox: pageArea?.bleedBox ?? defaultArea?.bleedBox,
	});
}

// ---------------------------------------------------------------------------
// 资源文件
// ---------------------------------------------------------------------------

function requireId(
	el: XmlElement,
	ctx: ParseContext,
	path: string,
	what: string,
): string | undefined {
	const id = nonEmpty(el.attr("ID"));
	if (!id) {
		ctx.warnings.add(
			OfdWarningCode.NonStandard,
			`资源文件里有一个 <${el.name}>（${what}）没有写 ID 属性，无法被引用，已跳过`,
			{ path },
		);
	}
	return id;
}

/** 解析字体资源 */
function parseFont(
	el: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
	baseLoc: string | undefined,
): OfdFontResource | undefined {
	const id = requireId(el, ctx, sourcePath, "字体");
	if (!id) {
		return undefined;
	}
	const fileLocs = el
		.all("FontFile")
		.map((fileEl) => nonEmpty(fileEl.text))
		.filter((loc): loc is string => loc !== undefined);
	// 在包里实际定位字体文件。找不到不报错，只告警——很多文件本来就不内嵌字体。
	const files: ResolvedPath[] = [];
	for (const loc of fileLocs) {
		const found = resolveResourceFile(ctx.pkg, sourcePath, baseLoc, loc);
		if (found) {
			files.push(found.resolved);
		}
	}
	if (fileLocs.length > 0 && files.length === 0) {
		// 先挂起、不马上报：这个字体要是根本没被任何文字用到，缺文件就不影响显示，不该拿它刷屏
		ctx.resourceUse.deferMissing(
			"font",
			id,
			OfdWarningCode.MissingFile,
			`字体「${el.attr("FontName") ?? id}」引用的字体文件在包内找不到：${fileLocs.join("、")}，将回退到系统字体`,
			{ path: sourcePath },
		);
	}
	const fontName = nonEmpty(el.attr("FontName")) ?? nonEmpty(el.attr("FamilyName"));
	return compact({
		id,
		// FontName 标准上必填，缺失时用 ID 顶替，至少能显示出一个名字
		fontName: fontName ?? id,
		familyName: nonEmpty(el.attr("FamilyName")),
		// 个别文件把 Charset 写成了 CharSet，两种写法都认
		charset: nonEmpty(el.attr("Charset")) ?? nonEmpty(el.attr("CharSet")),
		italic: parseBoolean(el.attr("Italic")),
		bold: parseBoolean(el.attr("Bold")),
		serif: parseBoolean(el.attr("Serif")),
		// 个别文件把 FixedWidth 拼成了 FixedWith，两种写法都认
		fixedWidth: parseBoolean(el.attr("FixedWidth")) ?? parseBoolean(el.attr("FixedWith")),
		fileLocs,
		files,
		sourcePath,
	});
}

/** 解析多媒体资源 */
function parseMedia(
	el: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
	baseLoc: string | undefined,
): OfdMediaResource | undefined {
	const id = requireId(el, ctx, sourcePath, "多媒体");
	if (!id) {
		return undefined;
	}
	const fileLoc = nonEmpty(el.child("MediaFile")?.text) ?? nonEmpty(el.attr("MediaFile"));
	let file: ResolvedPath | undefined;
	if (fileLoc) {
		file = resolveResourceFile(ctx.pkg, sourcePath, baseLoc, fileLoc)?.resolved;
		if (!file) {
			// 先挂起、不马上报：税务局的发票会登记几十个签章图片但只带用到的几个，
			// 没被引用的那些缺文件不影响显示，等解析结束再按「是否被用到」决定报不报（见 resourceUse.ts）
			ctx.resourceUse.deferMissing(
				"media",
				id,
				OfdWarningCode.MissingFile,
				`图片资源（ID=${id}）引用的文件在包内找不到：${fileLoc}`,
				{ path: sourcePath },
			);
		}
	} else {
		ctx.warnings.add(
			OfdWarningCode.NonStandard,
			`图片资源（ID=${id}）没有指定文件（MediaFile 缺失）`,
			{
				path: sourcePath,
			},
		);
	}
	return compact({
		id,
		type: nonEmpty(el.attr("Type")) ?? "",
		format: nonEmpty(el.attr("Format")),
		fileLoc: fileLoc ?? "",
		file,
		sourcePath,
	});
}

/** 解析颜色空间资源 */
function parseColorSpace(
	el: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
): OfdColorSpaceResource | undefined {
	const id = requireId(el, ctx, sourcePath, "颜色空间");
	if (!id) {
		return undefined;
	}
	const rawType = nonEmpty(el.attr("Type"))?.toUpperCase();
	let type: ColorSpaceType | undefined;
	if (rawType === "GRAY" || rawType === "RGB" || rawType === "CMYK") {
		type = rawType;
	} else if (rawType !== undefined) {
		ctx.warnings.add(
			OfdWarningCode.Unsupported,
			`颜色空间（ID=${id}）的类型「${rawType}」无法识别，将按颜色通道个数推断`,
			{ path: sourcePath },
		);
	}
	const paletteEl = el.child("Palette");
	return compact({
		id,
		type,
		bitsPerComponent: parseIntegerOr(el.attr("BitsPerComponent"), 8),
		// 走索引色时，Palette 里的每个 CV 是一种颜色的各通道取值
		palette: paletteEl ? paletteEl.all("CV").map((cv) => parseColorChannels(cv.text)) : [],
		profileLoc: nonEmpty(el.child("Profile")?.text),
	});
}

/** 解析绘制参数资源 */
function parseDrawParam(
	el: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
): OfdDrawParam | undefined {
	const id = requireId(el, ctx, sourcePath, "绘制参数");
	if (!id) {
		return undefined;
	}
	return compact({
		id,
		// Relative 指向被继承的绘制参数；它的展开在 OfdResourceChain.resolveDrawParam 里做
		relativeId: nonEmpty(el.attr("Relative")),
		...readStrokeAttrs(el),
		fillColor: parsePaint(el.child("FillColor"), ctx, sourcePath, RESOURCE_DEPS),
		strokeColor: parsePaint(el.child("StrokeColor"), ctx, sourcePath, RESOURCE_DEPS),
		sourcePath,
	});
}

/** 解析复合图元定义 */
function parseComposite(
	el: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
): OfdCompositeResource | undefined {
	const id = requireId(el, ctx, sourcePath, "复合图元");
	if (!id) {
		return undefined;
	}
	// 标准结构：CompositeGraphicUnit > Content > 图元。个别文件少了 Content 这一层。
	const contentEl = el.child("Content");
	return compact({
		id,
		width: parseNumberOr(el.attr("Width"), 0),
		height: parseNumberOr(el.attr("Height"), 0),
		content: parseContent(contentEl ?? el, ctx, sourcePath),
		sourcePath,
	});
}

/** 把资源文件根节点解析成一个资源包 */
export function parseResourceBag(
	root: XmlElement,
	sourcePath: string,
	ctx: ParseContext,
): OfdResourceBag {
	const baseLoc = nonEmpty(root.attr("BaseLoc"));
	const fonts = new Map<string, OfdFontResource>();
	const medias = new Map<string, OfdMediaResource>();
	const drawParams = new Map<string, OfdDrawParam>();
	const colorSpaces = new Map<string, OfdColorSpaceResource>();
	const composites = new Map<string, OfdCompositeResource>();

	// 每类资源的容器元素都是可选的，且规范允许同一资源文件里出现多个同名容器
	// （例如模板底图与套打数据各自追加了一组 <ofd:Fonts> 或 <ofd:MultiMedias>）
	const collect = <T extends { id: string }>(
		containerName: string,
		itemName: string,
		target: Map<string, T>,
		parse: (el: XmlElement) => T | undefined,
	): void => {
		for (const container of root.all(containerName)) {
			for (const item of container.all(itemName)) {
				const parsed = parse(item);
				if (parsed) {
					// ID 重复时保留先出现的那个，保证结果稳定
					if (!target.has(parsed.id)) {
						target.set(parsed.id, parsed);
					} else {
						ctx.warnings.add(
							OfdWarningCode.NonStandard,
							`资源文件里的 ID「${parsed.id}」重复出现，只保留了第一个`,
							{ path: sourcePath },
						);
					}
				}
			}
		}
	};

	collect("Fonts", "Font", fonts, (el) => parseFont(el, ctx, sourcePath, baseLoc));
	collect("MultiMedias", "MultiMedia", medias, (el) => parseMedia(el, ctx, sourcePath, baseLoc));
	collect("DrawParams", "DrawParam", drawParams, (el) => parseDrawParam(el, ctx, sourcePath));
	collect("ColorSpaces", "ColorSpace", colorSpaces, (el) => parseColorSpace(el, ctx, sourcePath));
	collect("CompositeGraphicUnits", "CompositeGraphicUnit", composites, (el) =>
		parseComposite(el, ctx, sourcePath),
	);

	return compact({ sourcePath, baseLoc, fonts, medias, drawParams, colorSpaces, composites });
}

/**
 * 读取并解析一组资源文件的引用。
 *
 * 在 Document.xml 里，资源引用有两种写法：
 *   `<ofd:PublicRes>PublicRes.xml</ofd:PublicRes>`           —— 路径写在文本里
 * 在页面文件里，则是属性：
 *   `<ofd:PageRes BaseLoc="PageRes.xml"/>`                   —— 路径写在 BaseLoc 属性里
 * 两种都支持。找不到文件或文件解析失败时只告警、跳过，不影响其他资源。
 *
 * @param fromFile 这些引用所在的文件，相对路径以它为基准
 * @returns 解析成功的资源包，顺序与 XML 里的声明顺序一致
 */
export async function loadResourceBags(
	ctx: ParseContext,
	resElements: readonly XmlElement[],
	fromFile: string,
): Promise<OfdResourceBag[]> {
	const bags: OfdResourceBag[] = [];
	for (const resEl of resElements) {
		const loc = nonEmpty(resEl.text) ?? nonEmpty(resEl.attr("BaseLoc"));
		if (!loc) {
			continue;
		}
		const located = resolveLocDetailed(ctx.pkg, fromFile, loc);
		if (!located) {
			ctx.warnings.add(OfdWarningCode.MissingFile, `找不到资源文件：${loc}`, { path: fromFile });
			continue;
		}
		if (located.rule === "fallback") {
			ctx.warnings.add(
				OfdWarningCode.NonStandard,
				`资源文件路径「${loc}」的写法不符合规范，靠兼容规则才找到（${located.resolved.name}）`,
				{ path: fromFile },
			);
		}
		const result = await ctx.pkg.tryReadXml(located.resolved.name);
		if (!result) {
			ctx.warnings.add(OfdWarningCode.XmlParseFailed, `资源文件无法读取或解析失败：${loc}`, {
				path: located.resolved.name,
			});
			continue;
		}
		if (result.repaired) {
			ctx.warnings.add(OfdWarningCode.NonStandard, `资源文件不是规范的 XML，已做最小修复后解析`, {
				path: located.resolved.name,
			});
		}
		bags.push(parseResourceBag(result.root, located.resolved.name, ctx));
	}
	return bags;
}
