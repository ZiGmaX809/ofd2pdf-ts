/**
 * OFD 文档模型（公开类型）。
 *
 * 这些类型是解析阶段的产物：把 OFD 包里的 XML「翻译」成带类型的 JavaScript 对象。
 * 设计原则：
 *   1. 只做结构翻译，不做任何渲染决策。比如这里保留的是「DrawParam 引用的 ID」，
 *      而「这个图元最终用多粗的线」属于绘制阶段（见 src/display）。
 *   2. 尽量容错。标准里必填的字段在真实文件里也可能缺失，所以能缺的字段都标成可选，
 *      缺失时由解析器记录告警，而不是直接让整个文件解析失败。
 *   3. 所有单位都是毫米、所有坐标都在 OFD 规定的坐标系里（原点在页面左上角，y 轴向下）。
 *
 * 术语对照（新人可参考）：
 *   - 图元对象（GraphicUnit）：页面上能画出来的东西——文字、路径、图片、复合对象。
 *   - 页块（PageBlock）：图元的容器，可以嵌套，本身不可见，常用来做分组。
 *   - 图层（Layer）：直接放在页面内容里的一组图元，默认（Type=Body）会显示。
 *   - 模板页（TemplatePage）：可被多个页面共享的静态内容，例如信纸底纹、页码。
 *   - 绘制参数（DrawParam）：线宽、线帽、填充色等样式的集合，通过 ID 被图元引用。
 *   - 资源文件（Res）：存放字体、图片、颜色空间、绘制参数、复合图元定义的 XML。
 *   - 标引（CustomTag）：给页面上的内容打语义标签，最常见的是电子发票的字段。
 */
import type { ColorSpaceType, OfdColor } from "../core/color";
import type { Matrix } from "../core/matrix";
import type { PathCommand } from "../core/path";
import type { Box, Point } from "../core/values";
import type { ResolvedPath } from "../package/ofdPackage";
import type { XmlAttrs } from "../package/xmlElement";
import type { SesSignatureInfo } from "../ses/signature";
import type { X509CertificateInfo } from "../ses/x509";
import type { OfdDocument } from "./document";
import type { OfdResourceChain } from "./resourceChain";

// ---------------------------------------------------------------------------
// 基础枚举
// ---------------------------------------------------------------------------

/** 线条拐角处的连接方式 */
export type LineJoin = "Miter" | "Round" | "Bevel";

/** 线条端点的样式 */
export type LineCap = "Butt" | "Round" | "Square";

/** 填充区域的判定规则：NonZero 为非零环绕，Even-Odd 为奇偶 */
export type FillRule = "NonZero" | "Even-Odd";

/** 图层的类型：Body 正文（默认显示），Background 背景，Foreground 前景 */
export type LayerType = "Body" | "Background" | "Foreground";

/** 文字的阅读方向与字符方向，取值为 0、90、180、270（单位：度，顺时针） */
export type TextDirection = 0 | 90 | 180 | 270;

/** 模板页在页面内容之上还是之下 */
export type TemplateZOrder = "Background" | "Foreground";

// ---------------------------------------------------------------------------
// 填充方式（Paint）
// ---------------------------------------------------------------------------

/** 渐变的重复方式 */
export type ShadingMapType = "Direct" | "Repeat" | "Reflect";

/** 纯色 */
export interface OfdSolidPaint {
	readonly kind: "color";
	readonly color: OfdColor;
}

/** 渐变中的一个「色标」：position 取值 0~1，表示颜色出现的位置 */
export interface OfdShadingStop {
	readonly position: number;
	readonly color: OfdColor;
}

/** 轴向渐变（线性渐变）：颜色沿 StartPoint → EndPoint 的方向变化 */
export interface OfdAxialShading {
	readonly kind: "axial";
	readonly mapType: ShadingMapType;
	/**
	 * 当 MapType 为 Repeat 或 Reflect 时，表示渐变起止点之间对应的映射长度比例，
	 * 默认为 1.0。可以理解为：起止点区间内重复几次。
	 */
	readonly mapUnit: number;
	/**
	 * 起止点之外的区域是否延续渐变两端的颜色，按位取值：
	 * 1 = StartPoint 一侧延伸，2 = EndPoint 一侧延伸，3 = 两侧都延伸。
	 */
	readonly extend: number;
	readonly startPoint: Point;
	readonly endPoint: Point;
	readonly stops: readonly OfdShadingStop[];
}

/** 径向渐变：颜色沿 StartPoint 向外扩散到 EndPoint */
export interface OfdRadialShading {
	readonly kind: "radial";
	readonly mapType: ShadingMapType;
	readonly mapUnit: number;
	readonly extend: number;
	readonly startPoint: Point;
	readonly endPoint: Point;
	/** 起始圆半径，默认为 0 */
	readonly startRadius: number;
	/** 终止圆半径，默认为 0 */
	readonly endRadius: number;
	readonly stops: readonly OfdShadingStop[];
}

/** 图案平铺时相邻单元的镜像方式 */
export type PatternReflectMethod = "None" | "X" | "Y" | "XY";

/** 图案平铺的基准：相对页面还是相对图元对象 */
export type PatternRelativeTo = "Page" | "Object";

/** 图案填充：把一个小单元（CellContent）在区域内平铺，常用来做水印、底纹 */
export interface OfdPatternFill {
	readonly kind: "pattern";
	readonly width: number;
	readonly height: number;
	readonly xStep: number;
	readonly yStep: number;
	readonly reflectMethod: PatternReflectMethod;
	readonly relativeTo: PatternRelativeTo;
	/** 对平铺单元做的变换 */
	readonly ctm: Matrix;
	/** 平铺单元里的内容 */
	readonly content: readonly OfdPageContent[];
}

/** 无法识别的填充方式（标准里的 Gouraud 着色、LaB 着色等极少出现，这里只保留类型名） */
export interface OfdUnsupportedPaint {
	readonly kind: "unsupported";
	/** 没法识别的元素名，例如 GouraudShd */
	readonly type: string;
}

/**
 * 填充方式：纯色、渐变、图案。
 * FillColor / StrokeColor 元素解析后的结果。
 */
export type OfdPaint =
	| OfdSolidPaint
	| OfdAxialShading
	| OfdRadialShading
	| OfdPatternFill
	| OfdUnsupportedPaint;

// ---------------------------------------------------------------------------
// 线型
// ---------------------------------------------------------------------------

/**
 * 线型属性。这些字段可以直接写在图元对象上（旧写法，标准已标记为不推荐），
 * 也可以定义在 DrawParam 里再由图元引用，所以单独抽成一个接口方便复用。
 */
export interface OfdStrokeAttrs {
	/** 线宽，单位毫米 */
	readonly lineWidth?: number;
	readonly join?: LineJoin;
	readonly cap?: LineCap;
	/** 斜接限制，默认 3.528 */
	readonly miterLimit?: number;
	/** 虚线起始偏移 */
	readonly dashOffset?: number;
	/** 虚线的「线段长 间隔长」序列 */
	readonly dashPattern?: readonly number[];
}

// ---------------------------------------------------------------------------
// 动作（点击跳转等）
// ---------------------------------------------------------------------------

/** 跳转目标的定位方式 */
export type DestType = "XYZ" | "Fit" | "FitH" | "FitV" | "FitR" | "FitB";

/** 跳转目标：跳到哪一页、页面的哪个位置 */
export interface OfdDest {
	readonly type?: DestType;
	/** 目标页面的 ID */
	readonly pageId?: string;
	readonly left?: number;
	readonly top?: number;
	readonly right?: number;
	readonly bottom?: number;
	readonly zoom?: number;
}

/** 跳转动作：可以按目标区域跳转，也可以跳到某个书签 */
export interface OfdGoto {
	readonly dest?: OfdDest;
	readonly bookmark?: string;
	readonly pageId?: string;
}

/**
 * 图元 / 页面 / 文档上的动作。
 * 标准里动作有 触发事件（Event）+ 动作内容（Goto / URI / Sound 等）两部分。
 * 目前只解析跳转和打开链接，其他类型（音视频等）极少出现，忽略。
 */
export interface OfdAction {
	/** 触发事件：DO（执行）| PO（指针经过）| CLICK（点击）等 */
	readonly event?: string;
	readonly goto?: OfdGoto;
	/** 要打开的外部链接 */
	readonly uri?: string;
}

// ---------------------------------------------------------------------------
// 裁剪
// ---------------------------------------------------------------------------

/** 用路径定义的裁剪区域 */
export interface OfdClipPath {
	readonly boundary: Box;
	readonly ctm: Matrix;
	readonly commands: readonly PathCommand[];
}

/**
 * 一个裁剪区域。标准允许用路径或文字来定义裁剪形状，实际文件里几乎都是路径。
 *
 * 坐标约定（根据标准与真实文件验证）：裁剪区域定义在「被裁剪的图元对象」的坐标系里，
 * 最终变换为
 *   translate(图元.Boundary.xy) · Area.CTM · translate(裁剪Path.Boundary.xy) · Path.CTM · 路径坐标
 * 注意图元自己的 CTM 不会自动作用到裁剪区域上，需要 Area 自己的 CTM 来表达缩放。
 */
export interface OfdClipArea {
	readonly ctm: Matrix;
	readonly path?: OfdClipPath;
	readonly text?: OfdTextObject;
}

/**
 * 一个裁剪集合。同一个 Clip 里的多个 Area 取「并集」；
 * 图元上如果有多个 Clip，则取它们的「交集」。
 */
export interface OfdClip {
	readonly areas: readonly OfdClipArea[];
}

// ---------------------------------------------------------------------------
// 文字
// ---------------------------------------------------------------------------

/**
 * 一段文字以及其中每个字符的位置。
 *
 * OFD 不用「一串字符 + 起始坐标」来定位文字，而是给每个字符精确的偏移量：
 *   - X、Y：第一个字符的起始位置（相对图元对象 Boundary 左上角）；
 *   - DeltaX：第 i 项表示第 i 个字符与第 i+1 个字符在 x 方向的间距；
 *   - DeltaY：同理，y 方向的间距（文字换行、竖排时会用到）。
 * 这样即使没有字体也能准确知道每个字符的位置。
 */
export interface OfdTextCode {
	/** 未写时继承上一个 TextCode 的 X */
	readonly x?: number;
	/** 未写时继承上一个 TextCode 的 Y */
	readonly y?: number;
	readonly deltaX?: readonly number[];
	readonly deltaY?: readonly number[];
	/** 文字内容，原样保留其中的空白 */
	readonly text: string;
	/**
	 * 字形变换：当字体里的字符编码与 Unicode 不一致时，
	 * 用「字符位置 → 字形编号」的映射来找到正确的字形。
	 */
	readonly glyphTransforms: readonly OfdGlyphTransform[];
}

/** 字形变换：从 codePosition 开始的 codeCount 个字符，依次对应 glyphs 里的字形编号 */
export interface OfdGlyphTransform {
	readonly codePosition: number;
	readonly codeCount: number;
	readonly glyphs: readonly number[];
}

// ---------------------------------------------------------------------------
// 图片
// ---------------------------------------------------------------------------

/**
 * 图片蒙版（ImageMask）：把一张图当作「镂空模板」用，只保留指定颜色的部分。
 * 在真实文件里非常少见。
 */
export interface OfdImageMask {
	readonly imageId?: string;
	readonly expansions?: number;
	readonly startX?: number;
	readonly startY?: number;
	readonly width?: number;
	readonly height?: number;
	readonly fillColor?: OfdPaint;
}

/** 图片的边框 */
export interface OfdImageBorder {
	readonly width: number;
	readonly horizontalCornerRadius: number;
	readonly verticalCornerRadius: number;
	readonly dashOffset?: number;
	readonly dashPattern?: readonly number[];
	readonly borderColor?: OfdPaint;
}

// ---------------------------------------------------------------------------
// 图元对象与容器
// ---------------------------------------------------------------------------

/**
 * 所有图元对象的公共属性。
 * 标准里这组属性定义在 CT_GraphicUnit 上，文字、路径、图片、复合对象都继承自它。
 */
export interface OfdGraphicUnitBase extends OfdStrokeAttrs {
	readonly kind: "text" | "path" | "image" | "composite";
	/** 对象 ID，文档内唯一。标引、书签等通过它引用图元 */
	readonly id?: string;
	/** XML 上的全部原始属性。标准之外的自定义属性（例如 Tag）可以从这里取到 */
	readonly attrs: XmlAttrs;
	/**
	 * 外接矩形（页面坐标，毫米）。它是图元的定位基准：图元内部的坐标都以它的左上角为原点。
	 * 标准规定必填；个别文件漏写，此时按「左上角在页面原点、宽高为 0」处理并给出告警。
	 */
	readonly boundary: Box;
	/** 坐标变换矩阵。图元内部坐标先经过它，再平移到 Boundary 的左上角 */
	readonly ctm: Matrix;
	/** 引用的绘制参数 ID（文档级或页面级资源里的 DrawParam） */
	readonly drawParamId?: string;
	/** 整体不透明度，0~255，未写时为 255（完全不透明） */
	readonly alpha: number;
	/** 混合模式，例如 Normal、Multiply。属于标准之外常见的扩展属性 */
	readonly blendMode?: string;
	/** 是否可见。未写时为 true */
	readonly visible: boolean;
	/** 裁剪集合。多个 Clip 之间取交集 */
	readonly clips?: readonly OfdClip[];
	readonly actions?: readonly OfdAction[];
}

/** 文字图元 */
export interface OfdTextObject extends OfdGraphicUnitBase {
	readonly kind: "text";
	/** 引用的字体资源 ID；缺失时为 undefined */
	readonly fontId?: string;
	/**
	 * 字号，单位是「图元内部坐标单位」而不是毫米。
	 * 实际大小 = Size × CTM 的缩放倍数。例如常见写法 Size="1" 配 CTM="9.8778 0 0 9.8778 0 0"，
	 * 实际字号就是 9.8778 毫米。渲染时必须和 CTM 一起看，只看 Size 会得出错误的字号。
	 */
	readonly fontSize: number;
	/** 是否填充 */
	readonly fill: boolean;
	/** 是否描边 */
	readonly stroke: boolean;
	readonly rule: FillRule;
	/** 水平缩放比例，默认 1 */
	readonly hScale: number;
	/** 阅读方向（整段文字的排版方向） */
	readonly readDirection: TextDirection;
	/** 字符方向（每个字符自身的朝向） */
	readonly charDirection: TextDirection;
	/** 字重，默认 400 */
	readonly weight: number;
	readonly italic: boolean;
	/** 填充方式；未写时使用绘制参数或默认值 */
	readonly fillColor?: OfdPaint;
	readonly strokeColor?: OfdPaint;
	readonly glyphTransforms: readonly OfdGlyphTransform[];
	readonly textCodes: readonly OfdTextCode[];
}

/** 路径图元：直线、曲线组成的图形 */
export interface OfdPathObject extends OfdGraphicUnitBase {
	readonly kind: "path";
	readonly fill: boolean;
	readonly stroke: boolean;
	readonly rule: FillRule;
	readonly fillColor?: OfdPaint;
	readonly strokeColor?: OfdPaint;
	/** 解析后的路径指令，坐标在图元内部坐标系（未经过 CTM、未平移到 Boundary） */
	readonly commands: readonly PathCommand[];
	/** 路径数据里被跳过的问题片段数量，大于 0 说明文件不规范 */
	readonly pathIssues: number;
}

/** 图片图元。图片内容按「单位正方形」对待：图元内部坐标 (0,0)~(1,1) 就是整张图片 */
export interface OfdImageObject extends OfdGraphicUnitBase {
	readonly kind: "image";
	/** 引用的多媒体资源 ID（资源文件里 MultiMedia 的 ID）；缺失时为 undefined */
	readonly resourceId?: string;
	/** 替代图片的资源 ID（原图片无法显示时使用） */
	readonly substitutionId?: string;
	readonly imageMask?: OfdImageMask;
	readonly border?: OfdImageBorder;
}

/**
 * 复合对象图元：引用资源文件里定义好的 CompositeGraphicUnit。
 * 复合图元本身用「内部单位」绘制，再由这里的 CTM 缩放到 Boundary 的大小。
 */
export interface OfdCompositeObject extends OfdGraphicUnitBase {
	readonly kind: "composite";
	/** 引用的复合图元 ID；缺失时为 undefined */
	readonly resourceId?: string;
}

/** 页块：图元的分组容器，可以嵌套，本身不产生任何绘制内容 */
export interface OfdPageBlock {
	readonly kind: "block";
	readonly id?: string;
	readonly attrs: XmlAttrs;
	readonly children: readonly OfdPageContent[];
}

/** 图层：页面内容的一组图元 */
export interface OfdLayer {
	readonly kind: "layer";
	readonly id?: string;
	readonly type: LayerType;
	/** 图层的文字说明 */
	readonly text?: string;
	/** 图层级的绘制参数：图层里的图元未指定样式时继承它 */
	readonly drawParamId?: string;
	readonly children: readonly OfdPageContent[];
}

/** 任意图元对象 */
export type OfdGraphicUnit = OfdTextObject | OfdPathObject | OfdImageObject | OfdCompositeObject;

/** 页面里的内容节点：图元、页块或图层 */
export type OfdPageContent = OfdGraphicUnit | OfdPageBlock | OfdLayer;

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

/** 页面区域：一组嵌套的矩形，单位毫米，坐标原点是页面的左上角 */
export interface OfdPageArea {
	/** 物理尺寸（必填）。页面的宽高以它为准 */
	readonly physicalBox: Box;
	/** 应用区域：显示和打印时实际用到的区域，未写时等于物理尺寸 */
	readonly applicationBox?: Box;
	/** 内容区域：其外的对象不属于页面内容，渲染时应裁剪掉。未写时等于应用区域 */
	readonly contentBox?: Box;
	/** 出血区域，用于印刷 */
	readonly bleedBox?: Box;
}

/** 页面引用的模板页 */
export interface OfdPageTemplateRef {
	/** 模板页 ID（CommonData 里 TemplatePage 的 ID） */
	readonly templateId: string;
	readonly zOrder: TemplateZOrder;
	readonly name?: string;
}

/** 一个可以绘制的内容单元（页面或模板页）共有的部分 */
export interface OfdPageContentSource {
	/** 页面内容文件在包内的路径 */
	readonly file: string;
	/** 页面级资源（按优先级从高到低，已包含文档级资源） */
	readonly resources: OfdResourceChain;
	/** 页面区域。页面未单独指定时没有这一项，表示沿用文档默认值 */
	readonly area?: OfdPageArea;
	/** 页面内容（图层、页块或直接摆放的图元） */
	readonly content: readonly OfdPageContent[];
	readonly actions?: readonly OfdAction[];
}

/** 模板页：可被多个页面共享的静态内容 */
export interface OfdTemplatePage extends OfdPageContentSource {
	readonly id: string;
	readonly name?: string;
	/** 默认所属层级；页面引用时可以覆盖 */
	readonly zOrder?: TemplateZOrder;
}

/**
 * 文档的一页。
 * `area` 一定是有效值：页面自己没有指定时，解析器会把文档默认的页面区域填进来。
 */
export interface OfdPage extends OfdPageContentSource {
	/** 从 0 开始的页序号 */
	readonly index: number;
	/** 页面 ID（Document.xml 里 ofd:Page 的 ID），个别文件不写 */
	readonly id?: string;
	readonly area: OfdPageArea;
	/** 本页引用的模板页 */
	readonly templates: readonly OfdPageTemplateRef[];
	/** 本页上的注释 */
	readonly annotations: readonly OfdAnnotation[];
	/** 本页上的印章外观（来自签章的 StampAnnot） */
	readonly seals: readonly OfdSealPlacement[];
}

// ---------------------------------------------------------------------------
// 资源
// ---------------------------------------------------------------------------

/** 字体资源 */
export interface OfdFontResource {
	readonly id: string;
	/** 字体名称，例如「宋体」「SimSun」。渲染时按它去找系统字体 */
	readonly fontName: string;
	/** 字体族名称，例如「小标宋体」属于「宋体」族 */
	readonly familyName?: string;
	/** 字符集名称，例如 GB1、GBK、Unicode */
	readonly charset?: string;
	readonly italic?: boolean;
	readonly bold?: boolean;
	readonly serif?: boolean;
	readonly fixedWidth?: boolean;
	/** XML 里写的字体文件路径（可以有多个，例如分别存放不同字符集的字形） */
	readonly fileLocs: readonly string[];
	/** 在包内实际找到的字体文件；一个都没找到时为空数组（很常见，此时需要回退到系统字体） */
	readonly files: readonly ResolvedPath[];
	/** 定义这个字体的资源文件路径 */
	readonly sourcePath: string;
}

/** 多媒体资源（OFD 里图片也归在多媒体里） */
export interface OfdMediaResource {
	readonly id: string;
	/** 类型，图片为 Image */
	readonly type: string;
	/** 文件格式声明，例如 PNG、JPEG。不一定可靠，解析图片时应以文件头为准 */
	readonly format?: string;
	/** XML 里写的文件路径 */
	readonly fileLoc: string;
	/** 在包内实际找到的文件；找不到时为 undefined */
	readonly file?: ResolvedPath;
	readonly sourcePath: string;
}

/** 颜色空间资源 */
export interface OfdColorSpaceResource {
	readonly id: string;
	readonly type?: ColorSpaceType;
	/** 每个颜色分量的位数，默认 8 */
	readonly bitsPerComponent: number;
	/** 走索引色时的调色板，每一项是一组颜色分量 */
	readonly palette: readonly (readonly number[])[];
	/** ICC 特性文件的路径（本库不做色彩管理，仅保留） */
	readonly profileLoc?: string;
}

/** 绘制参数资源 */
export interface OfdDrawParam extends OfdStrokeAttrs {
	readonly id: string;
	/** 继承自哪个绘制参数：本对象没写的属性从它那里取 */
	readonly relativeId?: string;
	/** 未写表示「未指定」，由更上层的默认值决定 */
	readonly fillColor?: OfdPaint;
	readonly strokeColor?: OfdPaint;
	readonly sourcePath: string;
}

/** 复合图元：预先定义好的一组内容，可被多个复合对象引用 */
export interface OfdCompositeResource {
	readonly id: string;
	/** 复合图元的内部尺寸，复合对象按「内部尺寸 → Boundary」的比例缩放 */
	readonly width: number;
	readonly height: number;
	readonly content: readonly OfdPageContent[];
	readonly sourcePath: string;
}

/** 一个资源文件解析后的内容 */
export interface OfdResourceBag {
	/** 资源文件自身的路径 */
	readonly sourcePath: string;
	readonly baseLoc?: string;
	readonly fonts: ReadonlyMap<string, OfdFontResource>;
	readonly medias: ReadonlyMap<string, OfdMediaResource>;
	readonly drawParams: ReadonlyMap<string, OfdDrawParam>;
	readonly colorSpaces: ReadonlyMap<string, OfdColorSpaceResource>;
	readonly composites: ReadonlyMap<string, OfdCompositeResource>;
}

/** 解析继承关系之后的绘制参数（所有线型字段都有确定的值） */
export interface ResolvedDrawParams extends OfdStrokeAttrs {
	readonly lineWidth: number;
	readonly join: LineJoin;
	readonly cap: LineCap;
	readonly miterLimit: number;
	readonly dashOffset: number;
	readonly dashPattern: readonly number[];
	/** 未指定的颜色保持 undefined，由调用方按「就近原则」继续向上找 */
	readonly fillColor?: OfdPaint;
	readonly strokeColor?: OfdPaint;
}

// ---------------------------------------------------------------------------
// 注释
// ---------------------------------------------------------------------------

/** 注释的显示内容 */
export interface OfdAnnotationAppearance {
	/** 外接矩形。标准要求必填，个别文件不写 */
	readonly boundary?: Box;
	/** 组成注释外观的图元 */
	readonly content: readonly OfdPageContent[];
}

/**
 * 注释：水印、便签、手写批注等。
 * 电子发票里的水印（Type="Watermark"）就是一种注释。
 */
export interface OfdAnnotation {
	readonly id?: string;
	/** 注释类型，例如 Watermark、Text、Handwritten */
	readonly type: string;
	readonly subtype?: string;
	readonly creator?: string;
	readonly lastModDate?: string;
	readonly readOnly?: boolean;
	readonly noRotate?: boolean;
	/** 注释所属页面的 ID；注释文件里没写时为 undefined，由所在文件对应到页面 */
	readonly pageId?: string;
	/** 参数表（水印的步长、旋转角度等信息放在这里） */
	readonly parameters: ReadonlyMap<string, string>;
	readonly remark?: string;
	readonly appearance?: OfdAnnotationAppearance;
	/** 定义这个注释的文件路径 */
	readonly sourcePath: string;
}

// ---------------------------------------------------------------------------
// 签章（结构部分）
// ---------------------------------------------------------------------------

/**
 * 印章在页面上的位置（Signature.xml 里的 StampAnnot）。
 * Clip 用来做骑缝章：一个章被切开后，每一页只显示 Boundary 里 Clip 指定的那一竖条。
 */
export interface OfdStampAnnot {
	readonly id?: string;
	readonly boundary?: Box;
	/** 所在页面的 ID */
	readonly pageRef?: string;
	readonly clip?: Box;
}

/** 签章服务提供方信息 */
export interface OfdSignatureProvider {
	readonly name?: string;
	readonly company?: string;
	readonly version?: string;
}

/** 被签名的文件及其摘要值 */
export interface OfdSignedReference {
	readonly id?: string;
	readonly fileRef?: string;
	readonly checkValue?: string;
}

/**
 * 一个签章。
 * 结构信息来自 Signature.xml；印章图片、证书等来自二进制的签章数据（SignedValue.dat / Seal.esl），
 * 解析结果放在 seal 和 certificates 字段（见 src/ses）。
 */
export interface OfdSignature {
	/** 签章 ID */
	readonly id?: string;
	/** 类型，一般是 Seal（印章）或 Signature（签名） */
	readonly type?: string;
	/** Signature.xml 在包内的路径 */
	readonly file: string;
	readonly signedValueLoc?: string;
	readonly provider?: OfdSignatureProvider;
	/** 签名算法，例如 SM3withSM2 */
	readonly signatureMethod?: string;
	readonly signatureDateTime?: string;
	/** 完整性校验用的摘要算法，例如 SM3 */
	readonly checkMethod?: string;
	readonly references: readonly OfdSignedReference[];
	readonly stampAnnots: readonly OfdStampAnnot[];
	/** Seal.esl 的路径（部分签章把印章单独存成文件） */
	readonly sealLoc?: string;
	/**
	 * 从签章数据里解析出的印章 / 签名信息（印章名称、图片、版本、签名值等）。
	 * 签章数据文件缺失或无法解析时没有这一项，此时 reason 说明原因。
	 */
	readonly seal?: SesSignatureInfo;
	/** 签章数据里带的各种证书，按出现顺序排列（通常是印章证书、制章人证书、签名人证书） */
	readonly certificates?: readonly X509CertificateInfo[];
	/** 签章数据读不出来时的原因 */
	readonly sealError?: string;
}

// ---------------------------------------------------------------------------
// 附件、大纲、书签、标引
// ---------------------------------------------------------------------------

/** 附件：随文档一起打包的文件 */
export interface OfdAttachment {
	readonly id?: string;
	readonly name?: string;
	readonly format?: string;
	readonly creationDate?: string;
	/** 文件大小（字节） */
	readonly size?: number;
	/** 是否在阅读器里显示附件入口 */
	readonly visible?: boolean;
	readonly file?: ResolvedPath;
	readonly fileLoc?: string;
}

/** 大纲（目录书签）的一项，可以嵌套 */
export interface OfdOutline {
	readonly title?: string;
	readonly expanded?: boolean;
	readonly count?: number;
	readonly actions: readonly OfdAction[];
	readonly children: readonly OfdOutline[];
}

/** 书签：指向页面上的某个位置 */
export interface OfdBookmark {
	readonly name?: string;
	readonly pageId?: string;
	readonly xy?: Point;
	readonly zoom?: number;
}

/** 标引数据里的一个节点（标引文件的 XML 结构由厂商自定义，所以这里用通用树表示） */
export interface OfdTagNode {
	/** 元素名（已去掉命名空间前缀） */
	readonly name: string;
	readonly attrs: ReadonlyMap<string, string>;
	/** 直接文本内容 */
	readonly text: string;
	readonly children: readonly OfdTagNode[];
	/** 本节点里声明的 ObjectRef：页面上的对象 ID → 该对象的文字内容 */
	readonly objectRefs: readonly OfdTagObjectRef[];
}

/** 标引里对页面对象的引用 */
export interface OfdTagObjectRef {
	/**
	 * 写在 PageRef 属性上的值。
	 * 按标准它就是被引用对象的 ID；但有些生成工具（ofdrw）在这里写的是页面 ID，
	 * 而把对象 ID 写在元素的文本里。两种写法解析时都会尝试。
	 */
	readonly pageRef: string;
	/** 写在元素文本里的值（多数文件不写） */
	readonly objectRefText: string;
	/** 被引用对象的文字内容（两个写法都找不到对象时为 undefined） */
	readonly text?: string;
}

/**
 * 标引：给页面内容打语义标签。
 * 最常见的是电子发票（Type 为 Invoice），发票代码、金额、买卖方等字段
 * 通过 ObjectRef 指向页面上的文字对象，据此可以把发票结构化数据提取出来。
 */
export interface OfdCustomTag {
	readonly id?: string;
	readonly type?: string;
	readonly file?: ResolvedPath;
	readonly fileLoc?: string;
	/** 标引数据（文件缺失或无法解析时为 undefined） */
	readonly root?: OfdTagNode;
}

// ---------------------------------------------------------------------------
// 文档信息
// ---------------------------------------------------------------------------

/** 文档元信息（OFD.xml 里的 DocInfo） */
export interface OfdDocInfo {
	/** 文档唯一标识 */
	readonly docId?: string;
	readonly title?: string;
	readonly author?: string;
	readonly subject?: string;
	readonly abstract?: string;
	readonly creationDate?: string;
	readonly modDate?: string;
	/** 文档用途，例如 Normal、Draft */
	readonly docUsage?: string;
	/** 封面图片的文件路径 */
	readonly cover?: string;
	readonly keywords: readonly string[];
	/** 生成文档的软件 */
	readonly creator?: string;
	readonly creatorVersion?: string;
	/** 自定义数据表 */
	readonly customDatas: ReadonlyMap<string, string>;
}

// ---------------------------------------------------------------------------
// 印章外观
// ---------------------------------------------------------------------------

/**
 * 一个印章（或签名）在页面上的摆放信息。
 * 由签章的 StampAnnot 加上从印章数据里解析出的图片组合而成。
 */
export interface OfdSealPlacement {
	/** 所属签章 */
	readonly signature: OfdSignature;
	readonly id?: string;
	/** 所在页面的序号（从 0 开始）；找不到对应页面时为 undefined */
	readonly pageIndex?: number;
	/** 所在页面的 ID（签章信息里记录的 PageRef） */
	readonly pageId?: string;
	/** 印章在页面上的位置与大小（毫米） */
	readonly boundary?: Box;
	/** 骑缝章的裁剪范围（相对 Boundary 左上角） */
	readonly clip?: Box;
	/** 印章外观；为 undefined 表示没拿到可用的印章画面 */
	readonly appearance?: OfdSealAppearance;
}

/** 位图形式的印章 */
export interface OfdSealBitmap {
	readonly kind: "bitmap";
	readonly format: SealBitmapFormat;
	/** 图片的字节内容直接保存在内存里（印章图片一般只有几十 KB），读取是即时的 */
	readonly bytes: Uint8Array;
}

/** 嵌套 OFD 形式的印章：印章是用矢量图画在一个小 OFD 文件里的，需要把这个小文件再解析一遍 */
export interface OfdSealOfd {
	readonly kind: "ofd";
	readonly bytes: Uint8Array;
	/**
	 * 解析这个嵌套的 OFD 文档（印章画在它的第 0 页上）。
	 * 结果会缓存，多次调用只解析一次。
	 */
	readonly loadDocument: () => Promise<OfdDocument | undefined>;
}

/** 印章外观：位图，或者一个嵌套的 OFD 文档 */
export type OfdSealAppearance = OfdSealBitmap | OfdSealOfd;

/** 位图印章的图片格式 */
export type SealBitmapFormat = "png" | "jpeg" | "gif" | "bmp" | "tiff";
