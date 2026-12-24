/**
 * 发布前的最后一道检查：确认打进 npm 包里的构建产物，不会让使用方的浏览器打包器（Vite、webpack 等）告警。
 *
 * ## 为什么单独检查产物
 * 单元测试跑的是源码（src/），使用方拿到的却是构建之后的 dist/。有些问题只在构建之后才看得出来。
 * 例如源码里把一条路径拆成几段再拼接，想躲开打包器的静态分析，压缩器却又把几段折回一条完整的路径。
 * 打包器一看到 new URL("相对路径", import.meta.url)，就会去读这个文件，好把它当作资源复制进使用方的产物；
 * 文件不存在就只能告警：
 *     new URL(`../../assets/…`) doesn't exist at build time, it will remain unchanged to be resolved at runtime.
 * 运行时这条路径同样解析不到——所以这类告警不是噪音，而是产物里混进了一条永远不会生效的路径。
 *
 * ## 检查内容（任何一项不过，就以非零状态退出，中断发布）
 *   1. 产物里每一处写死的资源路径，都指向一个确实会随包发布的文件；
 *   2. package.json 的 exports 里登记了 browser 条件，它指向的文件会随包发布，
 *      并且里面没有引用 node: 内建模块——浏览器里没有这些模块，打包器只能把它们换成一个空壳并告警：
 *      Module "node:xxx" has been externalized for browser compatibility.
 *
 * 「会不会随包发布」以 npm pack 的清单为准（由 package.json 的 files 字段决定），而不是「本地有没有这个文件」：
 * 本地有、但没打进包里的文件，使用方装到之后同样找不到。
 *
 * ## 什么时候运行
 *   npm run pack:check（已接在 attw、publint 之后；需要先执行过 npm run build）
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** 仓库根目录（本文件放在 scripts/ 下） */
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** JS 产物：以 .js、.mjs 或 .cjs 结尾 */
const SCRIPT_FILE = /\.[cm]?js$/;

/** 写死的资源路径：new URL("路径", …)。路径用单引号、双引号或反引号包着都算 */
const STATIC_URL = /\bnew\s+URL\(\s*(["'`])([^"'`]+)\1/g;

/**
 * 引用 Node 内建模块的三种写法：import … from "node:x"、import("node:x")、require("node:x")。
 * 捕获组是模块名（node:x）；g 标志用来把一个文件里引用到的模块全部找出来
 */
const NODE_BUILTIN = /\b(?:from\s*|import\s*\(\s*|require\s*\(\s*)(["'`])(node:[\w./-]+)\1/g;

/**
 * 取一个文件里引用到的 Node 内建模块名（去重，按首次出现的顺序）。
 *
 * @param {string} code 文件内容
 * @returns {string[]} 形如 node:fs/promises 的模块名
 */
function nodeBuiltinsOf(code) {
	return [...new Set([...code.matchAll(NODE_BUILTIN)].map((match) => match[2] ?? ""))];
}

/**
 * 问 npm：照现在的配置打包，会有哪些文件进包。
 * 只列清单，不真的生成压缩包，也不执行 prepack 这类生命周期脚本。
 *
 * @returns {Set<string>} 进包的文件路径，统一用正斜杠，相对于仓库根目录
 */
function publishedPaths() {
	// Windows 上 npm 实际是 npm.cmd，不经过 shell 找不到它，所以整条命令交给 shell 执行（命令是写死的，没有外部输入）
	const output = execFileSync("npm pack --dry-run --json --ignore-scripts", {
		cwd: packageDir,
		encoding: "utf8",
		shell: true,
	});
	// 新版 npm 输出的是「{ 包名: 清单 }」，旧版输出的是「[ 清单 ]」，两种都认
	const parsed = JSON.parse(output);
	const manifest = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
	return new Set((manifest?.files ?? []).map((entry) => entry.path));
}

/**
 * 取一段代码里写死的资源路径（只取以 . 开头的相对路径）。
 * 网络地址、data: 这类完整 URL 不是文件，打包器也不会去找，所以不算。
 *
 * @param {string} code 一个 JS 文件的完整内容
 * @returns {string[]} 写死的相对路径，按出现顺序
 */
function assetPathsOf(code) {
	// 第 2 个捕获组就是路径本身（引号不算在内）
	return [...code.matchAll(STATIC_URL)]
		.map((match) => match[2] ?? "")
		.filter((literal) => literal.startsWith("."));
}

/**
 * 在 exports 字段里找出所有 browser 条件指向的运行时文件。
 * 条件可以层层嵌套（例如 browser 里面再分 import / require），所以整棵树都要走一遍。
 *
 * @param {unknown} node exports 里的某个节点：路径字符串，或者「条件 → 子节点」的对象
 * @param {boolean} underBrowser 当前是否已经在 browser 条件之下
 * @returns {string[]} browser 条件指向的文件路径
 */
function browserEntriesOf(node, underBrowser = false) {
	if (typeof node === "string") {
		return underBrowser ? [node] : [];
	}
	if (node === null || typeof node !== "object") {
		return [];
	}
	// types 条件只给 TypeScript 看（指向 .d.ts），不是运行时加载的文件，跳过
	return Object.entries(node)
		.filter(([condition]) => condition !== "types")
		.flatMap(([condition, child]) =>
			browserEntriesOf(child, underBrowser || condition === "browser"),
		);
}

/**
 * 执行全部检查。
 *
 * @returns {{problems: string[]; assetCount: number; entryCount: number}} 发现的问题，以及实际检查了多少处资源路径、多少个浏览器入口
 */
function check() {
	const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	const published = publishedPaths();
	const problems = [];
	let assetCount = 0;
	let entryCount = 0;

	// 1. 产物里写死的资源路径
	const scripts = [...published].filter((path) => SCRIPT_FILE.test(path));
	if (scripts.length === 0) {
		problems.push("npm pack 的清单里没有 JS 产物：请先执行 npm run build");
	}
	for (const path of scripts) {
		const code = readFileSync(join(packageDir, path), "utf8");
		for (const literal of assetPathsOf(code)) {
			assetCount += 1;
			// 路径是相对于「写着它的那个文件」的，所以从该文件所在目录去解析，再换算成相对仓库根目录的写法
			const target = relative(packageDir, resolve(packageDir, dirname(path), literal))
				.split(sep)
				.join("/");
			if (!published.has(target)) {
				problems.push(
					`${path} 里写死的资源路径 ${literal} 指向的文件不会随包发布（按发布包的布局解析为 ${target}）：` +
						"浏览器打包器会告警，运行时也读不到",
				);
			}
		}
	}

	// 2. 浏览器入口
	const entries = browserEntriesOf(packageJson.exports);
	if (entries.length === 0) {
		problems.push(
			"exports 里没有 browser 条件：浏览器打包器只能走 Node 入口，会报 node:xxx 模块被外置的告警",
		);
	}
	for (const entry of entries) {
		entryCount += 1;
		// exports 里的路径以 ./ 开头（例如 ./dist/pdf.browser.js），npm pack 的清单里不带
		const target = entry.replace(/^\.\//, "");
		if (!published.has(target)) {
			problems.push(`浏览器入口 ${entry} 不会随包发布`);
			continue;
		}
		const builtins = nodeBuiltinsOf(readFileSync(join(packageDir, target), "utf8"));
		if (builtins.length > 0) {
			problems.push(`浏览器入口 ${entry} 引用了 Node 内建模块：${builtins.join("、")}`);
		}
	}

	return { problems, assetCount, entryCount };
}

const { problems, assetCount, entryCount } = check();
if (problems.length > 0) {
	process.stderr.write(`产物检查未通过，发现 ${problems.length} 个问题：\n`);
	for (const problem of problems) {
		process.stderr.write(`  - ${problem}\n`);
	}
	process.exitCode = 1;
} else {
	process.stdout.write(`产物检查通过：${assetCount} 处资源路径、${entryCount} 个浏览器入口\n`);
}
