/**
 * 字节 → 文本的解码。
 *
 * OFD 包里的 XML 文件绝大多数是 UTF-8，但也有不少老软件在 Windows 中文环境下
 * 生成 GBK / GB2312 / GB18030 编码的文件（文件头声明却可能仍然写着 UTF-8，甚至不写）。
 * 解码策略：
 *   1. 有 BOM 就按 BOM 来（最可靠）；
 *   2. 否则看 XML 声明里的 encoding；
 *   3. 按声明的编码严格解码，如果出现非法字节序列，再依次尝试 GB18030 与宽松 UTF-8。
 *
 * GB18030 是 GB2312 / GBK 的超集，所以中文编码统一用它解码即可。
 */

/** 从字节里识别文本编码并解码 */
export function decodeText(bytes: Uint8Array): string {
	// ---- 1. BOM ----
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		return tryDecode(bytes.subarray(3), "utf-8") ?? "";
	}
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
		return tryDecode(bytes.subarray(2), "utf-16le") ?? "";
	}
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
		return tryDecode(bytes.subarray(2), "utf-16be") ?? "";
	}

	// ---- 2. XML 声明里的 encoding ----
	// 声明部分一定是 ASCII 兼容的，所以可以安全地按「每字节一个字符」读出来
	const headLength = Math.min(bytes.length, 512);
	let head = "";
	for (let i = 0; i < headLength; i += 1) {
		head += String.fromCharCode(bytes[i] as number);
	}
	const declared = /<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/i.exec(head)?.[1];
	const label = normalizeEncodingLabel(declared);

	// ---- 3. 解码 ----
	if (label) {
		const decoded = tryDecode(bytes, label);
		if (decoded !== undefined) {
			return decoded;
		}
	}
	// 没有声明，或按声明解码失败：先严格按 UTF-8 试
	const utf8 = tryDecode(bytes, "utf-8");
	if (utf8 !== undefined) {
		return utf8;
	}
	// 走到这里说明字节不是合法的 UTF-8，有两种可能：
	//   (a) 文件其实是 GBK 编码的（文件头却写着 UTF-8，或者根本没写）；
	//   (b) 文件是 UTF-8，只是个别字节损坏（例如被截断的多字节字符）。
	// 不能直接按 GBK 解：GB18030 几乎接受任何字节序列，那样情况 (b) 会被解成满篇乱码。
	// 也不能一看到有坏字节就按 UTF-8 处理：那样情况 (a) 里的中文会全部变成替换字符。
	//
	// 区分办法是看「非 ASCII 字节里，坏字节占多大比例」：
	//   - GBK 文件的中文字节在 UTF-8 眼里几乎全是坏的 → 比例接近 100% → 按 GBK 解；
	//   - 真 UTF-8 文件偶发损坏时，坏字节只是非 ASCII 字节里的极少数 → 按 UTF-8 解，坏字节换成替换字符。
	// 注意分母必须是「非 ASCII 字节数」而不是「总字节数」：XML 里大量的 ASCII 标签会把比例稀释掉，
	// 导致一个只有几个中文字的 GBK 小文件被误判成 UTF-8。
	const lenient = new TextDecoder("utf-8").decode(bytes);
	const damage = utf8Damage(bytes);
	const mostlyIntact = damage.nonAscii > 0 && damage.invalid / damage.nonAscii <= 0.1;
	if (mostlyIntact) {
		return lenient;
	}
	const gb = tryDecode(bytes, "gb18030");
	if (gb !== undefined) {
		return gb;
	}
	// 都不行就返回宽松 UTF-8 的结果，非法字节已被替换成 U+FFFD，保证一定能返回字符串
	return lenient;
}

/**
 * 统计一段字节里有多少个非 ASCII 字节，以及其中有多少个不属于合法的 UTF-8 多字节序列。
 * 只用于上面的编码判断，所以不是完整的 UTF-8 校验器（真正的严格解码交给 TextDecoder）。
 */
function utf8Damage(bytes: Uint8Array): { nonAscii: number; invalid: number } {
	let nonAscii = 0;
	let invalid = 0;
	let index = 0;
	while (index < bytes.length) {
		const lead = bytes[index] ?? 0;
		if (lead < 0x80) {
			index += 1;
			continue;
		}
		nonAscii += 1;
		// 首字节决定这个序列一共几个字节：0xC2~0xDF 是 2 字节，0xE0~0xEF 是 3 字节，0xF0~0xF4 是 4 字节
		const width =
			lead >= 0xc2 && lead <= 0xdf
				? 2
				: lead >= 0xe0 && lead <= 0xef
					? 3
					: lead >= 0xf0 && lead <= 0xf4
						? 4
						: 0;
		let valid = width > 0;
		for (let offset = 1; valid && offset < width; offset += 1) {
			const continuation = bytes[index + offset];
			if (continuation === undefined || (continuation & 0xc0) !== 0x80) {
				valid = false;
			} else {
				nonAscii += 1;
			}
		}
		// 排除「过长编码」和「UTF-16 代理区」这两类形式上像、实际非法的序列
		const second = bytes[index + 1] ?? 0;
		if (valid && lead === 0xe0 && second < 0xa0) {
			valid = false;
		}
		if (valid && lead === 0xed && second >= 0xa0) {
			valid = false;
		}
		if (valid && lead === 0xf0 && second < 0x90) {
			valid = false;
		}
		if (valid && lead === 0xf4 && second > 0x8f) {
			valid = false;
		}
		if (valid) {
			index += width;
		} else {
			// 只前进一个字节：后面那些「 continuation 字节」会被当成各自独立的坏字节继续统计
			invalid += 1;
			index += 1;
		}
	}
	return { nonAscii, invalid };
}

/** 把 XML 声明里的编码名换算成 Encoding Standard 认可的标签；无法识别时返回 undefined */
function normalizeEncodingLabel(declared: string | undefined): string | undefined {
	if (!declared) {
		return undefined;
	}
	const lower = declared.toLowerCase();
	switch (lower) {
		case "gb2312":
		case "gbk":
		case "gb18030":
		case "gb-2312":
		case "gbk2312":
			return "gb18030";
		case "utf8":
		case "utf-8":
			return "utf-8";
		case "utf16":
		case "utf-16":
		case "unicode":
			return "utf-16le";
		case "utf16le":
		case "utf-16le":
			return "utf-16le";
		case "utf16be":
		case "utf-16be":
			return "utf-16be";
		case "big5":
			return "big5";
		case "ascii":
		case "us-ascii":
			return "windows-1252";
		default:
			// 其他编码原样交给 TextDecoder；运行环境不支持时由 tryDecode 兜底
			return lower;
	}
}

/**
 * 严格解码：遇到非法字节序列返回 undefined。
 * 同时兼容运行环境不认识这个编码标签的情况（TextDecoder 构造函数会抛 RangeError）。
 */
export function tryDecode(bytes: Uint8Array, label: string): string | undefined {
	try {
		return new TextDecoder(label, { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}
