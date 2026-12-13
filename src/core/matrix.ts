/**
 * 二维仿射矩阵。
 *
 * OFD 标准 8.1.5 节规定的矩阵形式与 SVG、Canvas、PDF 完全一致，都是行向量右乘：
 *
 *   [x' y' 1] = [x y 1] · | a b 0 |
 *                       | c d 0 |
 *                       | e f 1 |
 *
 * 展开后：
 *   x' = a·x + c·y + e
 *   y' = b·x + d·y + f
 *
 * 这样 OFD 的 CTM 属性（六个数 "a b c d e f"）可以不经换算直接写成
 * SVG 的 transform="matrix(a b c d e f)" 或 PDF 的 cm 操作符，避免引入换算错误。
 *
 * 本文件所有函数都是纯函数：不修改入参，返回新对象。这样渲染过程没有共享可变状态，
 * 并发解析/渲染多份文档时不会互相干扰（原 liteofd 用模块级全局变量保存缩放比例，
 * 同时渲染两份文档时会互相覆盖，这是它的一个并发缺陷）。
 */
import { parseNumberArray } from "./values";

/** 仿射矩阵的六个分量 */
export interface Matrix {
	readonly a: number;
	readonly b: number;
	readonly c: number;
	readonly d: number;
	readonly e: number;
	readonly f: number;
}

/** 单位矩阵 */
export const IDENTITY: Matrix = Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) as Matrix;

/** 判断是否为单位矩阵（在给定的容差内） */
export function isIdentity(m: Matrix, tolerance = 1e-9): boolean {
	return (
		Math.abs(m.a - 1) < tolerance &&
		Math.abs(m.b) < tolerance &&
		Math.abs(m.c) < tolerance &&
		Math.abs(m.d - 1) < tolerance &&
		Math.abs(m.e) < tolerance &&
		Math.abs(m.f) < tolerance
	);
}

/** 是否只包含平移（没有缩放、旋转、切变） */
export function isTranslation(m: Matrix, tolerance = 1e-9): boolean {
	return (
		Math.abs(m.a - 1) < tolerance &&
		Math.abs(m.b) < tolerance &&
		Math.abs(m.c) < tolerance &&
		Math.abs(m.d - 1) < tolerance
	);
}

/**
 * 从 OFD 的 ST_Array 字符串（"a b c d e f"）解析矩阵。
 * 数量不足六个、或含非有限数值时返回 undefined，由调用方按「没有 CTM」处理。
 */
export function parseMatrix(raw: string | undefined): Matrix | undefined {
	if (!raw) {
		return undefined;
	}
	const [a, b, c, d, e, f] = parseNumberArray(raw);
	if (
		a === undefined ||
		b === undefined ||
		c === undefined ||
		d === undefined ||
		e === undefined ||
		f === undefined
	) {
		return undefined;
	}
	if (
		!Number.isFinite(a) ||
		!Number.isFinite(b) ||
		!Number.isFinite(c) ||
		!Number.isFinite(d) ||
		!Number.isFinite(e) ||
		!Number.isFinite(f)
	) {
		return undefined;
	}
	return { a, b, c, d, e, f };
}

/**
 * 矩阵相乘：返回「先应用 left，再应用 right」的复合矩阵。
 *
 * 用行向量约定推导：p' = p·L·R，所以复合矩阵 M = L·R，其中
 *   M.a = L.a·R.a + L.b·R.c        M.b = L.a·R.b + L.b·R.d
 *   M.c = L.c·R.a + L.d·R.c        M.d = L.c·R.b + L.d·R.d
 *   M.e = L.e·R.a + L.f·R.c + R.e  M.f = L.e·R.b + L.f·R.d + R.f
 */
export function multiply(left: Matrix, right: Matrix): Matrix {
	return {
		a: left.a * right.a + left.b * right.c,
		b: left.a * right.b + left.b * right.d,
		c: left.c * right.a + left.d * right.c,
		d: left.c * right.b + left.d * right.d,
		e: left.e * right.a + left.f * right.c + right.e,
		f: left.e * right.b + left.f * right.d + right.f,
	};
}

/** 把多个矩阵按「从左到右依次应用」的顺序相乘；空数组返回单位矩阵 */
export function multiplyAll(matrices: readonly Matrix[]): Matrix {
	let result: Matrix = IDENTITY;
	for (const m of matrices) {
		result = result === IDENTITY ? m : multiply(result, m);
	}
	return result;
}

/** 平移矩阵：把坐标原点移动到 (tx, ty) */
export function translation(tx: number, ty: number): Matrix {
	return { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty };
}

/** 缩放矩阵 */
export function scaling(sx: number, sy: number): Matrix {
	return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
}

/**
 * 旋转矩阵（顺时针，y 轴向下的坐标系下视觉上为顺时针）。
 * @param radians 旋转角，弧度
 */
export function rotation(radians: number): Matrix {
	const cos = Math.cos(radians);
	const sin = Math.sin(radians);
	return { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
}

/** 应用矩阵到一个点 */
export function applyToPoint(m: Matrix, x: number, y: number): { x: number; y: number } {
	return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

/** 行列式：为 0 表示矩阵不可逆（图形被压扁成一条线或一个点） */
export function determinant(m: Matrix): number {
	return m.a * m.d - m.b * m.c;
}

/**
 * 求逆矩阵。行列式接近 0 时返回 undefined。
 * 用途：把页面坐标反变换回对象空间，例如命中测试、文字选区反查。
 */
export function invert(m: Matrix): Matrix | undefined {
	const det = determinant(m);
	if (Math.abs(det) < 1e-12) {
		return undefined;
	}
	return {
		a: m.d / det,
		b: -m.b / det,
		c: -m.c / det,
		d: m.a / det,
		e: (m.c * m.f - m.d * m.e) / det,
		f: (m.b * m.e - m.a * m.f) / det,
	};
}

/**
 * 计算矩阵的缩放因子：x 方向单位向量的长度与 y 方向单位向量的长度。
 * 文字在带 CTM 的对象里，真实字号 = 对象空间字号 × 这个缩放因子。
 */
export function scaleFactors(m: Matrix): { sx: number; sy: number } {
	return { sx: Math.hypot(m.a, m.b), sy: Math.hypot(m.c, m.d) };
}

/**
 * 计算矩阵中纯缩放部分（去掉平移）作用下的盒子尺寸：
 * 一个 width×height 的矩形经矩阵变换后，其轴对齐外接框的宽高。
 */
export function transformedBoxSize(
	m: Matrix,
	width: number,
	height: number,
): { width: number; height: number } {
	const ex = Math.abs(m.a * width) + Math.abs(m.c * height);
	const ey = Math.abs(m.b * width) + Math.abs(m.d * height);
	return { width: ex, height: ey };
}

/** 输出 "a b c d e f" 形式的字符串（OFD 的 CTM 写法） */
export function toOfdString(m: Matrix): string {
	return `${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f}`;
}

/** 复制矩阵（返回新的对象，方便在不可变约定下构造变体） */
export function cloneMatrix(m: Matrix): Matrix {
	return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
}
