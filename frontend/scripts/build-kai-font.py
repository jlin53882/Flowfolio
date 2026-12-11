"""把全字庫正楷體（TW-Kai）裁成依 unicode-range 分塊的 woff2，並產生對應的 @font-face CSS。

為什麼要自己內嵌：iPhone 沒有「標楷體」，會退回系統黑體。字型來源是國家發展委員會的
全字庫正楷體（政府資料開放授權條款 1.0，可改作與散布），見 src/assets/fonts/tw-kai/README.md。

用法（需要 fonttools 與 brotli）：
  uv run --no-project --with fonttools --with brotli python frontend/scripts/build-kai-font.py <TW-Kai-98_1.ttf>
"""

from __future__ import annotations

import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

CHUNK = 800  # 每塊約 800 字，單塊約 0.5 MB，畫面用到哪塊才下載哪塊
ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "src" / "assets" / "fonts" / "tw-kai"
CSS_PATH = ROOT / "src" / "styles" / "kai-font.css"
FAMILY = "Flowfolio Kai"


def big5_chars() -> list[str]:
    """列出 Big5 能編碼的字元：常用字（約 5,400）、次常用字（約 7,650）與標點符號。"""
    result: list[str] = []
    seen: set[str] = set()
    for lead in range(0xA1, 0xFA):
        for trail in [*range(0x40, 0x7F), *range(0xA1, 0xFF)]:
            try:
                char = bytes([lead, trail]).decode("big5")
            except UnicodeDecodeError:
                continue
            if len(char) == 1 and char not in seen:
                seen.add(char)
                result.append(char)
    return result


def source_chars() -> set[str]:
    """專案畫面實際用到的非 ASCII 字元，放進第一塊，一般畫面只需下載這一塊。"""
    found: set[str] = set()
    for path in [ROOT / "index.html", *(ROOT / "src").rglob("*.js")]:
        found.update(char for char in path.read_text(encoding="utf-8") if ord(char) > 0x7F)
    return found


def ranges(codepoints: list[int]) -> str:
    codepoints = sorted(set(codepoints))
    parts: list[str] = []
    start = prev = codepoints[0]
    for value in [*codepoints[1:], None]:
        if value is not None and value == prev + 1:
            prev = value
            continue
        parts.append(f"U+{start:X}" if start == prev else f"U+{start:X}-{prev:X}")
        if value is not None:
            start = prev = value
    return ", ".join(parts)


def write_chunk(source: Path, chars: list[str], target: Path) -> None:
    options = subset.Options()
    options.flavor = "woff2"
    options.layout_features = []
    options.hinting = False
    options.desubroutinize = True
    options.notdef_outline = False
    font = TTFont(source)
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=[ord(char) for char in chars])
    subsetter.subset(font)
    font.flavor = "woff2"
    font.save(target)


def main(source: Path) -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_DIR.glob("*.woff2"):
        old.unlink()
    ui = [chr(code) for code in range(0x20, 0x7F)] + sorted(source_chars())
    ui_set = set(ui)
    # 其餘字元依 Unicode 排序後切塊；每塊的 unicode-range 是一段連續區間（扣掉第一塊已有的字），
    # 這樣 CSS 不必逐字列出，也不會有兩塊重疊。
    rest = sorted((char for char in big5_chars() if char not in ui_set), key=ord)
    chunks = [ui] + [rest[i : i + CHUNK] for i in range(0, len(rest), CHUNK)]
    spans = [[ord(char) for char in ui]]
    for index in range(1, len(chunks)):
        low = ord(chunks[index][0])
        high = ord(chunks[index + 1][0]) - 1 if index + 1 < len(chunks) else ord(chunks[index][-1])
        spans.append([code for code in range(low, high + 1) if chr(code) not in ui_set])
    css = [
        "/* 由 frontend/scripts/build-kai-font.py 產生，請勿手改。字型來源與授權見 assets/fonts/tw-kai/README.md */",
        "/* stylelint-disable */",
    ]
    total = 0
    for index, chars in enumerate(chunks):
        name = f"tw-kai-{index:02d}.woff2"
        write_chunk(source, chars, OUT_DIR / name)
        size = (OUT_DIR / name).stat().st_size
        total += size
        print(f"{name}: {len(chars)} 字, {size / 1024:.0f} KB")
        css.append(
            "@font-face {\n"
            f'  font-family: "{FAMILY}";\n'
            f'  src: url("../assets/fonts/tw-kai/{name}") format("woff2");\n'
            "  font-weight: 100 900;\n"
            "  font-style: normal;\n"
            "  font-display: swap;\n"
            f"  unicode-range: {ranges(spans[index])};\n"
            "}"
        )
    CSS_PATH.write_text("\n".join(css) + "\n", encoding="utf-8")
    print(f"共 {len(chunks)} 塊，{total / 1024 / 1024:.1f} MB")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
