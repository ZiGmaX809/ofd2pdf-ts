/**
 * 图形对象的路径数据解析（GB/T 33190-2016 9.1 节「紧缩述方式」）。
 *
 * ## 标准定义
 *
 * AbbreviatedData 是一串「操作符 + 操作数」的文本。标准只定义了 7 个操作符：
 *
 *   操作符          操作数                       含义
 *   ---------------------------------------------------------------------------
 *   S  x y         两个数                        开始一个新的子路径（起笔点）
 *   M  x y         两个数                        把当前点移动到 (x, y)
 *   L  x y         两个数                        从当前点连直线到 (x, y)
 *   Q  x1 y1 x2 y2 四个数                        二次贝塞尔曲线，(x1,y1) 是控制点
 *   B  x1 y1 x2 y2 x3 y3  六个数                三次贝塞尔曲线，前两个点是控制点
 *   A  rx ry angle large sweep x y  七个数       椭圆弧
 *   C  （无）       零个                          闭合当前子路径（连回子路径起点）
 *
 * 注意这和 SVG 的路径语法「长得像但含义不同」：
 *   - OFD 的 S 是「起笔」，不是 SVG 的平滑曲线 S；
 *   - OFD 的 B 是「三次贝塞尔」，不是 SVG 的填充命令 B；
 *   - OFD 的 C 是「闭合」，不是 SVG 的三次贝塞尔 C；
 *   - OFD 没有任何「描边 / 填充」操作符，画不画描边由 PathObject 的 Stroke、Fill 属性决定。
 *
 * 原liteofd 把 S 当成 SVG 的平滑曲线输出，参数个数还不对，导致路径中间一旦出现 S
 * （多子路径图形，比如表格线，很常见），浏览器就会丢弃其后的整段路径数据。
 *
 * ## 容错
 *
 * 真实文件由各家软件生成，偶尔混入 SVG 风格的写法（小写相对坐标、H/V、Z 等）。
 * 这里按下面的规则兼容，并且用「操作数个数」来消除歧义：
 *   - S：2 个操作数 → 标准的「起笔」；4 个及以上 → SVG 的平滑三次贝塞尔；
 *   - C：0 个操作数 → 标准的「闭合」；6 个操作数 → SVG 的三次贝塞尔；
 *   - 小写字母 → 按 SVG 语义理解为相对坐标；
 *   - H / V → 水平 / 垂直线，Z → 闭合，T → SVG 的平滑二次贝塞尔；
 *   - 无法识别的操作符 → 跳过并记录问题，不中断后续解析。
 */
import { arcToCubics } from "./arc";
import { formatNumber } from "./values";

/** 解析后的路径命令。坐标都在「对象空间」里：以 Boundary 左上角为原点，单位毫米 */
export type PathCommand =
	| { readonly op: "M"; readonly x: number; readonly y: number }
	| { readonly op: "L"; readonly x: number; readonly y: number }
	| {
			readonly op: "Q";
			readonly x1: number;
			readonly y1: number;
			readonly x: number;
			readonly y: number;
	  }
	| {
			readonly op: "C";
			readonly x1: number;
			readonly y1: number;
			readonly x2: number;
			readonly y2: number;
			readonly x: number;
			readonly y: number;
	  }
	| {
			readonly op: "A";
			readonly rx: number;
			readonly ry: number;
			readonly rotation: number;
			readonly largeArc: boolean;
			readonly sweep: boolean;
			readonly x: number;
			readonly y: number;
	  }
	| { readonly op: "Z" };

/** 路径解析结果 */
export interface ParsedPath {
	/** 解析出的命令；为空数组表示这条路径画不出任何东西 */
	readonly commands: readonly PathCommand[];
	/** 解析过程中发现的问题（未知操作符、操作数不足等），用于生成告警 */
	readonly issues: readonly string[];
}

/**
 * 分词规则：一个字母（操作符），或一个带符号的十进制 / 科学计数法数字（操作数）。
 * 写成全局匹配，可以同时兼容 "M 10 20"、"M10 20"、"L 10-20" 这些写法。
 */
const TOKEN_PATTERN = /[A-Za-z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;

/** 判断一个 token 是不是操作符（单个字母） */
function isOperator(token: string): boolean {
	const code = token.charCodeAt(0);
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** 解析过程中内部使用的可变点 */
interface Cursor {
	x: number;
	y: number;
}

/**
 * 解析 AbbreviatedData。
 *
 * 实现思路：逐个 token 读。读到字母就切换「当前操作符」；
 * 读到数字就按当前操作符需要的人数取参并生成命令。
 * 如果数字后面还是数字（没有新的字母），按 SVG 的习惯视为「重复上一个操作符」。
 *
 * 循环不变量：每一轮循环至少消费一个 token，所以一定会在有限步内结束，
 * 不会因为遇到残缺数据而死循环。
 */
export function parsePathData(data: string | undefined): ParsedPath {
	const commands: PathCommand[] = [];
	const issues: string[] = [];
	if (!data || data.trim().length === 0) {
		return { commands, issues };
	}
	const tokens = data.match(TOKEN_PATTERN) ?? [];

	// 当前点；Z 闭合后要回到子路径起点，所以起点也要记下来
	let current: Cursor = { x: 0, y: 0 };
	let subpathStart: Cursor = { x: 0, y: 0 };
	// 最近一次曲线的控制点：给 SVG 风格的 T / S（平滑曲线）反射控制点用
	let lastControl: Cursor | undefined;
	let lastWasQuadratic = false;
	let lastWasCubic = false;
	let index = 0;
	// 当前操作符
	let operator: string | undefined;
	// 当前操作符后面若直接跟更多数字（没有新操作符），应按哪个操作符重复执行
	let repeatOperator: string | undefined;

	/** 从 index 处连续读取 count 个数字；不够则返回 null（不移动 index） */
	const readNumbers = (count: number): number[] | undefined => {
		const values: number[] = [];
		let cursor = index;
		while (values.length < count && cursor < tokens.length) {
			const token = tokens[cursor];
			if (token === undefined || isOperator(token)) {
				break;
			}
			values.push(Number(token));
			cursor += 1;
		}
		if (values.length !== count) {
			return undefined;
		}
		index = cursor;
		return values;
	};

	/** 统计从 index 开始连续有多少个数字 token（用来消除 S / C 的歧义） */
	const countNumbers = (): number => {
		let cursor = index;
		while (cursor < tokens.length) {
			const token = tokens[cursor];
			if (token === undefined || isOperator(token)) {
				break;
			}
			cursor += 1;
		}
		return cursor - index;
	};

	/** 操作数不足：记一条问题，并丢弃一个 token 以保证循环前进 */
	const skipBroken = (name: string): void => {
		issues.push(`路径操作符 ${name} 的操作数不足，已跳过`);
		index += 1;
	};

	const moveTo = (x: number, y: number): void => {
		current = { x, y };
		subpathStart = { x, y };
		lastControl = undefined;
		lastWasQuadratic = false;
		lastWasCubic = false;
		commands.push({ op: "M", x, y });
	};

	const lineTo = (x: number, y: number): void => {
		current = { x, y };
		lastWasQuadratic = false;
		lastWasCubic = false;
		commands.push({ op: "L", x, y });
	};

	const curveTo = (x1: number, y1: number, x2: number, y2: number, x: number, y: number): void => {
		current = { x, y };
		lastControl = { x: x2, y: y2 };
		lastWasQuadratic = false;
		lastWasCubic = true;
		commands.push({ op: "C", x1, y1, x2, y2, x, y });
	};

	const quadTo = (x1: number, y1: number, x: number, y: number): void => {
		current = { x, y };
		lastControl = { x: x1, y: y1 };
		lastWasQuadratic = true;
		lastWasCubic = false;
		commands.push({ op: "Q", x1, y1, x, y });
	};

	const closePath = (): void => {
		commands.push({ op: "Z" });
		current = { x: subpathStart.x, y: subpathStart.y };
		lastControl = undefined;
		lastWasQuadratic = false;
		lastWasCubic = false;
	};

	/** SVG 风格的平滑曲线：控制点是上一个控制点关于当前点的对称点 */
	const reflectControl = (): Cursor =>
		lastControl
			? { x: 2 * current.x - lastControl.x, y: 2 * current.y - lastControl.y }
			: { x: current.x, y: current.y };

	while (index < tokens.length) {
		const token = tokens[index];
		if (token === undefined) {
			break;
		}
		if (isOperator(token)) {
			operator = token;
			index += 1;
		} else if (operator === undefined) {
			// 数据一开始就是数字、没有任何操作符：按 SVG 习惯视为 MoveTo
			operator = "M";
		} else {
			// 没有新操作符的后续数字：重复上一个操作符
			operator = repeatOperator ?? operator;
		}

		switch (operator) {
			case "S":
			case "s": {
				const count = countNumbers();
				if (count < 2) {
					skipBroken(operator);
					break;
				}
				if (count >= 4) {
					// SVG 方言：平滑三次贝塞尔曲线
					const args = readNumbers(4);
					if (!args) {
						skipBroken(operator);
						break;
					}
					// 平滑曲线的当前点：只有上一条也是三次曲线时才能反射控制点，否则控制点取当前点
					const control = lastWasCubic ? reflectControl() : { x: current.x, y: current.y };
					const origin = operator === "s" ? current : { x: 0, y: 0 };
					curveTo(
						control.x,
						control.y,
						origin.x + (args[0] as number),
						origin.y + (args[1] as number),
						origin.x + (args[2] as number),
						origin.y + (args[3] as number),
					);
					repeatOperator = operator;
				} else {
					// 标准写法：开始新的子路径
					const args = readNumbers(2);
					if (!args) {
						skipBroken(operator);
						break;
					}
					moveTo(args[0] as number, args[1] as number);
					repeatOperator = "S";
				}
				break;
			}
			case "M":
			case "m": {
				const args = readNumbers(2);
				if (!args) {
					skipBroken(operator);
					break;
				}
				// 相对移动在没有当前点时等同于绝对坐标
				const relative = operator === "m" && commands.length > 0 ? current : { x: 0, y: 0 };
				moveTo(relative.x + (args[0] as number), relative.y + (args[1] as number));
				// SVG 规定：M 之后重复的坐标对按直线处理
				repeatOperator = operator === "m" ? "l" : "L";
				break;
			}
			case "L":
			case "l": {
				const args = readNumbers(2);
				if (!args) {
					skipBroken(operator);
					break;
				}
				const origin = operator === "l" ? current : { x: 0, y: 0 };
				lineTo(origin.x + (args[0] as number), origin.y + (args[1] as number));
				repeatOperator = operator;
				break;
			}
			case "H":
			case "h": {
				const args = readNumbers(1);
				if (!args) {
					skipBroken(operator);
					break;
				}
				lineTo((operator === "h" ? current.x : 0) + (args[0] as number), current.y);
				repeatOperator = operator;
				break;
			}
			case "V":
			case "v": {
				const args = readNumbers(1);
				if (!args) {
					skipBroken(operator);
					break;
				}
				lineTo(current.x, (operator === "v" ? current.y : 0) + (args[0] as number));
				repeatOperator = operator;
				break;
			}
			case "Q":
			case "q": {
				const args = readNumbers(4);
				if (!args) {
					skipBroken(operator);
					break;
				}
				const origin = operator === "q" ? current : { x: 0, y: 0 };
				quadTo(
					origin.x + (args[0] as number),
					origin.y + (args[1] as number),
					origin.x + (args[2] as number),
					origin.y + (args[3] as number),
				);
				repeatOperator = operator;
				break;
			}
			case "T":
			case "t": {
				const args = readNumbers(2);
				if (!args) {
					skipBroken(operator);
					break;
				}
				const control = lastWasQuadratic ? reflectControl() : { x: current.x, y: current.y };
				const origin = operator === "t" ? current : { x: 0, y: 0 };
				quadTo(
					control.x,
					control.y,
					origin.x + (args[0] as number),
					origin.y + (args[1] as number),
				);
				repeatOperator = operator;
				break;
			}
			case "B":
			case "b":
			case "C":
			case "c": {
				// 标准的 C（大写、后面没有操作数）表示闭合子路径
				if (operator === "C" && countNumbers() === 0) {
					closePath();
					repeatOperator = "C";
					break;
				}
				const args = readNumbers(6);
				if (!args) {
					skipBroken(operator);
					break;
				}
				// 标准的 B、以及 SVG 风格的大写 C 是绝对坐标；小写 b / c 是相对坐标
				const origin = operator === "b" || operator === "c" ? current : { x: 0, y: 0 };
				curveTo(
					origin.x + (args[0] as number),
					origin.y + (args[1] as number),
					origin.x + (args[2] as number),
					origin.y + (args[3] as number),
					origin.x + (args[4] as number),
					origin.y + (args[5] as number),
				);
				repeatOperator = operator;
				break;
			}
			case "A":
			case "a": {
				// 操作数顺序：rx ry 旋转角 large sweep x y
				const args = readNumbers(7);
				if (!args) {
					skipBroken(operator);
					break;
				}
				const origin = operator === "a" ? current : { x: 0, y: 0 };
				const endX = origin.x + (args[5] as number);
				const endY = origin.y + (args[6] as number);
				commands.push({
					op: "A",
					rx: Math.abs(args[0] as number),
					ry: Math.abs(args[1] as number),
					rotation: args[2] as number,
					largeArc: (args[3] as number) !== 0,
					sweep: (args[4] as number) !== 0,
					x: endX,
					y: endY,
				});
				current = { x: endX, y: endY };
				lastWasQuadratic = false;
				lastWasCubic = false;
				repeatOperator = operator;
				break;
			}
			case "Z":
			case "z":
			case "N": {
				closePath();
				repeatOperator = operator;
				break;
			}
			default: {
				issues.push(`忽略无法识别的路径操作符「${operator}」`);
				// 跟在未知操作符后面的数字也一并丢弃，避免被误判成别的命令
				index += countNumbers();
			}
		}
	}

	// 开头不是 M 的路径（个别文件直接用 L 起笔）：浏览器会自动补一个 M 0 0，
	// 为了让后续的包围盒、裁剪计算结果一致，这里显式补上
	const first = commands[0];
	if (first && first.op !== "M") {
		commands.unshift({ op: "M", x: 0, y: 0 });
	}
	return { commands, issues };
}

/**
 * 输出 SVG 路径的 d 属性字符串。
 *
 * 坐标保持对象空间的毫米值不变（由外层 transform 与 viewBox 负责缩放），
 * 这样可以避免逐点做单位换算，既快又不会引入舍入误差。
 */
export function toSvgPathData(commands: readonly PathCommand[]): string {
	const parts: string[] = [];
	for (const command of commands) {
		switch (command.op) {
			case "M":
				parts.push(`M${formatNumber(command.x)} ${formatNumber(command.y)}`);
				break;
			case "L":
				parts.push(`L${formatNumber(command.x)} ${formatNumber(command.y)}`);
				break;
			case "Q":
				parts.push(
					`Q${formatNumber(command.x1)} ${formatNumber(command.y1)} ${formatNumber(command.x)} ${formatNumber(command.y)}`,
				);
				break;
			case "C":
				parts.push(
					`C${formatNumber(command.x1)} ${formatNumber(command.y1)} ${formatNumber(command.x2)} ${formatNumber(command.y2)} ${formatNumber(command.x)} ${formatNumber(command.y)}`,
				);
				break;
			case "A":
				parts.push(
					`A${formatNumber(command.rx)} ${formatNumber(command.ry)} ${formatNumber(command.rotation)} ${command.largeArc ? 1 : 0} ${command.sweep ? 1 : 0} ${formatNumber(command.x)} ${formatNumber(command.y)}`,
				);
				break;
			case "Z":
				parts.push("Z");
				break;
		}
	}
	return parts.join("");
}

/** 轴对齐包围盒 */
export interface Bounds {
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
}

/** 计算若干点的轴对齐包围盒 */
export function boundsOfPoints(points: readonly { x: number; y: number }[]): Bounds | null {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const point of points) {
		if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
			continue;
		}
		minX = Math.min(minX, point.x);
		minY = Math.min(minY, point.y);
		maxX = Math.max(maxX, point.x);
		maxY = Math.max(maxY, point.y);
	}
	return minX <= maxX ? { minX, minY, maxX, maxY } : null;
}

/** 合并两个包围盒 */
export function unionBounds(a: Bounds | null, b: Bounds | null): Bounds | null {
	if (!a) {
		return b;
	}
	if (!b) {
		return a;
	}
	return {
		minX: Math.min(a.minX, b.minX),
		minY: Math.min(a.minY, b.minY),
		maxX: Math.max(a.maxX, b.maxX),
		maxY: Math.max(a.maxY, b.maxY),
	};
}

/** 把包围盒平移 (dx, dy) 后的新包围盒 */
export function offsetBounds(bounds: Bounds, dx: number, dy: number): Bounds {
	return {
		minX: bounds.minX + dx,
		minY: bounds.minY + dy,
		maxX: bounds.maxX + dx,
		maxY: bounds.maxY + dy,
	};
}

/** 包围盒转成 Box（左上角坐标 + 宽高） */
export function boundsToBox(bounds: Bounds): {
	x: number;
	y: number;
	width: number;
	height: number;
} {
	return {
		x: bounds.minX,
		y: bounds.minY,
		width: bounds.maxX - bounds.minX,
		height: bounds.maxY - bounds.minY,
	};
}

/**
 * 把路径里的圆弧（A）全部替换成三次贝塞尔（C），其余命令原样保留。
 * 没有圆弧时原样返回一份浅拷贝。
 */
export function flattenArcs(commands: readonly PathCommand[]): PathCommand[] {
	if (!commands.some((command) => command.op === "A")) {
		return [...commands];
	}
	const result: PathCommand[] = [];
	let currentX = 0;
	let currentY = 0;
	let startX = 0;
	let startY = 0;
	for (const command of commands) {
		switch (command.op) {
			case "M":
				currentX = command.x;
				currentY = command.y;
				startX = command.x;
				startY = command.y;
				result.push(command);
				break;
			case "L":
				currentX = command.x;
				currentY = command.y;
				result.push(command);
				break;
			case "Q":
			case "C":
				currentX = command.x;
				currentY = command.y;
				result.push(command);
				break;
			case "A":
				for (const segment of arcToCubics(
					currentX,
					currentY,
					command.rx,
					command.ry,
					command.rotation,
					command.largeArc,
					command.sweep,
					command.x,
					command.y,
				)) {
					result.push({ op: "C", ...segment });
				}
				currentX = command.x;
				currentY = command.y;
				break;
			case "Z":
				// 闭合后当前点回到子路径起点，紧跟着的圆弧要以它为起点
				currentX = startX;
				currentY = startY;
				result.push(command);
				break;
		}
	}
	return result;
}

/**
 * 计算路径的包围盒。
 *
 * 贝塞尔曲线用「控制点」作为上界：控制点围成的矩形必然包住曲线本身，
 * 所以结果只会偏大、不会偏小，用于裁剪范围、命中测试这类场景足够可靠。
 */
export function pathBounds(commands: readonly PathCommand[]): Bounds | null {
	const flat = flattenArcs(commands);
	const points: { x: number; y: number }[] = [];
	for (const command of flat) {
		switch (command.op) {
			case "M":
			case "L":
				points.push({ x: command.x, y: command.y });
				break;
			case "Q":
				points.push({ x: command.x1, y: command.y1 }, { x: command.x, y: command.y });
				break;
			case "C":
				points.push(
					{ x: command.x1, y: command.y1 },
					{ x: command.x2, y: command.y2 },
					{ x: command.x, y: command.y },
				);
				break;
			case "Z":
				break;
		}
	}
	return boundsOfPoints(points);
}
