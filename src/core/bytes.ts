/**
 * 字节的小工具。
 */

/**
 * 把调用方提供的数据（字体文件、解码后的图片等）统一成 Uint8Array。
 * 调用方给 ArrayBuffer、Uint8Array 或者别的 TypedArray 视图都可以。
 *
 * 注意没有用 `instanceof Uint8Array` 来判断：在 iframe、测试框架的独立运行环境里，
 * 对象可能来自另一个运行环境，它的 Uint8Array 与当前环境的不是同一个构造函数，instanceof 会误判。
 */
export function toBytes(data: Uint8Array | ArrayBuffer): Uint8Array {
	// TypedArray 和 DataView 都满足 isView：直接按它的字节范围建一个视图，不拷贝
	if (ArrayBuffer.isView(data)) {
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	return new Uint8Array(data);
}
