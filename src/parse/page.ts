/**
 * 页面内容文件的解析。
 *
 * 无论是正文页面还是模板页，内容都放在一个「页面内容文件」里（通常叫 Content.xml），根节点是 ofd:Page：
 *
 *   <ofd:Page>
 *     <ofd:Area> ... </ofd:Area>              可选：覆盖文档默认的页面尺寸
 *     <ofd:PageRes BaseLoc="..."/>            可选（可多个）：页面自己的资源文件
 *     <ofd:Template TemplateID="..." ZOrder="Background"/>   可选（可多个）：引用模板页
 *     <ofd:Actions> ... </ofd:Actions>        可选：页面级动作
 *     <ofd:Content> ...图元... </ofd:Content> 页面内容
 *
 * 这个文件只负责把上面的信息读出来；「模板页画在正文之上还是之下」「资源怎么查找」
 * 属于绘制阶段的事。
 */
import { compact } from "../core/object";
import { OfdWarningCode } from "../core/warnings";
import type {
	OfdAction,
	OfdPageArea,
	OfdPageContent,
	OfdPageTemplateRef,
	OfdResourceBag,
	TemplateZOrder,
} from "../model/types";
import type { ResolvedPath } from "../package/ofdPackage";
import { nonEmpty, parseActions } from "./common";
import type { ParseContext } from "./context";
import { parsePageRootContent } from "./graphicUnits";
import { loadResourceBags, parsePageArea } from "./resources";

/** 一个页面内容文件解析后的结果 */
export interface ContentFileParse {
	/** 文件在包内的实际路径 */
	readonly file: string;
	/** 页面自己指定的页面区域；没有指定时没有这一项 */
	readonly area?: OfdPageArea;
	readonly content: readonly OfdPageContent[];
	readonly actions?: readonly OfdAction[];
	/** 页面级资源包（按 XML 里的声明顺序） */
	readonly resourceBags: readonly OfdResourceBag[];
	/** 引用的模板页 */
	readonly templates: readonly OfdPageTemplateRef[];
}

/** 读模板层级：Background 表示画在正文之下，Foreground 表示画在正文之上。未写时按 Background */
function readZOrder(raw: string | undefined, fallback: TemplateZOrder): TemplateZOrder {
	const value = raw?.trim().toLowerCase();
	return value === "background" ? "Background" : value === "foreground" ? "Foreground" : fallback;
}

/**
 * 读取并解析一个页面内容文件。
 * 文件读不到或 XML 彻底坏了时返回 undefined（同时记录告警），由调用方决定怎么处理。
 * @param located 文件在包内的位置（已经解析好的，带匹配方式信息）
 */
export async function parseContentFile(
	ctx: ParseContext,
	located: ResolvedPath,
): Promise<ContentFileParse | undefined> {
	const file = located.name;
	const result = await ctx.pkg.tryReadXml(file);
	if (!result) {
		ctx.warnings.add(OfdWarningCode.XmlParseFailed, `页面内容文件无法读取或解析失败：${file}`, {
			path: file,
		});
		return undefined;
	}
	if (result.repaired) {
		ctx.warnings.add(OfdWarningCode.NonStandard, `页面内容文件不是规范的 XML，已做最小修复后解析`, {
			path: file,
		});
	}
	const root = result.root;
	const resourceBags = await loadResourceBags(ctx, root.all("PageRes"), file);

	const templates: OfdPageTemplateRef[] = [];
	for (const templateEl of root.all("Template")) {
		const templateId = nonEmpty(templateEl.attr("TemplateID"));
		if (!templateId) {
			ctx.warnings.add(
				OfdWarningCode.NonStandard,
				`页面文件里的 Template 没有写 TemplateID，已忽略`,
				{
					path: file,
				},
			);
			continue;
		}
		templates.push(
			compact({
				templateId,
				zOrder: readZOrder(templateEl.attr("ZOrder"), "Background"),
				name: nonEmpty(templateEl.attr("Name")),
			}),
		);
	}

	return compact({
		file,
		area: parsePageArea(root.child("Area")),
		content: parsePageRootContent(root, ctx, file),
		actions: parseActions(root.child("Actions")),
		resourceBags,
		templates,
	});
}
