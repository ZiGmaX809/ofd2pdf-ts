/**
 * 文字提取的单元测试。
 */
import { describe, expect, it } from "vitest";
import { parseOfd } from "../src/parse/parser";
import { documentText, pageText, pageTextItems } from "../src/text/extract";
import {
	buildOfd,
	documentXml,
	OFD_NS,
	ofdXml,
	pageAreaXml,
	pageXml,
	XML_HEAD,
} from "./helpers/ofdBuilder";

/** 一页正文 + 一个背景模板页 + 一条注释的文档 */
const FILES = {
	"OFD.xml": ofdXml(),
	"Doc_0/Document.xml": documentXml(
		`<ofd:CommonData><ofd:TemplatePage ID="5" BaseLoc="Tpls/Tpl.xml"/>${pageAreaXml()}<ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>`,
		'<ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/><ofd:Page ID="2" BaseLoc="Pages/Page_1/Content.xml"/></ofd:Pages>',
		"<ofd:Annotations>Annotations.xml</ofd:Annotations>",
	),
	"Doc_0/PublicRes.xml": `<ofd:Res ${OFD_NS}><ofd:Fonts><ofd:Font ID="5" FontName="宋体"/></ofd:Fonts></ofd:Res>`,
	"Doc_0/Tpls/Tpl.xml": pageXml(
		'<ofd:TextObject ID="11" Boundary="20 20 100 10" Font="5" Size="5"><ofd:FillColor Value="255 0 0"/><ofd:TextCode X="0" Y="8">模板页水印</ofd:TextCode></ofd:TextObject>',
	),
	"Doc_0/Pages/Page_0/Content.xml": pageXml(
		`<ofd:TextObject ID="40" Boundary="10 20 100 10" Font="5" Size="5"><ofd:TextCode X="0" Y="8" DeltaX="5 5">第一行</ofd:TextCode></ofd:TextObject>` +
			'<ofd:PathObject ID="41" Boundary="0 0 10 10" Stroke="true"><ofd:AbbreviatedData>M 0 0 L 1 1</ofd:AbbreviatedData></ofd:PathObject>' +
			'<ofd:TextObject ID="42" Boundary="10 40 100 10" Font="5" Size="5"><ofd:FillColor Value="0 0 0"/><ofd:TextCode X="0" Y="8">第二行</ofd:TextCode></ofd:TextObject>',
		'<ofd:Template TemplateID="5" ZOrder="Background"/>',
	),
	"Doc_0/Pages/Page_1/Content.xml": pageXml(
		'<ofd:TextObject ID="50" Boundary="0 0 100 10" Font="5" Size="5"><ofd:TextCode X="0" Y="8">第二页</ofd:TextCode></ofd:TextObject>',
	),
	"Doc_0/Annotations.xml": `${XML_HEAD}<ofd:Annotations ${OFD_NS}><ofd:Page PageID="1"><ofd:FileLoc>Annots/Page_0.xml</ofd:FileLoc></ofd:Page></ofd:Annotations>`,
	"Doc_0/Annots/Page_0.xml": `${XML_HEAD}<ofd:PageAnnot ${OFD_NS}><ofd:Annot Type="Watermark" ID="60"><ofd:Appearance Boundary="0 0 210 297"><ofd:TextObject ID="61" Boundary="0 0 100 10" Font="5" Size="10"><ofd:FillColor Value="255 0 0"/><ofd:TextCode X="0" Y="8">注释文字</ofd:TextCode></ofd:TextObject></ofd:Appearance></ofd:Annot></ofd:PageAnnot>`,
};

describe("文字提取", () => {
	it("pageTextItems：按绘制顺序取每段文字，坐标换算到页面空间", async () => {
		const doc = await parseOfd(await buildOfd(FILES));
		const items = await pageTextItems(doc, doc.pages[0] as never);
		// 背景模板页在最前，注释在正文之后
		expect(items.map((item) => [item.source, item.text])).toEqual([
			["template", "模板页水印"],
			["content", "第一行"],
			["content", "第二行"],
			["annotation", "注释文字"],
		]);
		// 第一个正文段：Boundary(10,20) + 字位(0,8)，字号 5
		const first = items[1] as (typeof items)[number];
		expect(first.objectId).toBe("40");
		expect(first.x).toBeCloseTo(10);
		expect(first.y).toBeCloseTo(28);
		expect(first.fontSize).toBe(5);
		expect(first.fontName).toBe("宋体");
		expect(first.pageIndex).toBe(0);
		expect(first.pageId).toBe("1");
		// 路径不产生文字
		expect(items.some((item) => item.objectId === "41")).toBe(false);
		// 注释文字的坐标带外观 Boundary 的偏移
		const annot = items.at(-1) as (typeof items)[number];
		expect(annot.x).toBe(0);
		expect(annot.y).toBe(8);
		doc.dispose();
	});

	it("pageText：纯文本按段拼接", async () => {
		const doc = await parseOfd(await buildOfd(FILES));
		expect(await pageText(doc, doc.pages[0] as never)).toBe("模板页水印\n第一行\n第二行\n注释文字");
		expect(await pageText(doc, doc.pages[1] as never)).toBe("第二页");
		doc.dispose();
	});

	it("options 会传递给绘制指令：annotations: false 排除注释文字", async () => {
		const doc = await parseOfd(await buildOfd(FILES));
		const text = await pageText(doc, doc.pages[0] as never, {
			annotations: false,
			templates: false,
		});
		expect(text).toBe("第一行\n第二行");
		doc.dispose();
	});

	it("documentText：与页面对应的字符串数组", async () => {
		const doc = await parseOfd(await buildOfd(FILES));
		const texts = await documentText(doc);
		expect(texts.length).toBe(2);
		expect(texts[0]).toContain("第一行");
		expect(texts[1]).toBe("第二页");
		doc.dispose();
	});
});
