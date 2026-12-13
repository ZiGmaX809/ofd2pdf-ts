/**
 * 错误码常量。
 *
 * 用「常量对象 + 派生类型」而不是 enum，原因有两个：
 *   1. enum 是运行时对象，打包后无法被 tree-shaking 摇掉；常量对象配合 `as const` 是纯值。
 *   2. 调用方可以用 `error.code === OfdErrorCode.MissingEntry` 精确分流，
 *      不必去匹配容易被改动的中文错误文案。
 */
export const OfdErrorCode = {
	/** 传入的数据不是合法的 ZIP 包（OFD 本质是一个 zip） */
	InvalidPackage: "INVALID_PACKAGE",
	/** 包里缺少必需文件，例如 OFD.xml、Document.xml */
	MissingEntry: "MISSING_ENTRY",
	/** XML 文本不是良构的，解析器无法读取 */
	MalformedXml: "MALFORMED_XML",
	/** 标准规定必选的字段在文件里缺失或无法解析 */
	MissingRequiredField: "MISSING_REQUIRED_FIELD",
	/** 文件声明的 OFD 版本号不被当前库支持 */
	UnsupportedVersion: "UNSUPPORTED_VERSION",
	/** 文件里用到了当前库暂不支持的特性（例如某种图像格式） */
	UnsupportedFeature: "UNSUPPORTED_FEATURE",
	/** 调用方传参不合法，例如页码越界 */
	InvalidArgument: "INVALID_ARGUMENT",
	/** 当前运行环境不具备所需能力，例如在 Node 里调用需要 document.fonts 的接口 */
	UnsupportedEnvironment: "UNSUPPORTED_ENVIRONMENT",
	/** ZIP 条目被加密，没有密码无法读取 */
	EncryptedEntry: "ENCRYPTED_ENTRY",
} as const;

/** 所有错误码的联合类型 */
export type OfdErrorCode = (typeof OfdErrorCode)[keyof typeof OfdErrorCode];

/** OfdError 构造选项 */
export interface OfdErrorOptions {
	/** 导致本次错误的底层异常，便于链路排查 */
	readonly cause?: unknown;
	/** 出错的包内路径（例如 Doc_0/Document.xml），方便定位问题文件 */
	readonly path?: string;
}

/**
 * OFD 库统一抛出的错误类型。
 *
 * 设计约定（与原 liteofd 的「全部 catch 后 console.log」相反）：
 *   - 致命问题（文件根本不是 OFD、入口文件缺失）→ 抛出 OfdError，调用方必须处理；
 *   - 局部问题（某一页某个图元数据不规范）→ 不抛异常，转为 OfdWarning 收集到文档对象上，
 *     保证「一个坏图元不至于让整份文档打不开」。
 */
export class OfdError extends Error {
	/** 机器可读的错误码 */
	readonly code: OfdErrorCode;
	/** 与错误相关的包内路径，没有则为 undefined */
	readonly path: string | undefined;

	constructor(code: OfdErrorCode, message: string, options: OfdErrorOptions = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		// 维护正确的原型链：有些打包器会把 class 编译成 ES5 函数，导致 instanceof 失效
		this.name = "OfdError";
		this.code = code;
		this.path = options.path;
		Object.setPrototypeOf(this, new.target.prototype);
	}
}

/** 类型守卫：判断任意值是不是 OfdError */
export function isOfdError(value: unknown): value is OfdError {
	return value instanceof OfdError;
}
