/**
 * 「资源到底有没有被页面用到」的登记簿，以及依赖这个判断的延迟告警。
 *
 * ## 为什么需要它
 *
 * 资源文件（Res）里登记的东西，经常比包里实际带的、页面上实际用的多得多。
 * 典型例子是税务局开的全电发票：DocumentRes 里登记了全国各省的签章图片共 41 个，
 * 但包里只带了用到的 3 个，页面上也只引用这 3 个。剩下 38 个属于「登记了、没带、也没用」，
 * 如果每个都报一条「文件找不到」，告警列表就会被无关信息淹没，真正的问题反而看不出来。
 *
 * ## 做法
 *
 * 这类告警发现时不马上报，而是先挂起（deferMissing）；图元解析时每遇到一个图片 / 文字对象，
 * 就把它引用的资源 ID 登记下来（useMedia / useFont）。等整份文档解析完再 flush：
 *   - 这个 ID 确实被某个图元引用过 → 文件真的缺了，把告警交还给告警收集器；
 *   - 从头到尾没人引用 → 对显示没有任何影响，直接丢弃。
 *
 * ## 关于 ID 的作用域
 *
 * 资源 ID 只在「页面自己的资源 + 文档级资源」这条链里有意义，不同页面的同名 ID 理论上
 * 可以指向不同资源。这里只按 ID 字符串判断，没有逐个图元去解析它到底对应哪个资源：
 *   - 漏报是不可能的——图元只要引用了这个 ID，ID 就一定在登记簿里；
 *   - 极端情况下会多报（两个同名 ID，缺文件的那个恰好没被用到），宁可多报也不漏报。
 */

import type { OfdWarningCode, WarningCollector, WarningDetails } from "../core/warnings";

/** 需要判断「是否被用到」的资源类别 */
export type TrackedResourceKind = "media" | "font";

/** 一条挂起的告警 */
interface PendingWarning {
	readonly kind: TrackedResourceKind;
	readonly id: string;
	readonly code: OfdWarningCode;
	readonly message: string;
	readonly details: WarningDetails;
}

export class ResourceUseTracker {
	/** 被图片图元引用过的图片资源 ID */
	readonly #mediaIds = new Set<string>();
	/** 被文字图元引用过的字体资源 ID */
	readonly #fontIds = new Set<string>();
	/** 发现时挂起、等解析结束再决定报不报的告警 */
	readonly #pending: PendingWarning[] = [];

	/** 登记一个被图片图元引用的图片资源（图元没写 ResourceID 时什么都不做） */
	useMedia(id: string | undefined): void {
		if (id) {
			this.#mediaIds.add(id);
		}
	}

	/** 登记一个被文字图元引用的字体资源（图元没写字体时什么都不做） */
	useFont(id: string | undefined): void {
		if (id) {
			this.#fontIds.add(id);
		}
	}

	/**
	 * 挂起一条「资源文件找不到」的告警。
	 * 参数与 WarningCollector.add 相同，只是多了一个资源类别和资源 ID 用来判断是否被用到。
	 */
	deferMissing(
		kind: TrackedResourceKind,
		id: string,
		code: OfdWarningCode,
		message: string,
		details: WarningDetails = {},
	): void {
		this.#pending.push({ kind, id, code, message, details });
	}

	/**
	 * 解析结束时调用：把「确实被图元引用过」的挂起告警交还给告警收集器，其余的丢弃。
	 * 调用之后登记簿清空，不能重复调用。
	 */
	flush(warnings: WarningCollector): void {
		for (const pending of this.#pending) {
			const used = (pending.kind === "media" ? this.#mediaIds : this.#fontIds).has(pending.id);
			if (used) {
				warnings.add(pending.code, pending.message, pending.details);
			}
		}
		this.#pending.length = 0;
	}
}
