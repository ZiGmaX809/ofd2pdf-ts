/**
 * 性能基准。
 *
 * 运行：npm run bench
 *
 * 用「测试里现拼的 OFD 包」做基准，不依赖真实样本（有版权、换台机器就没有）。
 * 包的内容贴近常见的公文/发票：A4 页面、带内嵌字体的文字、表格线一类的路径、一张 PNG 图片，
 * 外加一个背景模板页。要跑真实样本上的数据，设置 OFD_SAMPLES_DIR 后参考
 * test/samples 下各回归测试输出的统计（解析 / SVG / PDF 的每页耗时都在那里打印）。
 *
 * 用 tinybench 计时：每个任务反复执行，输出均值、误差范围（moe）和 p75 百分位。
 * 这里的数字是回归参照——任何让渲染变慢的改动都会体现在「优化前 vs 优化后」的对比里。
 */
import { Bench, type Task } from "tinybench";
import { it } from "vitest";
import { buildPageDisplayList } from "../src/display/displayList";
import { parseOfd } from "../src/parse/parser";
import { convertToPdf } from "../src/pdf/pdf";
import { renderPageSvg } from "../src/svg/svg";
import { pageText } from "../src/text/extract";
import {
	buildOfd,
	documentXml,
	ofdXml,
	PNG_1PX,
	pageAreaXml,
	pageXml,
	resXml,
} from "../test/helpers/ofdBuilder";

/** 造一个贴近真实公文的页面：一段文字 + 一批表格线路径 + 一张图片 */
function pageContent(startId: number, lines: number, pathCount: number): string {
	const parts: string[] = [];
	for (let index = 0; index < lines; index += 1) {
		parts.push(
			`<ofd:TextObject ID="${startId + index}" Boundary="20 ${20 + index * 6} 170 5" Font="5" Size="3.5"><ofd:FillColor Value="0 0 0"/><ofd:TextCode X="0" Y="4" DeltaX="${Array.from({ length: 20 }, () => 3.6).join(" ")}">公文正文示例文字二十个字每行</ofd:TextCode></ofd:TextObject>`,
		);
	}
	for (let index = 0; index < pathCount; index += 1) {
		parts.push(
			`<ofd:PathObject ID="${startId + 1000 + index}" Boundary="${10 + (index % 20) * 9} ${10 + Math.floor(index / 20) * 6} 8 5" Stroke="true" Fill="false" LineWidth="0.35"><ofd:StrokeColor Value="0 0 0"/><ofd:AbbreviatedData>M 0 0 L 8 0 L 8 5 L 0 5 C</ofd:AbbreviatedData></ofd:PathObject>`,
		);
	}
	parts.push(
		`<ofd:ImageObject ID="${startId + 2000}" Boundary="20 260 40 25" CTM="40 0 0 25 0 0" ResourceID="7"/>`,
	);
	return parts.join("");
}

const PAGE_COUNT = 20;

/** 20 页的公文样式文档：每页 30 行文字、100 条路径、1 张图，外加一个背景模板页 */
async function buildDocument(): Promise<Uint8Array> {
	const pages = Array.from(
		{ length: PAGE_COUNT },
		(_, index) => `<ofd:Page ID="${index + 1}" BaseLoc="Pages/Page_${index}/Content.xml"/>`,
	).join("");
	const files: Record<string, string | Uint8Array> = {
		"OFD.xml": ofdXml({ title: "基准文档" }),
		"Doc_0/Document.xml": documentXml(
			`<ofd:CommonData><ofd:TemplatePage ID="5" BaseLoc="Tpls/Tpl.xml"/>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
			`<ofd:Pages>${pages}</ofd:Pages>`,
		),
		"Doc_0/PublicRes.xml": resXml(
			`<ofd:Fonts><ofd:Font ID="5" FontName="宋体"/></ofd:Fonts><ofd:MultiMedias><ofd:MultiMedia ID="7" Type="Image" Format="PNG"><ofd:MediaFile>image.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>`,
		),
		"Doc_0/Res/image.png": PNG_1PX,
		"Doc_0/Tpls/Tpl.xml": pageXml(
			'<ofd:TextObject ID="4" Boundary="100 280 60 5" Font="5" Size="3"><ofd:FillColor Value="200 200 200"/><ofd:TextCode X="0" Y="4">第 1 页 / 共 20 页</ofd:TextCode></ofd:TextObject>',
		),
	};
	for (let index = 0; index < PAGE_COUNT; index += 1) {
		files[`Doc_0/Pages/Page_${index}/Content.xml`] = pageXml(
			pageContent(100 + index * 5000, 30, 100),
			'<ofd:Template TemplateID="5" ZOrder="Background"/>',
		);
	}
	return buildOfd(files);
}

/** 单次耗时格式化：均值 ± 误差范围（tinybench 6 的统计在 result.latency 里，单位毫秒） */
function formatMean(task: Task): string {
	const latency = task.result?.latency;
	if (!latency) {
		return "—";
	}
	return `${latency.mean.toFixed(2)} ms ±${latency.moe.toFixed(3)} ms`;
}

it("性能基准：解析 / 绘制指令 / SVG / 文字提取 / PDF", async () => {
	const data = await buildDocument();
	const doc = await parseOfd(data);
	const page = doc.pages[10];
	if (!page) {
		throw new Error("文档没有页面");
	}

	// 兜底字体：设置了环境变量 OFD_FALLBACK_FONT 才测 PDF 转换（PDF 必须嵌字体）
	const fallbackPath = process.env.OFD_FALLBACK_FONT;
	const bench = new Bench({ warmupIterations: 3, iterations: 20, time: 0 });
	bench.add("解析 20 页文档（每页 133 个图元）", async () => {
		await parseOfd(data);
	});
	bench.add("生成单页绘制指令", async () => {
		await buildPageDisplayList(doc, page);
	});
	bench.add("渲染单页 SVG", async () => {
		await renderPageSvg(doc, page);
	});
	bench.add("提取单页文字", async () => {
		await pageText(doc, page);
	});
	if (fallbackPath) {
		const { readFileSync } = await import("node:fs");
		const fallbackFont = { family: "Fallback", data: new Uint8Array(readFileSync(fallbackPath)) };
		// 先转换一次，把字体嵌入的初始化开销（读文件、解析字体）从基准里排除
		await convertToPdf(doc, { fallbackFont });
		bench.add("转单页 PDF（兜底字体已初始化）", async () => {
			await convertToPdf(doc, { fallbackFont });
		});
	} else {
		// 没指定外部字体时测内置宋体：第一次转换包含读取字体文件、解析字体的开销
		const start = performance.now();
		await convertToPdf(doc);
		console.log(
			`内置宋体首次转换（含读取与解析字体）：${(performance.now() - start).toFixed(0)} ms`,
		);
		bench.add("转单页 PDF（内置宋体已初始化）", async () => {
			await convertToPdf(doc);
		});
	}
	const tasks = await bench.run();

	const rows = tasks.map((task) => ({
		任务: task.name,
		单次耗时: formatMean(task),
		p75: `${(task.result?.latency.p75 ?? 0).toFixed(2)} ms`,
	}));
	console.table(rows);
});
