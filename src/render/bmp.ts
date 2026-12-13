/**
 * BMP 位图的解码。
 *
 * ## 为什么要自己写
 *
 * OFD 文件里常见「扩展名骗人」的情况：文件叫 image_77.jpg，实际是 BMP（看文件头才知道）。
 * 图片类 OFD（行程单、发票）的二维码经常是这种文件。而：
 *   - pdf-lib 只能直接嵌入 PNG / JPEG；
 *   - 部分渲染器（librsvg 等）不支持 BMP。
 * 所以渲染层的做法是把 BMP 解码后重新编码成 PNG 再嵌入，两头都稳妥。
 *
 * ## 支持的范围
 *
 * 真实文件里出现过的 BMP 都是最简单的形态，以下全部支持：
 *   - 调色板图：1 / 4 / 8 位每像素（二维码是 1 位）；
 *   - 真彩色：24 位（BGR）、32 位（BGRA / 位掩码）、16 位（555 / 565 位掩码）；
 *   - 压缩方式：BI_RGB（不压缩）与 BI_BITFIELDS / BI_ALPHABITFIELDS（带掩码，16 / 32 位）；
 *   - 行序：自下而上（标准的正 Height）与自上而下（负 Height）；
 *   - 头部：BITMAPINFOHEADER(40)、BITMAPV4(108)、BITMAPV5(124)，以及 OS/2 的 12 字节头部。
 * RLE 压缩（BI_RLE8 / BI_RLE4）未支持：那是高压缩比扫描图用的，OFD 里没见过；遇到时返回
 * undefined，由调用方按「图片格式不支持」处理并告警。
 */

/** 解码结果：像素采样按 colorType 逐像素紧密排列（行末没有 BMP 那种 4 字节对齐） */
export interface DecodedBmp {
	readonly width: number;
	readonly height: number;
	/**
	 * PNG 颜色类型对应的采样布局：
	 *   gray  每像素 1 字节灰度；
	 *   rgb   每像素 3 字节（R、G、B）；
	 *   rgba  每像素 4 字节（R、G、B、A）。
	 */
	readonly colorType: "gray" | "rgb" | "rgba";
	readonly samples: Uint8Array;
}

/** 读一个小端 16 位无符号整数；越界按 0 */
function u16(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

/** 读一个小端 32 位整数（带符号，Height 可能为负） */
function i32(bytes: Uint8Array, offset: number): number {
	return u16(bytes, offset) | (u16(bytes, offset + 2) << 16);
}

/** 统计一个位掩码覆盖了多少位（例如 0x07e0 → 6） */
function maskBits(mask: number): number {
	let count = 0;
	let value = mask;
	while (value !== 0) {
		count += value & 1;
		value >>>= 1;
	}
	return count;
}

/**
 * 从 32 位像素值里按掩码取一个通道，并缩放到 0~255。
 * 例如 5 位的红掩码 0x7c00：先右移掉低位 0（移 10 位），再按掩码宽度 5 位缩放。
 */
function extractByMask(pixel: number, mask: number): number {
	if (mask === 0) {
		return 0;
	}
	let shift = 0;
	while ((mask & (1 << shift)) === 0) {
		shift += 1;
	}
	const bits = maskBits(mask);
	const max = (1 << bits) - 1;
	const value = (pixel >>> shift) & max;
	return Math.round((value / max) * 255);
}

/** 常见的默认颜色掩码：16 位 555、32 位 BGRA */
const MASK_16_DEFAULTS = { r: 0x7c00, g: 0x03e0, b: 0x001f, a: 0 };
const MASK_32_DEFAULTS = { r: 0x00ff0000, g: 0x0000ff00, b: 0x000000ff, a: 0 };

/**
 * 解码一段 BMP 字节。
 * @returns 解码失败（不是 BMP、压缩方式不支持、数据残缺）时返回 undefined
 */
export function decodeBmp(bytes: Uint8Array): DecodedBmp | undefined {
	// 文件头 14 字节："BM" + 文件大小(4) + 保留(4) + 像素数据偏移(4)
	if (bytes.length < 14 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
		return undefined;
	}
	const pixelOffset = u16(bytes, 10) | (u16(bytes, 12) << 16);
	const headerSize = u16(bytes, 14) | (u16(bytes, 16) << 16);

	let width = 0;
	let height = 0;
	let bitsPerPixel = 0;
	let compression = 0;
	let colorsUsed = 0;
	/** 颜色掩码所在的位置；-1 表示没有掩码（按默认掩码处理） */
	let maskOffset = -1;

	if (headerSize === 12) {
		// OS/2 BITMAPCOREHEADER：宽高是 16 位无符号，调色板每项 3 字节
		width = u16(bytes, 18);
		height = u16(bytes, 20);
		bitsPerPixel = u16(bytes, 24);
	} else if (headerSize >= 40 && headerSize <= 124) {
		width = i32(bytes, 18);
		height = i32(bytes, 22);
		bitsPerPixel = u16(bytes, 28);
		compression = u16(bytes, 30) | (u16(bytes, 32) << 16);
		colorsUsed = u16(bytes, 46) | (u16(bytes, 48) << 16);
		// BI_BITFIELDS(3) / BI_ALPHABITFIELDS(6)：掩码在 V4/V5 头部里是内嵌的（头部第 40 字节起），
		// 在 40 字节的 INFOHEADER 后面则紧跟一段独立的掩码
		if (compression === 3 || compression === 6) {
			maskOffset = headerSize >= 108 ? 14 + 40 : 14 + headerSize;
		}
	} else {
		return undefined;
	}
	if (width <= 0 || height === 0 || width > 1 << 15 || Math.abs(height) > 1 << 15) {
		return undefined;
	}
	// RLE 压缩（1、2、4、5）不支持
	if (compression !== 0 && compression !== 3 && compression !== 6) {
		return undefined;
	}
	// 带掩码的必须是 16 / 32 位真彩
	if ((compression === 3 || compression === 6) && bitsPerPixel < 16) {
		return undefined;
	}

	// 调色板：1/4/8 位图需要
	let palette: Uint8Array | undefined;
	if (bitsPerPixel <= 8) {
		const entrySize = headerSize === 12 ? 3 : 4;
		const count = colorsUsed > 0 ? colorsUsed : 1 << bitsPerPixel;
		let paletteOffset = 14 + headerSize;
		// 40 字节头部 + 独立掩码段：3 个掩码（BITFIELDS）占 12 字节，4 个（ALPHABITFIELDS）占 16 字节
		if (headerSize === 40 && compression === 3) {
			paletteOffset += 12;
		} else if (headerSize === 40 && compression === 6) {
			paletteOffset += 16;
		}
		palette = new Uint8Array(count * 3);
		for (let index = 0; index < count; index += 1) {
			const entry = paletteOffset + index * entrySize;
			palette[index * 3] = bytes[entry + 2] ?? 0;
			palette[index * 3 + 1] = bytes[entry + 1] ?? 0;
			palette[index * 3 + 2] = bytes[entry] ?? 0;
		}
	}

	// 每一行的字节数按 4 对齐
	const rowSize = Math.ceil((bitsPerPixel * width) / 32) * 4;
	// Height 为负表示自上而下；标准写法是正数、自下而上
	const topDown = height < 0;
	const rows = Math.abs(height);

	// 输出布局：调色板图若恰好是灰度（调色板里 R=G=B，二维码就是这样），直接按灰度输出，体积最小
	let colorType: DecodedBmp["colorType"];
	if (bitsPerPixel <= 8) {
		colorType = "rgb";
		if (palette) {
			let isGray = true;
			for (let index = 0; index < palette.length; index += 3) {
				if (palette[index] !== palette[index + 1] || palette[index] !== palette[index + 2]) {
					isGray = false;
					break;
				}
			}
			if (isGray) {
				colorType = "gray";
			}
		}
	} else {
		colorType = bitsPerPixel === 24 ? "rgb" : "rgba";
	}

	const samples = new Uint8Array(
		width * rows * (colorType === "gray" ? 1 : colorType === "rgb" ? 3 : 4),
	);
	const channels = colorType === "gray" ? 1 : colorType === "rgb" ? 3 : 4;

	// 颜色掩码。16 位不带掩码段时按 555 处理（565 只差 G 的位数，用真实掩码即可正确还原）
	const defaults = bitsPerPixel === 32 ? MASK_32_DEFAULTS : MASK_16_DEFAULTS;
	let maskR = defaults.r;
	let maskG = defaults.g;
	let maskB = defaults.b;
	let maskA = defaults.a;
	if (maskOffset >= 0) {
		maskR = u16(bytes, maskOffset) | (u16(bytes, maskOffset + 2) << 16);
		maskG = u16(bytes, maskOffset + 4) | (u16(bytes, maskOffset + 6) << 16);
		maskB = u16(bytes, maskOffset + 8) | (u16(bytes, maskOffset + 10) << 16);
		maskA = u16(bytes, maskOffset + 12) | (u16(bytes, maskOffset + 14) << 16);
	}

	for (let row = 0; row < rows; row += 1) {
		const sourceRow = topDown ? row : rows - 1 - row;
		const line = pixelOffset + sourceRow * rowSize;
		for (let column = 0; column < width; column += 1) {
			const target = (row * width + column) * channels;
			if (bitsPerPixel <= 8) {
				// 调色板索引：1 位图按位取，4 位图一个字节装两个，8 位图一个字节一个
				let index: number;
				if (bitsPerPixel === 1) {
					const byte = bytes[line + (column >> 3)] ?? 0;
					index = (byte >> (7 - (column & 7))) & 1;
				} else if (bitsPerPixel === 4) {
					const byte = bytes[line + (column >> 1)] ?? 0;
					index = (column & 1) === 0 ? byte >> 4 : byte & 15;
				} else {
					index = bytes[line + column] ?? 0;
				}
				samples[target] = palette?.[index * 3] ?? 0;
				if (colorType !== "gray") {
					samples[target + 1] = palette?.[index * 3 + 1] ?? 0;
					samples[target + 2] = palette?.[index * 3 + 2] ?? 0;
				}
			} else if (bitsPerPixel === 24) {
				// BGR 字节顺序
				const pixel = line + column * 3;
				samples[target] = bytes[pixel + 2] ?? 0;
				samples[target + 1] = bytes[pixel + 1] ?? 0;
				samples[target + 2] = bytes[pixel] ?? 0;
			} else {
				const pixel = u16(bytes, line + column * 4) | (u16(bytes, line + column * 4 + 2) << 16);
				samples[target] = extractByMask(pixel, maskR);
				samples[target + 1] = extractByMask(pixel, maskG);
				samples[target + 2] = extractByMask(pixel, maskB);
				samples[target + 3] = maskA === 0 ? 255 : extractByMask(pixel, maskA);
			}
		}
	}
	return { width, height: rows, colorType, samples };
}
