# 内置字体

`NotoSerifSC-Builtin.otf` 是随库分发的中文宋体，用于 OFD 文件没有内嵌字体时导出 PDF（见 `src/render/builtinFont.ts`）。

## 来源与许可

- 源字体：Noto Serif CJK SC Regular（同思源宋体 Source Han Serif 的设计）
- 来源：https://github.com/notofonts/noto-cjk
- 许可：SIL Open Font License 1.1，全文见 `LICENSE-NotoSerifCJK.txt`
- 该字体没有声明「保留字体名」（Reserved Font Name），所以允许裁剪后重新分发

## 这个子集是怎么做的

用 fontTools 的 pyftsubset，从完整字体（约 23 MB）裁剪到 GB2312 字符集（6763 个汉字，外加 ASCII 与常用符号），
同时去掉 PDF 用不到的排版表与提示程序：

```bash
# 1. 生成 GB2312 字符集文本（ASCII + GB2312 双字节字符 + 常用符号）
python3 - <<'PY'
ascii_text = "".join(chr(c) for c in range(0x20, 0x7F))
extra = "㎡①②③④⑤⑥⑦⑧⑨⑩√×÷°℃￥€$¥©®™•·—…‘’“”【】《》〈〉「」『』～﹏⁄№→←↑↓★☆■□▲△◆◇○●※§¶†‡‰′″"
chars = set(ascii_text) | set(extra)
for high in range(0xA1, 0xFF):
    for low in range(0xA1, 0xFF):
        try:
            chars.add(bytes([high, low]).decode("gb2312"))
        except UnicodeDecodeError:
            pass
open("chars-gb2312.txt", "w", encoding="utf-8").write("".join(sorted(chars)))
PY

# 2. 裁剪（去掉 GSUB/GPOS/GDEF 与提示程序；只保留必需的 name 记录）
pyftsubset NotoSerifCJKsc-Regular.otf \
  --text-file=chars-gb2312.txt \
  --output-file=NotoSerifSC-Builtin.otf \
  --layout-features= \
  --drop-tables+=GSUB,GPOS,GDEF,DSIG \
  --name-IDs='0,1,3,4,6,13,14' \
  --name-languages='*' \
  --notdef-outline \
  --no-hinting

# 3. 放回 assets/fonts/ 即可（运行时按需加载，见 src/render/builtinFont.ts）
```
