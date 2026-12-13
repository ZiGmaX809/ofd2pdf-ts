/**
 * 真实 OFD 样本上的绘制指令回归测试。
 *
 * 单元测试只能覆盖「我能想到的情况」。这里拿一批真实样本，把每一页都生成一遍绘制指令：
 *   - 任何一页生成失败都算失败；
 *   - 指令里不允许出现 NaN / Infinity（那说明某个坐标或线宽算错了，画出来会整页空白）。
 * 同时打印一些统计信息，方便人工检查「画出来的东西是不是合理的量级」。
 *
 * 样本文件不放进仓库（体积大，且多数有版权）。通过环境变量指定目录：
 *   OFD_SAMPLES_DIR=/path/to/samples npx vitest run test/samples
 * 没有设置这个变量时，整组用例自动跳过。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPageDisplayList, forEachDrawOp } from "../../src/display/displayList";
import type {
	ClipRegion,
	DisplayList,
	DisplayPaint,
	PathOp,
	StrokeStyle,
} from "../../src/display/types";
import { parseOfd } from "../../src/parse/parser";

const SAMPLES_DIR = process.env.OFD_SAMPLES_DIR;

/** 递归收集目录下所有 .ofd 文件 */
function collectOfdFiles(dir: string, output: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			collectOfdFiles(full, output);
		} else if (name.toLowerCase().endsWith(".ofd")) {
			output.push(full);
		}
	}
	return output;
}

/** 记录遍历过程中发现的问题 */
interface Audit {
	readonly problems: string[];
	readonly kinds: Record<string, number>;
	readonly sources: Record<string, number>;
	readonly paints: Record<string, number>;
	strokeCount: number;
	strokeWidthSum: number;
	strokeWidthMax: number;
	zeroWidthStrokes: number;
	textCount: number;
	charCount: number;
	fontCount: number;
	textWithoutFont: number;
	/** 图片格式：对象图片按包里实际字节的格式统计，内存里的图片按声明的格式统计 */
	readonly imageFormats: Record<string, number>;
	/** 读不到的图片对象数量 */
	missingImages: number;
	/** 文字的阅读方向 / 字符方向 / 水平缩放：用来判断哪些少见属性需要专门支持 */
	readonly readDirections: Record<string, number>;
	readonly charDirections: Record<string, number>;
	readonly hScales: Record<string, number>;
	/** 渐变的 MapType / Extend / 图案的 ReflectMethod */
	readonly shadingModes: Record<string, number>;
}

/** 检查一组数字是否都是有限值；返回第一条出问题的描述 */
function firstNonFinite(values: readonly number[]): number | undefined {
	return values.findIndex((value) => !Number.isFinite(value)) >= 0
		? values.find((value) => !Number.isFinite(value))
		: undefined;
}

function auditClip(clip: readonly ClipRegion[] | undefined, where: string, audit: Audit): void {
	for (const region of clip ?? []) {
		for (const shape of region.shapes) {
			for (const command of shape.commands) {
				const bad = firstNonFinite(
					command.op === "M" || command.op === "L"
						? [command.x, command.y]
						: command.op === "Q"
							? [command.x1, command.y1, command.x, command.y]
							: command.op === "C"
								? [command.x1, command.y1, command.x2, command.y2, command.x, command.y]
								: [],
				);
				if (bad !== undefined) {
					audit.problems.push(`${where}：裁剪坐标不是有限值（${bad}）`);
					return;
				}
			}
		}
	}
}

function auditPaint(paint: DisplayPaint | undefined, where: string, audit: Audit): void {
	if (!paint) {
		return;
	}
	audit.paints[paint.kind] = (audit.paints[paint.kind] ?? 0) + 1;
	if (paint.kind === "axial" || paint.kind === "radial") {
		countValue(
			audit.shadingModes,
			`${paint.kind} MapType=${paint.mapType} MapUnit=${paint.mapUnit} Extend=${paint.extend}`,
		);
	} else if (paint.kind === "pattern") {
		countValue(
			audit.shadingModes,
			`pattern Reflect=${paint.reflectMethod} 步长=(${paint.xStep}/${paint.width}, ${paint.yStep}/${paint.height})`,
		);
	}
	const bad =
		paint.kind === "axial"
			? firstNonFinite([paint.start.x, paint.start.y, paint.end.x, paint.end.y])
			: paint.kind === "radial"
				? firstNonFinite([
						paint.start.x,
						paint.start.y,
						paint.end.x,
						paint.end.y,
						paint.startRadius,
						paint.endRadius,
					])
				: paint.kind === "pattern"
					? firstNonFinite([
							paint.width,
							paint.height,
							paint.xStep,
							paint.yStep,
							paint.cellMatrix.a,
							paint.cellMatrix.b,
							paint.cellMatrix.c,
							paint.cellMatrix.d,
							paint.cellMatrix.e,
							paint.cellMatrix.f,
						])
					: undefined;
	if (bad !== undefined) {
		audit.problems.push(`${where}：填充方式的坐标不是有限值（${bad}）`);
	}
}

function auditStroke(stroke: StrokeStyle | undefined, where: string, audit: Audit): void {
	if (!stroke) {
		return;
	}
	auditStrokeCount(stroke, audit);
	const bad = firstNonFinite([
		stroke.width,
		stroke.dashOffset,
		...stroke.dashPattern,
		stroke.miterLimit,
	]);
	if (bad !== undefined) {
		audit.problems.push(`${where}：线宽或虚线不是有限值（${bad}）`);
	}
}

/** 统计描边宽度，用来判断「线宽随 CTM 缩放」这个假设在真实文件上的效果 */
function auditStrokeCount(stroke: StrokeStyle, audit: Audit): void {
	audit.strokeCount += 1;
	audit.strokeWidthSum += stroke.width;
	audit.strokeWidthMax = Math.max(audit.strokeWidthMax, stroke.width);
	if (!(stroke.width > 0)) {
		audit.zeroWidthStrokes += 1;
	}
}

/** 检查一组绘制指令（forEachDrawOp 会走进分组和图案的平铺单元，所以不需要自己递归） */
function auditOps(ops: DisplayList["ops"], where: string, audit: Audit): void {
	forEachDrawOp(ops, (op) => {
		audit.kinds[op.op] = (audit.kinds[op.op] ?? 0) + 1;
		audit.sources[op.source] = (audit.sources[op.source] ?? 0) + 1;
		const label = `${where} ${op.op} ID=${op.id ?? "?"}`;
		const matrix = op.op === "image" || op.op === "text" ? op.matrix : undefined;
		if (matrix) {
			const bad = firstNonFinite([matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f]);
			if (bad !== undefined) {
				audit.problems.push(`${label}：矩阵不是有限值（${bad}）`);
			}
		}
		if (!(op.opacity >= 0 && op.opacity <= 1)) {
			audit.problems.push(`${label}：不透明度越界（${op.opacity}）`);
		}
		auditClip(op.clip, label, audit);
		if (op.op === "path") {
			auditPath(op, label, audit);
			auditPaint(op.fill, label, audit);
			auditStroke(op.stroke, label, audit);
		} else if (op.op === "text") {
			auditText(op, label, audit);
			auditPaint(op.fill, label, audit);
			auditStroke(op.stroke, label, audit);
		}
	});
}

function auditPath(op: PathOp, label: string, audit: Audit): void {
	for (const command of op.commands) {
		const bad = firstNonFinite(
			command.op === "M" || command.op === "L"
				? [command.x, command.y]
				: command.op === "Q"
					? [command.x1, command.y1, command.x, command.y]
					: command.op === "C"
						? [command.x1, command.y1, command.x2, command.y2, command.x, command.y]
						: command.op === "A"
							? [command.rx, command.ry, command.rotation, command.x, command.y]
							: [],
		);
		if (bad !== undefined) {
			audit.problems.push(`${label}：路径坐标不是有限值（${bad}）`);
			return;
		}
	}
}

function auditText(
	op: Extract<DisplayList["ops"][number], { op: "text" }>,
	label: string,
	audit: Audit,
): void {
	audit.textCount += 1;
	audit.charCount += op.chars.length;
	countValue(audit.readDirections, op.readDirection);
	countValue(audit.charDirections, op.charDirection);
	countValue(audit.hScales, op.hScale);
	if (op.font) {
		audit.fontCount += 1;
	} else {
		audit.textWithoutFont += 1;
	}
	const bad = firstNonFinite([op.fontSize, op.hScale, op.weight]);
	if (bad !== undefined) {
		audit.problems.push(`${label}：字号不是有限值（${bad}）`);
	}
	for (const char of op.chars) {
		if (!Number.isFinite(char.x) || !Number.isFinite(char.y)) {
			audit.problems.push(`${label}：字符位置不是有限值`);
			break;
		}
	}
}

/** 统计页面上实际用到的图片的格式（对象图片要把字节读出来才知道真实格式） */
async function auditImages(
	doc: Awaited<ReturnType<typeof parseOfd>>,
	list: DisplayList,
	audit: Audit,
): Promise<void> {
	const imageOps: DisplayList["ops"][number][] = [];
	forEachDrawOp(list.ops, (op) => {
		if (op.op === "image") {
			imageOps.push(op);
		}
	});
	await Promise.all(
		imageOps.map(async (op) => {
			if (op.op !== "image") {
				return;
			}
			if (op.image.kind === "bytes") {
				countValue(audit.imageFormats, `内存图片 ${op.image.format}`);
				return;
			}
			const image = await doc.loadMediaImage(op.image.medias);
			if (!image) {
				audit.missingImages += 1;
				return;
			}
			countValue(audit.imageFormats, `对象图片 ${image.format}`);
		}),
	);
}

function newAudit(): Audit {
	return {
		problems: [],
		kinds: {},
		sources: {},
		paints: {},
		strokeCount: 0,
		strokeWidthSum: 0,
		strokeWidthMax: 0,
		zeroWidthStrokes: 0,
		textCount: 0,
		charCount: 0,
		fontCount: 0,
		textWithoutFont: 0,
		imageFormats: {},
		missingImages: 0,
		readDirections: {},
		charDirections: {},
		hScales: {},
		shadingModes: {},
	};
}

/** 记录一次「某个属性取了某个值」 */
function countValue(table: Record<string, number>, value: string | number): void {
	table[String(value)] = (table[String(value)] ?? 0) + 1;
}

describe.skipIf(!SAMPLES_DIR)("真实样本：绘制指令", () => {
	it("每个样本的每一页都能生成绘制指令，且指令里没有 NaN / Infinity", async () => {
		if (!SAMPLES_DIR) {
			return;
		}
		const files = collectOfdFiles(SAMPLES_DIR);
		expect(files.length).toBeGreaterThan(0);
		const audit = newAudit();
		let pageCount = 0;
		const failures: string[] = [];
		const started = performance.now();
		for (const file of files) {
			const name = file.split("/").pop() ?? file;
			try {
				const doc = await parseOfd(new Uint8Array(readFileSync(file)));
				for (const page of doc.pages) {
					pageCount += 1;
					const list = await buildPageDisplayList(doc, page);
					auditOps(list.ops, `${name} 第 ${page.index + 1} 页`, audit);
					await auditImages(doc, list, audit);
				}
				doc.dispose();
			} catch (error) {
				failures.push(`${name}：${(error as Error).message}`);
			}
		}
		const elapsed = performance.now() - started;

		console.log(
			`样本 ${files.length} 个，页面 ${pageCount} 页，耗时 ${elapsed.toFixed(0)}ms，` +
				`平均每页 ${(elapsed / pageCount).toFixed(2)}ms`,
		);
		console.log(`指令种类：${JSON.stringify(audit.kinds)}`);
		console.log(`指令来源：${JSON.stringify(audit.sources)}`);
		console.log(`填充方式：${JSON.stringify(audit.paints)}`);
		console.log(
			`描边 ${audit.strokeCount} 条：平均线宽 ${(audit.strokeWidthSum / audit.strokeCount).toFixed(4)}mm，` +
				`最大 ${audit.strokeWidthMax.toFixed(3)}mm，宽度为 0 的 ${audit.zeroWidthStrokes} 条`,
		);
		console.log(
			`文字 ${audit.textCount} 段 / ${audit.charCount} 字：有字体资源的 ${audit.fontCount} 段，` +
				`没有字体资源的 ${audit.textWithoutFont} 段`,
		);
		console.log(
			`文字方向：ReadDirection ${JSON.stringify(audit.readDirections)}，CharDirection ${JSON.stringify(audit.charDirections)}，HScale ${JSON.stringify(audit.hScales)}`,
		);
		console.log(`渐变 / 图案参数：${JSON.stringify(audit.shadingModes, null, 1)}`);
		console.log(
			`图片格式：${JSON.stringify(audit.imageFormats)}，读不到字节的图片对象 ${audit.missingImages} 个`,
		);
		for (const problem of audit.problems.slice(0, 30)) {
			console.log(`  问题：${problem}`);
		}
		for (const failure of failures) {
			console.log(`  失败：${failure}`);
		}
		expect(failures).toEqual([]);
		expect(audit.problems).toEqual([]);
	}, 120_000);
});
