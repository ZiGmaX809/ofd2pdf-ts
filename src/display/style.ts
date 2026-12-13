/**
 * 样式解析：「就近原则」。
 *
 * 一个图元最终用多粗的线、什么颜色，文件里可能写在三个地方：
 *   1. 图元对象自己的属性（例如直接写 LineWidth="0.5"）；
 *   2. 图元引用的绘制参数（DrawParam="12"，到资源文件里查 ID 为 12 的那一组）；
 *   3. 图元所在图层的绘制参数（Layer 上也可以写 DrawParam）。
 * 此外绘制参数之间还可以用 Relative 继承。
 *
 * 标准规定的取值顺序是「越靠近图元的优先级越高」：
 *   对象自己的属性 > 对象引用的绘制参数 > 图层的绘制参数 > 标准默认值。
 *
 * 两个容易弄错的细节：
 *   - 图元的 DrawParam 属性取值为 "0" 时表示「使用默认绘制参数」，这时不继承图层的；
 *   - 只有图元没有写 DrawParam 属性时，才轮到图层的绘制参数生效。
 */
import { compact } from "../core/object";
import {
	DEFAULT_LINE_WIDTH,
	DEFAULT_MITER_LIMIT,
	type OfdResourceChain,
} from "../model/resourceChain";
import type { LineCap, LineJoin, OfdGraphicUnit, OfdPaint } from "../model/types";

/** 一个图元最终生效的线型属性（还没换算单位，仍是对象空间里的数值） */
export interface ResolvedStrokeAttrs {
	readonly lineWidth: number;
	readonly join: LineJoin;
	readonly cap: LineCap;
	readonly miterLimit: number;
	readonly dashOffset: number;
	readonly dashPattern: readonly number[];
	/** 绘制参数链上指定的填充方式；整条链都没指定时为 undefined */
	readonly fillPaint?: OfdPaint;
	/** 绘制参数链上指定的描边方式；整条链都没指定时为 undefined */
	readonly strokePaint?: OfdPaint;
}

/** 标准规定的线型默认值 */
const DEFAULT_JOIN: LineJoin = "Miter";
const DEFAULT_CAP: LineCap = "Butt";

/** 取有效数字；NaN、无穷大等非法值回落到默认值 */
function finiteOr(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) ? value : fallback;
}

/**
 * 解析一个图元最终生效的线型属性。
 *
 * @param unit 图元对象
 * @param resources 图元所属页面（或模板页）的资源链
 * @param layerDrawParamId 图层的绘制参数 ID；图元不在图层里或图层没写时为 undefined
 */
export function resolveStrokeAttrs(
	unit: OfdGraphicUnit,
	resources: OfdResourceChain,
	layerDrawParamId: string | undefined,
): ResolvedStrokeAttrs {
	// 图元自己写了 DrawParam：值为 "0" 表示用默认值，否则按 ID 去查。
	// 没写：轮到图层的绘制参数。
	const drawParamId =
		unit.drawParamId === undefined
			? layerDrawParamId
			: unit.drawParamId.trim() === "0"
				? undefined
				: unit.drawParamId;
	const drawParam = drawParamId === undefined ? undefined : resources.resolveDrawParam(drawParamId);

	// 线宽、斜接限制在物理上没有负数的意义，出现负数按 0 / 1 处理
	const lineWidth = finiteOr(unit.lineWidth ?? drawParam?.lineWidth, DEFAULT_LINE_WIDTH);
	const miterLimit = finiteOr(unit.miterLimit ?? drawParam?.miterLimit, DEFAULT_MITER_LIMIT);
	// 虚线序列里必须有正数才有意义，否则视为实线
	const dashPattern = unit.dashPattern ?? drawParam?.dashPattern ?? [];
	return compact({
		lineWidth: Math.max(lineWidth, 0),
		join: unit.join ?? drawParam?.join ?? DEFAULT_JOIN,
		cap: unit.cap ?? drawParam?.cap ?? DEFAULT_CAP,
		miterLimit: Math.max(miterLimit, 1),
		dashOffset: finiteOr(unit.dashOffset ?? drawParam?.dashOffset, 0),
		dashPattern: dashPattern.some((value) => value > 0) ? dashPattern : [],
		fillPaint: drawParam?.fillColor,
		strokePaint: drawParam?.strokeColor,
	});
}
