/**
 * 文字提取：从绘制指令里取出每一页的文字内容。
 *
 * 文字的位置、字号、字体在绘制指令（见 display）里都算好了，所以提取不需要重新解析文件：
 * 把文字类指令挑出来，转成便于使用的形式即可。好处是提取结果与渲染完全一致——
 * 模板页、注释、印章里的文字都按同样的顺序、同样的坐标取出来。
 *
 * 典型用途：全文检索、复制粘贴、给 PDF 加一层可选择的隐形文字（用 getTextItems 的坐标）。
 */
import { applyToPoint, type Matrix } from "../core/matrix";
import { compact } from "../core/object";
import {
	buildPageDisplayList,
	type DisplayListOptions,
	forEachDrawOp,
} from "../display/displayList";
import type { OfdPageLike, TextOp } from "../display/types";
import type { OfdDocument } from "../model/document";
import type { OfdPage } from "../model/types";

/** 一段连续的文字（通常对应文件里的一个 TextObject） */
export interface OfdTextItem {
	/** 文字内容 */
	readonly text: string;
	/** 所在页面的序号（从 0 开始）与页面 ID */
	readonly pageIndex: number;
	readonly pageId?: string;
	/** 文字对象的 ID（来自文件），方便定位到具体对象 */
	readonly objectId?: string;
	/**
	 * 文字在页面上的位置（毫米）：第一个字符的「字形原点」，
	 * 也就是基线的左端点。文字有旋转时，这个点是旋转中心。
	 */
	readonly x: number;
	readonly y: number;
	/** 对象空间 → 页面空间的矩阵。倾斜、旋转的文字可以用它做精确的命中测试 */
	readonly matrix: Matrix;
	/** 字号（页面上的实际大小 = fontSize × matrix 的缩放倍数） */
	readonly fontSize: number;
	/** 字体名（文件里声明的 FontName）；文字没有引用字体时为 undefined */
	readonly fontName?: string;
	/** 文字来自页面的哪个部分 */
	readonly source: "content" | "template" | "annotation" | "seal" | "pattern";
}

/**
 * 取一页的全部文字，按绘制顺序排列。
 *
 * @param doc 文档对象
 * @param page 要提取的页面
 * @param options 与渲染相同的选项（例如 annotations: false 可以排除注释里的文字）
 */
export async function pageTextItems(
	doc: OfdDocument,
	page: OfdPage,
	options: DisplayListOptions = {},
): Promise<readonly OfdTextItem[]> {
	const list = await buildPageDisplayList(doc, page, options);
	const items: OfdTextItem[] = [];
	forEachDrawOp(list.ops, (op) => {
		if (op.op !== "text" || op.chars.length === 0) {
			return;
		}
		const textOp: TextOp = op;
		// 第一个字符的位置换算到页面空间（chars.length 已确认 > 0，这里的非空断言是安全的）
		const first = textOp.chars[0];
		const origin = applyToPoint(textOp.matrix, first?.x ?? 0, first?.y ?? 0);
		items.push(
			compact({
				text: textOp.chars.map((char) => char.text).join(""),
				pageIndex: page.index,
				pageId: page.id,
				objectId: textOp.id,
				x: origin.x,
				y: origin.y,
				matrix: textOp.matrix,
				fontSize: textOp.fontSize,
				fontName: textOp.font?.fontName,
				source: textOp.source,
			}),
		);
	});
	return items;
}

/**
 * 取一页的文字内容（纯文本，按绘制顺序拼接，文字对象之间换行）。
 *
 * @param doc 文档对象
 * @param page 要提取的页面
 * @param options 与渲染相同的选项
 */
export async function pageText(
	doc: OfdDocument,
	page: OfdPage,
	options: DisplayListOptions = {},
): Promise<string> {
	const items = await pageTextItems(doc, page, options);
	return items.map((item) => item.text).join("\n");
}

/**
 * 取整份文档的文字，返回与页面对应的字符串数组。
 *
 * @param doc 文档对象
 * @param options 与渲染相同的选项
 */
export async function documentText(
	doc: OfdDocument,
	options: DisplayListOptions = {},
): Promise<string[]> {
	const texts: string[] = [];
	for (const page of doc.pages) {
		texts.push(await pageText(doc, page, options));
	}
	return texts;
}

/** 只用得到页面的序号和 ID（与 display 的 OfdPageLike 一致，这里转一下类型方便调用方） */
export type TextPageLike = OfdPageLike;
