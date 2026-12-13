/**
 * 内置宋体：随库分发的「最后一道防线」字体。
 *
 * ## 为什么需要
 *
 * 绝大多数 OFD 文件（电子发票、行程单等）只写字体名（宋体、楷体……）而不内嵌字体文件。
 * PDF 必须把字体程序嵌进文件，所以转 PDF 时一定需要一个字体。让每个使用方都自己去找一个
 * 中文字体文件既麻烦又容易踩坑（.ttc 字体集合、版权问题），于是本库内置一款开源宋体：
 * 没有传 fallbackFont 时，缺字体的文字就用它来写，做到「装上就能导出 PDF」。
 *
 * ## 用的是什么字体
 *
 * Noto Serif CJK SC（同思源宋体 Source Han Serif 的设计，SIL Open Font License 1.1），
 * 裁剪到 GB2312 字符集（6763 个汉字，外加 ASCII 与常用符号），约 2 MB。
 * 为什么可以裁剪后随包分发、完整字体从哪来，见 assets/fonts/README.txt。
 *
 * ## 字体文件怎么找到
 *
 * 字体作为普通文件放在包的 assets/fonts/ 下（只存一份）。加载时按运行环境区分：
 *   - Node 的 CommonJS 产物：用 __dirname 定位（dist/pdf.cjs → ../assets/fonts/…）；
 *   - Node 的 ESM 产物：用 import.meta.url 定位，再用 fs 读；
 *   - 浏览器 / 打包器：new URL("../assets/…", import.meta.url) 会由打包器换成资源地址，
 *     再用 fetch 取；直接从 CDN 按原生 ESM 引入时也能解析到 CDN 上的字体文件。
 * 整个进程只读一次（结果缓存在模块级变量里），多份文档共用同一份字节。
 */

/** Node 里查找字体文件时用的相对路径：发布包（dist 与 assets 同级）与源码目录各试一次 */
const FONT_RELATIVE_PATHS = [
	"../assets/fonts/NotoSerifSC-Builtin.otf",
	"../../assets/fonts/NotoSerifSC-Builtin.otf",
] as const;

/**
 * 字体文件的地址（相对当前模块）。
 * 写成字面量而不是循环拼路径：浏览器打包器（Vite、webpack）靠静态分析
 * `new URL("字面量", import.meta.url)` 把字体复制进产物并换成正确的地址。
 */
const FONT_URLS = [
	new URL("../assets/fonts/NotoSerifSC-Builtin.otf", import.meta.url),
	new URL("../../assets/fonts/NotoSerifSC-Builtin.otf", import.meta.url),
];

/** 内置字体在告警、PDF 字体名里显示的名字 */
export const BUILTIN_FONT_FAMILY = "内置宋体";

/** 已经开始的加载过程；undefined 表示还没加载过（失败时会清掉，下次重新尝试） */
let loading: Promise<Uint8Array> | undefined;

/** 读字体文件的字节：Node 用 fs，浏览器用 fetch */
async function readFontBytes(): Promise<Uint8Array> {
	// CommonJS 产物：__dirname 指向 dist 目录
	if (typeof __dirname === "string") {
		const { readFile } = await import("node:fs/promises");
		const { join } = await import("node:path");
		for (const relative of FONT_RELATIVE_PATHS) {
			try {
				return new Uint8Array(await readFile(join(__dirname, relative)));
			} catch {
				// 这个布局下没有，试下一个
			}
		}
		throw new Error("读取内置字体失败：包里找不到 assets/fonts/NotoSerifSC-Builtin.otf");
	}
	// ESM 产物与浏览器：相对当前模块定位字体文件
	if (FONT_URLS[0]?.protocol === "file:") {
		const { readFile } = await import("node:fs/promises");
		for (const url of FONT_URLS) {
			try {
				return new Uint8Array(await readFile(url));
			} catch {
				// 这个布局下没有，试下一个
			}
		}
		throw new Error("读取内置字体失败：包里找不到 assets/fonts/NotoSerifSC-Builtin.otf");
	}
	for (const url of FONT_URLS) {
		const response = await fetch(url).catch(() => undefined);
		if (response?.ok) {
			return new Uint8Array(await response.arrayBuffer());
		}
	}
	throw new Error("读取内置字体失败：取不到 assets/fonts/NotoSerifSC-Builtin.otf");
}

/**
 * 加载内置宋体。第一次调用时才读文件，之后复用。
 *
 * @returns 可以直接交给 PDF 转换器的字体（family 是「内置宋体」）
 */
export function loadBuiltinFont(): Promise<{ family: string; data: Uint8Array }> {
	const started =
		loading ??
		readFontBytes().catch((error: unknown) => {
			// 加载失败的结果不缓存，下次调用重新尝试
			if (loading === started) {
				loading = undefined;
			}
			throw error;
		});
	loading = started;
	return started.then((data) => ({ family: BUILTIN_FONT_FAMILY, data }));
}
