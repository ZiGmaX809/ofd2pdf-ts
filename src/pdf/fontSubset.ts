/**
 * 字体裁剪：把一个字体文件缩减到只包含「指定文字」用得到的字形。
 *
 * ## 为什么要裁剪
 *
 * PDF 必须把字体程序嵌进文件。中文动辄几 MB 到十几 MB，一张发票只用到两三百个字，
 * 不裁剪的话每张发票的 PDF 都会有 8 MB 以上；裁剪之后字体部分通常只有几十 KB。
 *
 * ## 为什么自己调 HarfBuzz，而不用 pdf-lib 自带的 subset 选项
 *
 * pdf-lib 的 subset 选项用的是 fontkit 自带的裁剪器，它有两个问题：
 *   1. 处理 CFF 格式的字体（思源黑体、Noto 等开源中文字体几乎都是）会出错；
 *   2. 出错的位置在一个异步回调里，外面的 try/catch 接不住：Node 里会让整个进程退出，
 *      浏览器里则让转换永远不结束。
 * 所以这里改用 HarfBuzz 的裁剪引擎（浏览器排版引擎用的同一套 C++ 库编译成的 wasm），
 * 先把字体裁好，再把裁剪结果原样交给 pdf-lib 嵌入。
 *
 * ## 引擎的加载方式
 *
 * 引擎二进制以 gzip 压缩后存放在 assets/wasm/harfbuzz-subset.wasm.gz（唯一一份，约 270 KB，
 * 由 scripts/embed-harfbuzz-wasm.mjs 生成），只在第一次需要裁剪时按需读取并解压——
 * 不转 PDF、或文档没有文字的项目完全不会加载它。
 * 实例在整个进程里只创建一次，之后反复使用。
 */

/**
 * 构建期常量：当前是否为纯浏览器构建产物（dist/pdf.browser.js）。
 * 为 true 时，所有 `node:*` 动态导入分支会被打包器死代码消除，避免 Vite / Rolldown 等
 * 浏览器打包器报 `Module "node:*" has been externalized for browser compatibility` 警告。
 */
declare const __OFD_BROWSER__: boolean | undefined;

/**
 * 构建期常量：当前是不是「打包后的产物」（dist/ 下的文件）。
 * 直接跑源码时（测试、开发时从 src 导入）它没有定义，所以判断时要配合 typeof，不能直接读。
 * 用途见 loadWasmBytes：把只在源码目录布局下才用得到的资源路径从产物里去掉。
 */
declare const __OFD_BUILT__: boolean | undefined;

/** 判断一段字节是否是 gzip 压缩数据（前两字节魔数 1F 8B） */
function isGzipBytes(bytes: Uint8Array): boolean {
	return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** 用 Web 标准 DecompressionStream 解压 gzip（现代浏览器与 Node 18+ 原生支持） */
async function gunzipWithStream(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const stream = new DecompressionStream("gzip");
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	const writeTask = (async () => {
		await writer.write(new Uint8Array(bytes));
		await writer.close();
	})();
	const readTask = (async () => {
		const chunks: Uint8Array[] = [];
		let totalLength = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			chunks.push(value);
			totalLength += value.byteLength;
		}
		const output = new Uint8Array(totalLength);
		let offset = 0;
		for (const chunk of chunks) {
			output.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return output;
	})();
	const [, output] = await Promise.all([writeTask, readTask]);
	return output;
}

/** 解压 gzip 字节；若已解压（如服务器带 Content-Encoding: gzip 透明解压）则原样返回 */
async function ensureRawWasm(
	bytes: Uint8Array,
	preferNodeZlib: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!isGzipBytes(bytes)) {
		return new Uint8Array(bytes);
	}
	if ((typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) && preferNodeZlib) {
		const { gunzipSync } = await import("node:zlib");
		return new Uint8Array(gunzipSync(bytes));
	}
	if (typeof DecompressionStream === "function") {
		return gunzipWithStream(bytes);
	}
	if (typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) {
		const { gunzipSync } = await import("node:zlib");
		return new Uint8Array(gunzipSync(bytes));
	}
	throw new Error("当前运行环境不支持 DecompressionStream，无法解压 HarfBuzz 裁剪引擎");
}

/** 读取并解压 HarfBuzz 裁剪引擎的 wasm 二进制 */
async function loadWasmBytes(): Promise<Uint8Array<ArrayBuffer>> {
	// CommonJS 产物：没有 import.meta.url，用 __dirname 定位（dist/pdf.cjs → ../assets/wasm/…）
	if ((typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) && typeof __dirname === "string") {
		const { readFile } = await import("node:fs/promises");
		const { join } = await import("node:path");
		for (const relative of [
			"../assets/wasm/harfbuzz-subset.wasm.gz",
			"../../assets/wasm/harfbuzz-subset.wasm.gz",
		]) {
			try {
				const raw = new Uint8Array(await readFile(join(__dirname, relative)));
				return await ensureRawWasm(raw, true);
			} catch {
				// 这个布局下没有，试下一个
			}
		}
		throw new Error("读取 HarfBuzz 裁剪引擎失败：找不到 assets/wasm/harfbuzz-subset.wasm.gz");
	}
	// 字面量写成发布包的相对路径（dist/pdf.js → ../assets/wasm/…），
	// 让浏览器打包器（Vite、webpack）能够静态分析并自动把该资源复制进构建产物
	const distUrl = new URL("../assets/wasm/harfbuzz-subset.wasm.gz", import.meta.url);
	if ((typeof __OFD_BROWSER__ !== "boolean" || !__OFD_BROWSER__) && distUrl.protocol === "file:") {
		const { readFile } = await import("node:fs/promises");
		// 发布包里上面那个文件一定读得到（assets/wasm 随包分发）。只有直接跑源码时才需要换个位置找：
		// 从 src/pdf/fontSubset.ts 看，资源在上两级目录。
		// 这条路径只在源码里存在，所以用构建期常量包起来，让它在产物里整段消失。
		// 不能靠「拼接字符串躲开打包器」：压缩器会把拼好的字符串折回一条完整路径，
		// 打包器（Vite、webpack）看到 new URL 就去找文件，在发布包的上一级找不到，于是告警
		// "doesn't exist at build time"
		const sourceUrl =
			typeof __OFD_BUILT__ !== "boolean"
				? new URL("../../assets/wasm/harfbuzz-subset.wasm.gz", import.meta.url)
				: undefined;
		for (const url of [distUrl, sourceUrl]) {
			if (!url) {
				continue;
			}
			try {
				const raw = new Uint8Array(await readFile(url));
				return await ensureRawWasm(raw, true);
			} catch {
				// 这个布局下没有，试下一个
			}
		}
		throw new Error("读取 HarfBuzz 裁剪引擎失败：找不到 assets/wasm/harfbuzz-subset.wasm.gz");
	}
	const response = await fetch(distUrl);
	if (!response.ok) {
		throw new Error(`读取 HarfBuzz 裁剪引擎失败：HTTP ${response.status}（${distUrl.href}）`);
	}
	const raw = new Uint8Array(await response.arrayBuffer());
	return ensureRawWasm(raw, false);
}

/**
 * 本模块用到的 wasm 导出函数。
 * harfbuzzjs 只给「排版」部分写了类型声明，裁剪部分没有，这里按 HarfBuzz 的 C 接口手工声明。
 * 所有「句柄」都是 wasm 内存里的整数地址。
 */
interface HarfBuzzSubsetEngine {
	/** emscripten 生成的模块初始化函数（执行全局构造），有的构建里没有 */
	_initialize?: () => void;
	/** wasm 的线性内存。裁剪过程中可能扩容，扩容后旧的视图会失效 */
	memory: { buffer: ArrayBuffer };
	malloc(size: number): number;
	free(pointer: number): void;
	/** 用一段内存创建 blob（HarfBuzz 对「一段字节」的封装）。mode 为 2 表示可写 */
	hb_blob_create(
		data: number,
		length: number,
		mode: number,
		userData: number,
		destroy: number,
	): number;
	hb_blob_destroy(blob: number): void;
	/** 取 blob 的数据地址。第二个参数用来接收长度，传 0 表示不要 */
	hb_blob_get_data(blob: number, lengthPointer: number): number;
	hb_blob_get_length(blob: number): number;
	/** 用字体文件的字节创建 face（一个字体）。index 是字体集合里的序号，普通字体为 0 */
	hb_face_create(blob: number, index: number): number;
	hb_face_destroy(face: number): number;
	/** 取 face 的完整字体文件内容。裁剪之后对「子集 face」调它，拿到的就是子集字体 */
	hb_face_reference_blob(face: number): number;
	hb_subset_input_create_or_fail(): number;
	hb_subset_input_destroy(input: number): number;
	/** 设置裁剪选项（按位组合的 HB_SUBSET_FLAGS_*）。要在执行裁剪之前调用 */
	hb_subset_input_set_flags(input: number, flags: number): void;
	/** 取「要保留哪些 Unicode 字符」这个集合的句柄 */
	hb_subset_input_unicode_set(input: number): number;
	hb_set_add(set: number, codePoint: number): void;
	/** 执行裁剪，返回子集字体的 face；返回 0 表示失败 */
	hb_subset_or_fail(face: number, input: number): number;
}

/** HB_MEMORY_MODE_WRITABLE：允许 HarfBuzz 直接修改这块内存（这段内存只给这一次裁剪用） */
const HB_MEMORY_MODE_WRITABLE = 2;

/**
 * HB_SUBSET_FLAGS_NO_HINTING：裁剪时丢掉字体的「提示程序」（fpgm / prep / cvt 以及每个字形里的指令）。
 *
 * 为什么要丢掉：
 *   提示程序是给 TrueType 光栅化器用的「像素对齐」脚本，里面的函数由 fpgm 表统一定义、
 *   由 prep 表和各个字形调用。HarfBuzz 裁剪时会按「用到的函数」精简 fpgm，但它只看得懂
 *   程序的一小部分写法——遇到复杂一点的跳转就整段保留或整段丢掉，结果可能出现
 *   「prep 里调用了 fpgm 里已经被裁掉的函数」。严格的阅读器会发现这种不一致：
 *   pdf.js 会报 "TT: undefined function: 32" 并把整个字体的提示程序判为无效；
 *   个别阅读器可能直接报字体损坏。
 *   丢掉提示程序之后，字形轮廓、字宽、排版表都不受影响，只是小字号下的像素对齐交给阅读器自己处理。
 *
 * 实测：裁剪后剩下的提示程序只影响屏幕上的细微笔画对齐，导出的 PDF 在苹果预览、poppler、
 * pdf.js 里的排版完全一致（见 test/pdf 的字体用例与 samples 的并排比对）。
 */
const HB_SUBSET_FLAGS_NO_HINTING = 1;

/** 引擎实例的创建过程；undefined 表示还没用过（创建失败时会被清掉，下次重新尝试） */
let engine: Promise<HarfBuzzSubsetEngine> | undefined;

/** 加载并初始化 wasm 引擎 */
async function createEngine(): Promise<HarfBuzzSubsetEngine> {
	const wasmBytes = await loadWasmBytes();
	const instantiated = (await WebAssembly.instantiate(wasmBytes)) as
		| WebAssembly.Instance
		| { instance: WebAssembly.Instance };
	// 直接传字节时，运行环境返回的有时就是实例本身、有时外面还包了一层，两种都认
	const instance =
		instantiated instanceof WebAssembly.Instance ? instantiated : instantiated.instance;
	const initialized = instance.exports as unknown as HarfBuzzSubsetEngine;
	initialized._initialize?.();
	return initialized;
}

/** 取引擎实例：第一次调用时创建，之后复用同一个 */
async function getEngine(): Promise<HarfBuzzSubsetEngine> {
	// 把「创建过程」记下来再等待：同时进来的调用会共用同一次创建，不会重复加载 wasm
	const creating = engine ?? createEngine();
	engine = creating;
	try {
		return await creating;
	} catch (error) {
		// 创建失败的结果不缓存，下次调用重新尝试。
		// 如果这期间已经有别的调用发起了新的创建，保留那个新的
		if (engine === creating) {
			engine = undefined;
		}
		throw error;
	}
}

/** 一段文字里出现过的全部 Unicode 码位 */
function codePointsOf(text: string): number[] {
	const codePoints = new Set<number>();
	for (const char of text) {
		codePoints.add(char.codePointAt(0) ?? 0);
	}
	return [...codePoints];
}

/**
 * 把字体文件裁剪到只包含 text 里出现的字符（以及这些字符的字形所依赖的其他字形）。
 *
 * 字体的格式保持不变：TrueType 进 TrueType 出，OpenType / CFF 进 OpenType 出。
 * 裁剪还会保留排版表里与这些字形相关的部分，所以字体自带的字符宽度、字距等信息仍然可用。
 *
 * @param font 单个字体的 TTF / OTF 文件内容（不支持 .ttc 字体集合）
 * @param text 这个字体要显示的全部文字
 * @returns 裁剪后的字体文件内容
 * @throws Error 运行环境不支持 WebAssembly、字体文件损坏、或者不是单个字体的文件
 */
export async function subsetFont(font: Uint8Array, text: string): Promise<Uint8Array> {
	const hb = await getEngine();
	// wasm 的内存可能在任意一次调用之后扩容，扩容会让之前拿到的视图失效，所以每次读写内存前都重新取
	const heap = (): Uint8Array => new Uint8Array(hb.memory.buffer);

	const fontPointer = hb.malloc(font.byteLength);
	if (fontPointer === 0) {
		throw new Error("HarfBuzz 分配内存失败");
	}
	try {
		// 1. 把字体内容拷进 wasm 内存，包成 blob，再用它创建 face。
		//    face 创建之后会自己持有 blob 的引用，所以「我们自己这一份引用」可以立即放掉
		heap().set(font, fontPointer);
		const blob = hb.hb_blob_create(fontPointer, font.byteLength, HB_MEMORY_MODE_WRITABLE, 0, 0);
		const face = hb.hb_face_create(blob, 0);
		hb.hb_blob_destroy(blob);
		if (face === 0) {
			throw new Error("HarfBuzz 无法打开这个字体（文件可能已损坏）");
		}

		let result: Uint8Array | undefined;
		try {
			// 2. 说明要保留哪些字符，然后执行裁剪
			const input = hb.hb_subset_input_create_or_fail();
			if (input === 0) {
				throw new Error("HarfBuzz 无法创建裁剪任务");
			}
			let subsetFace = 0;
			try {
				hb.hb_subset_input_set_flags(input, HB_SUBSET_FLAGS_NO_HINTING);
				const unicodes = hb.hb_subset_input_unicode_set(input);
				for (const codePoint of codePointsOf(text)) {
					hb.hb_set_add(unicodes, codePoint);
				}
				subsetFace = hb.hb_subset_or_fail(face, input);
			} finally {
				hb.hb_subset_input_destroy(input);
			}
			if (subsetFace === 0) {
				throw new Error(
					"HarfBuzz 无法裁剪这个字体（文件可能已损坏，或者不是单个字体的 TTF / OTF 文件）",
				);
			}

			// 3. 把结果从 wasm 内存里拷出来。
			//    子集 face 有自己的 blob（新分配的内存），用完之后要把 face 和 blob 都放掉
			try {
				const resultBlob = hb.hb_face_reference_blob(subsetFace);
				const length = hb.hb_blob_get_length(resultBlob);
				const offset = hb.hb_blob_get_data(resultBlob, 0);
				// slice 会复制出一份独立的内存，之后释放 wasm 里的对象不会影响它
				result = heap().slice(offset, offset + length);
				hb.hb_blob_destroy(resultBlob);
			} finally {
				hb.hb_face_destroy(subsetFace);
			}
		} finally {
			hb.hb_face_destroy(face);
		}
		if (!result || result.byteLength === 0) {
			throw new Error("HarfBuzz 裁剪出了空的字体");
		}
		return result;
	} finally {
		// 4. 这块内存被最初的 face 引用着，所以必须等 face 销毁之后才能释放
		hb.free(fontPointer);
	}
}
