/**
 * 椭圆弧转换为三次贝塞尔曲线。
 *
 * 为什么需要它：PDF 的路径只有直线和贝塞尔曲线，没有「椭圆弧」这种图元；
 * 把 OFD 的圆弧命令（A）画进 PDF 之前，必须先拆成一段段贝塞尔。
 * 算法完全按照 SVG 规范附录 F.6.5（Endpoint to center parameterization）实现，
 * 这是业界通用的做法，浏览器内核内部也是这么处理的。
 *
 * 坐标系约定与 OFD、SVG 一致：y 轴向下，角度为正表示顺时针（sweep = true）。
 * 本文件只做纯数学计算，不依赖任何运行环境。
 */

/** 三次贝塞尔曲线的一组控制点：两个控制点加一个终点 */
export interface CubicSegment {
	readonly x1: number;
	readonly y1: number;
	readonly x2: number;
	readonly y2: number;
	readonly x: number;
	readonly y: number;
}

/** 单段贝塞尔曲线最多覆盖的圆心角（90°），超过就拆段；角度越小拟合误差越小 */
const MAX_SEGMENT_ANGLE = Math.PI / 2;

/** 把角度夹到 [-1, 1] 的余弦值范围内，消除浮点误差导致的 acos 取值越界 */
function safeAcos(value: number): number {
	return Math.acos(Math.min(1, Math.max(-1, value)));
}

/**
 * 计算从向量 (ux, uy) 到向量 (vx, vy) 的有向角（带符号，范围 (-π, π]）。
 * 外积小于 0 表示是逆时针方向，角度取负。
 */
function signedAngle(ux: number, uy: number, vx: number, vy: number): number {
	const dot = ux * vx + uy * vy;
	const length = Math.hypot(ux, uy) * Math.hypot(vx, vy);
	let angle = safeAcos(length === 0 ? 1 : dot / length);
	if (ux * vy - uy * vx < 0) {
		angle = -angle;
	}
	return angle;
}

/**
 * 把一条椭圆弧（起点到终点的端点参数表示）拆成若干段三次贝塞尔曲线。
 *
 * @param startX 弧起点 x
 * @param startY 弧起点 y
 * @param rx 椭圆 x 方向半径
 * @param ry 椭圆 y 方向半径
 * @param rotationDegrees 椭圆在当前坐标系下的旋转角度，正值为顺时针，单位度
 * @param largeArc true 表示走大于 180° 的那一段
 * @param sweep true 表示从起点到终点顺时针方向绘制
 * @param endX 弧终点 x
 * @param endY 弧终点 y
 * @returns 贝塞尔曲线段数组；起终点重合时返回空数组
 */
export function arcToCubics(
	startX: number,
	startY: number,
	radiusX: number,
	radiusY: number,
	rotationDegrees: number,
	largeArc: boolean,
	sweep: boolean,
	endX: number,
	endY: number,
): CubicSegment[] {
	// 规范 F.6.5：如果起点和终点是同一个点，则整条弧被省略
	if (startX === endX && startY === endY) {
		return [];
	}

	// 半径取绝对值；任一半径为 0 时弧退化成一条直线
	const rx = Math.abs(radiusX);
	const ry = Math.abs(radiusY);
	if (rx === 0 || ry === 0) {
		return [{ x1: endX, y1: endY, x2: endX, y2: endY, x: endX, y: endY }];
	}

	const phi = (rotationDegrees * Math.PI) / 180;
	const cosPhi = Math.cos(phi);
	const sinPhi = Math.sin(phi);

	// F.6.5.1：把椭圆旋转、平移到「以两点的中点为原点、长短轴与坐标轴对齐」的标准位置，
	// 求出起点在该标准位置下的坐标 (x1p, y1p)
	const halfDx = (startX - endX) / 2;
	const halfDy = (startY - endY) / 2;
	const x1p = cosPhi * halfDx + sinPhi * halfDy;
	const y1p = -sinPhi * halfDx + cosPhi * halfDy;

	// F.6.5.2：如果给定的椭圆太小，无法同时经过起点和终点，就等比例放大半径
	const scaleCheck = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
	let scaledRx = rx;
	let scaledRy = ry;
	if (scaleCheck > 1) {
		const scale = Math.sqrt(scaleCheck);
		scaledRx *= scale;
		scaledRy *= scale;
	}

	// F.6.5.3：计算椭圆中心的坐标 (cxp, cyp)。largeArc 与 sweep 是否相同决定了圆心在哪一侧
	const sign = largeArc === sweep ? -1 : 1;
	const numerator =
		scaledRx * scaledRx * scaledRy * scaledRy -
		scaledRx * scaledRx * y1p * y1p -
		scaledRy * scaledRy * x1p * x1p;
	const denominator = scaledRx * scaledRx * y1p * y1p + scaledRy * scaledRy * x1p * x1p;
	// 浮点误差可能让分子变成极小的负数，这里用 0 兜底
	const coefficient =
		sign * Math.sqrt(Math.max(0, denominator === 0 ? 0 : numerator / denominator));
	const cxp = (coefficient * scaledRx * y1p) / scaledRy;
	const cyp = (-coefficient * scaledRy * x1p) / scaledRx;
	const cx = cosPhi * cxp - sinPhi * cyp + (startX + endX) / 2;
	const cy = sinPhi * cxp + cosPhi * cyp + (startY + endY) / 2;

	// F.6.5.4：计算弧的起始角 theta1 与张角 deltaTheta
	const theta1 = signedAngle(1, 0, (x1p - cxp) / scaledRx, (y1p - cyp) / scaledRy);
	let deltaTheta = signedAngle(
		(x1p - cxp) / scaledRx,
		(y1p - cyp) / scaledRy,
		(-x1p - cxp) / scaledRx,
		(-y1p - cyp) / scaledRy,
	);
	// sweep 为 false（逆时针）时张角必须是负数，sweep 为 true（顺时针）时必须是正数
	if (!sweep && deltaTheta > 0) {
		deltaTheta -= 2 * Math.PI;
	} else if (sweep && deltaTheta < 0) {
		deltaTheta += 2 * Math.PI;
	}

	// 按每段不超过 90° 拆分
	const segmentCount = Math.max(1, Math.ceil(Math.abs(deltaTheta) / MAX_SEGMENT_ANGLE));
	const segmentAngle = deltaTheta / segmentCount;
	// 控制点的「外伸长度」系数：由张角决定，来源于圆弧的贝塞尔近似公式 4/3·tan(θ/4)
	const handleLength = (4 / 3) * Math.tan(segmentAngle / 4);

	/** 把标准位置（椭圆未旋转、未平移）下的点变换回原始坐标系 */
	const toWorld = (x: number, y: number): { x: number; y: number } => ({
		x: cosPhi * x - sinPhi * y + cx,
		y: sinPhi * x + cosPhi * y + cy,
	});

	const segments: CubicSegment[] = [];
	let angle = theta1;
	for (let i = 0; i < segmentCount; i += 1) {
		const cosStart = Math.cos(angle);
		const sinStart = Math.sin(angle);
		const nextAngle = angle + segmentAngle;
		const cosEnd = Math.cos(nextAngle);
		const sinEnd = Math.sin(nextAngle);

		// 本段终点在标准位置下的坐标
		const endOnEllipseX = scaledRx * cosEnd;
		const endOnEllipseY = scaledRy * sinEnd;

		// 两个控制点分别从本段起点、终点沿切线方向外伸
		const control1 = toWorld(
			scaledRx * cosStart - handleLength * scaledRx * sinStart,
			scaledRy * sinStart + handleLength * scaledRy * cosStart,
		);
		const control2 = toWorld(
			endOnEllipseX + handleLength * scaledRx * sinEnd,
			endOnEllipseY - handleLength * scaledRy * cosEnd,
		);
		const endPoint = toWorld(endOnEllipseX, endOnEllipseY);

		segments.push({
			x1: control1.x,
			y1: control1.y,
			x2: control2.x,
			y2: control2.y,
			x: endPoint.x,
			y: endPoint.y,
		});
		angle = nextAngle;
	}
	return segments;
}
