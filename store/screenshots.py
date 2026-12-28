"""Takes the store screenshots, 1280 x 800, into store/screenshots/.

    python store/screenshots.py

Uses the release build in a throwaway headless Firefox, on the made-up
mailbox in demo.html. No real account or mail is involved. Needs what the
tests need: Firefox and the selenium package.
"""

import base64
import pathlib
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "tests"))
import mock_gmail  # noqa: E402
import run_tests  # noqa: E402

OUT = HERE / "screenshots"
WIDTH, HEIGHT = 1280, 800
OFF = dict(darkMail="off", hideUpgrade=False)
POPUP_WIDTH = 340

mock_route = mock_gmail.Handler._route


def route(self):
    if "view=demo" in self.path:
        return self._send((HERE / "demo.html").read_text(encoding="utf-8"))
    return mock_route(self)


def resize(b, width, height):
    for _ in range(3):
        inner = b.js("return [innerWidth, innerHeight]")
        size = b.driver.get_window_size()
        b.driver.set_window_size(size["width"] + width - inner[0], size["height"] + height - inner[1])
        time.sleep(0.3)
    assert b.js("return [innerWidth, innerHeight]") == [width, height]


def open_demo(b, *steps, plain=False):
    b.load("view=demo")
    # Wait for the extension to notice that the page is dark.
    if not plain:
        b.wait_js("return !!document.querySelector('[gmt-dm=button]')", what="dark Compose button")
    for step in steps:
        b.js(step)
    time.sleep(2.5)


def shoot(b):
    return b.driver.get_screenshot_as_base64()


def compose_image(b, html):
    """A picture made of others, laid out by the browser."""
    with tempfile.TemporaryDirectory() as folder:
        page = pathlib.Path(folder) / "page.html"
        page.write_text('<!DOCTYPE html><meta charset="utf-8">' + html, encoding="utf-8")
        b.driver.get(page.as_uri())
        b.wait_js("return document.images.length === 2 && [...document.images].every((image) => image.complete && image.naturalWidth)", what="pictures")
        time.sleep(0.3)
        return shoot(b)


def save(name, data):
    (OUT / name).write_bytes(base64.b64decode(data))
    print(OUT / name)


def main():
    OUT.mkdir(exist_ok=True)
    mock_gmail.Handler._route = route
    server, port = mock_gmail.start()
    b = run_tests.Browser(port)
    try:
        resize(b, WIDTH, HEIGHT)
        b.set_scheme(dark=True)

        b.set_settings(**{**run_tests.DEFAULTS, **OFF})
        open_demo(b, "openMessage()", plain=True)
        before = shoot(b)

        b.set_settings(**run_tests.DEFAULTS)
        open_demo(b, "openMessage()")
        after = shoot(b)

        open_demo(b)
        inbox = shoot(b)

        open_demo(b, "openCompose()")
        b.driver.find_element("id", "to").send_keys("m")
        time.sleep(1.5)
        writing = shoot(b)

        b.open_popup()
        time.sleep(1)
        popup = b.driver.get_full_page_screenshot_as_base64()
        # All the settings, without the diagnostics below them. Firefox itself
        # scrolls a popup this tall.
        popup_height = b.js("return Math.floor([...document.querySelectorAll('fieldset')].pop().getBoundingClientRect().bottom + scrollY) - 1")
        print("settings panel height", popup_height)
        b.driver.switch_to.window(b.gmail_tab)

        picture = "position:absolute;left:0;top:0;width:1280px;height:800px"
        label = "position:absolute;bottom:22px;font:600 17px 'Segoe UI',sans-serif;padding:8px 18px;border-radius:20px"
        split = compose_image(b, f"""<body style="margin:0;overflow:hidden">
            <img style="{picture}" src="data:image/png;base64,{after}">
            <img style="{picture};clip-path:inset(0 640px 0 0)" src="data:image/png;base64,{before}">
            <div style="position:absolute;left:638px;top:0;width:4px;height:800px;background:#ffc533"></div>
            <div style="{label};right:662px;background:#ffffff;color:#1f1f1f;box-shadow:0 1px 6px #0006">Without Post Haste</div>
            <div style="{label};left:662px;background:#0842a0;color:#d3e3fd">With Post Haste</div></body>""")
        settings = compose_image(b, f"""<body style="margin:0;overflow:hidden">
            <img style="{picture};filter:brightness(.6)" src="data:image/png;base64,{inbox}">
            <div style="position:absolute;right:72px;top:{max(10, (HEIGHT - popup_height) // 2)}px;width:{POPUP_WIDTH}px;height:{popup_height}px;overflow:hidden;
                border-radius:8px;outline:1px solid #5a5d61;box-shadow:0 10px 40px #000c">
              <img style="display:block" src="data:image/png;base64,{popup}"></div></body>""")

        save("1-before-and-after.png", split)
        save("2-inbox.png", inbox)
        save("3-compose.png", writing)
        save("4-settings.png", settings)
    finally:
        b.quit()
        server.shutdown()


if __name__ == "__main__":
    main()
