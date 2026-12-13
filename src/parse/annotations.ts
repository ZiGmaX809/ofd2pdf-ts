/**
 * 注释的解析与归属。
 *
 * 注释（水印、便签、手写批注等）不写在页面内容文件里，而是单独存放，再「挂」到页面上。
 * 挂载方式在真实文件里有好几种写法，这里全部支持：
 *
 *   Document.xml 里：
 *     <ofd:Annotations>Annotations.xml</ofd:Annotations>                       引用一个汇总文件
 *     <ofd:Annotations><ofd:Page PageID="3"><ofd:FileLoc>…</ofd:FileLoc>…</ofd:Page>…</ofd:Annotations>
 *                                                                              每个页面引用一到多个注释文件
 *     <ofd:Annotations><ofd:Annot …/></ofd:Annotations>                        直接把注释写在文档里
 *
 *   注释文件里（根节点可能是 Annotations、PageAnnot 等）：
 *     <ofd:PageAnnot PageRef="3"><ofd:Annot …/></ofd:PageAnnot>                一个页面的注释
 *     <ofd:Annot …/>                                                            根节点本身就是 PageAnnot 时
 *
 * 归属页面的判断优先级：注释自己的 PageRef 属性 → 外层 PageAnnot 的 PageRef → 文档里引用它时声明的 PageID。
 */
import { compact } from "../core/object";
import { parseBoolean } from "../core/values";
import { OfdWarningCode } from "../core/warnings";
import type { OfdAnnotation, OfdPageContent } from "../model/types";
import { resolveLocDetailed } from "../package/locate";
import type { XmlElement } from "../package/xmlElement";
import { nonEmpty, toBox } from "./common";
import type { ParseContext } from "./context";
import { parseContent, parsePageRootContent } from "./graphicUnits";

/** 按页面 ID 归类的注释；pageId 未知的注释放在 orphans 里 */
export interface AnnotationIndex {
	readonly byPage: ReadonlyMap<string, readonly OfdAnnotation[]>;
	readonly orphans: readonly OfdAnnotation[];
}

/** 在页面内容里按 ID 找一个图元对象（会钻进页块和图层里找） */
export function findObjectById(
	content: readonly OfdPageContent[],
	id: string,
): OfdPageContent | undefined {
	for (const node of content) {
		if (node.id === id) {
			return node;
		}
		if (node.kind === "block" || node.kind === "layer") {
			const found = findObjectById(node.children, id);
			if (found) {
				return found;
			}
		}
	}
	return undefined;
}

/** 解析一个 Annot 元素（不含需要异步读取的外部外观文件） */
function parseAnnotation(
	annotEl: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
	pageHint: string | undefined,
): OfdAnnotation {
	const parameters = new Map<string, string>();
	for (const paramEl of annotEl.child("Parameters")?.all("Parameter") ?? []) {
		const name = nonEmpty(paramEl.attr("Name"));
		if (name) {
			parameters.set(name, paramEl.text.trim());
		}
	}
	// 外观：绝大多数文件把外观内容直接写在 Appearance 子元素里
	const appearanceEl = annotEl.child("Appearance");
	const content = appearanceEl ? parseContent(appearanceEl, ctx, sourcePath) : undefined;
	return compact({
		id: nonEmpty(annotEl.attr("ID")),
		type: nonEmpty(annotEl.attr("Type")) ?? "",
		subtype: nonEmpty(annotEl.attr("Subtype")),
		creator: nonEmpty(annotEl.attr("Creator")),
		lastModDate: nonEmpty(annotEl.attr("LastModDate")),
		readOnly: parseBoolean(annotEl.attr("ReadOnly")),
		noRotate: parseBoolean(annotEl.attr("NoRotate")),
		pageId: nonEmpty(annotEl.attr("PageRef")) ?? nonEmpty(annotEl.attr("PageID")) ?? pageHint,
		parameters,
		remark: nonEmpty(annotEl.child("Remark")?.text),
		appearance: content
			? compact({ boundary: toBox(appearanceEl?.attr("Boundary")), content })
			: undefined,
		sourcePath,
	});
}

/**
 * 处理「外观放在另一个文件里」的注释。
 * 标准允许用 Appearance 属性指向一个页面内容文件，再用 AppearanceObjectID 指明里面的哪个对象是外观。
 * 外观文件读不到时，注释保留但没有外观（只是画不出来）。
 */
async function withExternalAppearance(
	annotation: OfdAnnotation,
	annotEl: XmlElement,
	ctx: ParseContext,
	sourcePath: string,
): Promise<OfdAnnotation> {
	if (annotation.appearance) {
		return annotation;
	}
	const loc = nonEmpty(annotEl.attr("Appearance"));
	if (!loc) {
		return annotation;
	}
	const located = resolveLocDetailed(ctx.pkg, sourcePath, loc);
	if (!located) {
		ctx.warnings.add(OfdWarningCode.MissingFile, `注释的外观文件找不到：${loc}`, {
			path: sourcePath,
		});
		return annotation;
	}
	const result = await ctx.pkg.tryReadXml(located.resolved.name);
	if (!result) {
		ctx.warnings.add(OfdWarningCode.XmlParseFailed, `注释的外观文件无法解析：${loc}`, {
			path: located.resolved.name,
		});
		return annotation;
	}
	const all = parsePageRootContent(result.root, ctx, located.resolved.name);
	const objectId = nonEmpty(annotEl.attr("AppearanceObjectID"));
	const content = objectId
		? ([findObjectById(all, objectId)].filter((node) => node !== undefined) as OfdPageContent[])
		: all;
	if (content.length === 0) {
		ctx.warnings.add(
			OfdWarningCode.MissingResource,
			`注释外观文件里找不到 ID 为「${objectId ?? ""}」的对象`,
			{ path: located.resolved.name },
		);
	}
	// 走到这里说明 Appearance 子元素不存在，所以直接新建外观即可
	return { ...annotation, appearance: { content } };
}

/** 解析一个 Annot 元素并登记到 index 里（归属页面按「注释自己 → 外层提示」的顺序确定） */
async function registerAnnotation(
	ctx: ParseContext,
	index: AnnotationCollector,
	annotEl: XmlElement,
	sourcePath: string,
	pageHint: string | undefined,
): Promise<void> {
	const annotation = await withExternalAppearance(
		parseAnnotation(annotEl, ctx, sourcePath, pageHint),
		annotEl,
		ctx,
		sourcePath,
	);
	if (annotation.pageId) {
		const list = index.byPage.get(annotation.pageId);
		if (list) {
			list.push(annotation);
		} else {
			index.byPage.set(annotation.pageId, [annotation]);
		}
	} else {
		index.orphans.push(annotation);
	}
}

/** 读取并解析一个注释文件，把里面的注释登记到 index 里 */
async function loadAnnotationFile(
	ctx: ParseContext,
	index: AnnotationCollector,
	loc: string,
	fromFile: string,
	pageHint: string | undefined,
): Promise<void> {
	const located = resolveLocDetailed(ctx.pkg, fromFile, loc);
	if (!located) {
		ctx.warnings.add(OfdWarningCode.MissingFile, `找不到注释文件：${loc}`, { path: fromFile });
		return;
	}
	const sourcePath = located.resolved.name;
	const result = await ctx.pkg.tryReadXml(sourcePath);
	if (!result) {
		ctx.warnings.add(OfdWarningCode.XmlParseFailed, `注释文件无法读取或解析失败：${loc}`, {
			path: sourcePath,
		});
		return;
	}
	const root = result.root;
	// 根节点自己带 PageRef 时（根就是 PageAnnot），它对所有注释生效，除非注释自己另写了
	const filePageHint = nonEmpty(root.attr("PageRef")) ?? nonEmpty(root.attr("PageID")) ?? pageHint;
	const pageAnnots = root.all("PageAnnot");
	if (pageAnnots.length > 0) {
		for (const pageAnnot of pageAnnots) {
			const pageId =
				nonEmpty(pageAnnot.attr("PageRef")) ?? nonEmpty(pageAnnot.attr("PageID")) ?? filePageHint;
			for (const annotEl of pageAnnot.all("Annot")) {
				await registerAnnotation(ctx, index, annotEl, sourcePath, pageId);
			}
		}
	}
	// 直接挂在根节点下的注释
	for (const annotEl of root.all("Annot")) {
		await registerAnnotation(ctx, index, annotEl, sourcePath, filePageHint);
	}
	// 注释文件里还可以再按页面引用别的注释文件（注释可以套两层甚至更多）
	for (const pageEl of root.all("Page")) {
		const pageId =
			nonEmpty(pageEl.attr("PageID")) ?? nonEmpty(pageEl.attr("PageRef")) ?? filePageHint;
		for (const locEl of pageEl.all("FileLoc")) {
			const loc = nonEmpty(locEl.text);
			if (loc) {
				await loadAnnotationFile(ctx, index, loc, sourcePath, pageId);
			}
		}
	}
}

/** 解析过程中用来收集注释的可变容器 */
interface AnnotationCollector {
	byPage: Map<string, OfdAnnotation[]>;
	orphans: OfdAnnotation[];
}

/** 读取文档里的全部注释并按页面归类 */
export async function loadAnnotations(
	ctx: ParseContext,
	docRoot: XmlElement,
	docFile: string,
): Promise<AnnotationIndex> {
	const index: AnnotationCollector = { byPage: new Map(), orphans: [] };
	const annotationsEl = docRoot.child("Annotations");
	if (!annotationsEl) {
		return index;
	}
	// 写法一：元素文本就是一个注释文件的路径
	const asLoc = nonEmpty(annotationsEl.text) ?? nonEmpty(annotationsEl.attr("BaseLoc"));
	if (asLoc) {
		await loadAnnotationFile(ctx, index, asLoc, docFile, undefined);
		return index;
	}
	// 写法二：按页面分别引用注释文件
	for (const pageEl of annotationsEl.all("Page")) {
		const pageId = nonEmpty(pageEl.attr("PageID")) ?? nonEmpty(pageEl.attr("PageRef"));
		for (const locEl of pageEl.all("FileLoc")) {
			const loc = nonEmpty(locEl.text);
			if (loc) {
				await loadAnnotationFile(ctx, index, loc, docFile, pageId);
			}
		}
	}
	// 写法三：注释直接写在文档里
	for (const annotEl of annotationsEl.all("Annot")) {
		await registerAnnotation(ctx, index, annotEl, docFile, undefined);
	}
	return index;
}
