/**
 * 把 HarfBuzz 的「字体裁剪」引擎（一段 wasm 二进制）转成 Base64，写进一个 TypeScript 源码模块。
 *
 * ## 为什么要这样做
 *
 * 转 PDF 时只嵌入文档里用到的字（字体裁剪），几 MB 到十几 MB 的中文字体才能缩到几十 KB。
 * 裁剪用的是 HarfBuzz 引擎编译出来的 wasm（npm 包 harfbuzzjs，MIT 许可）。
 * 这段二进制必须在运行时拿得到，而本库要同时支持 Node、浏览器、以及各种打包器：
 *   - 放成独立的 .wasm 文件：Node 里要用 fs 读、浏览器里要用 fetch 取、CommonJS 产物里
 *     连 import.meta.url 都没有，每种环境一套加载代码，经 CDN 引入时还可能取不到文件；
 *   - 直接以 Base64 写进 JS：任何环境都开箱即用，不需要任何配置。pdf-lib 自己也是这么做的。
 * 代价是产物体积增加约 370 KB（gzip 后）。所以这段 Base64 单独放在一个模块里，
 * 由 src/pdf/fontSubset.ts 用「动态 import」按需加载：不转 PDF、或者不需要裁剪的项目不会加载它。
 *
 * ## 什么时候运行
 *
 *   npm run gen:wasm
 *
 * 升级 harfbuzzjs 之后重新运行一次即可。生成的文件不要手工修改。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 本脚本所在目录 */
const here = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(here, "../node_modules/harfbuzzjs");
const source = resolve(packageDir, "dist/harfbuzz-subset.wasm");
const target = resolve(here, "../src/pdf/harfbuzzWasm.ts");

/** 每行 Base64 的长度。太长了一行不方便查看差异，适中即可 */
const LINE_WIDTH = 100;

const { version, license } = JSON.parse(readFileSync(resolve(packageDir, "package.json"), "utf8"));
const base64 = readFileSync(source).toString("base64");
const lines = [];
for (let index = 0; index < base64.length; index += LINE_WIDTH) {
	lines.push(base64.slice(index, index + LINE_WIDTH));
}

const content = `/**
 * 【自动生成，不要手工修改】HarfBuzz 字体裁剪引擎的 wasm 二进制，Base64 编码。
 *
 * 来源：npm 包 harfbuzzjs ${version}（${license} 许可）里的 dist/harfbuzz-subset.wasm，
 * 由 scripts/embed-harfbuzz-wasm.mjs 生成，为什么写进源码见那个脚本开头的说明。
 * 发布时第三方声明里需要带上 HarfBuzz 的版权与许可声明。
 *
 * 使用方：src/pdf/fontSubset.ts（通过动态 import 按需加载，不转 PDF 的项目不会加载这个模块）。
 */

/** HarfBuzz 裁剪引擎的 wasm 二进制（Base64）。解码后交给 WebAssembly.instantiate 即可使用 */
export const HARFBUZZ_SUBSET_WASM_BASE64 = \`
${lines.join("\n")}
\`;
`;

writeFileSync(target, content);
console.log(
	`已生成 ${target}（harfbuzzjs ${version}，wasm ${(readFileSync(source).length / 1024).toFixed(0)} KB → Base64 ${(base64.length / 1024).toFixed(0)} KB）`,
);
