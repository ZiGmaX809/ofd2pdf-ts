/**
 * PNG 编码：把解码出来的像素（BMP 二维码等）重新包成 PNG，供嵌入 SVG / PDF。
 *
 * 只做「打包」不做压缩优化：
 *   - 扫描线不做滤波（每行开头一个 0 的 filter 字节），解码方兼容性最好；
 *   - zlib 压缩优先用运行环境自带的 CompressionStream（Node 18+ 与各现代浏览器都有），
 *     没有这个环境时退回到「不压缩的 deflate 存储块」——仍是合法 PNG，只是体积大一些。
 *
 * 二维码这类小图一般几十 KB 以内，足够用；大照片本库不经过这条路径
 * （OFD 里的照片是 JPEG / PNG，直接嵌入，不需要转码）。
 */

/** 支持的 PNG 颜色类型（8 位深）：灰度、真彩、真彩带透明通道 */
export type PngColorType = "gray" | "rgb" | "rgba";

const PNG_COLOR_CODES: Readonly<Record<PngColorType, number>> = { gray: 0, rgb: 2, rgba: 6 };
/** 每个颜色类型的每像素字节数 */
const CHANNELS: Readonly<Record<PngColorType, number>> = { gray: 1, rgb: 3, rgba: 4 };

/** PNG 数据块校验用的 CRC32 表 */
const CRC_TABLE: readonly number[] = Array.from({ length: 256 }, (_, value) => {
	let crc = value;
	for (let bit = 0; bit < 8; bit += 1) {
		crc = crc & 1 ? (0xedb88320 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
	}
	return crc >>> 0;
});

/** 计算 CRC32（PNG 块校验） */
function crc32(bytes: Uint8Array, start: number, end: number): number {
	let crc = 0xffffffff;
	for (let index = start; index < end; index += 1) {
		crc = (CRC_TABLE[(crc ^ (bytes[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return ((crc ^ 0xffffffff) >>> 0) >>> 0;
}

/** 组装一个 PNG 数据块：长度 + 类型 + 数据 + CRC */
function chunk(type: string, data: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(12 + data.length);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, data.length);
	for (let index = 0; index < 4; index += 1) {
		bytes[4 + index] = type.charCodeAt(index) ?? 0;
	}
	bytes.set(data, 8);
	view.setUint32(8 + data.length, crc32(bytes, 4, 8 + data.length));
	return bytes;
}

/** 不压缩的 deflate 存储块兜底：每块最多 65535 字节，块头标注「原样拷贝」 */
function deflateStored(data: Uint8Array): Uint8Array {
	const fullBlocks = Math.ceil(data.length / 0xffff) || 1;
	const output = new Uint8Array(data.length + fullBlocks * 5);
	let read = 0;
	let write = 0;
	do {
		const remaining = data.length - read;
		const size = Math.min(remaining, 0xffff);
		const isFinal = read + size >= data.length ? 1 : 0;
		output[write] = isFinal;
		output[write + 1] = size & 0xff;
		output[write + 2] = size >> 8;
		output[write + 3] = ~size & 0xff;
		output[write + 4] = (~size >> 8) & 0xff;
		output.set(data.subarray(read, read + size), write + 5);
		read += size;
		write += 5 + size;
	} while (read < data.length);
	return output.subarray(0, write);
}

/** 优先用运行环境的 zlib（CompressionStream），没有时退回存储块 */
async function deflate(data: Uint8Array): Promise<Uint8Array> {
	if (typeof CompressionStream === "function") {
		try {
			// Uint8Array 的底层 buffer 类型是 ArrayBufferLike，Blob 参数的类型要的是 ArrayBuffer 视图；
			// Blob 运行时两种都能接受，这里的断言只是绕过 TS 的泛型收紧
			const input = new Blob([data as unknown as BlobPart]).stream();
			const output = input.pipeThrough(new CompressionStream("deflate"));
			const compressed = await new Response(output).arrayBuffer();
			return new Uint8Array(compressed);
		} catch {
			// 环境不可用（被 CSP 拦截等），走存储块兜底
		}
	}
	return deflateStored(data);
}

/** 编码的输入：像素采样与 DecodedBmp 是同一布局 */
export interface PngEncodeInput {
	readonly width: number;
	readonly height: number;
	readonly colorType: PngColorType;
	readonly samples: Uint8Array;
}

/**
 * 把像素编码成 PNG 文件字节。
 *
 * @throws Error 像素数量与宽高对不上（调用方的 bug，不应该静默处理）
 */
export async function encodePng(input: PngEncodeInput): Promise<Uint8Array> {
	const { width, height, colorType } = input;
	const channels = CHANNELS[colorType];
	if (width <= 0 || height <= 0 || input.samples.length !== width * height * channels) {
		throw new Error(
			`PNG 编码参数不对：${width}×${height}，颜色类型 ${colorType}，采样数 ${input.samples.length} ≠ ${width * height * channels}`,
		);
	}
	// 扫描线：每行前面加一个字节的滤波类型（0 = 原样，不做滤波）
	const rowBytes = width * channels;
	const raw = new Uint8Array(height * (rowBytes + 1));
	for (let row = 0; row < height; row += 1) {
		raw[row * (rowBytes + 1)] = 0;
		raw.set(input.samples.subarray(row * rowBytes, (row + 1) * rowBytes), row * (rowBytes + 1) + 1);
	}

	// IHDR：宽高、位深 8、颜色类型、无隔行
	const ihdr = new Uint8Array(13);
	const ihdrView = new DataView(ihdr.buffer);
	ihdrView.setUint32(0, width);
	ihdrView.setUint32(4, height);
	ihdr[8] = 8;
	ihdr[9] = PNG_COLOR_CODES[colorType];

	const compressed = await deflate(raw);
	const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdrChunk = chunk("IHDR", ihdr);
	const idatChunk = chunk("IDAT", compressed);
	const iendChunk = chunk("IEND", new Uint8Array(0));

	const png = new Uint8Array(
		signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
	);
	let write = 0;
	for (const part of [signature, ihdrChunk, idatChunk, iendChunk]) {
		png.set(part, write);
		write += part.length;
	}
	return png;
}
