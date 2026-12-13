/**
 * 告警体系。
 *
 * 真实世界的 OFD 文件（尤其是各家开票软件、各家阅读器生成的）经常有不规范之处：
 * 引用了不存在的图片、XML 里属性拼错、注释文件本身不是合法 XML……
 * 这些问题不该让整份文档打不开，但也不能像原 liteofd 那样只在控制台打日志就吞掉。
 *
 * 所以这里把「局部问题」统一抽象成 OfdWarning：
 *   - 全部收集到 OfdDocument.warnings，调用方可展示给用户或写入日志；
 *   - 同时可通过 onWarning 回调实时拿到，方便做「解析进度 + 问题提示」的界面。
 */

/** 告警码：说明「出了哪一类问题」，方便调用方按码做不同处理 */
export const OfdWarningCode = {
	/** 某个 XML 文件解析失败（已跳过该文件承载的内容） */
	XmlParseFailed: "XML_PARSE_FAILED",
	/** 引用了一个包里不存在的文件 */
	MissingFile: "MISSING_FILE",
	/** 通过 ID 引用资源（字体/图片/绘制参数等）但找不到 */
	MissingResource: "MISSING_RESOURCE",
	/** 用到了当前库不支持的特性 */
	Unsupported: "UNSUPPORTED",
	/** 某个属性/数据的值不合法，已按默认值或容错方式处理 */
	InvalidValue: "INVALID_VALUE",
	/** 字体文件加载失败（已回退到替代字体） */
	FontLoadFailed: "FONT_LOAD_FAILED",
	/** 图片解码失败 */
	ImageDecodeFailed: "IMAGE_DECODE_FAILED",
	/** 签章数据解析失败（不影响正文渲染，只是无法显示印章/签章信息） */
	SignatureParseFailed: "SIGNATURE_PARSE_FAILED",
	/** 文件结构不规范但已被兼容处理（例如靠模糊匹配才找到文件） */
	NonStandard: "NON_STANDARD",
} as const;

export type OfdWarningCode = (typeof OfdWarningCode)[keyof typeof OfdWarningCode];

/** 一条告警 */
export interface OfdWarning {
	/** 告警类别 */
	readonly code: OfdWarningCode;
	/** 人类可读的说明（中文） */
	readonly message: string;
	/** 相关的包内路径 */
	readonly path?: string;
	/** 相关的页面对象 ID */
	readonly pageId?: string;
	/** 相关的图元对象 ID */
	readonly objectId?: string;
}

/** 构造告警时的可选项：path / pageId / objectId 全部可省略 */
export type WarningDetails = Partial<Pick<OfdWarning, "path" | "pageId" | "objectId">>;

/**
 * 告警收集器。
 *
 * 两个设计点：
 *   1. 数量上限（maxStored）：一份坏得很彻底的文件可能产生上十万条告警，
 *      无限收集会占满内存。超过上限后只计数、不再保存，最后统一给一条「已省略 N 条」。
 *   2. 没有并发安全问题：解析流程虽然是异步的，但收集器只在单个解析任务内部使用，
 *      不跨任务共享；同一次解析内的多个异步分支都只是「往数组里 push」，JS 单线程下是安全的。
 */
import { compact } from "./object";

export class WarningCollector {
	readonly #warnings: OfdWarning[] = [];
	readonly #onWarning: ((warning: OfdWarning) => void) | undefined;
	readonly #maxStored: number;
	#dropped = 0;

	constructor(options: { onWarning?: (warning: OfdWarning) => void; maxStored?: number } = {}) {
		this.#onWarning = options.onWarning;
		this.#maxStored = options.maxStored ?? 500;
	}

	/** 记录一条告警 */
	add(code: OfdWarningCode, message: string, details: WarningDetails = {}): void {
		// details 里的三个定位字段都是可选的：没传就不能带上值为 undefined 的键
		const warning: OfdWarning = compact({
			code,
			message,
			path: details.path,
			pageId: details.pageId,
			objectId: details.objectId,
		});
		if (this.#warnings.length < this.#maxStored) {
			this.#warnings.push(warning);
		} else {
			this.#dropped += 1;
		}
		if (this.#onWarning) {
			// 回调是调用方提供的，不能让它抛出的异常打断解析流程
			try {
				this.#onWarning(warning);
			} catch {
				// 调用方的回调出错由调用方自己负责，这里刻意忽略
			}
		}
	}

	/** 取出目前收集到的全部告警（只读副本） */
	finish(): readonly OfdWarning[] {
		if (this.#dropped === 0) {
			return this.#warnings;
		}
		return [
			...this.#warnings,
			{
				code: OfdWarningCode.NonStandard,
				message: `问题过多，另有 ${this.#dropped} 条告警未收录`,
			},
		];
	}
}
