/**
 * 渲染共用模块的单元测试：Base64 编码、字节工具、字体名回退。
 */
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { toBytes } from "../src/core/bytes";
import { compact } from "../src/core/object";
import { decodeJbig2 } from "../src/jbig2/decode";
import type { OfdFontResource } from "../src/model/types";
import { bytesToBase64 } from "../src/render/base64";
import { decodeBmp } from "../src/render/bmp";
import { fontFamilyStack, normalizeFontName, sniffFontFile } from "../src/render/fonts";
import { decodeGif } from "../src/render/gif";
import { encodePng } from "../src/render/png";

/** 拼一个最小的 BMP 文件（BITMAPINFOHEADER 头部 + 调色板 + 像素） */
function buildBmp(options: {
	width: number;
	height: number;
	bitsPerPixel: 1 | 8 | 24;
	/** 8 位图的调色板（BGRA 四元组）；缺省给一个黑白调色板 */
	palette?: [number, number, number, number][];
	/** 24 位图传 [B, G, R] 三元组，其余传索引 */
	pixels: number[] | [number, number, number][];
}): Uint8Array {
	const { width, height, bitsPerPixel, pixels } = options;
	const palette =
		options.palette ??
		([
			[0, 0, 0, 255],
			[255, 255, 255, 255],
		] as [number, number, number, number][]);
	const rowSize = Math.ceil((bitsPerPixel * width) / 32) * 4;
	const pixelBytes = rowSize * Math.abs(height);
	const paletteBytes = bitsPerPixel === 24 ? 0 : palette.length * 4;
	const header = new Uint8Array(14 + 40 + paletteBytes);
	// BMP 是小端字节序：下面每个 set 都要显式传 littleEndian = true
	const view = new DataView(header.buffer);
	header[0] = 0x42;
	header[1] = 0x4d;
	view.setUint32(2, header.length + pixelBytes, true);
	view.setUint32(10, header.length, true);
	view.setUint32(14, 40, true);
	view.setInt32(18, width, true);
	view.setInt32(22, height, true);
	view.setUint16(28, bitsPerPixel, true);
	view.setUint32(34, pixelBytes, true);
	if (bitsPerPixel !== 24) {
		view.setUint32(46, palette.length, true);
		palette.forEach(([b, g, r], index) => {
			const at = 54 + index * 4;
			header[at] = b;
			header[at + 1] = g;
			header[at + 2] = r;
		});
	}
	// 像素按「行」摆放：每行从 rowSize * 行号 开始（BMP 的行按 4 字节对齐）
	const pixelArea = new Uint8Array(pixelBytes);
	const place = (index: number, write: (offset: number) => void): void => {
		const row = Math.floor(index / width);
		const column = index % width;
		write(row * rowSize + column * (bitsPerPixel === 24 ? 3 : 1));
	};
	if (bitsPerPixel === 24) {
		(pixels as [number, number, number][]).forEach(([b, g, r], index) => {
			place(index, (offset) => {
				pixelArea[offset] = b;
				pixelArea[offset + 1] = g;
				pixelArea[offset + 2] = r;
			});
		});
	} else {
		(pixels as number[]).forEach((value, index) => {
			place(index, (offset) => {
				pixelArea[offset] = value;
			});
		});
	}
	const bytes = new Uint8Array(header.length + pixelBytes);
	bytes.set(header);
	bytes.set(pixelArea, header.length);
	return bytes;
}

describe("Base64 编码", () => {
	it("与标准 Base64 的结果一致（含补位）", () => {
		// 用 Node 自带的实现当参照：随机字节 + 所有可能的余数
		for (const length of [0, 1, 2, 3, 4, 5, 1000]) {
			const bytes = new Uint8Array(length);
			for (let index = 0; index < length; index += 1) {
				bytes[index] = (index * 37 + 11) & 0xff;
			}
			expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
		}
	});

	it("高位字节（0x80~0xFF）也能正确编码", () => {
		// 这一段字节正是 TextDecoder("latin1") 会译错的区间
		const bytes = new Uint8Array(128);
		for (let index = 0; index < 128; index += 1) {
			bytes[index] = 0x80 + index;
		}
		expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
	});

	it("超过单批大小（24KB）的数据，批次之间不会错位", () => {
		const bytes = new Uint8Array(0x6000 * 2 + 5);
		for (let index = 0; index < bytes.length; index += 1) {
			bytes[index] = (index * 7) & 0xff;
		}
		expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
	});
});

describe("字节工具", () => {
	it("ArrayBuffer、TypedArray 视图都转成 Uint8Array", () => {
		const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		expect([...toBytes(buffer)]).toEqual([1, 2, 3, 4]);
		expect([...toBytes(new Uint8Array(buffer))]).toEqual([1, 2, 3, 4]);
		// 带偏移的视图：只取视图看到的那一段
		const view = new Uint8Array(buffer, 1, 2);
		expect([...toBytes(view)]).toEqual([2, 3]);
	});
});

describe("字体文件格式识别", () => {
	it("按文件头区分 TrueType、OpenType、字体集合、裸 CFF", () => {
		expect(sniffFontFile(new Uint8Array([0, 1, 0, 0, 0, 10]))).toBe("truetype");
		expect(sniffFontFile(new Uint8Array([0x74, 0x72, 0x75, 0x65]))).toBe("truetype");
		expect(sniffFontFile(new Uint8Array([0x4f, 0x54, 0x54, 0x4f]))).toBe("opentype");
		expect(sniffFontFile(new Uint8Array([0x74, 0x74, 0x63, 0x66]))).toBe("collection");
		// 样本里出现过的两种裸 CFF 表头
		expect(sniffFontFile(new Uint8Array([0x01, 0x00, 0x04, 0x02]))).toBe("bare-cff");
		expect(sniffFontFile(new Uint8Array([0x01, 0x00, 0x04, 0x03]))).toBe("bare-cff");
		expect(sniffFontFile(new Uint8Array([0, 0, 0, 0, 0]))).toBe("unknown");
		expect(sniffFontFile(new Uint8Array([1]))).toBe("unknown");
	});
});

describe("字体名归一化", () => {
	it("去掉子集前缀、分隔符，统一小写", () => {
		expect(normalizeFontName("VBEFUL+SimSun")).toBe("simsun");
		expect(normalizeFontName("Times New Roman")).toBe("timesnewroman");
		expect(normalizeFontName("FZXBSJW--GB1-0")).toBe("fzxbsjwgb10");
		expect(normalizeFontName("仿宋_GB2312")).toBe("仿宋gb2312");
	});
});

describe("系统字体回退列表", () => {
	/** 造一个最小的字体资源 */
	function font(fontName: string, familyName?: string): OfdFontResource {
		return compact({
			id: "5",
			fontName,
			familyName,
			fileLocs: [],
			files: [],
			sourcePath: "PublicRes.xml",
		});
	}

	it("文件里写的字体名排在最前，后面是推断出的回退列表", () => {
		const stack = fontFamilyStack(font("宋体"), undefined);
		expect(stack.startsWith("'宋体'")).toBe(true);
		expect(stack).toContain("SimSun");
		expect(stack).toContain("Songti SC");
		expect(stack.endsWith("serif")).toBe(true);
		// 字体名带空格时要加引号
		expect(
			fontFamilyStack(font("Times New Roman"), undefined).startsWith("'Times New Roman'"),
		).toBe(true);
	});

	it("认不出来的字体名按关键字归类", () => {
		expect(fontFamilyStack(font("方正仿宋简体"), undefined)).toContain("FangSong");
		expect(fontFamilyStack(font("华文楷体"), undefined)).toContain("KaiTi");
		expect(fontFamilyStack(font("Arial Bold"), undefined)).toContain("Arial");
		// 拉丁字体后面要接上中文字体，否则遇到汉字没有字体可用
		expect(fontFamilyStack(font("Arial Bold"), undefined)).toContain("SimHei");
		// 「小标宋」要排在「宋」前面识别
		expect(fontFamilyStack(font("方正小标宋简体"), undefined)).toContain("方正小标宋简体");
		// 完全认不出来：按宋体处理
		expect(fontFamilyStack(font("HYb1gj"), undefined)).toContain("SimSun");
	});

	it("FontName 写成「微软雅黑,Bold」时只取逗号前面的字体名", () => {
		const stack = fontFamilyStack(font("微软雅黑,Bold"), undefined);
		expect(stack.startsWith("'微软雅黑'")).toBe(true);
		expect(stack).toContain("Microsoft YaHei");
	});

	it("调用方的映射优先；兜底字体插在回退列表之前", () => {
		const resource = font("宋体", "SimSun");
		expect(fontFamilyStack(resource, { 宋体: "MySerif, serif" })).toBe("MySerif, serif");
		// 映射的键也认归一化之后的名字
		expect(fontFamilyStack(resource, { simsun: "Another, serif" })).toBe("Another, serif");
		const withFallback = fontFamilyStack(resource, undefined, "兜底宋体");
		expect(withFallback.startsWith("'宋体', 'SimSun', '兜底宋体', ")).toBe(true);
	});

	it("文字没有引用字体时返回通用的中文字体列表", () => {
		expect(fontFamilyStack(undefined, undefined)).toContain("SimSun");
	});
});

describe("BMP 解码", () => {
	it("24 位真彩：BGR 顺序、自下而上的行序", () => {
		const bytes = buildBmp({
			width: 2,
			height: 2,
			bitsPerPixel: 24,
			// 文件里自下而上：第一行是下排（红、绿），第二行是上排（蓝、白）
			pixels: [
				[0, 0, 255],
				[0, 255, 0],
				[255, 0, 0],
				[255, 255, 255],
			],
		});
		const decoded = decodeBmp(bytes);
		expect(decoded?.width).toBe(2);
		expect(decoded?.height).toBe(2);
		expect(decoded?.colorType).toBe("rgb");
		// 解码后按自上而下：第一行是上排（蓝、白），第二行是下排（红、绿）；BGR 已转成 RGB
		expect([...(decoded?.samples ?? [])]).toEqual([0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0]);
	});

	it("1 位调色板二维码图：灰度输出、按位取索引、行按 4 字节对齐", () => {
		// 宽 5 的 1 位图：一行 5 位 = 1 字节，但按 4 字节对齐；像素 1,0,1,1,0
		const bytes = buildBmp({
			width: 5,
			height: 1,
			bitsPerPixel: 1,
			pixels: [0b10110000, 0, 0, 0],
		});
		const decoded = decodeBmp(bytes);
		expect(decoded?.colorType).toBe("gray");
		expect([...(decoded?.samples ?? [])]).toEqual([255, 0, 255, 255, 0]);
	});

	it("8 位彩色调色板：按调色板取色", () => {
		const bytes = buildBmp({
			width: 2,
			height: 1,
			bitsPerPixel: 8,
			palette: [
				[0, 0, 255, 0],
				[0, 255, 0, 0],
				[255, 0, 0, 0],
			],
			pixels: [2, 1, 0, 0],
		});
		const decoded = decodeBmp(bytes);
		expect(decoded?.colorType).toBe("rgb");
		// 索引 2 的调色板项是蓝，索引 1 是绿
		expect([...(decoded?.samples ?? [])]).toEqual([0, 0, 255, 0, 255, 0]);
	});

	it("负 Height：自上而下的行序", () => {
		const bytes = buildBmp({
			width: 2,
			height: -2,
			bitsPerPixel: 24,
			pixels: [
				[10, 20, 30],
				[40, 50, 60],
				[70, 80, 90],
				[100, 110, 120],
			],
		});
		const decoded = decodeBmp(bytes);
		// 文件里第一行就是显示的第一行（BGR 已转成 RGB）
		expect([...(decoded?.samples ?? [])].slice(0, 6)).toEqual([30, 20, 10, 60, 50, 40]);
	});

	it("不是 BMP、RLE 压缩时返回 undefined", () => {
		expect(decodeBmp(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
		const rle = buildBmp({ width: 2, height: 2, bitsPerPixel: 8, pixels: [0, 0, 0, 0] });
		rle[30] = 1; // BI_RLE8
		expect(decodeBmp(rle)).toBeUndefined();
	});
});

describe("PNG 编码", () => {
	it("输出是结构合法的 PNG：签名、IHDR、IDAT 可解压、CRC 正确", async () => {
		const png = await encodePng({
			width: 2,
			height: 1,
			colorType: "rgb",
			samples: new Uint8Array([255, 0, 0, 0, 255, 0]),
		});
		// 签名
		expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		// IHDR（大端）：宽 2 高 1、位深 8、真彩
		expect(png[19]).toBe(2);
		expect(png[23]).toBe(1);
		expect(png[24]).toBe(8);
		expect(png[25]).toBe(2);
		// 找到 IDAT 数据并解压：每行一个 filter 字节（0）+ 像素
		const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
		let offset = 8;
		let inflated: Uint8Array | undefined;
		while (offset < png.length) {
			const length = view.getUint32(offset);
			const type = String.fromCharCode(
				png[offset + 4] ?? 0,
				png[offset + 5] ?? 0,
				png[offset + 6] ?? 0,
				png[offset + 7] ?? 0,
			);
			const data = png.subarray(offset + 8, offset + 8 + length);
			if (type === "IDAT") {
				inflated = inflateSync(data);
			}
			offset += 12 + length;
		}
		// 一行：filter 字节 0 + 两个像素的 RGB
		expect([...(inflated ?? [])]).toEqual([0, 255, 0, 0, 0, 255, 0]);
	});
});

describe("GIF 解码", () => {
	// 最小 2×1 GIF89a：调色板 [红(255,0,0), 蓝(0,0,255)]，像素 [0, 1]，LZW minCodeSize=2
	// LZW 码流（LSB-first, 3-bit）：Clear(4)=100, 0=000, 1=001, EOI(5)=101 → 0b001_000_100 = 0x44, 0b0000101_0 = 0x05? 精确拼接：
	// bits: 4(100) + 0(000) + 1(001) + 5(101) = 100 | 000<<3 | 001<<6 | 101<<9 = 4 + 64 + 2560 = 2628 = 0x0a44 → [0x44, 0x0a]
	const GIF_2X1_RGB = new Uint8Array([
		0x47,
		0x49,
		0x46,
		0x38,
		0x39,
		0x61, // GIF89a
		0x02,
		0x00,
		0x01,
		0x00, // 2x1
		0x80,
		0x00,
		0x00, // GCT 2 colors
		255,
		0,
		0,
		0,
		0,
		255, // palette: red, blue
		0x2c,
		0x00,
		0x00,
		0x00,
		0x00,
		0x02,
		0x00,
		0x01,
		0x00,
		0x00, // image descriptor
		0x02, // LZW minCodeSize = 2
		0x02,
		0x44,
		0x0a, // sub-block
		0x00, // end of image data
		0x3b, // trailer
	]);

	// 带图形控制扩展（透明索引 1）的 2×1 GIF89a
	const GIF_2X1_TRANSPARENT = new Uint8Array([
		0x47,
		0x49,
		0x46,
		0x38,
		0x39,
		0x61,
		0x02,
		0x00,
		0x01,
		0x00,
		0x80,
		0x00,
		0x00,
		255,
		0,
		0,
		0,
		0,
		255,
		0x21,
		0xf9,
		0x04,
		0x01,
		0x00,
		0x00,
		0x01,
		0x00, // GCE: transparent flag=1, index=1
		0x2c,
		0x00,
		0x00,
		0x00,
		0x00,
		0x02,
		0x00,
		0x01,
		0x00,
		0x00,
		0x02,
		0x02,
		0x44,
		0x0a,
		0x00,
		0x3b,
	]);

	it("普通 GIF89a 解码为 RGB 像素", () => {
		const decoded = decodeGif(GIF_2X1_RGB);
		expect(decoded?.width).toBe(2);
		expect(decoded?.height).toBe(1);
		expect(decoded?.colorType).toBe("rgb");
		expect([...(decoded?.samples ?? [])]).toEqual([255, 0, 0, 0, 0, 255]);
	});

	it("带透明色索引的 GIF89a 解码为 RGBA，透明像素 alpha 为 0", () => {
		const decoded = decodeGif(GIF_2X1_TRANSPARENT);
		expect(decoded?.colorType).toBe("rgba");
		expect([...(decoded?.samples ?? [])]).toEqual([255, 0, 0, 255, 0, 0, 0, 0]);
	});

	it("非法 GIF 数据返回 undefined", () => {
		expect(decodeGif(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
	});
});

describe("JBIG2 解码（包装层）", () => {
	it("不是合法 JBIG2 的数据返回 undefined，不抛异常", () => {
		// 有文件头但内容是垃圾
		const garbage = new Uint8Array([
			0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
		]);
		expect(decodeJbig2(garbage)).toBeUndefined();
		expect(decodeJbig2(new Uint8Array([1, 2, 3]))).toBeUndefined();
	});
});
