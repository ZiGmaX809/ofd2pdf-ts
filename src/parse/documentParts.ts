/**
 * 文档里「非正文」部分的解析：文档信息、大纲、书签、附件、标引。
 *
 * 这些内容都不影响页面渲染，所以统一采取最宽容的策略：
 * 文件找不到、XML 坏了、字段缺了，一律只记一条告警然后跳过，绝不让文档解析失败。
 *
 * 它们在 Document.xml 里都有一个共同的写法特点——既可以内联，也可以外置：
 *   内联：<ofd:Attachments><ofd:Attachment …/></ofd:Attachments>
 *   外置：<ofd:Attachments>Attachs/Attachments.xml</ofd:Attachments>   （元素文本就是文件路径）
 * 下面的 readChildrenOrFile 就是用来统一处理这两种写法的。
 */
import { compact } from "../core/object";
import { parseNumberOr, parsePoint } from "../core/values";
import { OfdWarningCode } from "../core/warnings";
import type {
	OfdAttachment,
	OfdBookmark,
	OfdCustomTag,
	OfdDocInfo,
	OfdGraphicUnit,
	OfdOutline,
	OfdStampAnnot,
	OfdTagNode,
	OfdTagObjectRef,
} from "../model/types";
import { resolveLocDetailed } from "../package/locate";
import type { ResolvedPath } from "../package/ofdPackage";
import type { XmlElement } from "../package/xmlElement";
import { nonEmpty, parseActions, toBox } from "./common";
import type { ParseContext } from "./context";

/** 解析文档元信息（OFD.xml 里的 DocInfo） */
export function parseDocInfo(docInfoEl: XmlElement | undefined): OfdDocInfo {
	if (!docInfoEl) {
		return { keywords: [], customDatas: new Map() };
	}
	const textOf = (name: string): string | undefined => nonEmpty(docInfoEl.child(name)?.text);
	const keywords = (docInfoEl.child("Keywords")?.all("Keyword") ?? [])
		.map((keywordEl) => nonEmpty(keywordEl.text) ?? nonEmpty(keywordEl.attr("Name")))
		.filter((keyword): keyword is string => keyword !== undefined);
	const customDatas = new Map<string, string>();
	for (const dataEl of docInfoEl.child("CustomDatas")?.all("CustomData") ?? []) {
		const name = nonEmpty(dataEl.attr("Name"));
		if (name) {
			customDatas.set(name, dataEl.text.trim());
		}
	}
	return compact({
		docId: textOf("DocID"),
		title: textOf("Title"),
		author: textOf("Author"),
		subject: textOf("Subject"),
		abstract: textOf("Abstract"),
		creationDate: textOf("CreationDate"),
		modDate: textOf("ModDate"),
		docUsage: textOf("DocUsage"),
		cover: textOf("Cover"),
		keywords,
		creator: textOf("Creator"),
		creatorVersion: textOf("CreatorVersion"),
		customDatas,
	});
}

/**
 * 取出某个容器元素下的全部子元素，兼容「内联」和「外置」两种写法。
 * 外置写法下会把文件读进来，返回它根节点下的全部子元素。
 */
async function readChildrenOrFile(
	ctx: ParseContext,
	containerName: string,
	container: XmlElement | undefined,
	fromFile: string,
): Promise<readonly XmlElement[]> {
	if (!container) {
		return [];
	}
	// 有子元素说明是内联写法；注意有些内联写法带有说明性的空白文本，所以先看子元素
	if (container.children.length > 0) {
		return container.children;
	}
	const loc = nonEmpty(container.text) ?? nonEmpty(container.attr("BaseLoc"));
	if (!loc) {
		return [];
	}
	const located = resolveLocDetailed(ctx.pkg, fromFile, loc);
	if (!located) {
		ctx.warnings.add(OfdWarningCode.MissingFile, `找不到${containerName}文件：${loc}`, {
			path: fromFile,
		});
		return [];
	}
	const result = await ctx.pkg.tryReadXml(located.resolved.name);
	if (!result) {
		ctx.warnings.add(
			OfdWarningCode.XmlParseFailed,
			`${containerName}文件无法读取或解析失败：${loc}`,
			{ path: located.resolved.name },
		);
		return [];
	}
	return result.root.children;
}

// ---------------------------------------------------------------------------
// 大纲（目录书签）
// ---------------------------------------------------------------------------

/** 解析大纲。OutlineElem 可以嵌套：子项直接放在父项的后面（父项元素内部） */
function parseOutlineElem(el: XmlElement, ctx: ParseContext, path: string): OfdOutline {
	const children: OfdOutline[] = [];
	for (const child of el.all("OutlineElem")) {
		children.push(parseOutlineElem(child, ctx, path));
	}
	const rawCount = nonEmpty(el.attr("Count"));
	return compact({
		title: nonEmpty(el.child("Title")?.text) ?? nonEmpty(el.attr("Title")),
		expanded: nonEmpty(el.attr("Expanded"))
			? el.attr("Expanded")?.trim().toLowerCase() === "true"
			: undefined,
		count: rawCount ? parseNumberOr(rawCount, children.length) : undefined,
		actions: parseActions(el.child("Actions")) ?? [],
		children,
	});
}

/** 读取文档大纲 */
export async function loadOutlines(
	ctx: ParseContext,
	docRoot: XmlElement,
	docFile: string,
): Promise<readonly OfdOutline[]> {
	const outlinesEl = docRoot.child("Outlines");
	if (!outlinesEl) {
		return [];
	}
	const items = await readChildrenOrFile(ctx, "大纲", outlinesEl, docFile);
	return items
		.filter((el) => el.name.toLowerCase() === "outlineelem")
		.map((el) => parseOutlineElem(el, ctx, docFile));
}

// ---------------------------------------------------------------------------
// 书签
// ---------------------------------------------------------------------------

/** 读取书签列表（直接内联在 Document.xml 里） */
export function parseBookmarks(docRoot: XmlElement): readonly OfdBookmark[] {
	const bookmarks: OfdBookmark[] = [];
	for (const bookmarkEl of docRoot.child("Bookmarks")?.all("Bookmark") ?? []) {
		const rawZoom = nonEmpty(bookmarkEl.attr("Zoom"));
		const rawXY = nonEmpty(bookmarkEl.attr("XY"));
		bookmarks.push(
			compact({
				name: nonEmpty(bookmarkEl.attr("Name")),
				pageId: nonEmpty(bookmarkEl.attr("PageRef")) ?? nonEmpty(bookmarkEl.attr("PageID")),
				xy: rawXY ? parsePoint(rawXY) || undefined : undefined,
				zoom: rawZoom ? parseNumberOr(rawZoom, 1) : undefined,
			}),
		);
	}
	return bookmarks;
}

// ---------------------------------------------------------------------------
// 附件
// ---------------------------------------------------------------------------

/** 解析一个附件定义。附件路径可以写成 FileLoc（常见）或 FileRef（标准写法） */
function parseAttachment(el: XmlElement, ctx: ParseContext, fromFile: string): OfdAttachment {
	const fileLoc = nonEmpty(el.child("FileLoc")?.text) ?? nonEmpty(el.child("FileRef")?.text);
	let file: ResolvedPath | undefined;
	if (fileLoc) {
		file = resolveLocDetailed(ctx.pkg, fromFile, fileLoc)?.resolved;
		if (!file) {
			ctx.warnings.add(
				OfdWarningCode.MissingFile,
				`附件「${el.attr("Name") ?? ""}」的文件在包内找不到：${fileLoc}`,
				{ path: fromFile },
			);
		}
	}
	const rawSize = nonEmpty(el.attr("Size"));
	return compact({
		id: nonEmpty(el.attr("ID")),
		name: nonEmpty(el.attr("Name")),
		format: nonEmpty(el.attr("Format")),
		creationDate: nonEmpty(el.attr("CreationDate")),
		size: rawSize ? parseNumberOr(rawSize, Number.NaN) : undefined,
		visible: nonEmpty(el.attr("Visible"))
			? el.attr("Visible")?.trim().toLowerCase() === "true"
			: undefined,
		file,
		fileLoc,
	});
}

/** 读取附件列表 */
export async function loadAttachments(
	ctx: ParseContext,
	docRoot: XmlElement,
	docFile: string,
): Promise<readonly OfdAttachment[]> {
	const items = await readChildrenOrFile(ctx, "附件", docRoot.child("Attachments"), docFile);
	return items
		.filter((el) => el.name.toLowerCase() === "attachment")
		.map((el) => parseAttachment(el, ctx, docFile));
}

// ---------------------------------------------------------------------------
// 印章位置（StampAnnot）
// ---------------------------------------------------------------------------

/** 收集 Document.xml 里直接写明的印章位置（个别厂商不把它写进 Signature.xml，而是写在这里） */
export function parseStampAnnots(docRoot: XmlElement): readonly OfdStampAnnot[] {
	return docRoot.findAll("StampAnnot").map((stampEl) =>
		compact({
			id: nonEmpty(stampEl.attr("ID")),
			boundary: toBox(stampEl.attr("Boundary")),
			pageRef: nonEmpty(stampEl.attr("PageRef")) ?? nonEmpty(stampEl.attr("PageID")),
			clip: toBox(stampEl.attr("Clip")),
		}),
	);
}

// ---------------------------------------------------------------------------
// 标引（CustomTag）
// ---------------------------------------------------------------------------

/** 取一个图元对象的文字内容（只有文字对象有） */
function textOfObject(object: OfdGraphicUnit | undefined): string | undefined {
	if (object?.kind !== "text") {
		return undefined;
	}
	const text = object.textCodes.map((code) => code.text).join("");
	return text.length > 0 ? text : undefined;
}

/** 把标引数据文件里的一个元素转换成通用树节点 */
function parseTagNode(
	el: XmlElement,
	objectsById: ReadonlyMap<string, OfdGraphicUnit>,
): OfdTagNode {
	const objectRefs: OfdTagObjectRef[] = [];
	const children: OfdTagNode[] = [];
	for (const child of el.children) {
		if (child.name.toLowerCase() === "objectref") {
			// ObjectRef 不自己存文字，而是指向页面上的某个文字对象。
			// 对象 ID 可能写在 PageRef 属性上，也可能写在元素文本里，两种都试
			const pageRef = nonEmpty(child.attr("PageRef")) ?? "";
			const objectRefText = nonEmpty(child.text) ?? "";
			const target = objectsById.get(objectRefText) ?? objectsById.get(pageRef);
			objectRefs.push(compact({ pageRef, objectRefText, text: textOfObject(target) }));
		} else {
			children.push(parseTagNode(child, objectsById));
		}
	}
	return { name: el.name, attrs: el.attrs, text: el.text, children, objectRefs };
}

/** 读取标引列表，并解析每个标引的数据文件 */
export async function loadCustomTags(
	ctx: ParseContext,
	docRoot: XmlElement,
	docFile: string,
	objectsById: ReadonlyMap<string, OfdGraphicUnit>,
): Promise<readonly OfdCustomTag[]> {
	const items = await readChildrenOrFile(ctx, "标引", docRoot.child("CustomTags"), docFile);
	const tags: OfdCustomTag[] = [];
	for (const el of items) {
		if (el.name.toLowerCase() !== "customtag") {
			continue;
		}
		const fileLoc =
			nonEmpty(el.child("FileLoc")?.text) ??
			nonEmpty(el.child("FileRef")?.text) ??
			nonEmpty(el.attr("FileRef"));
		const tag = compact({
			id: nonEmpty(el.attr("ID")),
			type: nonEmpty(el.attr("Type")) ?? nonEmpty(el.attr("TypeID")),
			fileLoc,
		});
		if (!fileLoc) {
			ctx.warnings.add(OfdWarningCode.NonStandard, "标引 CustomTag 没有指定数据文件，已忽略", {
				path: docFile,
			});
			tags.push(tag);
			continue;
		}
		// 标引数据文件通常与引用它的文件在同一目录下
		const located = resolveLocDetailed(ctx.pkg, docFile, fileLoc);
		if (!located) {
			ctx.warnings.add(OfdWarningCode.MissingFile, `找不到标引数据文件：${fileLoc}`, {
				path: docFile,
			});
			tags.push(tag);
			continue;
		}
		// 标引文件的 XML 结构由各厂商自定义，而且经常不合规（命名空间没声明等），所以用容错方式读
		const result = await ctx.pkg.tryReadXml(located.resolved.name);
		if (!result?.root) {
			ctx.warnings.add(
				OfdWarningCode.XmlParseFailed,
				`标引数据文件无法解析，标引内容不可用：${fileLoc}`,
				{ path: located.resolved.name },
			);
			tags.push({ ...tag, file: located.resolved });
			continue;
		}
		tags.push({ ...tag, file: located.resolved, root: parseTagNode(result.root, objectsById) });
	}
	return tags;
}
