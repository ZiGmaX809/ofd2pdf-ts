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
	dts: true,
	sourcemap: true,
	clean: true,
	// 公共块单独抽出（默认放到 shared/ 子目录），避免 index 与 pdf 两个产物各带一份解析层代码
	unbundle: false,
});
