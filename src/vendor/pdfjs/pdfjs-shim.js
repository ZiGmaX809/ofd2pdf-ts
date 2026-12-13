/* !
 * pdf.js 内部工具函数的精简版（只保留 JBIG2 / CCITT 解码器用到的符号）。
 *
 * 上游实现取自 Mozilla pdf.js tag 4.10.38（src/shared/util.js 与 src/core/core_utils.js，
 * Apache-2.0 许可证）。与上游的差异：
 *   - info 由上游的「带时间戳、按 verbosity 打日志」简化为空操作——解析图片时
 *     不需要往调用方的控制台里刷 pdf.js 的调试输出；
 *   - shadow 去掉了上游仅在测试构建里生效的 assert；
 *   - 其余符号与上游逐字一致。
 */

/** 上游的日志函数：图片解码过程中它只输出调试信息，这里不打印（避免污染调用方的控制台） */
const info = () => {};

/** 上游用来把属性「冻结」到对象上并返回值（缓存模式） */
function shadow(obj, prop, value) {
	Object.defineProperty(obj, prop, {
		value,
		enumerable: true,
		configurable: true,
		writable: false,
	});
	return value;
}

/**
 * 上游所有自定义异常的基类（带 name 字段的 Error）。
 * 注意必须写成 function：下面的 `prototype = new Error()` 赋值只对函数有效，
 * 写成 class 的话 prototype 是只读的，运行时会报错。
 */
function BaseException(message, name) {
	this.message = message;
	this.name = name;
}
BaseException.prototype = new Error();
BaseException.constructor = BaseException;

/** 数据格式与预期不符时抛出（CCITT 解码器用它报告坏数据） */
class FormatError extends BaseException {
	constructor(msg) {
		super(msg, "FormatError");
	}
}

/** 对数（向上取整）。x <= 0 时返回 0（上游语义：只在「需要多少位」的估算里使用） */
function log2(x) {
	if (x <= 0) {
		return 0;
	}
	return Math.ceil(Math.log2(x));
}

const MAX_INT_32 = 2 ** 31 - 1;
const MIN_INT_32 = -(2 ** 31);

/** 读一个大端有符号 8 位整数 */
function readInt8(data, offset) {
	return (data[offset] << 24) >> 24;
}

/** 读一个大端 16 位无符号整数 */
function readUint16(data, offset) {
	return (data[offset] << 8) | data[offset + 1];
}

/** 读一个大端 32 位无符号整数 */
function readUint32(data, offset) {
	return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

export { BaseException, FormatError, MAX_INT_32, MIN_INT_32, info, log2, readInt8, readUint16, readUint32, shadow };
