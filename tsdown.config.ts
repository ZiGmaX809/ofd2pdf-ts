import { readFileSync } from "node:fs";
import { defineConfig } from "tsdown";

/**
 * 读取 package.json 的 files 列表，判断是否随包分发本地内置字体（assets/fonts）。
 *
 * - 默认精简发布包只包含 `assets/wasm`（不含 2 MB 的本地字体），此时 `__OFD_BUNDLED_FONT__` 为 false，
 *   构建产物会死代码消除对 `assets/fonts/NotoSerifSC-Builtin.otf` 的静态 `new URL(...)`，
 *   避免使用方的 Vite / webpack 打包时因找不到文件报错；
 * - 以后如果需要把字体（或替换后的轻量字体）重新打进包里，只需把 `"assets/fonts"` 加回
 *   `package.json` 的 `files` 再重新构建即可，无需改源码。
 */
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
	files?: string[];
};
const hasBundledFont =
	Array.isArray(pkg.files) &&
	pkg.files.some(
		(entry) => entry === "assets" || entry === "assets/fonts" || entry.startsWith("assets/fonts/"),
	);

/**
 * 构建配置。
 *
 * 产物有两个入口（同时发布压缩后的 ESM 与 CommonJS，不含 sourcemap）：
 *   - src/index.ts → dist/index.{js,cjs}  解析 + SVG 渲染 + 文本提取 + 签章信息
 *   - src/pdf.ts   → dist/pdf.{js,cjs}    OFD → PDF 转换（用到 pdf-lib，体量较大，单独成入口）
 *
 * 运行时依赖（jszip、pdf-lib 等）一律 external，交给使用方的打包器处理，
 * 这样在浏览器和 Node 下行为一致，也不会重复打包。
 */
export default defineConfig({
	entry: ["src/index.ts", "src/pdf.ts"],
	format: ["esm", "cjs"],
	platform: "neutral",
	// Node 内建模块（node:fs/promises、node:path、node:zlib）只在运行时按环境动态 import。
	// 构建时平台是 neutral，不去解析它们；浏览器里这些分支不会执行，打包器会忽略
	deps: { neverBundle: [/^node:/] },
	define: {
		__OFD_BUNDLED_FONT__: JSON.stringify(hasBundledFont),
	},
	minify: true,
	// 类型声明沿用默认的 tsgo 生成器。TypeScript 7.0 会提示「7.1 起换实现」，
	// 升级到 7.1（目前只有 beta）之前这条提示无法消除，不影响产物
	dts: true,
	// 只屏蔽上面那条已知的工具链弃用提示；升级到 TypeScript 7.1 后删掉这行
	suppressWarnings: [/tsgo.*deprecated/i],
	// 同时发布 ESM 与精简版 CommonJS，兼容 CJS + TypeScript(node16) 项目
	checks: { legacyCjs: false },
	sourcemap: false,
	clean: true,
	// 公共块单独抽出，避免 index 与 pdf 两个产物各带一份解析层代码
	unbundle: false,
});
