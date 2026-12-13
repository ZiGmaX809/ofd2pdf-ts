/**
 * 图片等二进制数据的格式识别（按文件头的「魔数」判断）。
 *
 * 为什么要按文件头判断、而不是看扩展名或 XML 里的声明？
 * 真实文件里这两样都不可靠：OFD 包里存在扩展名是 .png、内容却是 JPEG 的图片；
 * 签章数据里的印章图片更是根本没有文件名。
 * 魔数是文件格式规范规定的开头几个字节，不会骗人。
 */

/** 能识别出来的二进制格式 */
export type SniffedFormat = "png" | "jpeg" | "gif" | "bmp" | "tiff" | "webp" | "jbig2" | "zip";

/** 按 UTF-8 编码的 ZIP 文件；OFD 文件本身就是 ZIP，所以也用它来识别「嵌套的 OFD」 */
const ZIP: SniffedFormat = "zip";

/** 只读取 buffer 的开头若干字节，避免对待检测的大文件做拷贝 */
const SNIFF_LENGTH = 16;

function startsWith(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
	if (bytes.length < offset + signature.length) {
		return false;
	}
	for (let i = 0; i < signature.length; i += 1) {
		if (bytes[offset + i] !== signature[i]) {
			return false;
		}
	}
	return true;
}

/**
 * 识别一段字节的格式；认不出来时返回 undefined。
 * @param bytes 待识别的数据（只看开头 16 个字节）
 */
export function sniffFormat(bytes: Uint8Array): SniffedFormat | undefined {
	// 只取开头的一小段，后面的判断逻辑不用每次都担心越界
	const head = bytes.length > SNIFF_LENGTH ? bytes.subarray(0, SNIFF_LENGTH) : bytes;
	// PNG：89 50 4E 47 0D 0A 1A 0A
	if (startsWith(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return "png";
	}
	// JPEG：FF D8 FF（第三个字节是以 FF 开头的段落标记）
	if (startsWith(head, 0, [0xff, 0xd8, 0xff])) {
		return "jpeg";
	}
	// GIF：47 49 46 38（后跟 37 61 或 39 61）
	if (startsWith(head, 0, [0x47, 0x49, 0x46, 0x38])) {
		return "gif";
	}
	// BMP：42 4D（字母 "BM"）
	if (startsWith(head, 0, [0x42, 0x4d])) {
		return "bmp";
	}
	// TIFF：49 49 2A 00（小端）或 4D 4D 00 2A（大端）
	if (
		startsWith(head, 0, [0x49, 0x49, 0x2a, 0x00]) ||
		startsWith(head, 0, [0x4d, 0x4d, 0x00, 0x2a])
	) {
		return "tiff";
	}
	// WebP：52 49 46 46 ?? ?? ?? ?? 57 45 42 50（"RIFF"...."WEBP"）
	if (
		startsWith(head, 0, [0x52, 0x49, 0x46, 0x46]) &&
		startsWith(head, 8, [0x57, 0x45, 0x42, 0x50])
	) {
		return "webp";
	}
	// JBIG2（文件格式）：97 4A 42 32 0D 0A 1A 0A。一种黑白图的压缩格式，电子发票左上角的二维码常用它
	if (startsWith(head, 0, [0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return "jbig2";
	}
	// ZIP：50 4B 03 04（标准文件头）或 50 4B 05 06（空包）或 50 4B 07 08（分卷标记）
	if (
		startsWith(head, 0, [0x50, 0x4b, 0x03, 0x04]) ||
		startsWith(head, 0, [0x50, 0x4b, 0x05, 0x06]) ||
		startsWith(head, 0, [0x50, 0x4b, 0x07, 0x08])
	) {
		return ZIP;
	}
	return undefined;
}
