/**
 * PDF 转换的入口（package.json 里 "./pdf" 子路径对应的文件）。
 *
 * 把它单独做成一个入口，是因为转 PDF 依赖 pdf-lib 和 fontkit（加起来几百 KB），
 * 而只需要解析、显示（SVG）的使用方完全用不上它们。分开放之后，不用 PDF 的项目就不会打进这两个依赖：
 *
 *   import { parseOfd } from "ofd2pdf-ts";           // 解析与 SVG，不含 PDF 相关依赖
 *   import { convertToPdf } from "ofd2pdf-ts/pdf";   // 转 PDF
 */
export {
	type ConvertOptions,
	convertOfdToPdf,
	convertToPdf,
	type PdfConvertOptions,
} from "./pdf/pdf";
export {
	type BuiltinFontData,
	type BuiltinFontSource,
	registerBuiltinFont,
	resetBuiltinFont,
} from "./render/builtinFont";
