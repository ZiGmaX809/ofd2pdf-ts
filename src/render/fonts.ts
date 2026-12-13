/**
 * 字体的两件事：识别内嵌字体文件的格式；推断「系统字体回退列表」。
 *
 * ## 为什么需要回退
 *
 * OFD 里的文字只写一个字体 ID，到资源文件里查出字体名（例如「宋体」），大多数文件并不内嵌字体文件
 * （65 个真实样本里只有 14 个内嵌了字体）。这时只能用查看者机器上的字体来显示。
 * 本库不附带任何字体文件（中文字体普遍有版权），所以做法是：
 *   1. 文件内嵌了字体、且格式可用 → 直接嵌入输出（SVG 用 @font-face，PDF 用 pdf-lib 嵌入）；
 *   2. 否则按字体名推断一类「长得差不多」的字体列表，交给系统去匹配：
 *      「宋体」→ SimSun / 宋体 / Songti SC / 思源宋体 …，由浏览器或阅读器取第一个装了的；
 *   3. 调用方还可以用自己的字体映射表或兜底字体覆盖上面的推断（见 FontOptions）。
 */
import type { OfdFontResource } from "../model/types";

/**
 * 内嵌字体文件的封装格式（看文件头识别）。
 *   truetype    .ttf，TrueType 轮廓，或者 TrueType 轮廓的 OpenType
 *   opentype    .otf，CFF 轮廓的 OpenType
 *   collection  .ttc，字体集合（一个文件里装了多个字体）
 *   bare-cff    只有 CFF 表本身，没有外面那层 sfnt 容器（个别厂商这么存，浏览器无法直接加载）
 */
export type FontFileFormat = "truetype" | "opentype" | "collection" | "bare-cff" | "unknown";

/** 看文件头判断字体文件的格式 */
export function sniffFontFile(bytes: Uint8Array): FontFileFormat {
	if (bytes.length < 4) {
		return "unknown";
	}
	const [first, second, third, fourth] = bytes;
	// "ttcf"
	if (first === 0x74 && second === 0x74 && third === 0x63 && fourth === 0x66) {
		return "collection";
	}
	// "OTTO"：CFF 轮廓的 OpenType
	if (first === 0x4f && second === 0x54 && third === 0x54 && fourth === 0x4f) {
		return "opentype";
	}
	// 0x00010000 或 "true"：TrueType
	if (first === 0 && second === 1 && third === 0 && fourth === 0) {
		return "truetype";
	}
	if (first === 0x74 && second === 0x72 && third === 0x75 && fourth === 0x65) {
		return "truetype";
	}
	// CFF 表头固定是「主版本 1、次版本 0、表头长度 4、偏移值字节数 1~4」
	if (first === 1 && second === 0 && third === 4 && (fourth ?? 0) >= 1 && (fourth ?? 0) <= 4) {
		return "bare-cff";
	}
	return "unknown";
}

/** 字体文件能不能被嵌入输出（浏览器和 pdf-lib 认的只有 TrueType 和 OpenType 两种） */
export function isEmbeddableFont(format: FontFileFormat): boolean {
	return format === "truetype" || format === "opentype";
}

/** 字体文件在 data URI 里应使用的 MIME 类型 */
export function fontDataMime(format: FontFileFormat): string {
	return format === "opentype" ? "font/otf" : "font/ttf";
}

/** 调用方提供的一个字体：用来顶替文件里缺失的字体，或者作为最后的兜底 */
export interface FontInput {
	/** 字体家族名。SVG 输出会把它写进 font-family */
	readonly family: string;
	/** 字体文件内容（TTF 或 OTF）。转 PDF 时必须有，因为 PDF 需要把字体程序嵌进去 */
	readonly data: Uint8Array | ArrayBuffer;
}

/** 渲染时与字体有关的选项（SVG、PDF 通用） */
export interface FontOptions {
	/**
	 * 是否使用文件里内嵌的字体（内嵌进 SVG、嵌进 PDF）。默认 true。
	 * 设为 false 可以让 SVG 体积小很多（内嵌字体动辄几百 KB，还要 Base64 膨胀三分之一），
	 * 代价是改由系统字体显示，不同机器上看起来可能不一样。
	 */
	readonly embedFonts?: boolean;
	/**
	 * 自定义字体映射：「文件里的字体名」→「CSS font-family 列表」。
	 * 例如 { 宋体: "Source Han Serif SC, Noto Serif CJK SC, serif" }。
	 * 命中映射的字体不再使用下面推断出来的回退列表。
	 */
	readonly fontFamilies?: Readonly<Record<string, string>>;
	/**
	 * 兜底字体：文字引用的字体既没有内嵌、又需要字体文件时使用。
	 * 转 PDF 时强烈建议提供：PDF 必须把字体程序嵌进文件，否则没有内嵌字体的文字写不进 PDF。
	 * SVG 输出只在 font-family 列表的最后加上它的家族名。
	 */
	readonly fallbackFont?: FontInput;
}

// ---------------------------------------------------------------------------
// 字体名 → 回退列表
// ---------------------------------------------------------------------------

/**
 * 常见中文字体在各个系统上的名字。
 * 顺序是「Windows 上最常见的 → macOS 上的 → Linux / 开源字体」，最后以通用字体族收尾。
 * CSS 的 font-family 是逐字符回退的：前面的字体没有这个字（比如拉丁字体没有汉字）时，
 * 浏览器会自动往后找，所以把中文字体放在拉丁字体后面就能混排。
 */
const SONG =
	"SimSun, 宋体, NSimSun, Songti SC, STSong, Noto Serif CJK SC, Source Han Serif SC, serif";
const HEI =
	"SimHei, 黑体, Heiti SC, STHeiti, Noto Sans CJK SC, Source Han Sans SC, PingFang SC, sans-serif";
const KAI = "KaiTi, 楷体, STKaiti, Kaiti SC, 楷体_GB2312, AR PL UKai CN, Noto Serif CJK SC, serif";
const FANGSONG =
	"FangSong, 仿宋, STFangsong, FangSong SC, 仿宋_GB2312, AR PL UMing CN, Noto Serif CJK SC, serif";
const YAHEI =
	"Microsoft YaHei, 微软雅黑, PingFang SC, Noto Sans CJK SC, Source Han Sans SC, sans-serif";
const XIAOBIAOSONG =
	"方正小标宋简体, FZXiaoBiaoSong-B05S, 方正小标宋_GBK, SimSun, 宋体, Songti SC, Noto Serif CJK SC, serif";
const DIN = "DIN Pro, DINAlternate, Oswald, Arial, sans-serif";
// 拉丁字体后面接上中文字体：拉丁字体没有汉字，遇到汉字时浏览器会往后找到后面的宋体 / 黑体
const LATIN_SERIF = `Times New Roman, Times, serif, ${SONG}`;
const LATIN_SANS = `Arial, Helvetica, Helvetica Neue, sans-serif, ${HEI}`;
const LATIN_MONO = "Courier New, Courier, Consolas, monospace";

/**
 * 已知字体名 → 回退列表。键是归一化之后的名字（见 normalizeFontName）。
 * 这里列的是 65 个真实样本里出现过的字体名，加上几个常见的同类名字。
 */
const KNOWN_FONTS: Readonly<Record<string, string>> = {
	// 宋体类
	simsun: SONG,
	宋体: SONG,
	nsimsun: SONG,
	新宋体: SONG,
	stsongtiscregular: SONG,
	adobesongstdlight: SONG,
	evermoresong: SONG,
	// 黑体类
	simhei: HEI,
	黑体: HEI,
	fzhtjwgb10: HEI,
	方正黑体: HEI,
	方正公文黑体: HEI,
	hiraginosansgbw6: HEI,
	stheitiscmedium: HEI,
	pingfangscsemibold: HEI,
	pingfangscmedium: HEI,
	pingfangscregular: HEI,
	// 楷体类
	kaiti: KAI,
	楷体: KAI,
	楷体gb2312: KAI,
	stkaiti: KAI,
	evermorekai: KAI,
	// 仿宋类
	fangsong: FANGSONG,
	仿宋: FANGSONG,
	仿宋gb2312: FANGSONG,
	stfangsong: FANGSONG,
	fzfsjwgb10: FANGSONG,
	// 小标宋（公文标题常用）
	方正小标宋简体: XIAOBIAOSONG,
	fzxbsjwgb10: XIAOBIAOSONG,
	// 雅黑
	微软雅黑: YAHEI,
	microsoftyahei: YAHEI,
	// 拉丁字体
	timesnewroman: LATIN_SERIF,
	timesnewromanpsmt: LATIN_SERIF,
	times: LATIN_SERIF,
	minionproregular: `Minion Pro, Times New Roman, Times, serif, ${SONG}`,
	arial: LATIN_SANS,
	helvetica: LATIN_SANS,
	helveticaneue: LATIN_SANS,
	calibri: `Calibri, Carlito, Arial, Helvetica, sans-serif, ${HEI}`,
	dinproblack: DIN,
	couriernew: LATIN_MONO,
	courier: LATIN_MONO,
	wingdings: "Wingdings, Segoe UI Symbol, sans-serif",
};

/**
 * 表里查不到时，按字体名里的关键字归类。
 * 注意顺序：「小标宋」「仿宋」里都带「宋」字，必须排在单纯的「宋」前面。
 */
const KEYWORD_RULES: readonly (readonly [readonly string[], string])[] = [
	[["仿宋", "fangsong"], FANGSONG],
	[["楷", "kai"], KAI],
	[["小标宋", "xiaobiaosong"], XIAOBIAOSONG],
	[["黑", "hei"], HEI],
	[["雅黑", "yahei"], YAHEI],
	[["宋", "song"], SONG],
	[["times", "serif", "georgia", "garamond", "minion", "cambria", "book", "roman"], LATIN_SERIF],
	[
		[
			"arial",
			"helvetica",
			"sans",
			"din",
			"calibri",
			"segoe",
			"roboto",
			"verdana",
			"tahoma",
			"gothic",
		],
		LATIN_SANS,
	],
	[["courier", "mono", "consolas"], LATIN_MONO],
];

/** 归一化字体名：去掉子集前缀、空白和各种分隔符，统一成小写，方便做表查找和关键字匹配 */
export function normalizeFontName(name: string): string {
	// 子集字体的名字前面常带 6 个大写字母加加号的前缀，例如 "VBEFUL+SimSun"
	return name
		.replace(/^[A-Za-z]{6}\+/, "")
		.toLowerCase()
		.replace(/[\s_\-.,:：()/]+/g, "");
}

/**
 * 字体资源里声明的字体名（已清洗、去重）。
 * FontName 是必填的；FamilyName 可选，有的话也一并带上。
 * 个别文件的 FontName 写成「微软雅黑,Bold」，逗号后面是字重而不是字体名，这里只取逗号前面的部分。
 */
function declaredFontNames(resource: OfdFontResource | undefined): string[] {
	const names: string[] = [];
	for (const raw of [resource?.fontName, resource?.familyName]) {
		// 引号、反斜杠在 CSS 里是有特殊含义的，字体名里出现时直接去掉
		const clean = raw
			?.split(/[,，]/)[0]
			?.replace(/['"\\]/g, "")
			.trim();
		if (clean && !names.includes(clean)) {
			names.push(clean);
		}
	}
	return names;
}

/** 按字体名推断回退列表：先查表，再按关键字归类 */
function guessFallback(names: readonly string[]): string {
	for (const name of names) {
		const known = KNOWN_FONTS[normalizeFontName(name)];
		if (known) {
			return known;
		}
	}
	for (const name of names) {
		const normalized = normalizeFontName(name);
		const rule = KEYWORD_RULES.find(([keywords]) =>
			keywords.some((keyword) => normalized.includes(keyword)),
		);
		if (rule) {
			return rule[1];
		}
	}
	// 完全认不出来的字体名：按衬线中文字体处理（公文、发票绝大多数是宋体一类的）
	return SONG;
}

/**
 * 把字体资源变成 CSS 的 font-family 列表。
 *
 * 顺序：调用方的自定义映射 → 文件里写的字体名（万一机器上正好装了同名字体）
 *       → 调用方给的兜底字体（extraFamily）→ 推断出的回退列表。
 * 返回值直接可以作为 font-family 属性或样式表的内容。
 *
 * @param resource 文件里的字体资源；文字没有引用字体时为 undefined，返回通用中文字体列表
 * @param overrides 调用方的自定义映射（FontOptions.fontFamilies）
 * @param extraFamily 要插在回退列表之前的字体（FontOptions.fallbackFont 的家族名）
 */
export function fontFamilyStack(
	resource: OfdFontResource | undefined,
	overrides: Readonly<Record<string, string>> | undefined,
	extraFamily?: string,
): string {
	const names = declaredFontNames(resource);
	if (overrides) {
		for (const name of names) {
			const override = overrides[name] ?? overrides[normalizeFontName(name)];
			if (override) {
				return override;
			}
		}
	}
	// 文件里写的字体名可能带空格，按 CSS 的规则加上引号；属性值用双引号包着，所以这里用单引号
	const families = names.map((name) => `'${name}'`);
	if (extraFamily) {
		families.push(`'${extraFamily.replace(/['"\\]/g, "")}'`);
	}
	return [...families, guessFallback(names)].join(", ");
}
