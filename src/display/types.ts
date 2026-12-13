/**
 * 绘制指令（Display List）的类型。
 *
 * ## 这一层是干什么的
 *
 * 解析层（src/parse）产出的文档模型是「XML 的忠实翻译」：图元上记的是 DrawParam 的 ID、
 * 颜色是「值 + 颜色空间 ID」、坐标在各自的内部坐标系里、样式还要沿「就近原则」去查。
 * 而 SVG、PDF 两个渲染后端真正需要的是「画什么、画在哪、用什么颜色」。
 *
 * 绘制指令就是这两者之间的中间层：把资源解析好、样式确定下来、坐标统一换算好，
 * 形成一串自包含的绘制指令。后端只需要面对这几种指令，不用再懂 OFD。
 * 好处是：
 *   - 「就近原则」「CTM 变换」「裁剪坐标约定」这些容易出错的规则只在一个地方实现一次；
 *   - 新增一个渲染后端（比如 Canvas、WebGL）只需要实现几种指令的绘制；
 *   - 文本提取等非渲染功能也可以直接复用它算好的坐标。
 *
 * ## 坐标约定
 *
 * 除了文字，所有几何都在「页面空间」里：原点在页面左上角，x 向右，y 向下，单位毫米。
 *   - 路径：指令里的坐标已经是页面坐标（椭圆弧已展开成三次贝塞尔曲线）；
 *   - 图片：用 matrix 把「单位正方形」(0,0)~(1,1) 映射到页面上的位置；
 *   - 渐变：起止点、半径都是页面坐标；
 *   - 裁剪：裁剪形状的坐标是页面坐标。
 *
 * 文字是例外：字形的轮廓来自字体文件，本库没有字体引擎，无法把字形坐标预先变换，
 * 所以文字指令保留「对象空间」里的字符位置，并带上一个 matrix（对象空间 → 页面空间），
 * 字号、描边宽度也是对象空间里的大小，由后端用变换把它画到页面上。
 * 除此之外没有任何嵌套的变换：分组（GroupOp）只是把指令归拢到同一个裁剪区域下。
 * 唯一的另一个例外是图案填充的平铺单元（见 PatternPaint）。
 */
import type { Rgba } from "../core/color";
import type { Matrix } from "../core/matrix";
import type { PathCommand } from "../core/path";
import type { SniffedFormat } from "../core/sniff";
import type { Point } from "../core/values";
import type {
	FillRule,
	LineCap,
	LineJoin,
	OfdFontResource,
	OfdImageObject,
	OfdMediaResource,
	PatternReflectMethod,
	ShadingMapType,
	TextDirection,
} from "../model/types";

// ---------------------------------------------------------------------------
// 裁剪
// ---------------------------------------------------------------------------

/** 一个裁剪形状：一组闭合的子路径（页面坐标） */
export interface ClipShape {
	readonly commands: readonly PathCommand[];
}

/**
 * 一个裁剪区域。OFD 里每个 Clip 元素对应一个区域，区域内的多个 Area 取「并集」；
 * 一条绘制指令上如果有多个区域，取它们的「交集」。
 */
export interface ClipRegion {
	readonly shapes: readonly ClipShape[];
}

// ---------------------------------------------------------------------------
// 填充方式
// ---------------------------------------------------------------------------

/** 渐变里的一个色标：position 取值 0~1 */
export interface ShadingStop {
	readonly position: number;
	readonly rgba: Rgba;
}

/** 纯色 */
export interface ColorPaint {
	readonly kind: "color";
	readonly rgba: Rgba;
}

/** 轴向渐变。起止点是页面坐标 */
export interface AxialPaint {
	readonly kind: "axial";
	readonly stops: readonly ShadingStop[];
	readonly start: Point;
	readonly end: Point;
	readonly mapType: ShadingMapType;
	readonly mapUnit: number;
	/** 按位取值：1 = 起点一侧延伸，2 = 终点一侧延伸，3 = 两侧都延伸 */
	readonly extend: number;
}

/** 径向渐变。圆心和半径都是页面坐标 / 毫米 */
export interface RadialPaint {
	readonly kind: "radial";
	readonly stops: readonly ShadingStop[];
	readonly start: Point;
	readonly end: Point;
	readonly startRadius: number;
	readonly endRadius: number;
	readonly mapType: ShadingMapType;
	readonly mapUnit: number;
	readonly extend: number;
}

/**
 * 图案填充：把一个小单元在区域内平铺。
 * 单元里的内容是 cellOps，它们的坐标、线宽都在「单元空间」里（左上角为原点，单位毫米），
 * cellMatrix 把单元空间映射到页面空间，随后的每个平铺单元在此基础上再平移 xStep / yStep。
 * 这是除文字之外唯一不由生成阶段换算好的坐标：平铺本身就是一个带变换的分组，
 * SVG 的 patternTransform 和 PDF 的平铺图案（Pattern）都原生支持这种写法。
 */
export interface PatternPaint {
	readonly kind: "pattern";
	readonly width: number;
	readonly height: number;
	readonly xStep: number;
	readonly yStep: number;
	readonly reflectMethod: PatternReflectMethod;
	readonly cellMatrix: Matrix;
	readonly cellOps: readonly DrawOp[];
}

/** 不支持的填充方式（Gouraud、LaB 着色）。fallback 是用来顶替它的纯色 */
export interface UnsupportedPaint {
	readonly kind: "unsupported";
	readonly type: string;
	readonly fallback: Rgba;
}

export type DisplayPaint = ColorPaint | AxialPaint | RadialPaint | PatternPaint | UnsupportedPaint;

// ---------------------------------------------------------------------------
// 描边样式
// ---------------------------------------------------------------------------

/** 描边样式里不需要换算单位的那部分 */
export interface StrokeShape {
	readonly cap: LineCap;
	readonly join: LineJoin;
	readonly miterLimit: number;
}

/** 描边用的线型数据（不含颜色）。值的单位由使用它的人决定：对象空间或页面空间 */
export interface StrokeMetrics extends StrokeShape {
	readonly lineWidth: number;
	/** 虚线的起始偏移 */
	readonly dashOffset: number;
	/** 虚线的「线段长 间隔长 …」序列 */
	readonly dashPattern: readonly number[];
}

/** 路径的描边样式。宽度和虚线都已经换算成页面上的毫米，与路径坐标在同一个坐标系 */
export interface StrokeStyle extends StrokeShape {
	readonly paint: DisplayPaint;
	/** 线宽（页面毫米） */
	readonly width: number;
	/** 虚线的起始偏移（页面毫米） */
	readonly dashOffset: number;
	/** 虚线的「线段长 间隔长 …」序列（页面毫米） */
	readonly dashPattern: readonly number[];
}

/**
 * 文字的描边样式。宽度和虚线是「对象空间」里的值，与字号在同一个坐标系，
 * 由后端随文字的矩阵一起变换（理由见文件开头的「坐标约定」）。
 */
export interface ObjectStrokeStyle extends StrokeShape {
	readonly paint: DisplayPaint;
	/** 线宽（对象空间单位） */
	readonly width: number;
	/** 虚线的起始偏移（对象空间单位） */
	readonly dashOffset: number;
	/** 虚线的「线段长 间隔长 …」序列（对象空间单位） */
	readonly dashPattern: readonly number[];
}

// ---------------------------------------------------------------------------
// 图片来源
// ---------------------------------------------------------------------------

/** 图片来自页面上的图片对象。字节需要到包里去读，用 doc.loadMediaImage(image.medias) */
export interface ObjectImageSource {
	readonly kind: "object";
	readonly object: OfdImageObject;
	/**
	 * 可以用来显示这张图的资源，按尝试顺序排列：先是图元引用的图片，然后是替代图片。
	 * 生成指令时就把它查好带在身上，这样复合图元、图案单元里的图片也能找到自己的资源
	 * （它们不在页面正文里，没法事后按「所属页面」去查）。
	 */
	readonly medias: readonly OfdMediaResource[];
}

/** 图片的字节已经在内存里（例如签章数据里的印章图片） */
export interface BytesImageSource {
	readonly kind: "bytes";
	readonly bytes: Uint8Array;
	readonly format: SniffedFormat;
}

export type ImageSource = ObjectImageSource | BytesImageSource;

// ---------------------------------------------------------------------------
// 绘制指令
// ---------------------------------------------------------------------------

/** 内容来自哪里：正文、模板页、注释、印章、图案填充的平铺单元 */
export type DrawSource = "content" | "template" | "annotation" | "seal" | "pattern";

/** 所有绘制指令共有的属性 */
export interface DrawOpBase {
	/** 图元对象的 ID（来自文件），方便调用方定位到具体的对象 */
	readonly id?: string;
	/** 整体不透明度，0~1 */
	readonly opacity: number;
	/** 裁剪区域，多个之间取交集；没有裁剪时没有这一项 */
	readonly clip?: readonly ClipRegion[];
	readonly source: DrawSource;
}

/** 画一条路径：可以填充、描边，或两者都做（先填充后描边） */
export interface PathOp extends DrawOpBase {
	readonly op: "path";
	/** 页面坐标下的路径指令 */
	readonly commands: readonly PathCommand[];
	/** 填充方式；不填充时没有这一项 */
	readonly fill?: DisplayPaint;
	readonly fillRule: FillRule;
	/** 描边样式；不描边时没有这一项 */
	readonly stroke?: StrokeStyle;
}

/** 画一张图片。matrix 把图片的单位正方形映射到页面上 */
export interface ImageOp extends DrawOpBase {
	readonly op: "image";
	readonly matrix: Matrix;
	readonly image: ImageSource;
}

/** 一个字符在对象空间里的位置（字形原点，通常是字形的左下角基线点） */
export interface TextChar {
	readonly x: number;
	readonly y: number;
	readonly text: string;
}

/** 画一段文字 */
export interface TextOp extends DrawOpBase {
	readonly op: "text";
	/** 对象空间 → 页面空间 */
	readonly matrix: Matrix;
	/** 字号（对象空间单位）。页面上的实际字号 = fontSize × matrix 的缩放倍数 */
	readonly fontSize: number;
	/** 文字引用的字体；字体资源不存在时没有这一项，后端应回退到默认字体 */
	readonly font?: OfdFontResource;
	readonly hScale: number;
	readonly readDirection: TextDirection;
	readonly charDirection: TextDirection;
	readonly weight: number;
	readonly italic: boolean;
	/** 填充方式。渐变的坐标是页面坐标（不由 matrix 变换） */
	readonly fill?: DisplayPaint;
	readonly stroke?: ObjectStrokeStyle;
	/** 逐字的位置（对象空间） */
	readonly chars: readonly TextChar[];
}

/**
 * 一组指令：把若干指令当成一个整体，套上同一个裁剪区域和不透明度。
 * 用于「带裁剪的复合对象」「嵌套 OFD 形式的印章」。
 * 组内的指令与组外的指令在同一个坐标系（页面空间）里，组自身不带变换。
 */
export interface GroupOp extends DrawOpBase {
	readonly op: "group";
	readonly ops: readonly DrawOp[];
}

export type DrawOp = PathOp | ImageOp | TextOp | GroupOp;

/** 一页的绘制指令 */
export interface DisplayList {
	readonly page: OfdPageLike;
	/** 页面宽度（毫米，取自物理尺寸） */
	readonly width: number;
	readonly height: number;
	/** 页面区域的左上角。个别页面的物理尺寸不是从 (0,0) 开始的，这时渲染要减掉它 */
	readonly offsetX: number;
	readonly offsetY: number;
	readonly ops: readonly DrawOp[];
}

/** DisplayList 只用到页面的序号和 ID，这里用最小接口以免和模型层互相依赖 */
export interface OfdPageLike {
	readonly index: number;
	readonly id?: string;
}
