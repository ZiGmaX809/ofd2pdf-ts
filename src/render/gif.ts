/**
 * 极简 GIF 解码器：把 GIF87a / GIF89a 首帧解码成 RGB / RGBA 像素，供 PNG 编码后嵌入 PDF。
 *
 * 覆盖实际文档里会遇到的 GIF 特性：
 *   - GIF87a / GIF89a 文件头、全局调色板、局部调色板；
 *   - 图形控制扩展（0xF9）里的透明色索引（有透明像素时输出 RGBA，否则输出 RGB）；
 *   - 标准 LSB-first 变长 LZW 解码（2~12 位码长，含延迟 Clear Code 兼容）；
 *   - 普通逐行扫描与 4-pass 交错扫描（Interlaced）。
 *
 * OFD 里的 GIF 图片都是静态插图或页面背景，取首帧即可。
 */

/** 解码后的像素数据，可以直接传给 encodePng */
export interface DecodedGif {
	readonly width: number;
	readonly height: number;
	readonly colorType: "rgb" | "rgba";
	readonly samples: Uint8Array;
}

/** 4-pass 交错扫描的起始行号与行步长 */
const INTERLACE_START = [0, 4, 2, 1] as const;
const INTERLACE_STEP = [8, 8, 4, 2] as const;

/** 跳过 GIF 子块序列（以长度字节 0 结尾），返回新偏移；越界时返回 bytes.length */
function skipSubBlocks(bytes: Uint8Array, offset: number): number {
	let pos = offset;
	while (pos < bytes.length) {
		const size = bytes[pos] ?? 0;
		pos += 1;
		if (size === 0) {
			return pos;
		}
		pos += size;
	}
	return bytes.length;
}

/** 读取 GIF 子块序列并拼成连续字节流 */
function readSubBlocks(
	bytes: Uint8Array,
	offset: number,
): { data: Uint8Array; nextOffset: number } {
	let pos = offset;
	let total = 0;
	while (pos < bytes.length) {
		const size = bytes[pos] ?? 0;
		pos += 1;
		if (size === 0) {
			break;
		}
		const available = Math.min(size, bytes.length - pos);
		total += available;
		pos += available;
	}
	const data = new Uint8Array(total);
	let writePos = 0;
	let readPos = offset;
	while (readPos < bytes.length) {
		const size = bytes[readPos] ?? 0;
		readPos += 1;
		if (size === 0) {
			break;
		}
		const available = Math.min(size, bytes.length - readPos);
		data.set(bytes.subarray(readPos, readPos + available), writePos);
		writePos += available;
		readPos += available;
	}
	return { data, nextOffset: readPos };
}

/** 解码 GIF 的 LZW 索引流，返回最多 pixelCount 个调色板索引 */
function decodeLzw(
	minCodeSize: number,
	encoded: Uint8Array,
	pixelCount: number,
): Uint8Array | undefined {
	if (minCodeSize < 2 || minCodeSize > 11) {
		return undefined;
	}
	const clearCode = 1 << minCodeSize;
	const eoiCode = clearCode + 1;
	const maxTableSize = 4096;

	// 字典表：每个条目保存前驱码与末字节；用栈逆序还原字符串
	const prefix = new Int32Array(maxTableSize);
	const suffix = new Uint8Array(maxTableSize);
	const stack = new Uint8Array(maxTableSize);
	for (let i = 0; i < clearCode; i += 1) {
		suffix[i] = i;
	}

	const output = new Uint8Array(pixelCount);
	let outPos = 0;
	let codeSize = minCodeSize + 1;
	let codeMask = (1 << codeSize) - 1;
	let nextCode = eoiCode + 1;
	let prevCode = -1;
	let firstChar = 0;

	let bitBuffer = 0;
	let bitCount = 0;
	let bytePos = 0;

	const readCode = (): number => {
		while (bitCount < codeSize) {
			if (bytePos >= encoded.length) {
				return -1;
			}
			bitBuffer |= (encoded[bytePos] ?? 0) << bitCount;
			bytePos += 1;
			bitCount += 8;
		}
		const code = bitBuffer & codeMask;
		bitBuffer >>>= codeSize;
		bitCount -= codeSize;
		return code;
	};

	while (outPos < pixelCount) {
		const code = readCode();
		if (code < 0 || code === eoiCode) {
			break;
		}
		if (code === clearCode) {
			codeSize = minCodeSize + 1;
			codeMask = (1 << codeSize) - 1;
			nextCode = eoiCode + 1;
			prevCode = -1;
			continue;
		}
		if (prevCode === -1) {
			if (code >= clearCode) {
				return undefined;
			}
			output[outPos] = code;
			outPos += 1;
			prevCode = code;
			firstChar = code;
			continue;
		}

		let inCode = code;
		let stackTop = 0;
		if (code >= nextCode) {
			if (code > nextCode) {
				return undefined;
			}
			stack[stackTop] = firstChar;
			stackTop += 1;
			inCode = prevCode;
		}
		while (inCode >= clearCode) {
			if (stackTop >= maxTableSize) {
				return undefined;
			}
			stack[stackTop] = suffix[inCode] ?? 0;
			stackTop += 1;
			inCode = prefix[inCode] ?? 0;
		}
		firstChar = suffix[inCode] ?? 0;
		stack[stackTop] = firstChar;
		stackTop += 1;

		while (stackTop > 0 && outPos < pixelCount) {
			stackTop -= 1;
			output[outPos] = stack[stackTop] ?? 0;
			outPos += 1;
		}

		if (nextCode < maxTableSize) {
			prefix[nextCode] = prevCode;
			suffix[nextCode] = firstChar;
			nextCode += 1;
			if (nextCode > codeMask && codeSize < 12) {
				codeSize += 1;
				codeMask = (1 << codeSize) - 1;
			}
		}
		prevCode = code;
	}

	return output;
}

/** 解码 GIF 首帧；数据不合法或不支持时返回 undefined */
export function decodeGif(bytes: Uint8Array): DecodedGif | undefined {
	if (bytes.length < 14) {
		return undefined;
	}
	// 魔数：GIF87a 或 GIF89a
	if (
		bytes[0] !== 0x47 ||
		bytes[1] !== 0x49 ||
		bytes[2] !== 0x46 ||
		bytes[3] !== 0x38 ||
		(bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
		bytes[5] !== 0x61
	) {
		return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const screenWidth = view.getUint16(6, true);
	const screenHeight = view.getUint16(8, true);
	if (screenWidth === 0 || screenHeight === 0 || screenWidth * screenHeight > 64_000_000) {
		return undefined;
	}
	const screenPacked = bytes[10] ?? 0;
	const hasGlobalTable = (screenPacked & 0x80) !== 0;
	const globalTableEntries = hasGlobalTable ? 1 << ((screenPacked & 0x07) + 1) : 0;

	let offset = 13;
	let globalTable: Uint8Array | undefined;
	if (hasGlobalTable) {
		const tableBytes = globalTableEntries * 3;
		if (offset + tableBytes > bytes.length) {
			return undefined;
		}
		globalTable = bytes.subarray(offset, offset + tableBytes);
		offset += tableBytes;
	}

	let transparentIndex = -1;

	while (offset < bytes.length) {
		const blockId = bytes[offset] ?? 0;
		offset += 1;
		if (blockId === 0x3b) {
			// Trailer：文件结束
			break;
		}
		if (blockId === 0x21) {
			// 扩展块
			if (offset >= bytes.length) {
				break;
			}
			const label = bytes[offset] ?? 0;
			offset += 1;
			if (label === 0xf9 && offset + 5 <= bytes.length && bytes[offset] === 4) {
				// 图形控制扩展：记录是否启用透明色及透明索引
				const gcePacked = bytes[offset + 1] ?? 0;
				transparentIndex = (gcePacked & 0x01) !== 0 ? (bytes[offset + 4] ?? -1) : -1;
			}
			offset = skipSubBlocks(bytes, offset);
			continue;
		}
		if (blockId !== 0x2c) {
			return undefined;
		}
		// 图像描述符（Image Descriptor）
		if (offset + 9 > bytes.length) {
			return undefined;
		}
		const left = view.getUint16(offset, true);
		const top = view.getUint16(offset + 2, true);
		const frameWidth = view.getUint16(offset + 4, true);
		const frameHeight = view.getUint16(offset + 6, true);
		const framePacked = bytes[offset + 8] ?? 0;
		offset += 9;

		const hasLocalTable = (framePacked & 0x80) !== 0;
		const interlaced = (framePacked & 0x40) !== 0;
		let palette = globalTable;
		if (hasLocalTable) {
			const localEntries = 1 << ((framePacked & 0x07) + 1);
			const tableBytes = localEntries * 3;
			if (offset + tableBytes > bytes.length) {
				return undefined;
			}
			palette = bytes.subarray(offset, offset + tableBytes);
			offset += tableBytes;
		}
		if (!palette || frameWidth === 0 || frameHeight === 0 || offset >= bytes.length) {
			return undefined;
		}
		const minCodeSize = bytes[offset] ?? 0;
		offset += 1;
		const { data: lzwData } = readSubBlocks(bytes, offset);
		const indices = decodeLzw(minCodeSize, lzwData, frameWidth * frameHeight);
		if (!indices) {
			return undefined;
		}

		// 如果有透明色，或者首帧没有铺满整个逻辑画布，则需要 Alpha 通道
		const needsAlpha =
			transparentIndex >= 0 ||
			left > 0 ||
			top > 0 ||
			left + frameWidth < screenWidth ||
			top + frameHeight < screenHeight;
		const channels = needsAlpha ? 4 : 3;
		const samples = new Uint8Array(screenWidth * screenHeight * channels);
		const paletteCount = Math.floor(palette.length / 3);

		const writeRow = (srcRow: number, dstRow: number): void => {
			if (dstRow < 0 || dstRow >= screenHeight) {
				return;
			}
			const srcBase = srcRow * frameWidth;
			const dstBase = dstRow * screenWidth;
			for (let col = 0; col < frameWidth; col += 1) {
				const dstCol = left + col;
				if (dstCol < 0 || dstCol >= screenWidth) {
					continue;
				}
				const colorIndex = indices[srcBase + col] ?? 0;
				const dstOffset = (dstBase + dstCol) * channels;
				if (needsAlpha && colorIndex === transparentIndex) {
					samples[dstOffset + 3] = 0;
					continue;
				}
				if (colorIndex < paletteCount) {
					const palOffset = colorIndex * 3;
					samples[dstOffset] = palette[palOffset] ?? 0;
					samples[dstOffset + 1] = palette[palOffset + 1] ?? 0;
					samples[dstOffset + 2] = palette[palOffset + 2] ?? 0;
				}
				if (needsAlpha) {
					samples[dstOffset + 3] = 255;
				}
			}
		};

		if (interlaced) {
			let srcRow = 0;
			for (let pass = 0; pass < 4; pass += 1) {
				const start = INTERLACE_START[pass] ?? 0;
				const step = INTERLACE_STEP[pass] ?? 1;
				for (let y = start; y < frameHeight && srcRow < frameHeight; y += step) {
					writeRow(srcRow, top + y);
					srcRow += 1;
				}
			}
		} else {
			for (let y = 0; y < frameHeight; y += 1) {
				writeRow(y, top + y);
			}
		}

		return {
			width: screenWidth,
			height: screenHeight,
			colorType: needsAlpha ? "rgba" : "rgb",
			samples,
		};
	}

	return undefined;
}
