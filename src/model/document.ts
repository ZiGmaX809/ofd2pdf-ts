/**
 * OFD 文档对象：解析完成后得到的整份文档。
 *
 * 解析完成时，文档的全部「结构」都已经读进内存了（页面、图元、资源定义、签章、注释……），
 * 所以这个对象上的绝大多数属性和方法都是同步的，用起来不需要到处 await。
 *
 * 需要异步的只有「读取文件内容」这类操作——字体、图片、附件的字节可能很大，
 * 所以解析阶段只记下它们在包里的位置，等真正用到时才读：
 *   loadImage / loadFont / loadAttachment / readFile。
 *
 * ## 资源查找
 *
 * 图元对象上只记了资源的 ID（例如 Font="4"），要把 ID 换成实际的字体或图片，
 * 得知道这个图元所在页面的「资源链」。解析器在解析每个页面时，
 * 会把页面里的图元和该页面的资源链的对应关系记到一张表里（OfdDocumentData.resourceChains），
 * fontOf / mediaOf / loadImage 就是靠这张表工作的。
 *
 * ## 资源释放
 *
 * 文档对象背后持有 ZIP 包和解压缓存。用完之后调用 dispose() 可以立刻释放内存；
 * 不调用也没关系，文档对象不再被引用时内存会被垃圾回收。
 * 调用 dispose() 之后就不能再使用这个文档对象里需要读文件的方法。
 */

import { OfdError, OfdErrorCode } from "../core/errors";
import { repairEmbeddedFont } from "../core/fontRepair";
import { type SniffedFormat, sniffFormat } from "../core/sniff";
import type { OfdWarning } from "../core/warnings";
import type { OfdPackage } from "../package/ofdPackage";
import type { OfdResourceChain } from "./resourceChain";
import type {
	OfdAttachment,
	OfdBookmark,
	OfdCustomTag,
	OfdDocInfo,
	OfdFontResource,
	OfdGraphicUnit,
	OfdImageObject,
	OfdMediaResource,
	OfdOutline,
	OfdPage,
	OfdPageArea,
	OfdSignature,
	OfdStampAnnot,
	OfdTagNode,
	OfdTemplatePage,
	OfdTextObject,
} from "./types";

/** 读取出来的一张图片 */
export interface OfdImage {
	/** 图片的字节内容 */
	readonly bytes: Uint8Array;
	/** 按文件头识别出的格式。以它为准，不要相信 XML 里声明的 Format 或文件扩展名 */
	readonly format: SniffedFormat;
	/** 图片在包内的路径 */
	readonly file: string;
	/** 实际取到图片所用的资源 ID：原图片读不到、改用替代资源时，它与图元上的 ResourceID 不同 */
	readonly resourceId: string | undefined;
}

/** 构造文档对象所需的全部数据，由解析器（src/parse/parser.ts）准备 */
export interface OfdDocumentData {
	readonly pkg: OfdPackage;
	readonly version: string | undefined;
	readonly entryFile: string;
	readonly documentFile: string;
	readonly info: OfdDocInfo;
	readonly maxUnitId: number | undefined;
	readonly defaultPageArea: OfdPageArea | undefined;
	readonly pages: readonly OfdPage[];
	readonly templatePages: ReadonlyMap<string, OfdTemplatePage>;
	readonly documentResources: OfdResourceChain;
	readonly signatures: readonly OfdSignature[];
	readonly stampAnnots: readonly OfdStampAnnot[];
	readonly attachments: readonly OfdAttachment[];
	readonly outlines: readonly OfdOutline[];
	readonly bookmarks: readonly OfdBookmark[];
	readonly customTags: readonly OfdCustomTag[];
	readonly warnings: readonly OfdWarning[];
	readonly objectsById: ReadonlyMap<string, OfdGraphicUnit>;
	/**
	 * 图元对象 → 它所在页面（或模板页、注释外观）的资源链。
	 * 用 WeakMap 是因为它的生命周期应该和图元对象一致：图元没人用了，这条记录就可以被回收。
	 */
	readonly resourceChains: WeakMap<OfdGraphicUnit, OfdResourceChain>;
	/**
	 * 每个内嵌字体的「字符编码 → 字形编号」对照，汇总自全文档的字形变换表（CGTransform）。
	 * 内嵌字体经常不带字符对照表，读取字体文件时要靠它把字体补完整（见 loadFont 与 parse/glyphMap.ts）
	 */
	readonly glyphMaps: ReadonlyMap<OfdFontResource, ReadonlyMap<number, number>>;
	/**
	 * 每个内嵌字体的「字形编号 → 渲染字符」对照，与 glyphMaps 同步生成。
	 * 渲染带 CGTransform 的文字时用它把 Glyphs 列表还原成能精确命中 cmap 的字符序列。
	 */
	readonly glyphChars: ReadonlyMap<OfdFontResource, ReadonlyMap<number, string>>;
	/** 文档里的嵌套 OFD 印章文档（解析过程中逐步加入，随本文档一起释放） */
	readonly nestedDocuments: OfdDocument[];
}

/** 标引数据转换后的值：字符串、对象（字段名到值的映射）或数组 */
export type TagValue = string | { readonly [name: string]: TagValue } | readonly TagValue[];

/**
 * 把标引数据的节点树转换成便于使用的形式。
 *
 * 标引文件的 XML 结构由厂商自定义，但语义都是「字段名: 值」。转换规则：
 *   - 没有子字段的节点是叶子，值是字符串：优先取它引用的页面对象上的文字，其次取它自己的文字；
 *   - 有子字段的节点转成对象，键是子字段的元素名；
 *   - 重名的子字段汇总成数组（例如电子发票里的多个商品行）。
 */
function tagNodeToValue(node: OfdTagNode): TagValue {
	if (node.children.length === 0) {
		const referenced = node.objectRefs.map((ref) => ref.text ?? "").join("");
		return referenced.length > 0 ? referenced : node.text.trim();
	}
	const record: Record<string, TagValue> = {};
	node.children.forEach((child) => {
		const value = tagNodeToValue(child);
		if (Object.hasOwn(record, child.name)) {
			const existing = record[child.name] as TagValue;
			record[child.name] = Array.isArray(existing) ? [...existing, value] : [existing, value];
		} else {
			record[child.name] = value;
		}
	});
	return record;
}

/** 文档对象。通过 parseOfd() 创建 */
export class OfdDocument {
	readonly #data: OfdDocumentData;
	#disposed = false;
	/** 已经读过（并补完整）的字体文件：字体资源 → 读取过程。同一个字体只读一次，并发调用共用同一次读取 */
	readonly #repairedFonts = new Map<OfdFontResource, Promise<Uint8Array | undefined>>();

	/** @internal 由解析器调用，使用方请通过 parseOfd() 得到文档对象 */
	constructor(data: OfdDocumentData) {
		this.#data = data;
	}

	// -----------------------------------------------------------------------
	// 文档级信息
	// -----------------------------------------------------------------------

	/** 解析过程中发现的全部问题（文件不规范、资源缺失等） */
	get warnings(): readonly OfdWarning[] {
		return this.#data.warnings;
	}

	/** OFD 格式的版本号，例如 "1.0"、"1.1" */
	get version(): string | undefined {
		return this.#data.version;
	}

	/** 文档元信息：标题、作者、创建时间等 */
	get info(): OfdDocInfo {
		return this.#data.info;
	}

	/** 文档里最大的对象 ID。给文档追加新对象时，新对象的 ID 应当比它大 */
	get maxUnitId(): number | undefined {
		return this.#data.maxUnitId;
	}

	/** OFD.xml 在包内的路径 */
	get entryFile(): string {
		return this.#data.entryFile;
	}

	/** Document.xml 在包内的路径 */
	get documentFile(): string {
		return this.#data.documentFile;
	}

	/** 文档默认的页面区域（没有单独指定区域的页面都使用它） */
	get defaultPageArea(): OfdPageArea | undefined {
		return this.#data.defaultPageArea;
	}

	/** 全部页面，按顺序排列 */
	get pages(): readonly OfdPage[] {
		return this.#data.pages;
	}

	/** 页数 */
	get pageCount(): number {
		return this.#data.pages.length;
	}

	/** 模板页，键是模板页 ID */
	get templatePages(): ReadonlyMap<string, OfdTemplatePage> {
		return this.#data.templatePages;
	}

	/** 文档级的公共资源（所有页面共享的那一部分） */
	get documentResources(): OfdResourceChain {
		return this.#data.documentResources;
	}

	/** 全部签章 */
	get signatures(): readonly OfdSignature[] {
		return this.#data.signatures;
	}

	/** Document.xml 里直接写明的印章位置 */
	get stampAnnots(): readonly OfdStampAnnot[] {
		return this.#data.stampAnnots;
	}

	/** 全部附件 */
	get attachments(): readonly OfdAttachment[] {
		return this.#data.attachments;
	}

	/** 大纲（目录书签） */
	get outlines(): readonly OfdOutline[] {
		return this.#data.outlines;
	}

	/** 书签 */
	get bookmarks(): readonly OfdBookmark[] {
		return this.#data.bookmarks;
	}

	/** 标引 */
	get customTags(): readonly OfdCustomTag[] {
		return this.#data.customTags;
	}

	/** 取指定序号的页面（从 0 开始）；越界时返回 undefined */
	getPage(index: number): OfdPage | undefined {
		return this.#data.pages[index];
	}

	/** 按 ID 查找页面 */
	findPageById(pageId: string | undefined): OfdPage | undefined {
		return pageId === undefined ? undefined : this.#data.pages.find((page) => page.id === pageId);
	}

	/** 按对象的 ID 查找页面上的图元对象（标引、书签等通过 ID 引用对象） */
	getObjectById(objectId: string | undefined): OfdGraphicUnit | undefined {
		return objectId === undefined ? undefined : this.#data.objectsById.get(objectId);
	}

	/**
	 * 把标引数据转换成便于使用的对象（转换规则见 tagNodeToValue）。
	 *
	 * @example
	 * ```ts
	 * const invoice = doc.customTagData("Invoice");
	 * // → { InvoiceCode: "033002100211", BuyerName: "某某公司", Item: [{…}, {…}], … }
	 * ```
	 * @param tag 标引对象；也可以直接传标引的类型（例如 "Invoice"）或 ID
	 * @returns 转换后的数据；找不到标引、或标引没有数据时返回 undefined
	 */
	customTagData(tag: OfdCustomTag | string | undefined): TagValue | undefined {
		const target =
			typeof tag === "string"
				? this.#data.customTags.find((item) => item.type === tag || item.id === tag)
				: tag;
		return target?.root ? tagNodeToValue(target.root) : undefined;
	}

	// -----------------------------------------------------------------------
	// 资源查找
	// -----------------------------------------------------------------------

	/** 取图元对象所属的资源链（用于解析它引用的字体、图片、绘制参数） */
	resourceChainOf(unit: OfdGraphicUnit): OfdResourceChain | undefined {
		return this.#data.resourceChains.get(unit);
	}

	/** 取文字对象引用的字体；对象没写字体、或资源里没有这个字体时返回 undefined */
	fontOf(text: OfdTextObject): OfdFontResource | undefined {
		return this.#data.resourceChains.get(text)?.font(text.fontId);
	}

	/**
	 * 取图片对象引用的多媒体资源。
	 * 原图片不存在时自动改用替代资源（图元上的 Substitution）。
	 */
	mediaOf(image: OfdImageObject): OfdMediaResource | undefined {
		const chain = this.#data.resourceChains.get(image);
		return chain?.media(image.resourceId) ?? chain?.media(image.substitutionId);
	}

	// -----------------------------------------------------------------------
	// 读取文件内容
	// -----------------------------------------------------------------------

	/**
	 * 读取图片对象对应的图片内容。
	 * 原图片读不到（文件缺失、内容不是图片）时自动改用替代资源；都拿不到时返回 undefined。
	 * 只适用于页面正文、模板页、注释外观里的图片对象；复合图元、图案单元里的图片对象
	 * 没有登记资源链，请改用 loadMediaImage 并传入绘制指令里带的资源（ObjectImageSource.medias）。
	 */
	async loadImage(image: OfdImageObject): Promise<OfdImage | undefined> {
		const chain = this.#data.resourceChains.get(image);
		const medias: OfdMediaResource[] = [];
		// 依次尝试原图片、替代图片
		for (const resourceId of [image.resourceId, image.substitutionId]) {
			const media = resourceId === undefined ? undefined : chain?.media(resourceId);
			if (media && !medias.includes(media)) {
				medias.push(media);
			}
		}
		return this.loadMediaImage(medias);
	}

	/**
	 * 按顺序读取一组图片资源，返回第一张能读出来的图片。
	 * 都读不到时返回 undefined。
	 */
	async loadMediaImage(medias: readonly OfdMediaResource[]): Promise<OfdImage | undefined> {
		for (const media of medias) {
			const file = media.file;
			if (!file) {
				continue;
			}
			const bytes = await this.readFile(file.name).catch(() => undefined);
			// 拿到字节后再按文件头确认一遍：内容不是图片就当作读失败，继续尝试下一个
			const format = bytes ? sniffFormat(bytes) : undefined;
			if (bytes && format && format !== "zip") {
				return { bytes, format, file: file.name, resourceId: media.id };
			}
		}
		return undefined;
	}

	/**
	 * 取某个内嵌字体的「字形编号 → 渲染字符」对照表（来自全文档的 CGTransform）。
	 * 用于在绘制指令层按 CGTransform 指定的字形编号精确渲染。
	 */
	glyphCharsOf(font: OfdFontResource): ReadonlyMap<number, string> | undefined {
		return this.#data.glyphChars.get(font);
	}

	/**
	 * 读取字体的文件内容，必要时会把文件补完整。
	 *
	 * 可以直接传字体资源，也可以传文字对象（会自动找到它引用的字体）。
	 * 一个字体可以对应多个字体文件，按顺序读取，返回第一个能读出来的。
	 *
	 * 版式软件嵌入的字体经常不带字符对照表（cmap），字符怎么对应到字形改由页面内容里的
	 * 字形变换表逐字写明。这样的字体浏览器和 pdf-lib 都没法直接用，所以这里读取之后会先把
	 * 对照表补进字体文件（同时补上缺的 post、name 基础表），返回补完整的文件。
	 * 同一个字体只补一次，结果缓存在文档对象里。
	 *
	 * 字体没有内嵌时返回 undefined，调用方应当回退到系统字体。
	 */
	async loadFont(font: OfdFontResource | OfdTextObject): Promise<Uint8Array | undefined> {
		const resource = "kind" in font ? this.fontOf(font) : font;
		if (!resource) {
			return undefined;
		}
		let loaded = this.#repairedFonts.get(resource);
		if (!loaded) {
			loaded = this.#loadAndRepairFont(resource);
			this.#repairedFonts.set(resource, loaded);
			// 文档已被释放等情况下读取会失败：不缓存失败结果，让下一次调用照常报错
			loaded.catch(() => this.#repairedFonts.delete(resource));
		}
		return loaded;
	}

	/** 读出字体文件并补完整（见 loadFont） */
	async #loadAndRepairFont(resource: OfdFontResource): Promise<Uint8Array | undefined> {
		for (const file of resource.files) {
			const bytes = await this.readFile(file.name).catch(() => undefined);
			if (bytes && bytes.length > 0) {
				return repairEmbeddedFont(bytes, this.#data.glyphMaps.get(resource), resource.fontName);
			}
		}
		return undefined;
	}

	/** 读取附件的文件内容 */
	async loadAttachment(attachment: OfdAttachment): Promise<Uint8Array | undefined> {
		if (!attachment.file) {
			return undefined;
		}
		return this.readFile(attachment.file.name).catch(() => undefined);
	}

	/**
	 * 读取包内的任意文件。
	 * 给调用方留的通用入口：文档里有些内容是本库不认识的（例如厂商自定义的扩展数据），
	 * 可以用这个方法按路径把它们取出来自己处理。
	 * @throws OfdError code 为 MissingEntry：文件不存在；InvalidArgument：文档已被释放
	 */
	async readFile(path: string): Promise<Uint8Array> {
		if (this.#disposed) {
			throw new OfdError(OfdErrorCode.InvalidArgument, "文档已经被释放，不能再读取文件", { path });
		}
		return this.#data.pkg.readBytes(path);
	}

	// -----------------------------------------------------------------------
	// 资源释放
	// -----------------------------------------------------------------------

	/** 释放文档占用的内存（ZIP 包、解压缓存、嵌套的印章文档）。重复调用没有副作用 */
	dispose(): void {
		if (this.#disposed) {
			return;
		}
		this.#disposed = true;
		for (const nested of this.#data.nestedDocuments) {
			nested.dispose();
		}
		this.#data.pkg.dispose();
	}

	/** 文档是否已被释放 */
	get isDisposed(): boolean {
		return this.#disposed;
	}
}
