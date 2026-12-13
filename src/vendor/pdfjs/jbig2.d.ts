/* !
 * 本目录的 .js 文件是从 Mozilla pdf.js（tag 4.10.38，Apache-2.0）移植的解码器源码，
 * TypeScript 不检查纯 JavaScript，这里手工补一份类型声明给 tsc 用。
 */

/** JBIG2 图片解码器（上游 src/core/jbig2.js 的导出） */
export declare class Jbig2Image {
	/** 文件宽度（parse 之后才有值） */
	width: number;
	/** 文件高度 */
	height: number;
	/** 按「段」输入（PDF 内部用法），本库不用 */
	parseChunks(chunks: readonly { data: Uint8Array; start: number; end: number }[]): unknown;
	/**
	 * 解析一段完整的 JBIG2 文件（以 97 4A 42 32 0D 0A 1A 0A 文件头开头）。
	 * @returns 位图数据：每像素 1 字节，0 为黑、255 为白
	 * @throws 上游的 Jbig2Error：数据不是合法的 JBIG2
	 */
	parse(data: Uint8Array): Uint8ClampedArray;
}

/** JBIG2 数据错误 */
export declare class Jbig2Error extends Error {}
