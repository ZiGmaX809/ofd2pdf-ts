/**
 * 签章的解析：读取签章清单、每个签章的 Signature.xml，以及二进制的签章数据。
 *
 * 相关文件的结构：
 *
 *   OFD.xml
 *     └─ DocBody/Signatures → 签章清单 Signatures.xml
 *                           └─ Signature（ID、Type、BaseLoc）→ Signature.xml
 *                                                                  ├─ SignedValue      → SignedValue.dat（二进制签章数据）
 *                                                                  └─ SignedInfo
 *                                                                      ├─ Provider、SignatureMethod、SignatureDateTime
 *                                                                      ├─ References > Reference（FileRef、CheckValue）
 *                                                                      ├─ StampAnnot（Boundary、PageRef、Clip）  印章盖在哪
 *                                                                      └─ Seal > BaseLoc → Seal.esl（单独存放的印章）
 *
 * 印章画面在二进制签章数据里（见 src/ses/signature.ts），有两种形态：
 *   - 位图（PNG / JPEG 等）；
 *   - 一个嵌套的小 OFD 文件，印章是用矢量图画在它的第 0 页上的（税务发票的「监制章」就是这种）。
 *
 * 本模块只负责「读出来」，不验证签名的有效性。
 */
import { compact } from "../core/object";
import { OfdWarningCode } from "../core/warnings";
import type { OfdDocument } from "../model/document";
import type { OfdSealAppearance, OfdSealPlacement, OfdSignature } from "../model/types";
import { resolveLocDetailed } from "../package/locate";
import type { XmlElement } from "../package/xmlElement";
import { parseSesSignature, type SealPicture, type SesSignatureInfo } from "../ses/signature";
import { parseX509Certificate, type X509CertificateInfo } from "../ses/x509";
import { nonEmpty, toBox } from "./common";
import type { ParseContext } from "./context";

/** 解析签章时需要的外部能力 */
export interface SignatureDeps {
	/** 解析「嵌套 OFD 形式」的印章文档。由总装入口提供，避免这里与它互相 import */
	parseNestedOfd: (bytes: Uint8Array) => Promise<OfdDocument | undefined>;
}

/** 有印章画面、但签章信息里没有写摆放位置的签章（位置可能记录在别处，例如 Stamp 类型的注释） */
export interface UnplacedSeal {
	readonly signature: OfdSignature;
	readonly appearance: OfdSealAppearance;
}

/** 签章解析结果 */
export interface SignatureLoadResult {
	readonly signatures: readonly OfdSignature[];
	/** 按页面 ID 归类的印章摆放位置 */
	readonly sealsByPage: ReadonlyMap<string, readonly OfdSealPlacement[]>;
	/** 摆放位置没有写页面 ID 的印章（调用方通常把它们归到第一页） */
	readonly sealsWithoutPage: readonly OfdSealPlacement[];
	readonly unplaced: readonly UnplacedSeal[];
}

/** 把签章数据里的印章画面换算成模型里的印章外观 */
function toAppearance(picture: SealPicture, deps: SignatureDeps): OfdSealAppearance {
	if (picture.format === "ofd") {
		// 嵌套的 OFD 只在真正需要显示印章时才解析，而且只解析一次
		let cached: Promise<OfdDocument | undefined> | undefined;
		return {
			kind: "ofd",
			bytes: picture.data,
			loadDocument: () => {
				cached ??= deps.parseNestedOfd(picture.data);
				return cached;
			},
		};
	}
	return { kind: "bitmap", format: picture.format, bytes: picture.data };
}

/**
 * 读取并解析一份二进制签章数据（SignedValue.dat 或 Seal.esl）。
 * @returns 成功时 info 是解析结果；文件缺失、读不出来或数据不是预期结构时 info 为空，error 说明原因
 */
async function readSes(
	ctx: ParseContext,
	loc: string,
	fromFile: string,
): Promise<{ info: SesSignatureInfo | undefined; error: string | undefined }> {
	const located = resolveLocDetailed(ctx.pkg, fromFile, loc);
	if (!located) {
		const message = `找不到签章数据文件：${loc}`;
		ctx.warnings.add(OfdWarningCode.MissingFile, message, { path: fromFile });
		return { info: undefined, error: message };
	}
	const bytes = await ctx.pkg.readBytes(located.resolved.name).catch(() => undefined);
	if (!bytes) {
		const message = `签章数据文件无法读取：${loc}`;
		ctx.warnings.add(OfdWarningCode.SignatureParseFailed, message, { path: located.resolved.name });
		return { info: undefined, error: message };
	}
	const info = parseSesSignature(bytes);
	if (info.error) {
		ctx.warnings.add(
			OfdWarningCode.SignatureParseFailed,
			`签章数据不是预期的结构，已忽略其中的印章和证书信息：${info.error}`,
			{ path: located.resolved.name },
		);
		return { info: undefined, error: info.error };
	}
	return { info, error: undefined };
}

/** 解析一个 Signature.xml 文件 */
async function parseSignatureFile(
	ctx: ParseContext,
	entry: {
		readonly id: string | undefined;
		readonly type: string | undefined;
		readonly file: string;
	},
): Promise<OfdSignature> {
	const { file } = entry;
	const base: OfdSignature = compact({
		id: entry.id,
		type: entry.type,
		file,
		references: [],
		stampAnnots: [],
	});
	const result = await ctx.pkg.tryReadXml(file);
	if (!result) {
		const message = "Signature.xml 无法读取或解析失败";
		ctx.warnings.add(OfdWarningCode.SignatureParseFailed, message, { path: file });
		return { ...base, sealError: message };
	}
	const root = result.root;
	// 个别文件没有 SignedInfo 这一层，字段直接挂在根节点下，所以取不到就退回到根节点
	const infoEl = root.child("SignedInfo") ?? root;

	const providerEl = infoEl.child("Provider");
	const provider = providerEl
		? compact({
				name:
					nonEmpty(providerEl.attr("ProviderName")) ??
					nonEmpty(providerEl.child("ProviderName")?.text),
				company:
					nonEmpty(providerEl.attr("Company")) ?? nonEmpty(providerEl.child("Company")?.text),
				version:
					nonEmpty(providerEl.attr("Version")) ?? nonEmpty(providerEl.child("Version")?.text),
			})
		: undefined;

	const referencesEl = infoEl.child("References");
	const references = (referencesEl?.all("Reference") ?? []).map((refEl) =>
		compact({
			id: nonEmpty(refEl.attr("ID")),
			fileRef: nonEmpty(refEl.attr("FileRef")),
			checkValue: nonEmpty(refEl.child("CheckValue")?.text),
		}),
	);

	// StampAnnot 正常在 SignedInfo 下；用 findAll 是为了兼容把它写在别处的文件
	const stampAnnots = root.findAll("StampAnnot").map((stampEl) =>
		compact({
			id: nonEmpty(stampEl.attr("ID")),
			boundary: toBox(stampEl.attr("Boundary")),
			pageRef: nonEmpty(stampEl.attr("PageRef")) ?? nonEmpty(stampEl.attr("PageID")),
			clip: toBox(stampEl.attr("Clip")),
		}),
	);

	const signedValueLoc = nonEmpty(root.child("SignedValue")?.text);
	const sealLoc = nonEmpty(infoEl.child("Seal")?.child("BaseLoc")?.text);

	// ---- 二进制签章数据 ----
	let seal: SesSignatureInfo | undefined;
	let sealError: string | undefined;
	if (signedValueLoc) {
		const ses = await readSes(ctx, signedValueLoc, file);
		seal = ses.info;
		sealError = ses.error;
	}
	// 印章单独存成文件（Seal.esl）时：签章数据里没有画面就用它，有就只补充缺的字段
	if (sealLoc && !seal?.picture) {
		const ses = await readSes(ctx, sealLoc, file);
		if (!seal) {
			seal = ses.info;
		} else if (ses.info?.picture) {
			seal = compact({
				...seal,
				kind: "seal" as const,
				picture: ses.info.picture,
				sealName: seal.sealName ?? ses.info.sealName,
				sealId: seal.sealId ?? ses.info.sealId,
			});
		}
		sealError ??= ses.error;
	}

	const certificates: X509CertificateInfo[] = [];
	for (const cert of seal?.certificates ?? []) {
		const parsed = parseX509Certificate(cert);
		if (parsed) {
			certificates.push(parsed);
		}
	}

	return compact({
		...base,
		signedValueLoc,
		provider,
		signatureMethod: nonEmpty(infoEl.child("SignatureMethod")?.text),
		signatureDateTime: nonEmpty(infoEl.child("SignatureDateTime")?.text),
		checkMethod: nonEmpty(referencesEl?.attr("CheckMethod")),
		references,
		stampAnnots,
		sealLoc,
		seal,
		certificates: certificates.length > 0 ? certificates : undefined,
		sealError,
	});
}

/**
 * 读取文档里的全部签章，并整理出印章的摆放位置。
 * @param ofdFile OFD.xml 的路径
 * @param ofdRoot OFD.xml 的根元素
 */
export async function loadSignatures(
	ctx: ParseContext,
	ofdFile: string,
	ofdRoot: XmlElement,
	deps: SignatureDeps,
): Promise<SignatureLoadResult> {
	const signatures: OfdSignature[] = [];
	const sealsByPage = new Map<string, OfdSealPlacement[]>();
	const sealsWithoutPage: OfdSealPlacement[] = [];
	const unplaced: UnplacedSeal[] = [];
	const empty: SignatureLoadResult = { signatures, sealsByPage, sealsWithoutPage, unplaced };

	const signaturesLoc = nonEmpty(ofdRoot.child("DocBody")?.child("Signatures")?.text);
	if (!signaturesLoc) {
		return empty;
	}
	const located = resolveLocDetailed(ctx.pkg, ofdFile, signaturesLoc);
	if (!located) {
		ctx.warnings.add(OfdWarningCode.MissingFile, `找不到签章清单文件：${signaturesLoc}`, {
			path: ofdFile,
		});
		return empty;
	}
	const listFile = located.resolved.name;
	const listResult = await ctx.pkg.tryReadXml(listFile);
	if (!listResult) {
		ctx.warnings.add(OfdWarningCode.SignatureParseFailed, `签章清单无法读取或解析失败`, {
			path: listFile,
		});
		return empty;
	}

	for (const sigEl of listResult.root.findAll("Signature")) {
		const baseLoc = nonEmpty(sigEl.attr("BaseLoc"));
		if (!baseLoc) {
			ctx.warnings.add(
				OfdWarningCode.NonStandard,
				`签章清单里有一个 Signature 没有写 BaseLoc，已跳过`,
				{
					path: listFile,
				},
			);
			continue;
		}
		const target = resolveLocDetailed(ctx.pkg, listFile, baseLoc);
		if (!target) {
			ctx.warnings.add(OfdWarningCode.MissingFile, `找不到签章文件：${baseLoc}`, {
				path: listFile,
			});
			continue;
		}
		signatures.push(
			await parseSignatureFile(ctx, {
				id: nonEmpty(sigEl.attr("ID")),
				type: nonEmpty(sigEl.attr("Type")),
				file: target.resolved.name,
			}),
		);
	}

	// ---- 整理印章的摆放位置 ----
	const addPlacement = (
		signature: OfdSignature,
		pageId: string | undefined,
		placement: Omit<OfdSealPlacement, "signature">,
	): void => {
		const full: OfdSealPlacement = compact({ ...placement, signature });
		if (!pageId) {
			sealsWithoutPage.push(full);
			return;
		}
		const list = sealsByPage.get(pageId);
		if (list) {
			list.push(full);
		} else {
			sealsByPage.set(pageId, [full]);
		}
	};

	for (const signature of signatures) {
		const picture = signature.seal?.picture;
		if (!picture) {
			continue;
		}
		const appearance = toAppearance(picture, deps);
		let stamps = signature.stampAnnots;
		// 签章信息里没写摆放位置：国标写法是把它写在嵌套 OFD 印章文档的 Document.xml 里
		if (stamps.length === 0 && appearance.kind === "ofd") {
			const nested = await appearance.loadDocument();
			stamps = nested?.stampAnnots ?? [];
		}
		if (stamps.length === 0) {
			unplaced.push({ signature, appearance });
			continue;
		}
		for (const stamp of stamps) {
			addPlacement(
				signature,
				stamp.pageRef,
				compact({
					id: stamp.id,
					pageId: stamp.pageRef,
					boundary: stamp.boundary,
					clip: stamp.clip,
					appearance,
				}),
			);
		}
	}
	return { signatures, sealsByPage, sealsWithoutPage, unplaced };
}
