"""Renders post-haste/icons/icon.svg to the PNG sizes the manifest names.

    python tools/render_icons.py

Needs Firefox, geckodriver, and the selenium package, as the tests do. The
browser draws the SVG onto a canvas of each size, which keeps the corners
transparent.
"""
import base64
import pathlib

from selenium import webdriver
from selenium.webdriver.firefox.options import Options

ICONS = pathlib.Path(__file__).resolve().parent.parent / "post-haste" / "icons"
SIZES = (16, 32, 48, 96, 128)

DRAW = """
const [uri, size, done] = arguments;
const image = new Image();
image.onload = () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  canvas.getContext('2d').drawImage(image, 0, 0, size, size);
  done(canvas.toDataURL('image/png').split(',')[1]);
};
image.onerror = () => done(null);
image.src = uri;
"""


def main():
    svg = (ICONS / "icon.svg").read_text(encoding="utf-8")
    options = Options()
    options.add_argument("-headless")
    driver = webdriver.Firefox(options=options)
    try:
        driver.get("about:blank")
        for size in SIZES:
            # An SVG with no size of its own is drawn at the browser's default
            # one, which is not square. Give it the size being rendered.
            sized = svg.replace("<svg ", f'<svg width="{size}" height="{size}" ', 1)
            uri = "data:image/svg+xml;base64," + base64.b64encode(sized.encode("utf-8")).decode("ascii")
            data = driver.execute_async_script(DRAW, uri, size)
            if not data:
                raise SystemExit(f"could not draw the icon at {size} px")
            (ICONS / f"icon-{size}.png").write_bytes(base64.b64decode(data))
            print(f"icon-{size}.png")
    finally:
        driver.quit()


if __name__ == "__main__":
    main()
