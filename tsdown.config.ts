import { defineConfig } from "tsdown";

/**
 * 构建配置。
 *
 * 产物有两个入口：
 *   - src/index.ts → dist/index.*      解析 + SVG 渲染 + 文本提取 + 签章信息
 *   - src/pdf.ts   → dist/pdf.*        OFD → PDF 转换（用到 pdf-lib，体量较大，单独成入口）
 *
 * 把 PDF 能力拆成子路径入口的好处：只用 SVG 预览的项目 import 'ofd2pdf-ts'
 * 不会把 pdf-lib 打进包里。
 *
 * 运行时依赖（jszip、pdf-lib 等）一律 external，交给使用方的打包器处理，
 * 这样在浏览器和 Node 下行为一致，也不会重复打包。
 */
export default defineConfig({
	entry: ["src/index.ts", "src/pdf.ts"],
	format: ["esm", "cjs"],
	platform: "neutral",
	// Node 内建模块（node:fs/promises、node:path）只在运行时按环境动态 import
	// （见 src/render/builtinFont.ts 的 CommonJS 分支）。构建时平台是 neutral，
	// 不去解析它们；浏览器里这段分支不会执行，打包器会把它们当外部依赖忽略
	deps: { neverBundle: [/^node:/] },
	// 类型声明沿用默认的 tsgo 生成器。TypeScript 7.0 会提示「7.1 起换实现」，
	// 升级到 7.1（目前只有 beta）之前这条提示无法消除，不影响产物
	dts: true,
	// 只屏蔽上面那条已知的工具链弃用提示；升级到 TypeScript 7.1 后删掉这行
	suppressWarnings: [/tsgo.*deprecated/i],
	// 本库刻意同时发布 ESM 与 CommonJS：老项目用 require 也能直接用。
	// 关掉 tsdown「建议只发 ESM」的提示，避免每次构建都刷一条无关告警
	checks: { legacyCjs: false },
	sourcemap: true,
	clean: true,
	// 公共块单独抽出（默认放到 shared/ 子目录），避免 index 与 pdf 两个产物各带一份解析层代码
	unbundle: false,
});
