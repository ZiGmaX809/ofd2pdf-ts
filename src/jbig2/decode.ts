/**
 * JBIG2 解码的包装：把一段 JBIG2 文件解码成灰度位图。
 *
 * 实际的解码器是从 Mozilla pdf.js 移植的（见 src/vendor/pdfjs/，Apache-2.0）——
 * 它是 Firefox 渲染 PDF 时用的同一份代码，久经真实文件考验。本库用它来支持
 * 电子发票 / 行程单票面上的二维码（这类黑白小图普遍用 JBIG2 压缩，体积只有几十字节）。
 *
 * 输入要求与输出约定：
 *   - 输入是「JBIG2 嵌入式文件」，以文件头 97 4A 42 32 0D 0A 1A 0A 开头
 *     （与 GB/T 33190 里 MultiMedia 存 JBIG2 的方式一致，嗅探器也是按这个头识别的）；
 *   - 输出每像素 1 字节灰度：0 是黑、255 是白（上游的位图语义）。
 */
import { Jbig2Image } from "../vendor/pdfjs/jbig2.js";

/** 解码结果：每像素 1 字节灰度（0 黑、255 白），行末无对齐 */
export interface DecodedJbig2 {
	readonly width: number;
	readonly height: number;
	readonly gray: Uint8Array;
}

/**
 * 解码一段 JBIG2 文件。
 * @returns 解码失败（数据残缺、不是合法的 JBIG2、用到了上游不支持的特性）时返回 undefined
 */
export function decodeJbig2(bytes: Uint8Array): DecodedJbig2 | undefined {
	try {
		const image = new Jbig2Image();
		const data = image.parse(bytes);
		if (!image.width || !image.height || data.length !== image.width * image.height) {
			return undefined;
		}
		return { width: image.width, height: image.height, gray: new Uint8Array(data) };
	} catch {
		// 上游对坏数据抛 Jbig2Error：这里按「解不出来」处理，由调用方决定告警
		return undefined;
	}
}
