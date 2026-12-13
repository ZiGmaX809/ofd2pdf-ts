/**
 * ST_Loc 定位：把 XML 里的路径引用换算成包内实际存在的文件。
 *
 * GB/T 33190 7.3 节对 ST_Loc 的规定：
 *   - 以 "/" 开头：相对于包根目录（绝对路径）；
 *   - 不以 "/" 开头：相对于「引用所在的那个 XML 文件」所在目录。
 *
 * 第 2 点是原 liteofd 的一个硬伤：它把文档根目录写死成了 Doc_0，
 * 所有相对路径都拼成 Doc_0/xxx。一旦文件的文档目录叫别的名字（标准允许 Doc_N），
 * 或者路径是相对于 PublicRes.xml 这类不在 Doc_0 根下的文件写的，就会找不到。
 *
 * 真实文件还有两类不规范写法，这里一并兼容：
 *   - 相对路径其实是相对于包根写的（漏了 Doc_0/ 前缀）；
 *   - 绝对路径其实是相对于文档目录写的。
 * 做法是按优先级生成一组候选路径，逐个到包里找，取第一个存在的。
 */
import type { ResolvedPath } from "./ofdPackage";
import { normalizePath, type OfdPackage } from "./ofdPackage";

/** 取路径的目录部分（不含末尾斜杠）；位于根目录时返回空字符串 */
export function dirname(path: string): string {
	const index = path.lastIndexOf("/");
	return index === -1 ? "" : path.slice(0, index);
}

/** 取路径的文件名部分 */
export function basename(path: string): string {
	const index = path.lastIndexOf("/");
	return index === -1 ? path : path.slice(index + 1);
}

/** 拼接目录与相对路径并归一化 */
export function joinPath(dir: string, relative: string): string {
	return relative.length === 0 ? normalizePath(dir) : normalizePath(`${dir}/${relative}`);
}

/**
 * 把一个 ST_Loc 展开成候选路径列表（按优先级从高到低，已去重）。
 *
 * @param fromFile 引用所在的 XML 文件的包内路径，例如 Doc_0/Document.xml
 * @param loc XML 里写的路径
 */
export function locCandidates(fromFile: string, loc: string): string[] {
	const trimmed = loc.trim();
	const candidates = new Set<string>();
	if (trimmed.length === 0) {
		return [];
	}
	if (trimmed.startsWith("/")) {
		// 标准写法：绝对路径相对于包根
		candidates.add(normalizePath(trimmed));
		// 不规范写法：把绝对路径当成了相对于文档目录
		candidates.add(joinPath(dirname(fromFile), trimmed.slice(1)));
	} else {
		// 标准写法：相对于引用所在的 XML 文件
		candidates.add(joinPath(dirname(fromFile), trimmed));
		// 不规范写法：相对于包根
		candidates.add(normalizePath(trimmed));
	}
	candidates.delete("");
	return [...candidates];
}

/**
 * 定位结果的来源：standard 表示严格按标准规则找到，
 * fallback 表示靠兼容不规范写法的兜底规则找到（可在告警里提示用户文件不规范）。
 */
export type LocRule = "standard" | "fallback";

export interface LocResolution {
	readonly resolved: ResolvedPath;
	readonly rule: LocRule;
}

/** 只按标准规则解析：绝对路径相对于包根，相对路径相对于引用它的 XML 文件 */
function resolveStandard(
	pkg: OfdPackage,
	fromFile: string,
	loc: string,
): LocResolution | undefined {
	const trimmed = loc.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	const candidate = trimmed.startsWith("/")
		? normalizePath(trimmed)
		: joinPath(dirname(fromFile), trimmed);
	// 这里只认「路径本身写得对」的匹配；模糊匹配留给后面的兜底步骤
	const resolved = pkg.resolveStrict(candidate);
	return resolved === undefined ? undefined : { resolved, rule: "standard" };
}

/**
 * 解析一个 ST_Loc，返回包内实际存在的文件（找不到返回 undefined）。
 * 只关心「文件在哪」、不关心是否规范时用这个。
 */
export function resolveLoc(
	pkg: OfdPackage,
	fromFile: string,
	loc: string | undefined,
): ResolvedPath | undefined {
	return resolveLocDetailed(pkg, fromFile, loc)?.resolved;
}

/**
 * 与 resolveLoc 相同，但会说明是通过标准规则还是兜底规则找到的。
 *
 * 兜底规则针对两类常见的不规范写法：
 *   - 相对路径其实是相对于包根写的（漏了 Doc_0/ 前缀）；
 *   - 绝对路径其实是相对于文档目录写的。
 */
export function resolveLocDetailed(
	pkg: OfdPackage,
	fromFile: string,
	loc: string | undefined,
): LocResolution | undefined {
	if (!loc || loc.trim().length === 0) {
		return undefined;
	}
	const standard = resolveStandard(pkg, fromFile, loc);
	if (standard) {
		return standard;
	}
	const candidates = locCandidates(fromFile, loc);
	// 先在所有候选里找「路径完全对得上」的；都没有再做模糊匹配，避免模糊匹配抢在更精确的候选前面
	for (const candidate of candidates) {
		const resolved = pkg.resolveStrict(candidate);
		if (resolved) {
			return { resolved, rule: "fallback" };
		}
	}
	for (const candidate of candidates) {
		const resolved = pkg.resolveDetailed(candidate);
		if (resolved) {
			return { resolved, rule: "fallback" };
		}
	}
	return undefined;
}

/** 资源文件定位结果：附带它是通过哪条规则找到的，便于对不规范文件给出提示 */
export interface ResourceFileResolution {
	readonly resolved: ResolvedPath;
	/**
	 * 定位规则：
	 *   - standard：相对于资源文件目录直接找到；
	 *   - baseLoc：借助 Res 根节点的 BaseLoc 找到；
	 *   - fallback：靠兜底规则找到。
	 */
	readonly rule: LocRule | "baseLoc";
}

/**
 * 定位资源文件（图片、字体）在包内的实际位置。
 *
 * 资源文件（PublicRes.xml、PageRes.xml 等）的根节点有一个 BaseLoc 属性，
 * 含义是「本资源文件引用的数据文件默认放在哪里」。所以定位顺序是：
 *   1. 按标准：相对于资源文件所在目录；
 *   2. 借助 BaseLoc：资源文件目录 + BaseLoc + 文件路径；
 *   3. 仍然找不到时，再相对于包根各试一次。
 *
 * @param resourceXml 资源文件自身的路径，例如 Doc_0/PublicRes.xml
 * @param baseLoc 资源文件根节点的 BaseLoc 属性
 * @param fileLoc ofd:MediaFile / ofd:FontFile 里写的路径
 */
export function resolveResourceFile(
	pkg: OfdPackage,
	resourceXml: string,
	baseLoc: string | undefined,
	fileLoc: string,
): ResourceFileResolution | undefined {
	// 规则 1：相对于资源文件所在目录（标准）
	const direct = resolveStandard(pkg, resourceXml, fileLoc);
	if (direct) {
		return direct;
	}
	// 规则 2：借助 BaseLoc
	const base = baseLoc?.trim();
	if (base) {
		const withBase = resolveStandard(pkg, resourceXml, joinPath(base, fileLoc));
		if (withBase) {
			return { resolved: withBase.resolved, rule: "baseLoc" };
		}
	}
	// 规则 3：相对于包根再试一次（包含 BaseLoc 在根目录下的情况）
	const rootRelative = pkg.resolveDetailed(normalizePath(fileLoc));
	if (rootRelative) {
		return { resolved: rootRelative, rule: "fallback" };
	}
	if (base) {
		const rootWithBase = pkg.resolveDetailed(joinPath(base, fileLoc));
		if (rootWithBase) {
			return { resolved: rootWithBase, rule: "fallback" };
		}
	}
	return undefined;
}
