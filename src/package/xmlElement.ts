/**
 * XML 的轻量统一表示。
 *
 * ## 为什么不直接用 DOM
 *
 * 解析 XML 有两个来源：浏览器内置的 DOMParser，以及 Node 环境下回退使用的 @xmldom/xmldom。
 * 两者都实现了 DOM 接口，但细节并不完全一致（比如对命名空间前缀的处理、
 * getElementsByTagName 是否匹配带前缀的标签名、解析失败时如何报错）。
 *
 * 与其让后面的几千行解析代码处处提防这些差异，不如在入口处统一一次：
 * 解析完成后立刻把 DOM 树转换成本文件定义的 XmlElement 树。好处是：
 *   1. 后续代码只面对一种稳定的结构，写法简单、便于单元测试（可以直接手工构造节点）；
 *   2. 元素名统一去掉命名空间前缀——OFD 标准规定的命名空间是
 *      http://www.ofdspec.org/2016，但真实文件里有写成 http://www.ofdspec.org（少了年份）、
 *      前缀不是 ofd、甚至忘了声明 xmlns 的，按「本地名」匹配才都能正确处理；
 *   3. 属性用 Map 保存，查找是 O(1)，而原 liteofd 每读一个属性都要递归遍历整棵子树。
 */
import { OfdError, OfdErrorCode } from "../core/errors";

/** 属性集合：键是属性名（保留原始前缀，例如 xsi:schemaLocation），值是属性字符串 */
export type XmlAttrs = ReadonlyMap<string, string>;

/** XML 元素（不可变） */
export class XmlElement {
	readonly name: string;
	readonly attrs: XmlAttrs;
	readonly children: readonly XmlElement[];
	readonly text: string;

	constructor(
		name: string,
		attrs: XmlAttrs = new Map(),
		children: readonly XmlElement[] = [],
		text = "",
	) {
		this.name = name;
		this.attrs = attrs;
		this.children = children;
		this.text = text;
	}

	/**
	 * 读取属性。
	 * 先按名称精确匹配；匹配不到再做一次不区分大小写的匹配，
	 * 用于兼容个别软件把属性名大小写写错的情况（例如 CharSet、FixedWith）。
	 */
	attr(name: string): string | undefined {
		const exact = this.attrs.get(name);
		if (exact !== undefined) {
			return exact;
		}
		const lower = name.toLowerCase();
		for (const [key, value] of this.attrs) {
			if (key.toLowerCase() === lower) {
				return value;
			}
		}
		return undefined;
	}

	/** 读取属性，没有时返回默认值 */
	attrOr(name: string, fallback: string): string {
		const value = this.attr(name);
		return value === undefined || value.length === 0 ? fallback : value;
	}

	/** 读取必选属性；缺失时抛出带路径的错误 */
	requireAttr(name: string, path: string): string {
		const value = this.attr(name);
		if (value === undefined || value.length === 0) {
			throw new OfdError(
				OfdErrorCode.MissingRequiredField,
				`元素 <${this.name}> 缺少必选属性 ${name}`,
				{
					path,
				},
			);
		}
		return value;
	}

	/** 是否带有某个属性（值可以是空字符串） */
	hasAttr(name: string): boolean {
		return this.attr(name) !== undefined;
	}

	/** 第一个名为 name 的直接子元素 */
	child(name: string): XmlElement | undefined {
		for (const child of this.children) {
			if (sameName(child.name, name)) {
				return child;
			}
		}
		return undefined;
	}

	/** 所有名为 name 的直接子元素（保持文档顺序） */
	all(name: string): readonly XmlElement[] {
		return this.children.filter((child) => sameName(child.name, name));
	}

	/** 第一个名为 name 的直接子元素的文本内容 */
	textOf(name: string): string | undefined {
		const child = this.child(name);
		return child === undefined ? undefined : child.text;
	}

	/**
	 * 深度优先查找名为 name 的后代元素。
	 * 只用于「元素在结构中的位置不固定」的场合；位置固定的元素请用 child()，语义更明确。
	 */
	find(name: string): XmlElement | undefined {
		for (const child of this.children) {
			if (sameName(child.name, name)) {
				return child;
			}
		}
		for (const child of this.children) {
			const found = child.find(name);
			if (found !== undefined) {
				return found;
			}
		}
		return undefined;
	}

	/** 深度优先收集所有名为 name 的后代元素 */
	findAll(name: string): XmlElement[] {
		const result: XmlElement[] = [];
		const walk = (node: XmlElement): void => {
			for (const child of node.children) {
				if (sameName(child.name, name)) {
					result.push(child);
				}
				walk(child);
			}
		};
		walk(this);
		return result;
	}
}

/** 元素名比较：精确匹配优先，其次不区分大小写 */
function sameName(a: string, b: string): boolean {
	return a === b || a.toLowerCase() === b.toLowerCase();
}
