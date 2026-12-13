/**
 * 把 HarfBuzz 的「字体裁剪」引擎（一段 wasm 二进制）用 gzip 最高压缩比压缩，
 * 放到 assets/wasm/harfbuzz-subset.wasm.gz，随包分发唯一一份。
 *
 * ## 为什么要这样做
 *
 * 转 PDF 时只嵌入文档里用到的字（字体裁剪），几 MB 到十几 MB 的中文字体才能缩到几十 KB。
 * 裁剪用的是 HarfBuzz 引擎编译出来的 wasm（npm 包 harfbuzzjs，MIT 许可）。
 * 原始 wasm 约 668 KB，最高级 gzip 压缩后仅约 270 KB：
 *   - 相比转成 Base64 嵌进源码（900 KB × 模块格式份数），解包体积缩小超过 6 倍；
 *   - 作为独立静态资源放在 assets/wasm/ 下，通过 new URL(..., import.meta.url) 定位，
 *     Node / 浏览器打包器（Vite、webpack）/ 原生 ESM CDN 都开箱即用；
 *   - 运行时在 Node 里用原生 node:zlib 解压，在浏览器里用原生 DecompressionStream("gzip") 解压，
 *     不引入任何额外依赖，也不影响只用 SVG 的项目（按需加载）。
 *
 * ## 什么时候运行
 *
 *   npm run gen:wasm
 *
 * 升级 harfbuzzjs 之后重新运行一次即可。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/** 本脚本所在目录 */
const here = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(here, "../node_modules/harfbuzzjs");
const source = resolve(packageDir, "dist/harfbuzz-subset.wasm");
const target = resolve(here, "../assets/wasm/harfbuzz-subset.wasm.gz");

const { version } = JSON.parse(readFileSync(resolve(packageDir, "package.json"), "utf8"));
const wasmBytes = readFileSync(source);
const compressed = gzipSync(wasmBytes, { level: 9 });

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, compressed);
console.log(
	`已生成 ${target}（harfbuzzjs ${version}，wasm ${(wasmBytes.length / 1024).toFixed(1)} KB → gzip ${(compressed.length / 1024).toFixed(1)} KB）`,
);
