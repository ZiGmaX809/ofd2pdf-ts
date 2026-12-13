/**
 * 渲染过程中的告警。
 *
 * 解析层的告警记在 OfdDocument.warnings 里，描述的是「文件本身有什么问题」。
 * 渲染（SVG / PDF）过程中还会遇到另一类问题——文件没问题，但本库渲染不了或者做了取舍：
 *   - JBIG2 压缩的图片无法解码；
 *   - 内嵌字体是裸 CFF，浏览器无法加载，改用系统字体；
 *   - 文件没有内嵌字体，转 PDF 时用了兜底字体。
 * 这些问题不应该让渲染失败（丢一张图、换一个字体，页面大体上还能看），
 * 但调用方需要知道，所以通过 onWarning 回调实时报出去。
 *
 * 同一个原因通常会影响成百上千个图元（比如整个文档共用一个读不出来的字体），
 * 所以这里做了去重：内容相同的告警只报一次，并在最后附上它出现的次数。
 */
import { compact } from "../core/object";
import type { SniffedFormat } from "../core/sniff";

/** 渲染告警的类型，方便调用方按类型决定要不要提示用户 */
export type RenderWarningCode =
	/** 图片读不出来，或者格式不支持（例如 JBIG2），这张图没有画 */
	| "UNSUPPORTED_IMAGE"
	/** 文字引用的字体没有内嵌、或内嵌的字体无法使用，改用了别的字体 */
	| "FONT_FALLBACK"
	/** 文件里有本库不支持绘制的内容（例如用文字做的裁剪），已被跳过或近似 */
	| "UNSUPPORTED";

/** 一条渲染告警 */
export interface RenderWarning {
	readonly code: RenderWarningCode;
	readonly message: string;
	readonly pageId?: string;
	readonly objectId?: string;
}

/** 本库不直接支持、需要交给调用方解码的一张图片 */
export interface UndecodableImage {
	/** 按文件头识别出的格式；完全认不出来时是 "unknown" */
	readonly format: SniffedFormat | "unknown";
	readonly bytes: Uint8Array;
}

/**
 * 自定义图片解码器。
 * 遇到本库不支持的图片格式时调用，最常见的是 JBIG2（电子发票的二维码常用，本库不内置解码器）。
 * 解码成功时返回 PNG 或 JPEG 的字节，本库接着正常显示；
 * 返回 undefined 表示这种格式也解不了，本库会跳过这张图并给出告警。
 */
export type ImageDecoder = (
	image: UndecodableImage,
) => Uint8Array | ArrayBuffer | undefined | Promise<Uint8Array | ArrayBuffer | undefined>;

/** 所有渲染选项共有的部分 */
export interface RenderOptionsBase {
	/** 实时收到每一条渲染告警（去重之后的） */
	readonly onWarning?: (warning: RenderWarning) => void;
	/** 自定义图片解码器，用来支持本库不内置解码器的图片格式（例如 JBIG2） */
	readonly decodeImage?: ImageDecoder;
}

/** 最多保留多少条告警，避免畸形文件产生海量告警占满内存 */
const MAX_STORED_WARNINGS = 100;

/** 内部计数用的键：出现次数要跟着告警一起交出去，所以单独存一份 */
interface PendingWarning {
	readonly warning: RenderWarning;
	count: number;
}

/**
 * 收集渲染告警（内部使用）。
 * 「告警内容 + 所属页面」都相同的是同一条告警，只保留第一条，记下它出现了多少次。
 */
export class RenderWarningSink {
	readonly #onWarning: ((warning: RenderWarning) => void) | undefined;
	readonly #pending = new Map<string, PendingWarning>();
	readonly #stored: RenderWarning[] = [];

	constructor(onWarning: ((warning: RenderWarning) => void) | undefined) {
		this.#onWarning = onWarning;
	}

	/**
	 * 记一条告警。
	 * @param extra 可选的页面 ID、图元 ID
	 */
	add(
		code: RenderWarningCode,
		message: string,
		extra?: { pageId?: string | undefined; objectId?: string | undefined },
	): void {
		// 去重的键里故意不含 objectId：同一个原因影响了很多图元时，应该合成一条
		const key = `${code}\u0000${extra?.pageId ?? ""}\u0000${message}`;
		const pending = this.#pending.get(key);
		if (pending) {
			pending.count += 1;
			return;
		}
		const created: PendingWarning = {
			// compact 去掉值为 undefined 的可选字段（exactOptionalPropertyTypes 的要求）
			warning: compact({ code, message, pageId: extra?.pageId, objectId: extra?.objectId }),
			count: 1,
		};
		this.#pending.set(key, created);
		if (this.#stored.length < MAX_STORED_WARNINGS) {
			this.#stored.push(created.warning);
		}
		this.#onWarning?.(created.warning);
	}

	/** 渲染结束后调用：返回保留的告警，出现多次的在内容后面注明次数 */
	finish(): readonly RenderWarning[] {
		return this.#stored.map((warning) => {
			const key = `${warning.code}\u0000${warning.pageId ?? ""}\u0000${warning.message}`;
			const count = this.#pending.get(key)?.count ?? 1;
			return count > 1 ? { ...warning, message: `${warning.message}（共 ${count} 处）` } : warning;
		});
	}
}
