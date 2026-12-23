/**
 * OFD 文档的解析入口：把一个 OFD 文件的字节解析成 OfdDocument。
 *
 * 解析按下面的顺序进行，每一步只依赖前面步骤的产物：
 *
 *   1. OFD.xml                  → 文档元信息、文档入口（DocRoot）、签章清单的位置
 *   2. Document.xml             → 默认页面区域、文档级资源、模板页、页面清单
 *   3. 资源文件                 → 字体、图片、绘制参数、颜色空间、复合图元的定义
 *   4. 模板页与各页面的内容文件  → 图元对象
 *   5. 注释、签章、大纲、附件、标引
 *   6. 组装：把注释和印章归到各自的页面上
 *
 * ## 容错策略
 *
 * 只有「没有它文档就不存在」的问题才让解析失败：找不到 OFD.xml、找不到 Document.xml、
 * 这些文件完全无法解析。其他任何问题——某一页读不出来、资源缺失、签章数据损坏——
 * 都只记录一条告警（见 OfdDocument.warnings），然后继续。
 *
 * 唯一的例外是「资源登记了、但文件不在包里」：只有被图元实际引用到的资源才告警。
 * 很多文件的资源表是一整套模板，实际只带、只用其中一部分，没用到的那部分缺文件不该刷屏
 * （见 resourceUse.ts）。
 */

import { OfdError, OfdErrorCode } from "../core/errors";
import { compact } from "../core/object";
import { parseIntegerOr } from "../core/values";
import { type OfdWarning, OfdWarningCode, WarningCollector } from "../core/warnings";
import { OfdDocument } from "../model/document";
import { OfdResourceChain } from "../model/resourceChain";
import type {
	OfdAnnotation,
	OfdGraphicUnit,
	OfdPage,
	OfdPageContent,
	OfdPageTemplateRef,
	OfdResourceBag,
	OfdSealPlacement,
	OfdTemplatePage,
	TemplateZOrder,
} from "../model/types";
import { resolveLocDetailed } from "../package/locate";
import { OfdPackage, type OfdPackageOptions } from "../package/ofdPackage";
import { loadAnnotations } from "./annotations";
import { nonEmpty } from "./common";
import type { ParseContext } from "./context";
import {
	loadAttachments,
	loadCustomTags,
	loadOutlines,
	parseBookmarks,
	parseDocInfo,
	parseStampAnnots,
} from "./documentParts";
import { collectGlyphMaps } from "./glyphMap";
import { type ContentFileParse, parseContentFile } from "./page";
import { loadResourceBags, mergePageArea, parsePageArea } from "./resources";
import { ResourceUseTracker } from "./resourceUse";
import { loadSignatures, type SignatureDeps, type UnplacedSeal } from "./signatures";

/** 解析选项 */
export interface ParseOptions {
	/** 每发现一条告警就回调一次，适合做「解析进度 + 问题提示」的界面 */
	readonly onWarning?: (warning: OfdWarning) => void;
	/**
	 * 最多保存多少条告警，默认 500。
	 * 一份坏得很彻底的文件可能产生上十万条告警，超出上限的部分只计数、不保存。
	 */
	readonly maxWarnings?: number;
	/** ZIP 包读取选项（解压大小上限、缓存上限） */
	readonly package?: OfdPackageOptions;
}

/**
 * 嵌套 OFD 印章的最大解析层数。
 * 印章本身可以是一个 OFD 文件，而这个 OFD 文件理论上又可以带着自己的签章和嵌套印章……
 * 限制层数是为了防止构造出来的恶意文件导致无限递归。
 */
const MAX_NESTED_DEPTH = 2;

/**
 * 解析一个 OFD 文件。
 *
 * @param data 文件的原始字节
 * @param options 解析选项
 * @returns 解析完成的文档对象
 * @throws OfdError 只有在文件根本不是 OFD、或者缺少入口文件时才会抛出：
 *   - InvalidPackage：不是 ZIP 包，或没有 DocBody；
 *   - MissingEntry：找不到 OFD.xml 或 Document.xml；
 *   - MalformedXml：OFD.xml 或 Document.xml 完全无法解析。
 * 其他问题都不会抛出，而是记录在 doc.warnings 里。
 */
export async function parseOfd(
	data: ArrayBuffer | Uint8Array,
	options: ParseOptions = {},
): Promise<OfdDocument> {
	return parseAtDepth(data, options, 0);
}

async function parseAtDepth(
	data: ArrayBuffer | Uint8Array,
	options: ParseOptions,
	depth: number,
): Promise<OfdDocument> {
	const pkg = await OfdPackage.load(data, options.package);
	try {
		return await assemble(pkg, options, depth);
	} catch (error) {
		// 解析中途失败时把已经打开的包释放掉，不要等垃圾回收
		pkg.dispose();
		throw error;
	}
}

/** 把页面内容里的图元登记到「ID → 对象」索引里。ID 重复时保留先出现的那个 */
function indexObjects(
	content: readonly OfdPageContent[],
	index: Map<string, OfdGraphicUnit>,
): void {
	for (const node of content) {
		if (node.kind === "block" || node.kind === "layer") {
			indexObjects(node.children, index);
		} else if (node.id !== undefined && !index.has(node.id)) {
			index.set(node.id, node);
		}
	}
}

/**
 * 把一组内容里的图元与它们所属的资源链的对应关系登记到表里（供 OfdDocument 查找资源）。
 * 同时把「图元 + 资源链」逐个追加到 sink 里：登记表本身是 WeakMap，没法遍历，
 * 而解析结束时还需要遍历一遍全部文字对象（汇总字形变换表，见 glyphMap.ts）。
 */
function bindResources(
	registry: WeakMap<OfdGraphicUnit, OfdResourceChain>,
	content: readonly OfdPageContent[],
	resources: OfdResourceChain,
	sink: Array<readonly [OfdGraphicUnit, OfdResourceChain]> = [],
): void {
	for (const node of content) {
		if (node.kind === "block" || node.kind === "layer") {
			bindResources(registry, node.children, resources, sink);
		} else {
			registry.set(node, resources);
			sink.push([node, resources]);
		}
	}
}

/** 页面内容文件读不出来时用的空结果：仍然保留这一页，保证页序号与文档一致 */
function emptyContentFile(file: string): ContentFileParse {
	return { file, content: [], resourceBags: [], templates: [] };
}

/** 页面引用的模板页：只保留文档里确实定义了的，找不到的记一条告警 */
function resolveTemplateRefs(
	refs: readonly OfdPageTemplateRef[],
	templates: ReadonlyMap<string, OfdTemplatePage>,
	warnings: WarningCollector,
	path: string,
): readonly OfdPageTemplateRef[] {
	return refs.filter((ref) => {
		if (templates.has(ref.templateId)) {
			return true;
		}
		warnings.add(
			OfdWarningCode.MissingResource,
			`页面引用的模板页（ID=${ref.templateId}）在文档里没有定义，这部分内容无法显示`,
			{ path },
		);
		return false;
	});
}

/** 读模板页的默认层级：Background 在正文之下，Foreground 在正文之上；没写或写错时为 undefined */
function readZOrder(raw: string | undefined): TemplateZOrder | undefined {
	return raw === "Background" || raw === "Foreground" ? raw : undefined;
}

/** 判断一个注释是不是「印章占位」：类型为 Stamp，并且自己没有外观内容 */
function isSealPlaceholder(annotation: OfdAnnotation): boolean {
	return (
		annotation.type.toLowerCase() === "stamp" &&
		(annotation.appearance === undefined || annotation.appearance.content.length === 0)
	);
}

async function assemble(
	pkg: OfdPackage,
	options: ParseOptions,
	depth: number,
): Promise<OfdDocument> {
	const warnings = new WarningCollector(
		compact({ onWarning: options.onWarning, maxStored: options.maxWarnings }),
	);

	// ==== 1. OFD.xml ====
	const ofdEntry = pkg.resolveDetailed("OFD.xml");
	if (!ofdEntry) {
		throw new OfdError(OfdErrorCode.MissingEntry, "包内没有 OFD.xml 文件，不是有效的 OFD 文件");
	}
	const ofdFile = ofdEntry.name;
	const ofdRoot = await pkg.readXml(ofdFile);
	if (ofdRoot.name.toLowerCase() !== "ofd") {
		warnings.add(OfdWarningCode.NonStandard, "OFD.xml 的根元素不是 <OFD>，文件结构不规范", {
			path: ofdFile,
		});
	}
	const version = nonEmpty(ofdRoot.attr("Version"));
	if (version && !/^1(?:\.\d+)?$/.test(version)) {
		warnings.add(
			OfdWarningCode.Unsupported,
			`文件声明的 OFD 版本是 ${version}，本库按 1.0 版规范解析，个别新特性可能显示不正确`,
			{ path: ofdFile },
		);
	}
	const docBodies = ofdRoot.all("DocBody");
	const docBody = docBodies[0];
	if (!docBody) {
		throw new OfdError(OfdErrorCode.InvalidPackage, "OFD.xml 里没有 DocBody，不是有效的 OFD 文件", {
			path: ofdFile,
		});
	}
	if (docBodies.length > 1) {
		warnings.add(
			OfdWarningCode.Unsupported,
			`文件里包含 ${docBodies.length} 个文档，只解析了第一个`,
			{
				path: ofdFile,
			},
		);
	}
	const info = parseDocInfo(docBody.child("DocInfo"));

	// ==== 2. Document.xml ====
	const docRootLoc = nonEmpty(docBody.child("DocRoot")?.text);
	if (!docRootLoc) {
		throw new OfdError(
			OfdErrorCode.MissingRequiredField,
			"OFD.xml 里没有 DocRoot，不知道文档入口在哪",
			{
				path: ofdFile,
			},
		);
	}
	const docRootEntry = resolveLocDetailed(pkg, ofdFile, docRootLoc);
	if (!docRootEntry) {
		throw new OfdError(OfdErrorCode.MissingEntry, `找不到文档入口文件：${docRootLoc}`, {
			path: ofdFile,
		});
	}
	const documentFile = docRootEntry.resolved.name;
	const ctx: ParseContext = {
		pkg,
		warnings,
		docFile: documentFile,
		resourceUse: new ResourceUseTracker(),
	};
	// Document.xml 是整个文档的骨架，它解析不了就什么都做不了，所以这里用严格模式（解析失败会抛出）
	const documentRoot = await pkg.readXml(documentFile);
	const commonData = documentRoot.child("CommonData");
	const rawMaxUnitId = nonEmpty(commonData?.child("MaxUnitID")?.text);

	// ==== 3. 文档级资源 ====
	// 按它们在 CommonData 里出现的顺序排列，排在前面的优先
	const documentBags: OfdResourceBag[] = [];
	for (const resEl of commonData?.children ?? []) {
		const name = resEl.name.toLowerCase();
		if (name === "publicres" || name === "documentres") {
			documentBags.push(...(await loadResourceBags(ctx, [resEl], documentFile)));
		}
	}
	const documentResources = new OfdResourceChain(documentBags);
	const defaultPageArea = parsePageArea(commonData?.child("PageArea"));

	// 贯穿整个解析过程的几个容器
	const resourceChains = new WeakMap<OfdGraphicUnit, OfdResourceChain>();
	// 全文档的「图元 + 它所属的资源链」。WeakMap 不能遍历，所以另存一份线性的列表，
	// 解析结束时用它汇总字形变换表（见 glyphMap.ts）。
	// 各页面是并行解析的，列表里的顺序不固定，但汇总结果与顺序无关
	const unitChains: Array<readonly [OfdGraphicUnit, OfdResourceChain]> = [];
	const nestedDocuments: OfdDocument[] = [];

	/** 解析「嵌套 OFD 形式」的印章文档 */
	const sealDeps: SignatureDeps = {
		parseNestedOfd: async (bytes) => {
			if (depth >= MAX_NESTED_DEPTH) {
				return undefined;
			}
			try {
				// 嵌套印章文档里的告警没有展示价值，直接丢弃
				const nested = await parseAtDepth(bytes, {}, depth + 1);
				nestedDocuments.push(nested);
				return nested;
			} catch {
				return undefined;
			}
		},
	};

	// ==== 4. 模板页 ====
	const templatePages = new Map<string, OfdTemplatePage>();
	for (const templateEl of commonData?.all("TemplatePage") ?? []) {
		const templateId = nonEmpty(templateEl.attr("ID"));
		const baseLoc = nonEmpty(templateEl.attr("BaseLoc"));
		if (!templateId || !baseLoc) {
			warnings.add(OfdWarningCode.NonStandard, "模板页 TemplatePage 缺少 ID 或 BaseLoc，已跳过", {
				path: documentFile,
			});
			continue;
		}
		const located = resolveLocDetailed(pkg, documentFile, baseLoc);
		if (!located) {
			warnings.add(OfdWarningCode.MissingFile, `找不到模板页文件：${baseLoc}`, {
				path: documentFile,
			});
			continue;
		}
		const parsed =
			(await parseContentFile(ctx, located.resolved)) ?? emptyContentFile(located.resolved.name);
		const zOrder = readZOrder(nonEmpty(templateEl.attr("ZOrder")));
		const resources = new OfdResourceChain([...parsed.resourceBags, ...documentBags]);
		bindResources(resourceChains, parsed.content, resources, unitChains);
		templatePages.set(
			templateId,
			compact({
				id: templateId,
				name: nonEmpty(templateEl.attr("Name")),
				zOrder,
				file: parsed.file,
				resources,
				area: parsed.area,
				content: parsed.content,
				actions: parsed.actions,
			}),
		);
	}

	// ==== 5. 页面 ====
	const pageEls = documentRoot.child("Pages")?.all("Page") ?? [];
	const pages = await Promise.all(
		pageEls.map(async (pageEl, index): Promise<OfdPage> => {
			const pageId = nonEmpty(pageEl.attr("ID"));
			const baseLoc = nonEmpty(pageEl.attr("BaseLoc"));
			if (!baseLoc) {
				warnings.add(OfdWarningCode.NonStandard, `第 ${index + 1} 页没有写 BaseLoc，按空白页处理`, {
					path: documentFile,
				});
				return compact({
					index,
					id: pageId,
					file: "",
					resources: documentResources,
					area: mergePageArea(undefined, defaultPageArea, ctx, documentFile),
					content: [],
					templates: [],
					annotations: [],
					seals: [],
				});
			}
			const located = resolveLocDetailed(pkg, documentFile, baseLoc);
			if (!located) {
				warnings.add(OfdWarningCode.MissingFile, `找不到第 ${index + 1} 页的内容文件：${baseLoc}`, {
					path: documentFile,
				});
			} else if (located.rule === "fallback") {
				warnings.add(
					OfdWarningCode.NonStandard,
					`第 ${index + 1} 页的路径「${baseLoc}」写法不符合规范，靠兼容规则才找到`,
					{ path: documentFile },
				);
			}
			const parsed = located
				? ((await parseContentFile(ctx, located.resolved)) ??
					emptyContentFile(located.resolved.name))
				: emptyContentFile(baseLoc);
			// 页面自己的资源优先于文档级资源
			const resources = new OfdResourceChain([...parsed.resourceBags, ...documentBags]);
			bindResources(resourceChains, parsed.content, resources, unitChains);
			return compact({
				index,
				id: pageId,
				file: parsed.file,
				resources,
				area: mergePageArea(parsed.area, defaultPageArea, ctx, parsed.file),
				content: parsed.content,
				actions: parsed.actions,
				templates: resolveTemplateRefs(parsed.templates, templatePages, warnings, parsed.file),
				annotations: [],
				seals: [],
			});
		}),
	);

	// ==== 6. 对象索引（标引通过对象 ID 引用页面上的文字） ====
	const objectsById = new Map<string, OfdGraphicUnit>();
	for (const page of pages) {
		indexObjects(page.content, objectsById);
	}

	// ==== 7. 注释、签章、大纲、附件、标引（互不依赖，并行加载） ====
	const [annotationIndex, signatureResult, outlines, attachments, customTags] = await Promise.all([
		loadAnnotations(ctx, documentRoot, documentFile),
		loadSignatures(ctx, ofdFile, ofdRoot, sealDeps),
		loadOutlines(ctx, documentRoot, documentFile),
		loadAttachments(ctx, documentRoot, documentFile),
		loadCustomTags(ctx, documentRoot, documentFile, objectsById),
	]);

	// ==== 8. 把注释和印章归到各自的页面上 ====
	const { pages: finalPages, leftoverSeals } = attachToPages(pages, {
		annotationIndex,
		sealsByPage: signatureResult.sealsByPage,
		sealsWithoutPage: signatureResult.sealsWithoutPage,
		unplaced: signatureResult.unplaced,
		resourceChains,
		unitChains,
	});
	if (leftoverSeals.length > 0) {
		warnings.add(
			OfdWarningCode.Unsupported,
			`有 ${leftoverSeals.length} 个印章在文件里找不到摆放位置，页面上不会显示这些印章：${leftoverSeals.map((seal) => seal.signature.seal?.sealName ?? seal.signature.id ?? "未命名印章").join("、")}`,
		);
	}

	// 「资源文件不在包里」的告警是挂起的：到这里所有内容都解析完了，
	// 可以按「这个资源有没有被图元引用」决定哪些该报、哪些是无关信息
	ctx.resourceUse.flush(warnings);

	// 内嵌字体常常不带字符对照表，对照关系散落在各个文字对象的字形变换表里。
	// 这里按字体汇总成双向表：glyphMaps 用于补全字体 cmap，glyphChars 用于渲染时按字形编号精确取字（见 glyphMap.ts）
	const { glyphMaps, glyphChars } = collectGlyphMaps(unitChains);

	return new OfdDocument({
		pkg,
		version,
		entryFile: ofdFile,
		documentFile,
		info,
		maxUnitId: rawMaxUnitId ? parseIntegerOr(rawMaxUnitId, Number.NaN) : undefined,
		defaultPageArea,
		pages: finalPages,
		templatePages,
		documentResources,
		signatures: signatureResult.signatures,
		stampAnnots: parseStampAnnots(documentRoot),
		attachments,
		outlines,
		bookmarks: parseBookmarks(documentRoot),
		customTags,
		warnings: warnings.finish(),
		objectsById,
		resourceChains,
		glyphMaps,
		glyphChars,
		nestedDocuments,
	});
}

/** attachToPages 需要的全部输入 */
interface AttachInput {
	readonly annotationIndex: Awaited<ReturnType<typeof loadAnnotations>>;
	readonly sealsByPage: ReadonlyMap<string, readonly OfdSealPlacement[]>;
	readonly sealsWithoutPage: readonly OfdSealPlacement[];
	readonly unplaced: readonly UnplacedSeal[];
	readonly resourceChains: WeakMap<OfdGraphicUnit, OfdResourceChain>;
	/** 全文档的「图元 + 资源链」列表，注释外观里的图元也要登记进去 */
	readonly unitChains: Array<readonly [OfdGraphicUnit, OfdResourceChain]>;
}

/**
 * 把注释和印章挂到各自的页面上，返回新的页面数组，以及最终也没找到位置的印章。
 * 页面对象是不可变的，所以这里是生成带注释和印章的新对象，而不是原地修改。
 *
 * 归属规则：
 *   - 注释和印章按「页面 ID」归属；文件里没写页面 ID 的，归到第一页（多数带注释的文件只有一页）；
 *   - 个别厂商不把印章位置写进签章信息，而是写成一个外观为空的 Stamp 注释。
 *     这种注释会和「有画面但没有摆放位置」的签章按出现顺序一一配对。
 */
function attachToPages(
	pages: readonly OfdPage[],
	input: AttachInput,
): { pages: readonly OfdPage[]; leftoverSeals: readonly UnplacedSeal[] } {
	const { annotationIndex, sealsByPage, sealsWithoutPage, unplaced, resourceChains, unitChains } =
		input;
	// 等待配对的印章
	const pending = [...unplaced];

	const finalPages = pages.map((page) => {
		const byId = page.id === undefined ? [] : (sealsByPage.get(page.id) ?? []);
		const ownAnnotations = page.id === undefined ? [] : (annotationIndex.byPage.get(page.id) ?? []);
		const annotations =
			page.index === 0 ? [...ownAnnotations, ...annotationIndex.orphans] : [...ownAnnotations];
		const seals: OfdSealPlacement[] = [...byId, ...(page.index === 0 ? sealsWithoutPage : [])].map(
			(seal) => compact({ ...seal, pageIndex: page.index }),
		);

		const kept: OfdAnnotation[] = [];
		for (const annotation of annotations) {
			const next = pending[0];
			const boundary =
				next && isSealPlaceholder(annotation) ? annotation.appearance?.boundary : undefined;
			if (next && boundary) {
				pending.shift();
				seals.push(
					compact({
						signature: next.signature,
						id: annotation.id,
						pageId: page.id,
						pageIndex: page.index,
						boundary,
						appearance: next.appearance,
					}),
				);
				continue;
			}
			kept.push(annotation);
			// 注释外观里的图元也用这一页的资源链
			if (annotation.appearance) {
				bindResources(resourceChains, annotation.appearance.content, page.resources, unitChains);
			}
		}
		return compact({ ...page, annotations: kept, seals });
	});
	return { pages: finalPages, leftoverSeals: pending };
}
