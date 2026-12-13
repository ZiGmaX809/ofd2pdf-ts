/**
 * 颜色（GB/T 33190-2016 8.3 节）。
 *
 * OFD 的颜色由三部分组成：
 *   1. 颜色空间（ofd:ColorSpace）：类型 GRAY / RGB / CMYK，以及每个分量的位数 BitsPerComponent；
 *   2. 颜色值（ofd:FillColor / ofd:StrokeColor 的 Value 属性）：各通道的数值；
 *   3. 透明度（Alpha 属性，0~255，255 表示完全不透明）。
 *
 * 通道值的取值上限由 BitsPerComponent 决定：上限 = 2^BitsPerComponent - 1，默认 8 位即 255。
 * 通道值可以写成十进制（"17 34 51"）或以 # 开头的十六进制（"#11 #22 #33"）。
 *
 * 分两步处理：
 *   - 解析阶段只把 Value / Index / Alpha / ColorSpace 原样记录成 OfdColor（纯结构）；
 *   - 渲染阶段拿到页面的资源链之后再解析成 Rgba（语义）。
 * 之所以不在解析阶段直接算出颜色，是因为 ColorSpace 是用 ID 引用的，
 * 它可能定义在页面资源、文档资源或公共资源的任何一个文件里，要等资源链建好才能查到。
 */
import { parseNumber, tokenize } from "./values";

/** 颜色空间类型 */
export type ColorSpaceType = "GRAY" | "RGB" | "CMYK";

/** 解析颜色时需要的颜色空间信息 */
export interface ColorSpaceInfo {
	/** 颜色空间类型；文件里没写或写了不认识的值时为 undefined，此时按通道个数推断 */
	readonly type: ColorSpaceType | undefined;
	/** 每个分量的位数，默认 8 */
	readonly bitsPerComponent: number;
	/** 调色板：每个元素是一种颜色在各通道上的取值（按 Index 引用时使用） */
	readonly palette: readonly (readonly number[])[];
}

/** 标准默认颜色空间：RGB、8 位 */
export const DEFAULT_COLOR_SPACE: ColorSpaceInfo = Object.freeze({
	type: "RGB",
	bitsPerComponent: 8,
	palette: [],
}) as ColorSpaceInfo;

/**
 * 结构化的颜色定义（与 XML 一一对应，尚未解析成具体的 RGBA 值）。
 * 全部字段可选：三者在文件里都可能不出现（此时各通道值按 0 处理）。
 */
export interface OfdColor {
	/** 各通道的原始数值 */
	readonly value?: readonly number[];
	/** 调色板索引，从 0 开始 */
	readonly index?: number;
	/** 透明度 0~255，默认 255 */
	readonly alpha?: number;
	/** 引用的颜色空间 ID；不写则使用文档默认颜色空间 */
	readonly colorSpaceId?: string;
}

/** 解析后的颜色，r/g/b 取值 0~255，a 取值 0~1 */
export interface Rgba {
	readonly r: number;
	readonly g: number;
	readonly b: number;
	readonly a: number;
}

/** 常用颜色常量 */
export const BLACK: Rgba = Object.freeze({ r: 0, g: 0, b: 0, a: 1 }) as Rgba;
export const WHITE: Rgba = Object.freeze({ r: 255, g: 255, b: 255, a: 1 }) as Rgba;
/** 「完全透明」：a 为 0 */
export const TRANSPARENT: Rgba = Object.freeze({ r: 0, g: 0, b: 0, a: 0 }) as Rgba;

/** 把数值夹到 [0, max] 区间 */
function clamp(value: number, max: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}
	return Math.min(Math.max(value, 0), max);
}

/**
 * 解析颜色值字符串为通道数组。
 *
 * 除了标准的「空格分隔的多个值」，还兼容一种常见的非标准写法：
 * 把多个通道写成一个带 # 的十六进制串，例如 "#112233"（等价于 "#11 #22 #33"）。
 */
export function parseColorChannels(raw: string | undefined): number[] {
	if (!raw) {
		return [];
	}
	const tokens = tokenize(raw);
	if (tokens.length === 1 && tokens[0]?.startsWith("#")) {
		const hex = tokens[0].slice(1);
		// 只有当它确实是 3 个或 4 个字节的连续十六进制串时才拆分
		if ((hex.length === 6 || hex.length === 8) && /^[0-9a-fA-F]+$/.test(hex)) {
			const channels: number[] = [];
			for (let i = 0; i < hex.length; i += 2) {
				channels.push(Number.parseInt(hex.slice(i, i + 2), 16));
			}
			return channels;
		}
	}
	return tokens.map((token) => parseNumber(token));
}

/**
 * 解析透明度属性。
 *
 * 标准规定取值范围是 0~255。但个别文件把它写成了 0~1 的小数（例如 0.5），
 * 这里做一个无歧义的兼容：落在 0~1 之间且不是整数的小数按比例处理。
 */
export function parseAlpha(raw: string | undefined): number {
	const value = parseNumber(raw);
	if (!Number.isFinite(value)) {
		return 255;
	}
	if (value >= 0 && value <= 1 && !Number.isInteger(value)) {
		return value * 255;
	}
	return clamp(value, 255);
}

/** 按通道个数推断颜色空间类型：1 个是灰度，4 个是 CMYK，其余按 RGB */
export function inferColorSpaceType(channelCount: number): ColorSpaceType {
	if (channelCount === 1) {
		return "GRAY";
	}
	if (channelCount === 4) {
		return "CMYK";
	}
	return "RGB";
}

/**
 * 把一组原始通道值解析为 RGBA。
 *
 * @param channels 原始通道值（未经归一化）
 * @param space 颜色空间信息
 * @param alpha 0~255 的透明度
 */
export function channelsToRgba(
	channels: readonly number[],
	space: ColorSpaceInfo,
	alpha: number,
): Rgba {
	// 通道值上限由位数决定；位数非法（0、负数、过大）时退回 8 位
	const bits =
		Number.isInteger(space.bitsPerComponent) &&
		space.bitsPerComponent >= 1 &&
		space.bitsPerComponent <= 32
			? space.bitsPerComponent
			: 8;
	const maxValue = 2 ** bits - 1;
	const normalized = channels.map((channel) => clamp(channel, maxValue) / maxValue);
	const type = space.type ?? inferColorSpaceType(normalized.length);

	// 标准规定：Value、Index、Profile 都不出现时，各通道值取 0
	let r: number;
	let g: number;
	let b: number;
	if (type === "GRAY") {
		const gray = Math.round((normalized[0] ?? 0) * 255);
		r = gray;
		g = gray;
		b = gray;
	} else if (type === "CMYK" && normalized.length >= 4) {
		const converted = cmykToRgb(
			normalized[0] ?? 0,
			normalized[1] ?? 0,
			normalized[2] ?? 0,
			normalized[3] ?? 0,
		);
		r = converted.r;
		g = converted.g;
		b = converted.b;
	} else {
		r = Math.round((normalized[0] ?? 0) * 255);
		g = Math.round((normalized[1] ?? 0) * 255);
		b = Math.round((normalized[2] ?? 0) * 255);
	}
	return { r, g, b, a: clamp(alpha, 255) / 255 };
}

/**
 * CMYK 转 RGB。
 *
 * 这里用的是最简的无损转换公式（不考虑 ICC 特性文件与颜色管理），
 * 与主流浏览器、办公软件在不开启色彩管理时的表现一致，足够满足屏幕预览与打印。
 */
export function cmykToRgb(
	c: number,
	m: number,
	y: number,
	k: number,
): { r: number; g: number; b: number } {
	return {
		r: Math.round(255 * (1 - c) * (1 - k)),
		g: Math.round(255 * (1 - m) * (1 - k)),
		b: Math.round(255 * (1 - y) * (1 - k)),
	};
}

/**
 * 把 OfdColor 解析成 RGBA。
 *
 * @param color 文件里的颜色定义
 * @param lookupColorSpace 通过 ID 查找颜色空间；查不到时返回 undefined，
 *                         此时使用默认的 RGB / 8 位
 */
export function resolveColor(
	color: OfdColor,
	lookupColorSpace: (id: string | undefined) => ColorSpaceInfo | undefined,
): Rgba {
	const space = lookupColorSpace(color.colorSpaceId) ?? DEFAULT_COLOR_SPACE;
	let channels: readonly number[] = color.value ?? [];
	// 没写 Value 时按调色板索引取色
	if (channels.length === 0 && color.index !== undefined && Number.isInteger(color.index)) {
		channels = space.palette[color.index] ?? [];
	}
	const alpha = parseAlpha(color.alpha === undefined ? undefined : String(color.alpha));
	return channelsToRgba(channels, space, alpha);
}

/** 判断颜色是否完全透明（a 为 0）；绘制时可以直接跳过 */
export function isTransparent(color: Rgba): boolean {
	return color.a <= 0;
}

/** 输出 "#rrggbb" 形式的 CSS 颜色 */
export function toCssHex(color: Rgba): string {
	const toHex = (value: number): string =>
		clamp(Math.round(value), 255).toString(16).padStart(2, "0");
	return `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`;
}

/**
 * 输出 CSS 颜色字符串：完全不透明时用 "#rrggbb"，否则用 rgba()。
 * 不透明时优先使用 hex 形式，是因为它更短，能减小大文档的 SVG 体积。
 */
export function toCssColor(color: Rgba): string {
	if (color.a >= 1) {
		return toCssHex(color);
	}
	return `rgba(${clamp(Math.round(color.r), 255)}, ${clamp(Math.round(color.g), 255)}, ${clamp(Math.round(color.b), 255)}, ${formatAlpha(color.a)})`;
}

/** 把 0~1 的透明度格式成最多 4 位小数的字符串 */
export function formatAlpha(alpha: number): string {
	return String(Math.round(alpha * 10_000) / 10_000);
}

/** 混合两个颜色（按 alpha 加权），用于把透明度折算到白底上等场景 */
export function blendColors(top: Rgba, bottom: Rgba): Rgba {
	const alpha = top.a + bottom.a * (1 - top.a);
	if (alpha <= 0) {
		return TRANSPARENT;
	}
	const mix = (t: number, b: number): number => (t * top.a + b * bottom.a * (1 - top.a)) / alpha;
	return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: alpha };
}
