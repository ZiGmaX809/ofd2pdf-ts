/**
 * 解析过程中各处共用的上下文。
 *
 * 解析器被拆成了很多小函数（读文字、读路径、读资源……），它们都需要两样东西：
 * 包读取器（用来按路径读文件）和告警收集器（用来记录「这里不规范但我忍了」）。
 * 把这两样连同文档入口路径打包成一个对象一路传下去，
 * 而不是用模块级变量——后者在同时解析多份文档时会互相干扰。
 */
import type { WarningCollector } from "../core/warnings";
import type { OfdPackage } from "../package/ofdPackage";
import type { ResourceUseTracker } from "./resourceUse";

export interface ParseContext {
	/** OFD 包读取器 */
	readonly pkg: OfdPackage;
	/** 告警收集器 */
	readonly warnings: WarningCollector;
	/** Document.xml 在包内的路径。大多数相对路径都以它为基准 */
	readonly docFile: string;
	/**
	 * 资源使用登记簿：记录哪些图片 / 字体资源真的被图元引用了。
	 * 「资源文件不在包里」的告警靠它判断该不该报（没被用到的缺文件资源不报，见 resourceUse.ts）
	 */
	readonly resourceUse: ResourceUseTracker;
}
