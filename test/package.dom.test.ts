/**
 * 在「浏览器环境」下再跑一遍 XML 解析用例。
 *
 * 文件顶部的注释指定 vitest 用 happy-dom 提供全局的 DOMParser，
 * 这样 src/package/xmlParser.ts 会走浏览器分支（内置 DOMParser），而不是 Node 的 @xmldom/xmldom。
 */
// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { registerXmlParseSuite } from "./helpers/xmlParseSuite";

describe("XML 解析（浏览器环境，内置 DOMParser）", () => {
	it("当前环境确实提供了内置 DOMParser（否则这组用例测的就不是浏览器分支）", () => {
		expect(typeof globalThis.DOMParser).toBe("function");
	});

	registerXmlParseSuite();
});
