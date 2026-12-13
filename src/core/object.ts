/**
 * 小型对象工具。
 *
 * 背景：本项目开启了 TypeScript 的 exactOptionalPropertyTypes。
 * 该选项要求「可选属性要么不存在，要么是声明类型」，也就是说 `{ path?: string }` 不能接收
 * `{ path: undefined }`。解析代码里大量场景是「有值才设置这个属性」，
 * 手写 if 逐个赋值太啰嗦，于是统一用 compact：先构造带 undefined 的对象，再去掉 undefined 的键。
 */

/**
 * 计算去掉 undefined 之后的目标类型：
 *   - 值类型里包含 undefined 的键 → 变成可选属性，并把 undefined 从值类型里剔除；
 *   - 不包含 undefined 的键 → 保持必选。
 */
export type Compact<T extends object> = {
	[K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
	[K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/**
 * 就地删除对象中值为 undefined 的属性，并返回收窄后的类型。
 *
 * @example
 * ```ts
 * const boundary: { x?: number } = compact({ x: maybeNumber });
 * ```
 */
export function compact<T extends object>(obj: T): Compact<T> {
	for (const key of Object.keys(obj) as (keyof T & string)[]) {
		if (obj[key] === undefined) {
			delete obj[key];
		}
	}
	return obj as Compact<T>;
}
