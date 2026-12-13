/**
 * OFD 包（zip）的读取封装。
 *
 * OFD 文件本质上是一个 ZIP 压缩包，里面是 OFD.xml、Document.xml、各页的 Content.xml、
 * 图片、字体等文件。本文件在 jszip 之上补齐了「真实世界文件」需要的几项能力：
 *
 *   1. 按需解压 + 结果缓存：只在真正用到某个文件时才解压它。
 *      一份几十 MB 的扫描件，如果只渲染第一页，没必要把所有页的图片都解开。
 *   2. 路径不区分大小写：规范要求包内路径区分大小写，但很多文件是在 Windows 上生成的，
 *      XML 里写 Doc_0/Tpls/Tpl_0/Content.xml，包里却是 Doc_0/TPLS/TPL_0/Content.xml。
 *   3. 模糊匹配兜底：个别软件生成的文件层级不规律，直接按路径找不到时，
 *      再尝试按「路径后缀」和「文件名」匹配，尽最大努力把文件找出来。
 *   4. 中文文件名：ZIP 规范里文件名编码取决于一个标志位，老工具在中文 Windows 上
 *      生成的是 GBK 编码的文件名。同一段字节按 GBK 和按 UTF-8 会读出不同的文字，
 *      这里两种读法都能查到（见 decodeEntryName）。
 *   5. 安全防线：限制单条目解压大小，防止「zip 炸弹」把内存撑爆。
 *
 * 并发安全：readBytes 对同一路径的并发调用只会触发一次解压（缓存里存的是 Promise），
 * 多个页面同时渲染时不会重复解压同一个图片或字体。
 */
import JSZip from "jszip";
import { OfdError, OfdErrorCode } from "../core/errors";
import { decodeText, tryDecode } from "./textDecode";
import type { XmlElement } from "./xmlElement";
import { tryParseXml } from "./xmlParser";

/** 加载包时的可调参数 */
export interface OfdPackageOptions {
	/**
	 * 单个条目解压后的最大字节数，超过则拒绝读取。默认 512MB。
	 * 作用是防御 zip 炸弹：一个几百 KB 的压缩包可以解压出几十 GB 的数据。
	 */
	readonly maxEntryBytes?: number;
	/**
	 * 解压结果的内存缓存上限（字节），默认 128MB。超出后按「最久未使用」逐出。
	 * XML 文件很小、总会被缓存；这个上限主要约束图片和字体这类大文件。
	 */
	readonly cacheBytes?: number;
}

/** 默认的单条目解压上限 */
const DEFAULT_MAX_ENTRY_BYTES = 512 * 1024 * 1024;
/** 默认的缓存上限 */
const DEFAULT_CACHE_BYTES = 128 * 1024 * 1024;

/** 路径匹配到的方式 */
export type MatchKind = "exact" | "case-insensitive" | "fuzzy";

/** 解析路径的结果 */
export interface ResolvedPath {
	/** 包内实际的条目名 */
	readonly name: string;
	/** 匹配方式；为 fuzzy 时说明文件结构不规范 */
	readonly match: MatchKind;
}

/** 容错读取 XML 的结果 */
export interface OfdXmlReadResult {
	readonly root: XmlElement;
	/** 是否借助文本修复才解析成功（为 true 说明源文件不规范） */
	readonly repaired: boolean;
	/** 实际读取的是包里的哪个文件 */
	readonly resolved: ResolvedPath;
}

/**
 * 把路径归一化：反斜杠转正斜杠、消解 . 与 ..、去掉开头的斜杠。
 * 归一化后的路径同时用于精确匹配和大小写不敏感匹配，所以结果保留原始大小写。
 */
export function normalizePath(path: string): string {
	const segments: string[] = [];
	for (const segment of path.replaceAll("\\", "/").split("/")) {
		if (segment.length === 0 || segment === ".") {
			continue;
		}
		if (segment === "..") {
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	return segments.join("/");
}

/** 安全地对路径做一次 URL 解码；不是合法的百分号编码时原样返回 */
function safeDecodeUri(path: string): string {
	if (!path.includes("%")) {
		return path;
	}
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

/**
 * 把一个查找路径展开成候选写法：归一化后的原样，以及 URL 解码后的写法。
 * 有些文件把中文名做了 URL 百分号编码，XML 里却是原始字符（或反过来），两种形式都要能查到。
 */
function pathCandidates(path: string): string[] {
	const normalized = normalizePath(path);
	if (!path.includes("%")) {
		return [normalized];
	}
	const decoded = normalizePath(safeDecodeUri(path));
	return decoded === normalized ? [normalized] : [normalized, decoded];
}

/**
 * 识别 ZIP 条目名的编码，并把「解码后的名字 → 原始字节」记到 registry 里。
 *
 * ZIP 规范规定：通用标志位第 11 位（0x0800）为 1 时文件名是 UTF-8；为 0 时按说是 IBM437，
 * 实际取决于生成工具所在的系统——中文 Windows 上就是 GBK。
 * jszip 只在标志位为 0 时才会调用本函数（为 1 时它自己按 UTF-8 解）。
 *
 * 难点：同一段字节可能既是合法的 UTF-8，又是合法的 GBK，解出来却是完全不同的文字。
 * 典型例子：「图片」的 GBK 编码是 CD BC C6 AC，按 UTF-8 解也合法，得到两个希腊字母。
 * 单看字节无法判断哪种读法才对。所以这里的策略是：
 *   - 主名字：UTF-8 能严格解出来就用 UTF-8，否则用 GB18030；
 *   - 同时把原始字节记下来，由调用方把另一种读法登记成「别名」。
 * 这样 XML 里按哪种写法引用这个文件，查起来就命中哪一种，不需要去猜。
 */
function decodeEntryName(bytes: string[] | Uint8Array, registry: Map<string, Uint8Array>): string {
	// jszip 的类型声明里参数还包含 Buffer（Node 环境下它本身也是 Uint8Array 的子类）；
	// 极少数运行时会传普通字节数组，这里统一成 Uint8Array 再解码
	const view = ArrayBuffer.isView(bytes)
		? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
		: Uint8Array.from(bytes);
	const utf8 = tryDecode(view, "utf-8");
	const name = utf8 ?? tryDecode(view, "gb18030") ?? new TextDecoder("utf-8").decode(view);
	// 复制一份再保存，避免引用着别处的大缓冲区不放
	registry.set(name, view.slice());
	return name;
}

/**
 * 查一个条目名是否存在「另一种编码读法」。
 * @returns 另一种读法；没有歧义（纯 ASCII，或另一种编码解不出来、解出来一样）时返回 undefined
 */
function alternativeNameReading(
	name: string,
	rawNames: ReadonlyMap<string, Uint8Array>,
): string | undefined {
	let hasNonAscii = false;
	for (let i = 0; i < name.length && !hasNonAscii; i += 1) {
		hasNonAscii = (name.charCodeAt(i) & 0xff80) !== 0;
	}
	if (!hasNonAscii) {
		return undefined;
	}
	const raw = rawNames.get(name);
	if (raw === undefined) {
		return undefined;
	}
	const alternative = tryDecode(raw, "gb18030");
	return alternative === undefined || alternative === name ? undefined : alternative;
}

/** 解析后的 XML 及其附加信息（会缓存） */
interface CachedXml {
	readonly root: XmlElement;
	/** 是否借助文本修复才解析成功（为 true 说明源文件不规范） */
	readonly repaired: boolean;
}

/** 读取 jszip 条目对象上「解压后大小」这个内部字段；拿不到时返回 undefined */
function uncompressedSizeOf(entry: JSZip.JSZipObject): number | undefined {
	// _data 是 jszip 的内部实现细节，不同版本字段名可能变化，所以整体做防御性读取
	const data = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data;
	const size = data?.uncompressedSize;
	return typeof size === "number" && Number.isFinite(size) ? size : undefined;
}

/** OFD 包读取器 */
export class OfdPackage {
	/** 实际条目名 → 条目对象 */
	readonly #entries: Map<string, JSZip.JSZipObject>;
	/** 小写条目名 → 实际条目名 */
	readonly #lowerIndex: Map<string, string>;
	/**
	 * 文件名的「另一种编码读法」→ 实际条目名。
	 * 例：条目名是 GBK 的「图片.png」，按 UTF-8 读则是「ͼƬ.png」，两种写法都应该能查到它。
	 */
	readonly #aliases: Map<string, string>;
	/** 小写文件名 → 实际条目名列表（同名不同目录时可能有多个） */
	readonly #basenameIndex: Map<string, string[]>;
	readonly #maxEntryBytes: number;
	readonly #cacheBytes: number;
	/** 解压结果缓存：路径 → 正在进行的读取（成功后就是结果） */
	readonly #bytesCache: Map<string, Promise<Uint8Array>> = new Map();
	readonly #cachedSizes: Map<string, number> = new Map();
	#cachedTotal = 0;
	/** 解析后的 XML 缓存：实际条目名 → 根元素 */
	readonly #xmlCache: Map<string, CachedXml> = new Map();
	#disposed = false;

	private constructor(
		zip: JSZip,
		options: OfdPackageOptions,
		rawNames: ReadonlyMap<string, Uint8Array>,
	) {
		this.#entries = new Map();
		this.#lowerIndex = new Map();
		this.#aliases = new Map();
		this.#basenameIndex = new Map();
		this.#maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
		this.#cacheBytes = options.cacheBytes ?? DEFAULT_CACHE_BYTES;

		for (const [name, entry] of Object.entries(zip.files)) {
			if (entry.dir) {
				continue;
			}
			const normalized = normalizePath(name);
			this.#entries.set(normalized, entry);
			this.#indexName(normalized, normalized, false);
		}

		// 给「两种编码读法」的条目名登记别名（见 decodeEntryName 的说明）。
		// 别名只是指向实际条目的另一把钥匙，不单独占用解压缓存。
		for (const name of this.#entries.keys()) {
			const alternative = alternativeNameReading(name, rawNames);
			if (alternative !== undefined) {
				this.#indexName(normalizePath(alternative), name, true);
			}
		}
	}

	/**
	 * 往查找表里登记一个名字。
	 * @param key 用来查找的名字（主名字或别名）
	 * @param target 它实际指向的条目名
	 * @param alias key 是否是别名（另一种编码读法）
	 */
	#indexName(key: string, target: string, alias: boolean): void {
		if (alias) {
			// 已经登记过同名别名时保留第一个，保证结果稳定
			if (!this.#aliases.has(key)) {
				this.#aliases.set(key, target);
			}
		} else if (!this.#lowerIndex.has(key.toLowerCase())) {
			// 已经登记过同名（仅大小写不同）的条目时保留第一个，保证结果稳定
			this.#lowerIndex.set(key.toLowerCase(), target);
		}
		const basename = (key.split("/").pop() ?? key).toLowerCase();
		const list = this.#basenameIndex.get(basename);
		if (list) {
			if (!list.includes(target)) {
				list.push(target);
			}
		} else {
			this.#basenameIndex.set(basename, [target]);
		}
	}

	/**
	 * 从字节加载一个 OFD 包。
	 * 只读取 ZIP 的目录结构，不解压任何条目内容，所以即使文件很大也很快返回。
	 * @param data 文件的原始字节
	 * @throws OfdError code 为 InvalidPackage：数据不是合法的 ZIP 包
	 */
	static async load(
		data: ArrayBuffer | Uint8Array,
		options: OfdPackageOptions = {},
	): Promise<OfdPackage> {
		// 兼容「传入的是某个大 ArrayBuffer 的一个视图」的情况：只取视图覆盖的那一段
		const input =
			data instanceof Uint8Array &&
			(data.byteOffset !== 0 || data.byteLength !== data.buffer.byteLength)
				? data.slice()
				: data;
		if (input.byteLength === 0) {
			throw new OfdError(OfdErrorCode.InvalidPackage, "文件内容为空，不是有效的 OFD 文件");
		}
		// decodeEntryName 在 jszip 读目录的过程中被调用，把每个文件名的原始字节收集到这里
		const rawNames = new Map<string, Uint8Array>();
		let zip: JSZip;
		try {
			zip = await JSZip.loadAsync(input, {
				decodeFileName: (bytes) => decodeEntryName(bytes, rawNames),
			});
		} catch (error) {
			throw new OfdError(OfdErrorCode.InvalidPackage, "无法读取文件：不是有效的 ZIP / OFD 包", {
				cause: error,
			});
		}
		if (Object.keys(zip.files).length === 0) {
			throw new OfdError(OfdErrorCode.InvalidPackage, "压缩包内没有任何文件，不是有效的 OFD 包");
		}
		return new OfdPackage(zip, options, rawNames);
	}

	/** 包内全部文件的路径（不含目录），保持 ZIP 内的原始顺序 */
	get fileNames(): readonly string[] {
		return [...this.#entries.keys()];
	}

	/** 包内文件数量 */
	get fileCount(): number {
		return this.#entries.size;
	}

	/** 是否存在该路径的文件（支持与 resolve 相同的全部匹配规则） */
	has(path: string): boolean {
		return this.resolve(path) !== undefined;
	}

	/**
	 * 按路径查找文件，返回包内的实际条目名；找不到返回 undefined。
	 * 匹配顺序：精确 → 不区分大小写 → 路径后缀 → 文件名。
	 */
	resolve(path: string): string | undefined {
		return this.resolveDetailed(path)?.name;
	}

	/**
	 * 只做「路径本身是对的」这一类匹配：精确、文件名的另一种编码读法、不区分大小写。
	 * 不包含为不规范文件准备的模糊匹配（路径后缀、文件名）。
	 * 需要区分「文件路径写的是否规范」时用它。
	 */
	resolveStrict(path: string): ResolvedPath | undefined {
		if (path.length === 0) {
			return undefined;
		}
		for (const candidate of pathCandidates(path)) {
			if (this.#entries.has(candidate)) {
				return { name: candidate, match: "exact" };
			}
			const byAlias = this.#aliases.get(candidate);
			if (byAlias !== undefined) {
				return { name: byAlias, match: "exact" };
			}
			const byCase = this.#lowerIndex.get(candidate.toLowerCase());
			if (byCase !== undefined) {
				return { name: byCase, match: "case-insensitive" };
			}
		}
		return undefined;
	}

	/** 与 resolve 相同，但额外告知是通过哪种方式匹配到的 */
	resolveDetailed(path: string): ResolvedPath | undefined {
		const strict = this.resolveStrict(path);
		if (strict) {
			return strict;
		}
		const candidates = pathCandidates(path);

		// 第 3 步：按路径后缀匹配。
		// 适用于「包里多了一层意外目录」或「XML 里漏写了目录」的文件。
		// 有多个条目都能匹配上时不能随便挑一个（例如每一页都有自己的 Content.xml），直接放弃。
		for (const candidate of candidates) {
			const suffix = `/${candidate.toLowerCase()}`;
			let match: string | undefined;
			for (const name of this.#entries.keys()) {
				if (name.toLowerCase().endsWith(suffix)) {
					if (match !== undefined) {
						match = undefined;
						break;
					}
					match = name;
				}
			}
			if (match !== undefined) {
				return { name: match, match: "fuzzy" };
			}
		}

		// 第 4 步：只按文件名匹配。同样只有当包里该文件名唯一时才采用，避免拿错文件。
		//
		// 这一步只用于图片、字体这类二进制资源，不用于 XML 文件：
		// XML 结构文件的名字都是通用的（每一页都叫 Content.xml），如果第 N 页的文件恰好缺失，
		// 而包里只剩一个 Content.xml，按文件名匹配就会把别的页的内容安到这一页上——
		// 显示成错误的内容比显示成空白页糟糕得多。XML 文件只认前面几步「路径对得上」的匹配。
		if (path.toLowerCase().endsWith(".xml")) {
			return undefined;
		}
		for (const candidate of candidates) {
			const list = this.#basenameIndex.get((candidate.split("/").pop() ?? candidate).toLowerCase());
			if (list && list.length === 1) {
				return { name: list[0] as string, match: "fuzzy" };
			}
		}
		return undefined;
	}

	/**
	 * 读取文件的原始字节。
	 * 同一路径的并发读取只会解压一次；结果会在缓存额度内保留。
	 * 所有失败（包括包已被释放）都通过返回的 Promise 拒绝来报告，不会抛同步异常。
	 * @throws OfdError code 为 MissingEntry：文件不存在
	 */
	readBytes(path: string): Promise<Uint8Array> {
		if (this.#disposed) {
			return Promise.reject(
				new OfdError(OfdErrorCode.InvalidArgument, "OFD 包已经被释放，不能再读取", { path }),
			);
		}
		const resolved = this.resolveDetailed(path);
		if (!resolved) {
			return Promise.reject(
				new OfdError(OfdErrorCode.MissingEntry, `包内找不到文件：${path}`, { path }),
			);
		}
		// 缓存以「实际条目名」为键：同一个文件不论用什么大小写或写法访问，都只解压一次
		const key = resolved.name;
		const cached = this.#bytesCache.get(key);
		if (cached) {
			// 重新插入以刷新「最近使用」顺序
			this.#bytesCache.delete(key);
			this.#bytesCache.set(key, cached);
			return cached;
		}
		const entry = this.#entries.get(key) as JSZip.JSZipObject;
		const size = uncompressedSizeOf(entry);
		if (size !== undefined && size > this.#maxEntryBytes) {
			return Promise.reject(
				new OfdError(
					OfdErrorCode.UnsupportedFeature,
					`文件 ${path} 解压后有 ${(size / 1024 / 1024).toFixed(1)}MB，超过安全上限，已拒绝读取`,
					{ path },
				),
			);
		}
		const task = (async (): Promise<Uint8Array> => {
			try {
				const bytes = await entry.async("uint8array");
				if (bytes.byteLength > this.#maxEntryBytes) {
					throw new OfdError(
						OfdErrorCode.UnsupportedFeature,
						`文件 ${path} 解压后超过安全上限，已拒绝读取`,
						{ path },
					);
				}
				this.#remember(key, bytes.byteLength);
				return bytes;
			} catch (error) {
				// 失败的读取不留在缓存里，否则后续重试会一直拿到同一个失败结果
				this.#bytesCache.delete(key);
				if (error instanceof OfdError) {
					throw error;
				}
				throw new OfdError(
					OfdErrorCode.EncryptedEntry,
					`读取文件 ${path} 失败：文件可能已加密或已损坏`,
					{
						cause: error,
						path,
					},
				);
			}
		})();
		this.#bytesCache.set(key, task);
		return task;
	}

	/** 登记一条缓存并按额度逐出最久未使用的条目 */
	#remember(key: string, size: number): void {
		this.#cachedSizes.set(key, size);
		this.#cachedTotal += size;
		while (this.#cachedTotal > this.#cacheBytes) {
			const oldest = this.#bytesCache.keys().next().value as string | undefined;
			if (oldest === undefined || oldest === key) {
				break;
			}
			const oldestSize = this.#cachedSizes.get(oldest) ?? 0;
			this.#bytesCache.delete(oldest);
			this.#cachedSizes.delete(oldest);
			this.#cachedTotal -= oldestSize;
		}
	}

	/**
	 * 读取文本文件（自动识别编码）。文本内容会缓存。
	 * @throws OfdError code 为 MissingEntry：文件不存在
	 */
	async readText(path: string): Promise<string> {
		return decodeText(await this.readBytes(path));
	}

	/**
	 * 读取并解析 XML 文件，结果（根元素）会缓存。
	 * 文件不存在时抛 OfdError；XML 本身解析失败时抛 code 为 MalformedXml 的 OfdError。
	 */
	async readXml(path: string): Promise<XmlElement> {
		const resolved = this.resolveDetailed(path);
		if (!resolved) {
			throw new OfdError(OfdErrorCode.MissingEntry, `包内找不到 XML 文件：${path}`, { path });
		}
		const cached = this.#xmlCache.get(resolved.name);
		if (cached) {
			return cached.root;
		}
		const result = await tryParseXml(await this.readText(resolved.name));
		if (!result.root) {
			throw new OfdError(OfdErrorCode.MalformedXml, `XML 解析失败：${result.error ?? "未知原因"}`, {
				path: resolved.name,
			});
		}
		this.#xmlCache.set(resolved.name, { root: result.root, repaired: result.repaired });
		return result.root;
	}

	/**
	 * 读取并解析 XML 文件（容错版本）：不抛异常。
	 * 文件不存在、读取失败或 XML 解析失败时返回 undefined。
	 */
	async tryReadXml(path: string): Promise<OfdXmlReadResult | undefined> {
		const resolved = this.resolveDetailed(path);
		if (!resolved) {
			return undefined;
		}
		const cached = this.#xmlCache.get(resolved.name);
		if (cached) {
			return { root: cached.root, repaired: cached.repaired, resolved };
		}
		// 读取失败（例如条目加密）按「文件不存在」处理
		const bytes = await this.readBytes(resolved.name).catch(() => undefined);
		if (bytes === undefined) {
			return undefined;
		}
		const result = await tryParseXml(decodeText(bytes));
		if (!result.root) {
			return undefined;
		}
		this.#xmlCache.set(resolved.name, { root: result.root, repaired: result.repaired });
		return { root: result.root, repaired: result.repaired, resolved };
	}

	/** 释放缓存。OfdPackage 对象之后不可再使用 */
	dispose(): void {
		this.#bytesCache.clear();
		this.#cachedSizes.clear();
		this.#xmlCache.clear();
		this.#cachedTotal = 0;
		this.#disposed = true;
	}
}
