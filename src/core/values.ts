/**
 * OFD 基础数据类型（GB/T 33190-2016 7.3 节）的解析函数。
 *
 * 这些类型在 XML 里全部以「空格分隔的字符串」出现，例如：
 *   ST_Box  "10 10 50 50"          矩形区域：左上角 x、y 与宽、高
 *   ST_Pos  "10 20"                点
 *   ST_Array "g 3 1.5 2 #ff"       数组，支持 g 压缩写法与 # 十六进制
 *   xs:boolean "true" / "1"
 *   xs:double "-3.25" / "1.0E-3"
 *
 * 重要原则：真实文件里的脏数据非常多（多余空格、换行、全角字符、空字符串、非法数字……），
 * 所以这里的函数一律「尽力解析」：
 *   - 能解析出多少就返回多少；
 *   - 解析不出的数字按 NaN 处理，由调用方决定用默认值还是记一条告警；
 *   - 绝不因为一个属性写错就抛异常中断整份文档的解析。
 */

/** 矩形区域，单位毫米，坐标系以页面左上角为原点、y 轴向下 */
export interface Box {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** 二维点，单位毫米 */
export interface Point {
	readonly x: number;
	readonly y: number;
}

/** 把字符串按空白切分成 token（空格、制表、换行、回车都算分隔符），自动丢弃空 token */
export function tokenize(value: string): string[] {
	return value.split(/[\s\u3000]+/).filter((token) => token.length > 0);
}

/**
 * 解析单个数值。
 *
 * 兼容几种真实文件里出现过的写法：
 *   - 前导加号 "+1.5"（Number() 本身支持）；
 *   - 科学计数法 "1.0E-3"；
 *   - 十六进制 "#ff"、"0x10"（ST_Array 的颜色通道值允许用 # 前缀表示十六进制）；
 *   - 误写的全角数字/全角小数点。
 *
 * 解析失败返回 NaN。
 */
export function parseNumber(raw: string | number | undefined | null): number {
	if (raw === undefined || raw === null) {
		return NaN;
	}
	if (typeof raw === "number") {
		return raw;
	}
	let text = raw.trim();
	if (text.length === 0) {
		return NaN;
	}
	// 全角数字与小数点转半角（个别国产软件在 GBK 环境下会写出来）
	text = text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
	text = text.replace(/．/g, ".");
	if (text.startsWith("#")) {
		// 颜色通道值的十六进制写法，例如 "#1f"
		return Number.parseInt(text.slice(1), 16);
	}
	if (/^0[xX][0-9a-fA-F]+$/.test(text)) {
		return Number.parseInt(text.slice(2), 16);
	}
	// XML Schema 的 xs:double 允许 INF / -INF / NaN 字面量
	const lower = text.toLowerCase();
	if (lower === "inf" || lower === "+inf") {
		return Number.POSITIVE_INFINITY;
	}
	if (lower === "-inf") {
		return Number.NEGATIVE_INFINITY;
	}
	if (lower === "nan") {
		return Number.NaN;
	}
	return Number(text);
}

/**
 * 解析 ST_Array：以空格分隔的数值数组。
 *
 * 数组里可以用 g 表示「连续重复」：`g <个数> <值>` 等价于把 <值> 重复 <个数> 次。
 * 例如发票上的文字偏移 `DeltaX="g 4 1.5875 3.175 g 2 1.5875"` 展开后是
 * `[1.5875, 1.5875, 1.5875, 1.5875, 3.175, 1.5875, 1.5875]`。
 *
 * 容错点：
 *   - 个数非法（NaN、负数、非整数）时按 1 次处理；
 *   - 个数大得离谱时截断，防止一条坏数据就把内存撑爆；
 *   - 某个值解析失败时保留为 NaN，保持数组长度与原文一致，方便定位问题。
 */
export function parseNumberArray(raw: string | undefined): number[] {
	if (!raw) {
		return [];
	}
	const tokens = tokenize(raw);
	const result: number[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "g" || token === "G") {
			const countValue = parseNumber(tokens[i + 1]);
			const value = parseNumber(tokens[i + 2]);
			// 防御性上限：一条 g 指令最多展开 100 万个元素
			const count = Number.isFinite(countValue)
				? Math.min(Math.max(Math.trunc(countValue), 1), 1_000_000)
				: 1;
			for (let n = 0; n < count; n++) {
				result.push(value);
			}
			i += 2;
			continue;
		}
		result.push(parseNumber(token));
	}
	return result;
}

/**
 * 解析 ST_Box（四个数：x y 宽 高）。
 *
 * 宽或高缺失时按 0 处理；数值全部非法时返回 null。
 * 注意：宽或高为负数的情况在个别文件里存在，这里保留原值，由使用方决定如何处理。
 */
export function parseBox(raw: string | undefined): Box | null {
	if (!raw) {
		return null;
	}
	const [x, y, width, height] = parseNumberArray(raw);
	if (x === undefined || y === undefined || width === undefined || height === undefined) {
		return null;
	}
	if (
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		!Number.isFinite(width) ||
		!Number.isFinite(height)
	) {
		return null;
	}
	return { x, y, width, height };
}

/** 解析 ST_Pos（两个数：x y），非法时返回 null */
export function parsePoint(raw: string | undefined): Point | null {
	if (!raw) {
		return null;
	}
	const values = parseNumberArray(raw);
	const x = values[0];
	const y = values[1];
	if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
		return null;
	}
	return { x, y };
}

/**
 * 解析 xs:boolean。
 *
 * XML Schema 规定的写法是 true / false / 1 / 0；真实文件里还出现过 True / TRUE，
 * 这里不区分大小写。无法识别时返回 undefined，交给调用方套用默认值
 * （这一点很关键：PathObject 的 Stroke 默认 true、Fill 默认 false，不能一律当 false）。
 */
export function parseBoolean(raw: string | undefined | null): boolean | undefined {
	if (raw === undefined || raw === null) {
		return undefined;
	}
	const text = raw.trim().toLowerCase();
	if (text === "true" || text === "1") {
		return true;
	}
	if (text === "false" || text === "0") {
		return false;
	}
	return undefined;
}

/** 解析带默认值的布尔属性：未写或写错时返回 fallback */
export function parseBooleanOr(raw: string | undefined | null, fallback: boolean): boolean {
	const parsed = parseBoolean(raw);
	return parsed === undefined ? fallback : parsed;
}

/** 解析带默认值的数值属性：未写或非法时返回 fallback */
export function parseNumberOr(raw: string | undefined | null, fallback: number): number {
	const parsed = parseNumber(raw);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/** 解析带默认值的整数属性 */
export function parseIntegerOr(raw: string | undefined | null, fallback: number): number {
	const parsed = parseNumber(raw);
	return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/** 把数值四舍五入到指定小数位（输出 SVG / PDF 时用来缩短数字字符串） */
export function roundTo(value: number, digits: number): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

/**
 * 把数值格式化成尽量短的十进制字符串。
 *
 * @param digits 最多保留的小数位（默认 4 位，对毫米级坐标足够精确）
 * @param zeroThreshold 绝对值小于该阈值的数直接输出 0，避免出现 "-0" 与 "0.0000"
 */
export function formatNumber(value: number, digits = 4, zeroThreshold = 10 ** -digits / 2): string {
	if (!Number.isFinite(value)) {
		return "0";
	}
	if (Math.abs(value) < zeroThreshold) {
		return "0";
	}
	return String(roundTo(value, digits));
}
