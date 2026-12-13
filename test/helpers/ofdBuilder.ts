/**
 * 测试辅助：用 jszip 拼一个 OFD 包。
 *
 * 解析层的单元测试不能依赖真实样本（体积大、有版权、换台机器就没有了），
 * 所以在测试里按需拼出一个「最小但结构完整」的 OFD 包：
 * 测试想验证哪种结构，就只写哪种结构，别的都不写。
 */
import JSZip from "jszip";

/** 包里的文件：路径 → 内容（文本或字节） */
export type OfdFiles = Record<string, string | Uint8Array>;

/** 把文件列表打包成 OFD 文件的字节 */
export async function buildOfd(files: OfdFiles): Promise<Uint8Array> {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(files)) {
		zip.file(name, content);
	}
	return zip.generateAsync({ type: "uint8array" });
}

/** XML 文件头 */
export const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** 标准的 OFD 命名空间声明 */
export const OFD_NS = 'xmlns:ofd="http://www.ofdspec.org/2016"';

/** 拼一个最外层的 OFD.xml（只有 DocInfo 与 DocRoot，可追加 Signatures） */
export function ofdXml(
	options: {
		docRoot?: string;
		signatures?: string;
		title?: string;
		author?: string;
		version?: string;
	} = {},
): string {
	const body = [
		`<ofd:OFD ${OFD_NS} Version="${options.version ?? "1.0"}" DocType="OFD">`,
		"<ofd:DocBody>",
		"<ofd:DocInfo>",
		`<ofd:DocID>0123456789abcdef0123456789abcdef</ofd:DocID>`,
		`<ofd:Title>${options.title ?? "测试文档"}</ofd:Title>`,
		options.author ? `<ofd:Author>${options.author}</ofd:Author>` : "",
		"</ofd:DocInfo>",
		`<ofd:DocRoot>${options.docRoot ?? "Doc_0/Document.xml"}</ofd:DocRoot>`,
		options.signatures ? `<ofd:Signatures>${options.signatures}</ofd:Signatures>` : "",
		"</ofd:DocBody>",
		"</ofd:OFD>",
	];
	return XML_HEAD + body.join("");
}

/**
 * 拼一个 Document.xml。
 * @param parts 按顺序放进 Document 元素里的 XML 片段（CommonData、Pages 等）
 */
export function documentXml(...parts: string[]): string {
	return `${XML_HEAD}<ofd:Document ${OFD_NS}>${parts.join("")}</ofd:Document>`;
}

/** 拼 CommonData 里的页面区域 */
export function pageAreaXml(physicalBox = "0 0 210 297"): string {
	return `<ofd:PageArea><ofd:PhysicalBox>${physicalBox}</ofd:PhysicalBox></ofd:PageArea>`;
}

/** 拼一个页面内容文件（根节点 ofd:Page，内容放在 Content > Layer 里） */
export function pageXml(content: string, extra = ""): string {
	return `${XML_HEAD}<ofd:Page ${OFD_NS}>${extra}<ofd:Content><ofd:Layer ID="10">${content}</ofd:Layer></ofd:Content></ofd:Page>`;
}

/** 拼一个资源文件（根节点 ofd:Res） */
export function resXml(content: string, baseLoc = "Res"): string {
	return `${XML_HEAD}<ofd:Res ${OFD_NS} BaseLoc="${baseLoc}">${content}</ofd:Res>`;
}

/** 一个 1×1 像素的 PNG 图片的字节 */
export const PNG_1PX = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);
