/**
 * 渲染后端共用的图片小工具：格式 → MIME 类型、data URI。
 *
 * OFD 里的图片可以是任意格式，由 MultiMedia 资源的 Format 属性声明，但不一定可靠，
 * 所以本库一律按文件头（魔数）判断真实格式（见 core/sniff.ts）。
 * 真实文件里出现的格式统计（65 个样本、248 处图片）：PNG 124、JPEG 111、GIF 1，
 * 另有 3 张 JBIG2 压缩的图片（.jb2）和 12 处读不到字节的情况。
 *
 * 各后端支持的格式：
 *   SVG   PNG / JPEG / GIF / WebP 直接内嵌成 data URI，由浏览器解码
 *   PDF   PNG / JPEG 直接嵌入（pdf-lib 的能力范围）
 * 内置转码：BMP、JBIG2（发票 / 行程单的二维码）统一解码后重编码成 PNG，两个后端都能用；
 * 其余格式（TIFF 等）暂不支持，跳过这张图并给出告警。
 */

import type { SniffedFormat } from "../core/sniff";
import { decodeJbig2 } from "../jbig2/decode";
import { bytesToBase64 } from "./base64";
import { decodeBmp } from "./bmp";
import { decodeGif } from "./gif";
import { encodePng } from "./png";

/** 各图片格式对应的 MIME 类型 */
const MIME_TYPES: Readonly<Partial<Record<SniffedFormat, string>>> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	bmp: "image/bmp",
	webp: "image/webp",
};

/** 取图片格式的 MIME 类型；不认识的格式返回 undefined */
export function imageMime(format: SniffedFormat | undefined): string | undefined {
	return format ? MIME_TYPES[format] : undefined;
}

/** 把图片字节转成 data URI（直接写进 SVG 的 href 属性）。调用方要先确认格式受支持 */
export function imageToDataUri(mime: string, bytes: Uint8Array): string {
	return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

/** 判断一种格式能不能直接放进 SVG（浏览器能解码的格式）；认不出来的格式返回 false */
export function isSvgSupportedImage(format: SniffedFormat | undefined): boolean {
	return (
		format === "png" ||
		format === "jpeg" ||
		format === "gif" ||
		format === "bmp" ||
		format === "webp"
	);
}

/** 判断一种格式能不能直接嵌入 PDF（pdf-lib 只认这两种）；认不出来的格式返回 false */
export function isPdfSupportedImage(format: SniffedFormat | undefined): boolean {
	return format === "png" || format === "jpeg";
}

/**
 * 把 BMP 字节转成 PNG。
 *
 * 二维码类的小图（行程单、发票的票面码）在 OFD 里经常存成 BMP，还常常顶着 .jpg 的文件名。
 * pdf-lib 不能直接嵌 BMP，部分渲染器（librsvg 等）也不显示 BMP，
 * 所以两个渲染后端都把它转成 PNG 再用。解码失败时返回 undefined。
 */
export async function bmpToPng(bytes: Uint8Array): Promise<Uint8Array | undefined> {
	const bmp = decodeBmp(bytes);
	if (!bmp) {
		return undefined;
	}
	return encodePng({
		width: bmp.width,
		height: bmp.height,
		colorType: bmp.colorType,
		samples: bmp.samples,
	});
}

/**
 * 把 GIF 字节转成 PNG（取首帧，支持透明色与交错扫描）。
 * pdf-lib 不能直接嵌 GIF，所以 PDF 后端在嵌入前把它转成 PNG。解码失败时返回 undefined。
 */
export async function gifToPng(bytes: Uint8Array): Promise<Uint8Array | undefined> {
	const gif = decodeGif(bytes);
	if (!gif) {
		return undefined;
	}
	return encodePng({
		width: gif.width,
		height: gif.height,
		colorType: gif.colorType,
		samples: gif.samples,
	});
}

/**
 * 把 JBIG2 字节转成 PNG。JBIG2 是黑白二值图，转出来的 PNG 是 8 位灰度。
 * 解码失败时返回 undefined（调用方告警）。
 */
export async function jbig2ToPng(bytes: Uint8Array): Promise<Uint8Array | undefined> {
	const decoded = decodeJbig2(bytes);
	if (!decoded) {
		return undefined;
	}
	return encodePng({
		width: decoded.width,
		height: decoded.height,
		colorType: "gray",
		samples: decoded.gray,
	});
}
