/**
 * XML 文本解析：字符串 → XmlElement 树。
 *
 * ## 双端适配
 *
 *   - 浏览器：直接用内置的 DOMParser（原生实现，最快、最稳）；
 *   - Node / Web Worker 等没有 DOM 的环境：按需动态加载 @xmldom/xmldom。
 *
 * 用「动态 import」而不是顶部静态引入，是为了让浏览器打包产物里完全不出现 xmldom
 * （它有几十 KB，浏览器里根本用不上）。
 *
 * ## 容错修复
 *
 * 真实文件里最常见的一类「坏 XML」是命名空间问题：
 *   - 用了 ofd: 前缀却没有声明 xmlns:ofd；
 *   - 文本开头混入了 BOM 字符或空白，导致 XML 声明不在最前面。
 * 这些文件在宽松解析器（例如原 liteofd 用的 fast-xml-parser）下能读，
 * 在遵循标准的解析器下却会直接报错。所以第一次解析失败后，
 * 这里会尝试做一次最小的文本修复再解析，而不是立刻放弃。
 */
import type { DOMParser as XmldomParser } from "@xmldom/xmldom";
import { OfdError, OfdErrorCode } from "../core/errors";
import { XmlElement } from "./xmlElement";

/** 解析器只需要实现的最小接口（浏览器 DOM 与 xmldom 都满足） */
interface ParserLike {
	parseFromString(source: string, type: string): DocumentLike;
}

interface DocumentLike {
	readonly documentElement: Element | null;
	getElementsByTagName(name: string): readonly Element[];
}

/** 元素节点类型：DOM 标准规定 ELEMENT_NODE = 1 */
const ELEMENT_NODE = 1;
/** 文本节点类型：TEXT_NODE = 3 */
const TEXT_NODE = 3;
/** CDATA 节点类型：CDATA_SECTION_NODE = 4 */
const CDATA_NODE = 4;

/** 取元素的不带命名空间前缀的本地名 */
function localNameOf(element: Element): string {
	const local = element.localName;
	if (local) {
		return local;
	}
	const qualified = element.tagName || element.nodeName || "";
	const colon = qualified.indexOf(":");
	return colon === -1 ? qualified : qualified.slice(colon + 1);
}

/**
 * 取属性的本地名（去掉命名空间前缀）。
 *
 * 按照 XML 规范，没有前缀的属性不属于任何命名空间，所以规范的 OFD 文件里属性名都是不带前缀的。
 * 但个别生成工具会写出 ofd:ID="3" 这种带前缀的属性。带前缀的属性在规范上与不带前缀的是
 * 两个不同的属性，不过对读取来说关心的是「ID」这个语义，所以这里统一只保留本地名。
 */
function attrLocalName(name: string): string {
	const colon = name.lastIndexOf(":");
	return colon === -1 ? name : name.slice(colon + 1);
}

/** 把 DOM 元素转换成 XmlElement（递归） */
function convertElement(element: Element): XmlElement {
	const attrs = new Map<string, string>();
	const attributes = element.attributes;
	if (attributes) {
		for (let i = 0; i < attributes.length; i += 1) {
			const attribute = attributes[i];
			if (!attribute) {
				continue;
			}
			// xmlns 与 xmlns:xxx 是命名空间声明，不是业务属性，统一丢弃
			if (attribute.name === "xmlns" || attribute.name.startsWith("xmlns:")) {
				continue;
			}
			const localName = attrLocalName(attribute.name);
			// 两个属性去掉前缀后重名时保留先出现的那个
			if (!attrs.has(localName)) {
				attrs.set(localName, attribute.value);
			}
		}
	}

	const children: XmlElement[] = [];
	let text = "";
	const childNodes = element.childNodes;
	for (let i = 0; i < childNodes.length; i += 1) {
		const node = childNodes[i];
		if (!node) {
			continue;
		}
		if (node.nodeType === ELEMENT_NODE) {
			children.push(convertElement(node as Element));
		} else if (node.nodeType === TEXT_NODE || node.nodeType === CDATA_NODE) {
			// 空白也是文本的一部分：TextCode 里的空格有含义，不能随手 trim
			text += node.nodeValue ?? "";
		}
	}
	return new XmlElement(localNameOf(element), attrs, children, text);
}

/** 带错误收集的解析器：xmldom 的错误信息会在解析后从 messages 里读取 */
interface ParserWithLog extends ParserLike {
	readonly messages: string[];
}

/** 取得当前环境下可用的 XML 解析器 */
async function getParser(): Promise<ParserWithLog> {
	const messages: string[] = [];
	// 浏览器内置 DOMParser 的类型定义来自 lib.dom.d.ts，与这里的最小接口只是结构相似，
	// 编译器无法确认二者兼容，所以先转成 unknown 再断言（运行时只用到这两个方法）
	const BrowserParser = (globalThis as unknown as { DOMParser?: new () => ParserLike }).DOMParser;
	if (BrowserParser) {
		return {
			parseFromString: (source, type) => new BrowserParser().parseFromString(source, type),
			messages,
		};
	}
	// 没有 DOM 的环境（Node、Worker）：动态加载 xmldom
	const module = (await import("@xmldom/xmldom")) as unknown as {
		DOMParser: new (options?: ConstructorParameters<typeof XmldomParser>[0]) => ParserLike;
	};
	// 自定义 onError 有两个作用：
	//   1. xmldom 默认会把解析警告直接打到 console，这里拦下来交给本库统一处理；
	//   2. 返回 true 表示「继续解析，不要抛异常」，是否算失败交给后面的错误检查决定。
	// 只有 error / fatalError 级别才算解析失败，warning（例如重复属性）可以容忍。
	const parser = new module.DOMParser({
		onError: (level, message) => {
			if (level !== "warning") {
				messages.push(`${level}: ${message}`);
			}
			return true;
		},
	});
	return { parseFromString: (source, type) => parser.parseFromString(source, type), messages };
}

/** 一次解析尝试的结果 */
type Attempt =
	| { readonly ok: true; readonly document: DocumentLike }
	| { readonly ok: false; readonly error: string };

function attemptParse(parser: ParserWithLog, text: string): Attempt {
	parser.messages.length = 0;
	try {
		const document = parser.parseFromString(text, "text/xml");
		const root = document.documentElement;
		if (!root) {
			return { ok: false, error: "没有找到根元素" };
		}
		// 浏览器遇到解析错误时，会返回一个带 <parsererror> 元素的文档
		const errors = document.getElementsByTagName("parsererror");
		if (errors.length > 0 || localNameOf(root).toLowerCase() === "parsererror") {
			return { ok: false, error: errors[0]?.textContent?.trim() || "XML 解析失败" };
		}
		if (parser.messages.length > 0) {
			return { ok: false, error: parser.messages.join("; ") };
		}
		return { ok: true, document };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * 最小化的 XML 文本修复。每一步都只做「不改变语义」的改动。
 * @returns 修复后的文本；如果什么都不用改则返回 null
 */
export function repairXmlText(source: string): string | null {
	let text = source;
	let changed = false;

	// 1. 去掉开头的 BOM 与空白：XML 声明必须出现在文档最前面
	const firstTag = text.indexOf("<");
	if (firstTag > 0) {
		text = text.slice(firstTag);
		changed = true;
	}

	// 2. 去掉 XML 规范禁止出现的控制字符（0x00~0x08、0x0B、0x0C、0x0E~0x1F）
	//    （tryParseXml 在解析前已经做过一次，这里保留是为了让本函数单独调用时也是完整的）
	if (HAS_ILLEGAL_CONTROL_CHARS.test(text)) {
		text = text.replace(ALL_ILLEGAL_CONTROL_CHARS, "");
		changed = true;
	}

	// 3. 给用到了却没有声明的命名空间前缀补上声明
	const usedPrefixes = new Set<string>();
	for (const match of text.matchAll(/<\/?([A-Za-z_][\w.-]*):[A-Za-z_]/g)) {
		const prefix = match[1];
		if (prefix) {
			usedPrefixes.add(prefix);
		}
	}
	const declaredPrefixes = new Set<string>();
	for (const match of text.matchAll(/xmlns:([A-Za-z_][\w.-]*)\s*=/g)) {
		const prefix = match[1];
		if (prefix) {
			declaredPrefixes.add(prefix);
		}
	}
	const missing = [...usedPrefixes].filter((prefix) => !declaredPrefixes.has(prefix));
	if (missing.length > 0) {
		// 找到根元素的开始标签（以字母开头的第一个标签，自然跳过 <?xml 与 <!DOCTYPE），把缺失的声明插进去
		const rootTag =
			/<([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(text);
		if (rootTag) {
			const declarations = missing
				.map((prefix) => ` xmlns:${prefix}="http://www.ofdspec.org/2016"`)
				.join("");
			const start = rootTag.index;
			const end = start + rootTag[0].length;
			text = `${text.slice(0, start)}<${rootTag[1]}${rootTag[2]}${declarations}${rootTag[3] ? "/" : ""}>${text.slice(end)}`;
			changed = true;
		}
	}

	// 4. 修正「空前缀」。
	// 有些生成工具会写出 <:eInvoice xmlns:=""> 这种写法：命名空间前缀是空的，不是合法 XML。
	// 空前缀等价于没有前缀，所以去掉那个冒号、再删掉空的声明，语义完全不变。
	if (text.includes("<:") || /xmlns:\s*=/.test(text)) {
		text = text
			.replace(/\s+xmlns:\s*=\s*(?:"[^"]*"|'[^']*')/g, "")
			.replaceAll("</:", "</")
			.replaceAll("<:", "<");
		changed = true;
	}

	return changed ? text : null;
}

/** 彻底的降级修复：去掉所有命名空间前缀与声明（会丢失命名空间信息，仅作最后手段） */
function stripNamespaces(source: string): string {
	return source
		.replace(/\s+xmlns(?::[\w.-]+)?\s*=\s*(?:"[^"]*"|'[^']*')/g, "")
		.replace(/<(\/?)[A-Za-z_][\w.-]*:/g, "<$1");
}

/** XML 解析结果 */
export interface XmlParseResult {
	/** 根元素；解析彻底失败时为 undefined */
	readonly root: XmlElement | undefined;
	/** 失败原因；成功时为 undefined */
	readonly error: string | undefined;
	/** 是否借助文本修复才解析成功（为 true 说明源文件不规范） */
	readonly repaired: boolean;
}

/**
 * XML 1.0 规范禁止出现的控制字符（0x00~0x08、0x0B、0x0C、0x0E~0x1F），用来判断「有没有」。
 * 静态检查规则默认不允许在正则里写控制字符（怕的是不经意间混入不可见字符），
 * 但这里的目的恰恰就是匹配它们，所以显式豁免。
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 这里要匹配的就是 XML 规范禁止的控制字符
const HAS_ILLEGAL_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
/** 同上，带全局标志，用来「全部删除」 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 这里要匹配的就是 XML 规范禁止的控制字符
const ALL_ILLEGAL_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

/**
 * 把 CDATA 节转换成等价的转义文本。
 * `<![CDATA[a<b]]>` 与 `a&lt;b` 表示的是完全相同的内容。
 * 这一步只在解析器不认 CDATA 时才用得到（浏览器内置解析器都支持，
 * 但个别环境提供的 DOMParser 实现——例如测试框架 happy-dom——不支持）。
 */
function cdataToText(source: string): string {
	if (!source.includes("<![CDATA[")) {
		return source;
	}
	return source.replaceAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, body: string) =>
		body.replaceAll("&", "&amp;").replaceAll("<", "&lt;"),
	);
}

/**
 * 解析 XML 文本（容错版本）。
 * 不抛异常：失败时通过 result.error 返回原因，适合注释、标引这类「坏了也不影响正文」的文件。
 *
 * 整体流程：
 *   0. 解析前先剔除 XML 规范禁止的控制字符；
 *   1. 直接解析；
 *   2. 失败则做最小修复（去掉开头多余字符、补上缺失的命名空间声明）再试；
 *   3. 仍然失败则去掉全部命名空间前缀再试；
 *   4. 还不行则把 CDATA 节转成转义文本再试。
 * 2~4 每一步都只做「不改变内容语义」的改动，越往后改动越大，所以放在越后面。
 */
export async function tryParseXml(source: string): Promise<XmlParseResult> {
	const parser = await getParser();

	// ---- 第 0 步：剔除非法控制字符 ----
	// 放在解析之前，而不是等解析失败了再修，是因为不同解析器的严格程度不一样：
	// 浏览器内置解析器遇到这些字符会直接报错，而一些宽松的实现会原样放行。
	// 统一在入口剔除，才能保证不论在哪个环境里运行，进入文档模型的内容都一致。
	let text = source;
	let repaired = false;
	if (HAS_ILLEGAL_CONTROL_CHARS.test(text)) {
		text = text.replace(ALL_ILLEGAL_CONTROL_CHARS, "");
		repaired = true;
	}

	// ---- 第 1 步：直接解析 ----
	let attempt = attemptParse(parser, text);
	if (attempt.ok) {
		return {
			root: convertElement(attempt.document.documentElement as Element),
			error: undefined,
			repaired,
		};
	}

	// ---- 第 2 步：最小修复 ----
	const fixed = repairXmlText(text) ?? text;
	if (fixed !== text) {
		attempt = attemptParse(parser, fixed);
		if (attempt.ok) {
			return {
				root: convertElement(attempt.document.documentElement as Element),
				error: undefined,
				repaired: true,
			};
		}
	}

	// ---- 第 3 步：去掉全部命名空间前缀（最后手段，会丢失命名空间信息） ----
	const stripped = stripNamespaces(fixed);
	if (stripped !== fixed) {
		attempt = attemptParse(parser, stripped);
		if (attempt.ok) {
			return {
				root: convertElement(attempt.document.documentElement as Element),
				error: undefined,
				repaired: true,
			};
		}
	}

	// ---- 第 4 步：CDATA 节转成转义文本 ----
	const uncdata = cdataToText(stripped);
	if (uncdata !== stripped) {
		attempt = attemptParse(parser, uncdata);
		if (attempt.ok) {
			return {
				root: convertElement(attempt.document.documentElement as Element),
				error: undefined,
				repaired: true,
			};
		}
	}

	return { root: undefined, error: attempt.ok ? undefined : attempt.error, repaired };
}

/**
 * 解析 XML 文本（严格版本）。
 * 解析失败时抛出 OfdError，适用于 OFD.xml、Document.xml 这类缺了就无法继续的文件。
 * @param path 包内路径，只用于出错时提示
 */
export async function parseXml(source: string, path: string): Promise<XmlElement> {
	const result = await tryParseXml(source);
	if (!result.root) {
		throw new OfdError(OfdErrorCode.MalformedXml, `XML 解析失败：${result.error ?? "未知原因"}`, {
			path,
		});
	}
	return result.root;
}
