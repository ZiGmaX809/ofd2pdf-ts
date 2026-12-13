/**
 * 资源查找链。
 *
 * OFD 的字体、图片、绘制参数等资源分散放在多个资源文件（PublicRes.xml、DocumentRes.xml、
 * 每个页面自己的 PageRes.xml）里，图元对象通过 ID 引用它们。
 * 查找某个 ID 时需要按优先级依次翻这些文件——这就是「查找链」。
 *
 * 优先级：页面自己的资源 > 文档资源（DocumentRes）> 公共资源（PublicRes）。
 * 越靠近页面的优先级越高，这样页面可以覆盖同名的文档级资源。
 */
import { compact } from "../core/object";
import type {
	LineCap,
	LineJoin,
	OfdColorSpaceResource,
	OfdCompositeResource,
	OfdDrawParam,
	OfdFontResource,
	OfdMediaResource,
	OfdPaint,
	OfdResourceBag,
	ResolvedDrawParams,
} from "./types";

/** 默认线宽（毫米）。标准规定 0.353mm，约合 1 磅 */
export const DEFAULT_LINE_WIDTH = 0.353;
/** 默认斜接限制 */
export const DEFAULT_MITER_LIMIT = 3.528;

/** 在查找链里翻找指定 ID 的资源 */
function lookup<T>(
	bags: readonly OfdResourceBag[],
	pick: (bag: OfdResourceBag) => ReadonlyMap<string, T>,
	id: string | undefined,
): T | undefined {
	if (id === undefined) {
		return undefined;
	}
	const key = id.trim();
	if (key.length === 0) {
		return undefined;
	}
	for (const bag of bags) {
		const found = pick(bag).get(key);
		if (found !== undefined) {
			return found;
		}
	}
	return undefined;
}

/**
 * 一组按优先级排列的资源文件。
 * 构造时传入的 bags 必须已经按「优先级从高到低」排好序。
 */
export class OfdResourceChain {
	readonly bags: readonly OfdResourceBag[];

	constructor(bags: readonly OfdResourceBag[]) {
		this.bags = bags;
	}

	/** 是否没有任何资源文件 */
	get isEmpty(): boolean {
		return this.bags.length === 0;
	}

	/** 涉及到的资源文件路径（按优先级） */
	get sourcePaths(): readonly string[] {
		return this.bags.map((bag) => bag.sourcePath);
	}

	/** 按 ID 查找字体 */
	font(id: string | undefined): OfdFontResource | undefined {
		return lookup(this.bags, (bag) => bag.fonts, id);
	}

	/** 按 ID 查找多媒体（图片） */
	media(id: string | undefined): OfdMediaResource | undefined {
		return lookup(this.bags, (bag) => bag.medias, id);
	}

	/** 按 ID 查找颜色空间 */
	colorSpace(id: string | undefined): OfdColorSpaceResource | undefined {
		return lookup(this.bags, (bag) => bag.colorSpaces, id);
	}

	/** 按 ID 查找复合图元定义 */
	composite(id: string | undefined): OfdCompositeResource | undefined {
		return lookup(this.bags, (bag) => bag.composites, id);
	}

	/** 按 ID 查找绘制参数（未处理 Relative 继承关系的原始定义） */
	drawParam(id: string | undefined): OfdDrawParam | undefined {
		return lookup(this.bags, (bag) => bag.drawParams, id);
	}

	/**
	 * 按 ID 查找绘制参数，并把 Relative 继承关系展开。
	 *
	 * 标准规定：绘制参数可以用 Relative 指向另一个绘制参数，自己没写的属性从它那里继承。
	 * 展开顺序是「最远的祖先 → … → 直接父级 → 自己」，后应用的覆盖先应用的。
	 * 如果 Relative 指向的 ID 不存在，或者链上出现循环引用（文件写错），
	 * 就在那一层停下，用已经拿到的部分结果。
	 *
	 * @returns 线型字段都有确定值；颜色字段只在「整条链上都没指定」时才是 undefined
	 */
	resolveDrawParam(id: string | undefined): ResolvedDrawParams | undefined {
		const own = this.drawParam(id);
		if (!own) {
			return undefined;
		}
		// 先沿着 Relative 一路往上找祖先，再把顺序倒过来（祖先在前）
		const chain: OfdDrawParam[] = [];
		const seen = new Set<string>();
		let current: OfdDrawParam | undefined = own;
		while (current && !seen.has(current.id)) {
			seen.add(current.id);
			chain.push(current);
			current = current.relativeId === undefined ? undefined : this.drawParam(current.relativeId);
		}
		chain.reverse();

		// 从标准规定的默认值出发，沿着「祖先 → 自己」的顺序逐层覆盖
		let lineWidth = DEFAULT_LINE_WIDTH;
		let join: LineJoin = "Miter";
		let cap: LineCap = "Butt";
		let miterLimit = DEFAULT_MITER_LIMIT;
		let dashOffset = 0;
		let dashPattern: readonly number[] = [];
		// 颜色是可选的：这一层没指定就沿用继承来的；整条链都没指定时保持 undefined
		let fillColor: OfdPaint | undefined;
		let strokeColor: OfdPaint | undefined;
		for (const param of chain) {
			lineWidth = param.lineWidth ?? lineWidth;
			join = param.join ?? join;
			cap = param.cap ?? cap;
			miterLimit = param.miterLimit ?? miterLimit;
			dashOffset = param.dashOffset ?? dashOffset;
			dashPattern = param.dashPattern ?? dashPattern;
			fillColor = param.fillColor ?? fillColor;
			strokeColor = param.strokeColor ?? strokeColor;
		}
		// compact 会去掉值为 undefined 的可选键，这正是 exactOptionalPropertyTypes 所要求的形态
		return compact({
			lineWidth,
			join,
			cap,
			miterLimit,
			dashOffset,
			dashPattern,
			fillColor,
			strokeColor,
		});
	}
}

/** 空的查找链：没有任何资源文件时使用，所有查找都返回 undefined */
export const EMPTY_RESOURCE_CHAIN: OfdResourceChain = new OfdResourceChain([]);
