/**
 * 默认兜底字体：为没有内嵌字体的 OFD 文档提供「开箱即用」的 PDF 导出能力。
 *
 * ## 为什么需要
 *
 * 绝大多数 OFD 文件（电子发票、行程单等）只写字体名（宋体、楷体……）而不内嵌字体文件。
 * PDF 必须把字体程序嵌进文件，所以转 PDF 时一定需要一个可用字体。
 *
 * ## 加载顺序（从高到低）
 *
 * 1. **通过 `registerBuiltinFont(...)` 显式注册的字体**：可以是内存字节、本地文件路径 / URL、
 *    或者按需异步加载函数；方便浏览器按需拉取，也方便业务方把本地字体直接打进应用包；
 * 2. **随包分发的本地字体（`assets/fonts/NotoSerifSC-Builtin.otf`）**：
 *    由构建期开关 `__OFD_BUNDLED_FONT__` 控制（见 `tsdown.config.ts`）。默认精简发布包不携带
 *    2 MB 的字体文件以大幅缩小包体积；只要把 `assets/fonts` 重新加入 `package.json` 的 `files`
 *    （或替换为更轻量的字体文件）并重新构建，该分支会自动启用，Vite / webpack 也会自动打包它；
 * 3. **Node 环境自动探测系统已安装的中文字体**：优先宋体（macOS 的 `Songti.ttc`、
 *    Windows 的 `simsun.ttc`、Linux 的 Noto Serif CJK 等），再回退到黑体 / 雅黑 / 苹方 /
 *    文泉驿等常见系统字体；也可通过环境变量 `OFD_BUILTIN_FONT` 指定具体字体路径。
 *    遇到 `.ttc` 字体集合时会自动提取单个常规体字面并缓存。
 *
 * 整个进程只读取并解包一次（结果缓存在模块级变量里），多份文档共用同一份字节。
 */

import { toBytes } from "../core/bytes";
import { extractFaceFromCollection } from "./fontCollection";
import { sniffFontFile } from "./fonts";

/**
 * 构建期常量：发布包里是否随包携带了 `assets/fonts/NotoSerifSC-Builtin.otf`。
 * 由 tsdown.config.ts 根据 package.json 的 files 字段自动注入；
 * 未随包携带时设为 false，构建工具会直接死代码消除静态 `new URL(...)`，
 * 避免 Vite / webpack 在打包使用方项目时因找不到包内字体文件而报错。
 */
declare const __OFD_BUNDLED_FONT__: boolean | undefined;

/**
 * 构建期常量：当前是否为纯浏览器构建产物（dist/pdf.browser.js）。
 * 为 true 时，所有 `node:*` 动态导入与系统字体路径探测分支会被死代码消除。
 */
declare const __OFD_BROWSER__: boolean | undefined;

/** 内置字体在告警、PDF 字体名里显示的默认名字 */
export const BUILTIN_FONT_FAMILY = "内置宋体";

/** 已加载到内存的内置字体数据 */
export interface BuiltinFontData {
	/** 字体名（用于告警提示，以及从 `.ttc` 字体集合中挑选对应字面） */
	readonly family: string;
	/** 字体文件字节（支持 TTF / OTF / TTC） */
	readonly data: Uint8Array | ArrayBuffer;
}

/**
 * 可注册给 `registerBuiltinFont` 的字体来源：
 *   - 内存中的字体数据 `{ family, data }`；
 *   - 字体地址（`URL`、HTTP(S) 链接、`file://` 地址，或 Node 下的本地文件路径）；
 *   - 按需加载函数（第一次导出 PDF 需要兜底字体时才调用，结果会自动缓存）。
 */
export type BuiltinFontSource =
	| BuiltinFontData
	| string
	| URL
	| (() => BuiltinFontData | Promise<BuiltinFontData>);

/** 已注册的内置字体来源；undefined 表示走默认策略（随包字体 → 系统字体探测） */
let registeredSource: BuiltinFontSource | undefined;

/** 已经开始的加载过程；undefined 表示还没加载过（失败时会清掉，下次重新尝试） */
let loading: Promise<{ family: string; data: Uint8Array }> | undefined;

/** 当前是否运行在 Node.js 环境 */
function isNodeRuntime(): boolean {
	return (
		typeof process !== "undefined" &&
		typeof process.versions === "object" &&
		typeof process.versions.node === "string"
	);
}

/**
 * 如果读到的是 `.ttc` 字体集合，提前抽出单个字体面再缓存，
 * 避免每次转 PDF 重复解包，也避免在内存里长期保留几十 MB 的整套字重。
 */
function normalizeFontFace(family: string, raw: Uint8Array): { family: string; data: Uint8Array } {
	if (sniffFontFile(raw) === "collection") {
		const face = extractFaceFromCollection(raw, family);
		if (!face) {
			throw new Error(`字体集合「${family}」里没有可嵌入的字体面`);
		}
		return { family, data: face };
	}
	return { family, data: raw };
}

/** 按地址加载字体：Node 下支持本地路径与 file://，其余走 fetch */
async function loadFontFromLocation(
	location: string | URL,
): Promise<{ family: string; data: Uint8Array }> {
	if (typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) {
		if (typeof location === "string") {
			const isHttp = /^https?:\/\//i.test(location);
			const isFileUrl = /^file:\/\//i.test(location);
			if (!isHttp && (isFileUrl || isNodeRuntime())) {
				const { readFile } = await import("node:fs/promises");
				const raw = new Uint8Array(await readFile(isFileUrl ? new URL(location) : location));
				return normalizeFontFace(BUILTIN_FONT_FAMILY, raw);
			}
		} else if (location.protocol === "file:") {
			const { readFile } = await import("node:fs/promises");
			const raw = new Uint8Array(await readFile(location));
			return normalizeFontFace(BUILTIN_FONT_FAMILY, raw);
		}
	}
	const response = await fetch(location);
	if (!response.ok) {
		const label = typeof location === "string" ? location : location.href;
		throw new Error(`拉取内置字体失败：HTTP ${response.status}（${label}）`);
	}
	const raw = new Uint8Array(await response.arrayBuffer());
	return normalizeFontFace(BUILTIN_FONT_FAMILY, raw);
}

/** 读取随包分发的本地字体（仅在构建时包含 assets/fonts 时参与打包） */
async function tryLoadBundledFont(): Promise<{ family: string; data: Uint8Array } | undefined> {
	if (typeof __OFD_BUNDLED_FONT__ !== "boolean" || !__OFD_BUNDLED_FONT__) {
		return undefined;
	}
	// CommonJS 产物：__dirname 指向 dist 目录
	if ((typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) && typeof __dirname === "string") {
		const { readFile } = await import("node:fs/promises");
		const { join } = await import("node:path");
		for (const relative of [
			"../assets/fonts/NotoSerifSC-Builtin.otf",
			"../../assets/fonts/NotoSerifSC-Builtin.otf",
		]) {
			try {
				const raw = new Uint8Array(await readFile(join(__dirname, relative)));
				return normalizeFontFace(BUILTIN_FONT_FAMILY, raw);
			} catch {
				// 该目录布局下没有，继续试下一个
			}
		}
		return undefined;
	}
	// 写成字面量：当发布包包含 assets/fonts 时，Vite / webpack 会静态分析并自动复制该字体
	const distUrl = new URL("../assets/fonts/NotoSerifSC-Builtin.otf", import.meta.url);
	if ((typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) && distUrl.protocol === "file:") {
		const { readFile } = await import("node:fs/promises");
		const devUrl = new URL(
			["..", "..", "assets", "fonts", "NotoSerifSC-Builtin.otf"].join("/"),
			import.meta.url,
		);
		for (const url of [distUrl, devUrl]) {
			try {
				const raw = new Uint8Array(await readFile(url));
				return normalizeFontFace(BUILTIN_FONT_FAMILY, raw);
			} catch {
				// 该目录布局下没有，继续试下一个
			}
		}
		return undefined;
	}
	const response = await fetch(distUrl).catch(() => undefined);
	if (response?.ok) {
		const raw = new Uint8Array(await response.arrayBuffer());
		return normalizeFontFace(BUILTIN_FONT_FAMILY, raw);
	}
	return undefined;
}

/** 各桌面 / 服务器平台常见的系统中文字体候选（优先宋体，再回退到常用黑体 / 通用 CJK 字体） */
interface SystemFontCandidate {
	readonly path: string;
	/** 传给字体集合挑选器的家族提示名（如「宋体」会优先挑 Songti.ttc / simsun.ttc 里的宋体常规体） */
	readonly family: string;
}

function systemFontCandidates(): SystemFontCandidate[] {
	const list: SystemFontCandidate[] = [];
	const envPath = process.env.OFD_BUILTIN_FONT?.trim();
	if (envPath) {
		list.push({ path: envPath, family: BUILTIN_FONT_FAMILY });
	}
	const platform = process.platform;
	if (platform === "darwin") {
		list.push(
			{ path: "/System/Library/Fonts/Supplemental/Songti.ttc", family: "宋体" },
			{ path: "/Library/Fonts/Songti.ttc", family: "宋体" },
			{ path: "/System/Library/Fonts/STHeiti Light.ttc", family: "黑体" },
			{ path: "/System/Library/Fonts/STHeiti Medium.ttc", family: "黑体" },
			{ path: "/System/Library/Fonts/PingFang.ttc", family: "苹方" },
			{ path: "/System/Library/Fonts/Supplemental/Arial Unicode.ttf", family: "Arial Unicode" },
			{ path: "/Library/Fonts/Arial Unicode.ttf", family: "Arial Unicode" },
		);
	} else if (platform === "win32") {
		const winDir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
		const fontsDir = `${winDir}\\Fonts`;
		list.push(
			{ path: `${fontsDir}\\simsun.ttc`, family: "宋体" },
			{ path: `${fontsDir}\\simsun.ttf`, family: "宋体" },
			{ path: `${fontsDir}\\msyh.ttc`, family: "微软雅黑" },
			{ path: `${fontsDir}\\msyh.ttf`, family: "微软雅黑" },
			{ path: `${fontsDir}\\simhei.ttf`, family: "黑体" },
			{ path: `${fontsDir}\\simfang.ttf`, family: "仿宋" },
			{ path: `${fontsDir}\\simkai.ttf`, family: "楷体" },
			{ path: `${fontsDir}\\Deng.ttf`, family: "等线" },
		);
	} else {
		list.push(
			{ path: "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc", family: "思源宋体" },
			{ path: "/usr/share/fonts/noto-cjk/NotoSerifCJK-Regular.ttc", family: "思源宋体" },
			{
				path: "/usr/share/fonts/google-noto-serif-cjk-fonts/NotoSerifCJK-Regular.ttc",
				family: "思源宋体",
			},
			{ path: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "思源黑体" },
			{ path: "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc", family: "思源黑体" },
			{ path: "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc", family: "思源黑体" },
			{ path: "/usr/share/fonts/truetype/arphic/uming.ttc", family: "宋体" },
			{ path: "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", family: "黑体" },
			{ path: "/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc", family: "黑体" },
			{ path: "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc", family: "黑体" },
			{ path: "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf", family: "黑体" },
		);
	}
	return list;
}

/** 在 Node 环境下自动探测系统已安装的中文字体 */
async function tryLoadSystemFont(): Promise<{ family: string; data: Uint8Array } | undefined> {
	if ((typeof __OFD_BROWSER__ === "boolean" && __OFD_BROWSER__) || !isNodeRuntime()) {
		return undefined;
	}
	const { readFile } = await import("node:fs/promises");
	for (const candidate of systemFontCandidates()) {
		try {
			const raw = new Uint8Array(await readFile(candidate.path));
			return normalizeFontFace(candidate.family, raw);
		} catch {
			// 该路径不存在或不可读，试下一个候选
		}
	}
	return undefined;
}

/** 执行一次完整的内置字体解析 */
async function resolveBuiltinFont(): Promise<{ family: string; data: Uint8Array }> {
	// 1. 显式注册的内置字体（最高优先级）
	if (registeredSource !== undefined) {
		const source = registeredSource;
		if (typeof source === "string" || source instanceof URL) {
			return loadFontFromLocation(source);
		}
		const loaded = typeof source === "function" ? await source() : source;
		return normalizeFontFace(loaded.family || BUILTIN_FONT_FAMILY, toBytes(loaded.data));
	}

	// 2. 随包打包的本地字体（仅在构建包含 assets/fonts 时启用）
	const bundled = await tryLoadBundledFont();
	if (bundled) {
		return bundled;
	}

	// 3. Node 端自动探测系统已安装的中文字体
	const system = await tryLoadSystemFont();
	if (system) {
		return system;
	}

	throw new Error(
		"当前环境未随包内置字体，也未找到可用的系统中文字体：请通过 fallbackFont 传入字体，或先调用 registerBuiltinFont(...) 注册本地 / 远程字体",
	);
}

/**
 * 注册默认兜底字体（供所有未显式传 `fallbackFont` 的 `convertToPdf` / `convertOfdToPdf` 调用共用）。
 *
 * 适合两种场景：
 *   - 浏览器端把中文字体放在静态目录或 CDN，启动时调用一次 `registerBuiltinFont("/fonts/songti.otf")`；
 *   - Node 端或自定义打包流程把本地字体文件直接注册为全局兜底字体。
 *
 * 再次调用会覆盖之前的注册并清空缓存。
 */
export function registerBuiltinFont(source: BuiltinFontSource): void {
	registeredSource = source;
	loading = undefined;
}

/** 清除已注册的内置字体与缓存，恢复默认加载策略 */
export function resetBuiltinFont(): void {
	registeredSource = undefined;
	loading = undefined;
}

/**
 * 加载默认兜底字体。第一次调用时才读取并解包，之后复用缓存结果。
 *
 * @returns 可以直接交给 PDF 转换器的单个字体（`.ttc` 已自动解包）
 */
export function loadBuiltinFont(): Promise<{ family: string; data: Uint8Array }> {
	const started =
		loading ??
		resolveBuiltinFont().catch((error: unknown) => {
			// 加载失败的结果不缓存，下次调用重新尝试
			if (loading === started) {
				loading = undefined;
			}
			throw error;
		});
	loading = started;
	return started;
}
