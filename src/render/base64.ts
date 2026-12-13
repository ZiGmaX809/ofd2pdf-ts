/**
 * Base64 编码：把图片、字体放进 SVG 的 data URI 时要用。
 *
 * 没有用环境自带的 btoa，原因有两个：
 *   1. btoa 只接受「每个字符对应一个字节」的二进制字符串，而把字节可靠地转成这种字符串并不容易——
 *      TextDecoder("latin1") 按 Web 标准实际是 windows-1252 解码，0x80~0x9F 的字节会被映射成
 *      255 以外的码点，btoa 随即报错（在真实样本上就是这样失败的）；
 *   2. 自己实现之后，浏览器和 Node 的行为完全一致，也不依赖运行环境有没有 btoa。
 *
 * 实现：每 3 个字节（24 位）拆成 4 个 6 位数，每个 6 位数查字母表得到一个字符；
 * 最后不足 3 个字节的地方用 = 补齐。这是 Base64 的标准做法。
 */

/** Base64 字母表 */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * 每批处理的字节数。必须是 3 的倍数（否则批与批之间会截断一组）；
 * 取 24 KB 是为了让内层循环拼接的字符串不至于太长。
 */
const CHUNK_SIZE = 0x6000;

/**
 * 把字节编码成 Base64 字符串，不带换行。
 *
 * @example
 * ```ts
 * bytesToBase64(new Uint8Array([0x61, 0x62])); // "YWI="
 * ```
 */
export function bytesToBase64(bytes: Uint8Array): string {
	const parts: string[] = [];
	for (let start = 0; start < bytes.length; start += CHUNK_SIZE) {
		const end = Math.min(start + CHUNK_SIZE, bytes.length);
		let chunk = "";
		for (let index = start; index < end; index += 3) {
			const first = bytes[index] ?? 0;
			const second = bytes[index + 1];
			const third = bytes[index + 2];
			chunk += ALPHABET[first >> 2] ?? "";
			chunk += ALPHABET[((first & 3) << 4) | ((second ?? 0) >> 4)] ?? "";
			chunk +=
				second === undefined ? "=" : (ALPHABET[((second & 15) << 2) | ((third ?? 0) >> 6)] ?? "");
			chunk += third === undefined ? "=" : (ALPHABET[third & 63] ?? "");
		}
		parts.push(chunk);
	}
	return parts.join("");
}

/**
 * 把 Base64 字符串解码成字节（忽略换行和空白）。
 *
 * 环境自带的 atob 在浏览器、Node 16 以上、各种 Worker 里都是全局可用的，所以直接用它。
 * atob 返回的是「每个字符对应一个字节」的二进制字符串，逐字符取码位即可还原。
 */
export function base64ToBytes(base64: string): Uint8Array {
	const binary = atob(base64.replace(/\s+/g, ""));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}
