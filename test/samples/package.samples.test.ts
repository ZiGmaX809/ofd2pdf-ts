/**
 * 真实 OFD 样本上的包读取层冒烟测试。
 *
 * 单元测试只能覆盖「我能想到的情况」，真实文件总有更多花样（目录名不规范、路径大小写不一致、
 * 命名空间写错……）。所以拿一批真实样本来跑一遍完整的读取链路：
 *   OFD.xml → DocBody/DocRoot → Document.xml → Pages → 每一页的 Content.xml → 资源文件
 * 任何一个环节读不出来都算失败。
 *
 * 样本文件不放进仓库（体积大，且多数有版权）。通过环境变量指定目录：
 *   OFD_SAMPLES_DIR=/path/to/samples npx vitest run test/samples
 * 没有设置这个变量时，整组用例自动跳过。
 */
import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isOfdError, OfdErrorCode } from "../../src/core/errors";
import { resolveLoc } from "../../src/package/locate";
import { OfdPackage } from "../../src/package/ofdPackage";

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

interface SmokeResult {
	readonly file: string;
	readonly pages: number;
	readonly repairedXml: number;
	readonly error: string | undefined;
}

/** 对一个样本走一遍完整的读取链路，返回统计信息（不抛异常，失败原因记在 error 里） */
async function smokeRead(file: string): Promise<SmokeResult> {
	const pkg = await OfdPackage.load(new Uint8Array(await readFile(file)));
	let repairedXml = 0;
	/** 读一个 XML 文件；读不到时抛错。顺便统计「需要修复才能解析」的文件数 */
	const readXml = async (path: string): Promise<void> => {
		const result = await pkg.tryReadXml(path);
		if (!result) {
			throw new Error(`读不到 XML：${path}`);
		}
		if (result.repaired) {
			repairedXml += 1;
		}
	};
	try {
		const ofdEntry = pkg.resolve("OFD.xml");
		if (!ofdEntry) {
			throw new Error("包里没有 OFD.xml");
		}
		const ofdRoot = await pkg.readXml(ofdEntry);
		const docBody = ofdRoot.child("DocBody") ?? ofdRoot.children[0];
		if (!docBody) {
			throw new Error("OFD.xml 里没有 DocBody");
		}
		const docRootLoc = docBody.child("DocRoot")?.text;
		if (!docRootLoc) {
			throw new Error("OFD.xml 里没有 DocRoot");
		}
		const docRoot = resolveLoc(pkg, ofdEntry, docRootLoc);
		if (!docRoot) {
			throw new Error(`找不到 DocRoot 指向的文件：${docRootLoc}`);
		}
		const documentRoot = (await pkg.tryReadXml(docRoot.name))?.root;
		if (!documentRoot) {
			throw new Error(`Document.xml 解析失败：${docRoot.name}`);
		}

		// 公共资源与文档资源
		for (const name of ["PublicRes", "DocumentRes"]) {
			for (const res of documentRoot.all(name)) {
				const loc = res.attr("BaseLoc");
				if (loc) {
					const resolved = resolveLoc(pkg, docRoot.name, loc);
					if (!resolved) {
						throw new Error(`找不到资源文件：${loc}`);
					}
					await readXml(resolved.name);
				}
			}
		}

		// 每一页。
		// 注意 ofd:Page 的 BaseLoc 指的是「页面内容文档的入口文件」本身（通常叫 Content.xml，
		// 但标准并不规定文件名），而不是页面所在的目录——目录结构也不能做任何假设，
		// 有的文件把页面直接放在 Doc_0/Page_0/ 下，并没有 Pages 这一层。
		const pages = documentRoot.child("Pages")?.all("Page") ?? [];
		for (const page of pages) {
			const baseLoc = page.attr("BaseLoc");
			if (!baseLoc) {
				throw new Error("Page 缺少 BaseLoc");
			}
			const pageFile = resolveLoc(pkg, docRoot.name, baseLoc);
			if (!pageFile) {
				throw new Error(`找不到页面文件：${baseLoc}`);
			}
			const pageRoot = (await pkg.tryReadXml(pageFile.name))?.root;
			if (!pageRoot) {
				throw new Error(`页面文件解析失败：${pageFile.name}`);
			}
			// 页面级资源文件：相对于页面文件，可有可无
			for (const res of pageRoot.all("PageRes")) {
				const resFile = resolveLoc(pkg, pageFile.name, res.attr("BaseLoc") ?? "");
				if (!resFile) {
					throw new Error(`找不到页面资源文件：${res.attr("BaseLoc")}`);
				}
				await readXml(resFile.name);
			}
		}
		return { file, pages: pages.length, repairedXml, error: undefined };
	} catch (error) {
		const message = isOfdError(error)
			? `${error.code}: ${error.message}`
			: (error as Error).message;
		return { file, pages: 0, repairedXml, error: message };
	} finally {
		pkg.dispose();
	}
}

describe.skipIf(!SAMPLES_DIR)("真实样本：包读取链路", () => {
	it("每个样本都能从 OFD.xml 一路读到每一页的 Content.xml", async () => {
		if (!SAMPLES_DIR) {
			return;
		}
		const files = collectOfdFiles(SAMPLES_DIR);
		expect(files.length).toBeGreaterThan(0);
		const results: SmokeResult[] = [];
		const started = performance.now();
		for (const file of files) {
			results.push(await smokeRead(file));
		}
		const elapsed = performance.now() - started;

		const failures = results.filter((result) => result.error !== undefined);
		const repaired = results.filter((result) => result.repairedXml > 0);
		const total_pages = results.reduce((sum, result) => sum + result.pages, 0);
		// 把统计信息打出来，方便人工查看（不属于断言）
		console.log(
			`样本 ${files.length} 个，页面 ${total_pages} 页，总耗时 ${elapsed.toFixed(0)}ms，` +
				`平均每个 ${(elapsed / files.length).toFixed(1)}ms；` +
				`需要修复 XML 的样本 ${repaired.length} 个：${repaired.map((result) => `${result.file.split("/").pop()}(${result.repairedXml})`).join(", ")}`,
		);
		for (const failure of failures) {
			console.log(`  失败：${failure.file} → ${failure.error}`);
		}
		expect(failures.map((failure) => `${failure.file}: ${failure.error}`)).toEqual([]);
	}, 120_000);

	it("不是 OFD 的文件会报 InvalidPackage，而不是其他错误", async () => {
		if (!SAMPLES_DIR) {
			return;
		}
		const error = await OfdPackage.load(new TextEncoder().encode("plain text, not a zip")).catch(
			(e: unknown) => e,
		);
		expect(isOfdError(error)).toBe(true);
		if (isOfdError(error)) {
			expect(error.code).toBe(OfdErrorCode.InvalidPackage);
		}
	});
});
