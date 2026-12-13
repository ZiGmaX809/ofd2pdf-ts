/**
 * XML 解析的用例集。
 *
 * XML 解析器在不同环境下走的是不同实现：
 *   - 浏览器：内置的 DOMParser；
 *   - Node：@xmldom/xmldom。
 * 两个实现对「不规范的 XML」容忍程度不一样，所以同一组用例要在两种环境下各跑一遍：
 * test/package.test.ts（Node 环境）和 test/package.dom.test.ts（happy-dom 模拟浏览器环境）。
 */
import { describe, expect, it } from "vitest";
import { isOfdError, OfdErrorCode } from "../../src/core/errors";
import { parseXml, repairXmlText, tryParseXml } from "../../src/package/xmlParser";

export function registerXmlParseSuite(): void {
	describe("XML 解析（容错）", () => {
		it("标准命名空间：元素名去掉前缀，xmlns 不算属性", async () => {
			const root = await parseXml(
				'<?xml version="1.0" encoding="UTF-8"?>' +
					'<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" DocType="OFD" xsi:schemaLocation="http://www.ofdspec.org/2016 ofd.xsd">' +
					"<ofd:CommonData><ofd:MaxUnitID>10</ofd:MaxUnitID></ofd:CommonData></ofd:Document>",
				"Document.xml",
			);
			expect(root.name).toBe("Document");
			expect(root.attr("DocType")).toBe("OFD");
			expect(root.attr("xmlns")).toBeUndefined();
			expect(root.attr("xmlns:ofd")).toBeUndefined();
			// 属性名同样只保留本地名
			expect(root.attr("schemaLocation")).toBe("http://www.ofdspec.org/2016 ofd.xsd");
			expect(root.child("CommonData")?.textOf("MaxUnitID")).toBe("10");
		});

		it("TextCode 的空白与空格原样保留，CDATA 也算文本", async () => {
			const root = await parseXml(
				'<Page><TextCode X="0">  A B  </TextCode><Note><![CDATA[<特殊>字符]]></Note></Page>',
				"Content.xml",
			);
			expect(root.child("TextCode")?.text).toBe("  A B  ");
			expect(root.child("Note")?.text).toBe("<特殊>字符");
		});

		it("用了 ofd: 前缀却没声明命名空间：自动补上后解析成功", async () => {
			const result = await tryParseXml(
				'<ofd:OFD DocType="OFD" Version="1.0"><ofd:DocBody/></ofd:OFD>',
			);
			expect(result.root?.name).toBe("OFD");
			expect(result.repaired).toBe(true);
		});

		it("开头混入空白 / BOM 字符、正文含非法控制字符：修复后解析成功", async () => {
			const source =
				'  \uFEFF<?xml version="1.0"?><ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">A\u0001B</ofd:Page>';
			expect(repairXmlText(source)).toBe(
				'<?xml version="1.0"?><ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">AB</ofd:Page>',
			);
			const result = await tryParseXml(source);
			expect(result.root?.text).toBe("AB");
			expect(result.repaired).toBe(true);
		});

		it("标签结构损坏：返回错误原因而不是抛异常", async () => {
			const result = await tryParseXml("<ofd:Page><ofd:Path></ofd:Page>");
			expect(result.root).toBeUndefined();
			expect(result.error).toBeTruthy();
		});

		it("命名空间写错（少了年份）、前缀不是 ofd、属性带前缀：照样能读", async () => {
			const result = await tryParseXml(
				'<o:Page xmlns:o="http://www.ofdspec.org"><o:TextObject o:ID="3"><o:Fill>false</o:Fill></o:TextObject></o:Page>',
			);
			expect(result.root?.name).toBe("Page");
			const textObject = result.root?.child("TextObject");
			expect(textObject?.attr("ID")).toBe("3");
			expect(textObject?.textOf("Fill")).toBe("false");
		});

		it("parseXml 失败时抛出的错误带有文件路径", async () => {
			const error = await parseXml("<broken>", "Doc_0/Pages/Page_0/Content.xml").catch(
				(e: unknown) => e,
			);
			expect(isOfdError(error)).toBe(true);
			if (isOfdError(error)) {
				expect(error.code).toBe(OfdErrorCode.MalformedXml);
				expect(error.path).toBe("Doc_0/Pages/Page_0/Content.xml");
			}
		});

		it("元素顺序与嵌套层级保持原样，深层子元素也能取到", async () => {
			const root = await parseXml(
				'<Page><Content><Layer ID="1"><TextObject ID="2"><Fill>true</Fill><TextCode X="0" Y="1">甲</TextCode></TextObject><PathObject ID="3"/></Layer></Content></Page>',
				"Content.xml",
			);
			const layer = root.child("Content")?.child("Layer");
			expect(layer?.attr("ID")).toBe("1");
			expect(layer?.all("TextObject")).toHaveLength(1);
			expect(layer?.all("PathObject")[0]?.attr("ID")).toBe("3");
			expect(layer?.find("TextCode")?.text).toBe("甲");
			expect(layer?.find("TextCode")?.attr("X")).toBe("0");
		});
	});
}
