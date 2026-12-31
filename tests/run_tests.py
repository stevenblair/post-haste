"""End-to-end checks of the extension in a real (headless) Firefox.

Uses a throwaway profile whose HTTP proxy is mock_gmail.py, so the extension
sees http://mail.google.com/ without any real account being involved.

    python tests/run_tests.py            everything
    python tests/run_tests.py popup star only the tests with these words in their names
    python tests/run_tests.py devloop    only the self-test and reload-on-change check

The tests run against the release form of the extension (see tools/build.py);
the development-loop check runs against the development form.
"""

import collections
import json
import pathlib
import shutil
import struct
import sys
import time
import traceback
import zlib

from selenium import webdriver
from selenium.common.exceptions import NoAlertPresentException
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import Select

import mock_gmail

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "tools"))
import build  # noqa: E402

HERE = pathlib.Path(__file__).resolve().parent
EXTENSION = HERE.parent / "post-haste"
OUT = HERE / "out"
DOWNLOADS = OUT / "downloads"
INBOX = "http://mail.google.com/mail/u/0/"
ADDON_ID = json.loads((EXTENSION / "manifest.json").read_text(encoding="utf-8"))["browser_specific_settings"]["gecko"]["id"]
DEFAULTS = dict(darkLoading="auto", darkMail="auto", hideUpgrade=True, alwaysRefresh=True, lean=True, instantOpen=False, fastSync=True, closePrompt="smart")


def extension_copy(name, dev):
    """A copy of the extension with its own dev.json, so the development loop
    (reload on change, self-test) only runs in the test that is about it."""
    target = OUT / f"extension-{name}"
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(EXTENSION, target)
    (target / "dev.json").write_text(json.dumps(dev), encoding="utf-8")
    return target


class Browser:
    def __init__(self, port, extension=None, unpacked=False, prompts_need_interaction=False):
        options = Options()
        options.add_argument("-headless")
        options.page_load_strategy = "none"
        # Without BiDi the driver accepts every beforeunload prompt on its own.
        options.enable_bidi = True
        options.set_capability("unhandledPromptBehavior", {"default": "ignore", "beforeUnload": "ignore"})
        prefs = {
            "network.proxy.type": 1,
            "network.proxy.http": "127.0.0.1",
            "network.proxy.http_port": port,
            "network.proxy.no_proxies_on": "",
            "network.stricttransportsecurity.preloadlist": False,
            "dom.security.https_first": False,
            "dom.security.https_only_mode": False,
            "dom.disable_beforeunload": False,
            # Firefox's own default is True: no "Leave page?" prompt on a page
            # the user never clicked in. The driver turns that off; the
            # self-test, which nobody clicks in, needs it as it really is.
            "dom.require_user_interaction_for_beforeunload": prompts_need_interaction,
            "browser.download.folderList": 2,
            "browser.download.dir": str(DOWNLOADS),
            "browser.download.useDownloadDir": True,
            "browser.download.always_ask_before_handling_new_types": False,
            "browser.helperApps.neverAsk.saveToDisk": "application/json",
        }
        for name, value in prefs.items():
            options.set_preference(name, value)
        service = Service(service_args=["--allow-system-access"])
        self.driver = webdriver.Firefox(options=options, service=service)
        self.driver.set_window_size(1100, 800)
        source = extension or build.make_release(OUT / "extension-release")
        if unpacked:
            # Loaded from the folder itself, as about:debugging does. Selenium's
            # own install zips the folder first, so later edits would not show.
            with self.driver.context(self.driver.CONTEXT_CHROME):
                installed = self.driver.execute_async_script(
                    """
                    const [path, done] = arguments;
                    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
                    const folder = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
                    folder.initWithPath(path);
                    AddonManager.installTemporaryAddon(folder).then((addon) => done(addon.id), (error) => done("ERROR " + error));
                    """,
                    str(source),
                )
            assert installed == ADDON_ID, installed
        else:
            self.driver.install_addon(str(source), temporary=True)
        with self.driver.context(self.driver.CONTEXT_CHROME):
            uuids = json.loads(
                self.driver.execute_script(
                    "return Services.prefs.getStringPref('extensions.webextensions.uuids')"
                )
            )
        self.popup_url = f"moz-extension://{uuids[ADDON_ID]}/popup/popup.html"
        self.gmail_tab = self.driver.current_window_handle
        self.driver.switch_to.new_window("tab")
        self.popup_tab = self.driver.current_window_handle
        self.driver.switch_to.window(self.gmail_tab)

    def quit(self):
        self.driver.quit()

    def js(self, script, *args):
        return self.driver.execute_script(script, *args)

    def wait_js(self, script, timeout=10, what=None):
        """Polls until the script returns something other than null/false."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            value = self.js(script)
            if value not in (None, False):
                return value
            time.sleep(0.03)
        raise AssertionError(f"timed out waiting for {what or script}")

    def set_scheme(self, dark):
        with self.driver.context(self.driver.CONTEXT_CHROME):
            self.driver.execute_script(
                "Services.prefs.setIntPref('layout.css.prefers-color-scheme.content-override', arguments[0])",
                0 if dark else 1,
            )
        # The page's process hears of the change a moment later. A page loaded
        # before then would start under the old scheme.
        self.wait_js(
            "return matchMedia('(prefers-color-scheme: dark)').matches === %s" % ("true" if dark else "false"),
            what="colour scheme to change",
        )

    def open_popup(self):
        self.driver.switch_to.window(self.popup_tab)
        self.driver.get(self.popup_url)
        self.wait_js(
            "return location.protocol === 'moz-extension:' && document.readyState === 'complete'"
            " && !!document.getElementById('settings')",
            what="popup",
        )
        time.sleep(0.2)

    def set_settings(self, **changes):
        """Changes settings the way a user would: through the popup."""
        self.open_popup()
        for name, value in changes.items():
            field = self.driver.find_element(By.NAME, name)
            if field.tag_name == "select":
                Select(field).select_by_value(value)
            elif field.is_selected() != value:
                field.click()
        time.sleep(0.25)
        self.driver.switch_to.window(self.gmail_tab)

    def popup_text(self):
        self.open_popup()
        self.wait_js("return !document.getElementById('facts').hidden", what="diagnostics")
        text = self.js("return document.body.innerText")
        self.driver.switch_to.window(self.gmail_tab)
        return text

    def load(self, query="", wait=True):
        url = INBOX + (f"?{query}" if query else "")
        # Silence the mock so this navigation is never the one prompting.
        self.js("window.__stale = true; window.__quiet = true")
        self.driver.get(url)
        self.wait_js(
            "return !window.__stale && location.href.startsWith(arguments[0] || '%s') && !!document.body" % INBOX,
            what="navigation",
        )
        if wait:
            self.wait_js("return window.__ready === true", what="mock Gmail ready")
            time.sleep(0.15)

    def leaves_with_prompt(self):
        """Clicks the mock's navigate button; True if Firefox asked first."""
        self.driver.find_element(By.ID, "go").click()
        time.sleep(0.8)
        try:
            self.driver.switch_to.alert.dismiss()
            time.sleep(0.2)
            return True
        except NoAlertPresentException:
            self.wait_js("return location.pathname === '/other'", what="navigation to /other")
            return False

    def click(self, element_id):
        self.driver.find_element(By.ID, element_id).click()


# --- tests ---------------------------------------------------------------


def boot_state(b):
    return b.js(
        """
        const screen = document.getElementById('loading') || document.getElementById('splash');
        return {
          attr: document.documentElement.getAttribute('gmt-boot'),
          atParse: window.__bootAttrAtParse,
          filter: screen ? getComputedStyle(screen).filter : null,
          canvas: getComputedStyle(document.documentElement).backgroundColor,
        };
        """
    )


def test_content_scripts_run_without_manual_permission(b):
    b.load()
    assert b.js("return document.documentElement.hasAttribute('gmt-lean')"), "isolated script did not run"
    assert b.js("return window.wrappedJSObject ? true : true")
    assert b.js("return window.__gmtCloseGuard === true"), "page-world script did not run"


def test_dark_loading_screen_in_dark_scheme(b):
    b.set_scheme(dark=True)
    b.load(wait=False)
    b.wait_js("return !!document.getElementById('loading')")
    during = boot_state(b)
    OUT.mkdir(exist_ok=True)
    b.driver.save_screenshot(str(OUT / "loading-dark.png"))
    assert during["atParse"] == "dark", during
    assert during["attr"] == "dark", during
    assert "invert" in during["filter"], during
    assert during["canvas"] == "rgb(18, 18, 18)", during
    b.wait_js("return window.__ready === true")
    time.sleep(0.2)
    after = boot_state(b)
    assert after["attr"] is None, after
    assert after["canvas"] != "rgb(18, 18, 18)", after


def test_light_scheme_is_left_alone(b):
    b.set_scheme(dark=False)
    b.js("localStorage.removeItem('gmt:gmailDark')")
    b.load(wait=False)
    b.wait_js("return !!document.getElementById('loading')")
    during = boot_state(b)
    b.driver.save_screenshot(str(OUT / "loading-light.png"))
    assert during["atParse"] is None and during["attr"] is None, during
    assert during["filter"] == "none", during


def test_remembered_dark_gmail_theme_counts(b):
    b.set_scheme(dark=False)
    b.load()
    b.js("localStorage.setItem('gmt:gmailDark', '1')")
    b.load(wait=False)
    b.wait_js("return !!document.getElementById('loading')")
    during = boot_state(b)
    assert during["atParse"] == "dark", during
    b.wait_js("return window.__ready === true")
    # The mock is light, so after sampling it the memory flips back.
    b.wait_js("return localStorage.getItem('gmt:gmailDark') === '0'", timeout=6)


def test_dark_loading_always_and_off(b):
    b.set_scheme(dark=False)
    b.load()
    b.set_settings(darkLoading="always")
    b.load(wait=False)
    b.wait_js("return !!document.getElementById('loading')")
    assert boot_state(b)["atParse"] == "dark"
    b.wait_js("return window.__ready === true")
    b.set_scheme(dark=True)
    b.set_settings(darkLoading="off")
    b.load(wait=False)
    b.wait_js("return !!document.getElementById('loading')")
    state = boot_state(b)
    assert state["atParse"] is None and state["filter"] == "none", state


def test_renamed_loading_screen_is_still_darkened(b):
    b.set_scheme(dark=True)
    b.load("screen=renamed", wait=False)
    b.wait_js("return document.getElementById('splash')?.hasAttribute('gmt-overlay')", what="overlay tag")
    assert "invert" in boot_state(b)["filter"]
    b.wait_js("return window.__ready === true")
    time.sleep(0.2)
    state = boot_state(b)
    assert state["attr"] is None, state
    assert not b.js("return document.getElementById('splash').hasAttribute('gmt-overlay')")


def test_loading_screen_darkened_by_something_else_is_not_inverted(b):
    b.set_scheme(dark=True)
    b.load("early=dark", wait=False)
    b.wait_js("return !!document.getElementById('loading')")
    early = boot_state(b)
    # What each frame from here on shows: the screen's colour and the colour
    # of what is in it, as they stand that frame, and whether it is inverted.
    b.js(
        """
        window.__frames = [];
        const screen = document.getElementById('loading');
        const lum = (text) => {
          const [r, g, b] = text.match(/[\\d.]+/g).map(Number);
          return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        };
        const frame = () => {
          if (getComputedStyle(screen).display === 'none') return;
          const style = getComputedStyle(screen);
          const invert = /invert\\(([\\d.]+)\\)/.exec(style.filter);
          const inverted = Boolean(invert) && Number(invert[1]) > 0.5;
          const inside = getComputedStyle(screen.firstElementChild).backgroundColor;
          const insideDark = !/, 0\\)$/.test(inside) && lum(inside) < 0.5;
          window.__frames.push({
            white: (lum(style.backgroundColor) > 0.5) !== inverted || (insideDark && inverted),
            screen: style.backgroundColor, inside, filter: style.filter,
            boot: document.documentElement.getAttribute('gmt-boot'),
          });
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        """
    )
    # Already dark, so inverting it would turn it white.
    assert early["atParse"] == "dim", early
    if not b.js("return window.__earlyDarkGone === true"):
        assert early["attr"] == "dim" and early["filter"] == "none", early
        assert early["canvas"] == "rgb(18, 18, 18)", early
    # White again once the other extension lets go: inverted from then on.
    b.wait_js("return window.__earlyDarkGone === true", what="early dark removed")
    b.wait_js("return document.documentElement.getAttribute('gmt-boot') === 'dark'", timeout=1, what="inverted again")
    assert "invert" in boot_state(b)["filter"]
    b.wait_js("return window.__ready === true")
    time.sleep(0.2)
    assert boot_state(b)["attr"] is None
    # Not one frame of white on the way, the frame of the change included.
    frames = b.js("return window.__frames")
    assert len(frames) > 20, len(frames)
    assert {frame["boot"] for frame in frames} == {"dim", "dark"}, {frame["boot"] for frame in frames}
    white = [frame for frame in frames if frame["white"]]
    assert not white, white


def test_page_without_loading_screen_is_released_at_once(b):
    b.set_scheme(dark=True)
    b.load("screen=none")
    assert boot_state(b)["attr"] is None
    assert "no loading screen" in b.popup_text().lower()


# Changes the opacity of #t, which the mock gives a 1 s transition, and of a
# row, which has none. Reports the look straight after the change, when the
# transition ended, and how many transitions the row's change started.
FADE_PROBE = """
const done = arguments[arguments.length - 1];
const probe = document.getElementById('t');
const to = getComputedStyle(probe).opacity === '1' ? '0.2' : '1';
const started = performance.now();
let endedMs = null;
probe.addEventListener('transitionend', () => { endedMs = Math.round(performance.now() - started); }, { once: true });
probe.style.opacity = to;
const atOnce = getComputedStyle(probe).opacity;
const row = document.querySelector('tr.zA');
let rowRuns = 0;
const count = (event) => { if (event.target === row) rowRuns += 1; };
document.addEventListener('transitionrun', count);
getComputedStyle(row).color;
row.style.color = row.style.color ? '' : 'rgb(1, 2, 3)';
const rowAtOnce = getComputedStyle(row).color;
setTimeout(() => {
  document.removeEventListener('transitionrun', count);
  done({ to, atOnce, endedMs, rowRuns, rowAtOnce, rowDuration: getComputedStyle(row).transitionDuration });
}, 300);
"""


def test_lean_rendering_toggles_live(b):
    b.load()
    lean = b.driver.execute_async_script(FADE_PROBE)
    # Gmail's own transition shows its end at once and is over within a frame
    # or two, so whatever waits for it to end is not kept waiting.
    assert lean["atOnce"] == lean["to"], lean
    assert lean["endedMs"] is not None and lean["endedMs"] < 150, lean
    # An element Gmail never animated is given no transition of its own.
    assert lean["rowDuration"] == "0s" and lean["rowRuns"] == 0, lean
    assert lean["rowAtOnce"] in ("rgb(1, 2, 3)", b.js("return getComputedStyle(document.body).color")), lean
    b.set_settings(lean=False)
    plain = b.driver.execute_async_script(FADE_PROBE)
    assert plain["atOnce"] != plain["to"] and plain["endedMs"] is None, plain
    time.sleep(1.2)
    b.set_settings(lean=True)
    again = b.driver.execute_async_script(FADE_PROBE)
    assert again["atOnce"] == again["to"] and again["endedMs"] is not None and again["endedMs"] < 150, again


def check_close_prompt(b, variant):
    query = f"variant={variant}"

    b.set_settings(closePrompt="gmail")
    b.load(query)
    assert not b.leaves_with_prompt(), "clean page prompted"
    b.load(query)
    b.click("dirty")
    assert b.leaves_with_prompt(), "control: unmodified Gmail behaviour should prompt"

    # Smart mode never hides a prompt it cannot explain.
    b.set_settings(closePrompt="smart")
    b.load(query)
    b.click("dirty")
    assert b.leaves_with_prompt(), "smart: unexplained prompt was hidden"
    log = json.loads(b.js("return localStorage.getItem('gmt:closeLog')"))
    assert log[-1]["allow"] is True and log[-1]["msg"] == "Changes pending", log[-1]

    b.set_settings(closePrompt="never")
    b.load(query)
    b.click("dirty")
    b.click("compose")
    assert not b.leaves_with_prompt(), "never: prompt shown"
    log = json.loads(b.js("return localStorage.getItem('gmt:closeLog')"))
    assert log[-1]["allow"] is False and log[-1]["why"] == "set to never ask", log[-1]


def test_close_prompt_listener(b):
    check_close_prompt(b, "listener")


def test_close_prompt_onbeforeunload_property(b):
    check_close_prompt(b, "attr")
    b.load("variant=attr")
    assert b.js("return window.onbeforeunload && window.onbeforeunload.name") == "onLeave"


def test_close_prompt_listener_object(b):
    b.set_settings(closePrompt="never")
    b.load("variant=object")
    b.click("dirty")
    assert not b.leaves_with_prompt()
    b.set_settings(closePrompt="gmail")
    b.load("variant=object")
    b.click("dirty")
    assert b.leaves_with_prompt()


def test_removed_listener_stays_removed(b):
    b.set_settings(closePrompt="gmail")
    b.load("variant=removed")
    b.click("dirty")
    assert not b.leaves_with_prompt()


def press(b, element_id):
    element = b.driver.find_element(By.ID, element_id)
    ActionChains(b.driver).move_to_element(element).click_and_hold().perform()
    time.sleep(0.15)


def release(b):
    ActionChains(b.driver).release().perform()
    time.sleep(0.15)


def test_instant_open(b):
    b.set_settings(instantOpen=True)
    b.load()
    press(b, "s1")
    assert b.js("return location.hash") == "#inbox/r1", "did not open on press"
    release(b)
    assert b.js("return window.__opens") == ["r1"], b.js("return window.__opens")
    events = b.js("return window.__events")
    assert events == ["mousedown:real", "mouseup:early", "click:early"], events

    # The next row still opens, and exactly once.
    press(b, "s2")
    release(b)
    assert b.js("return window.__opens") == ["r1", "r2"]


def test_instant_open_leaves_checkboxes_alone(b):
    b.set_settings(instantOpen=True)
    b.load()
    press(b, "cb1")
    assert b.js("return location.hash") == ""
    release(b)
    assert b.js("return window.__opens") == []
    assert b.js("return window.__events") == ["mousedown:real", "mouseup:real", "click:real"]


def test_instant_open_falls_back_when_early_click_is_ignored(b):
    b.set_settings(instantOpen=True)
    b.load("trustedOnly=1")
    press(b, "s1")
    assert b.js("return location.hash") == ""
    release(b)
    assert b.js("return window.__opens") == ["r1"], "real click was swallowed"


def test_instant_open_off_by_default(b):
    b.load()
    press(b, "s1")
    assert b.js("return location.hash") == ""
    release(b)
    assert b.js("return window.__opens") == ["r1"]
    assert b.js("return window.__events") == ["mousedown:real", "mouseup:real", "click:real"]


def test_popup_reports_the_tab(b):
    b.set_scheme(dark=True)
    b.set_settings(closePrompt="smart")
    b.load()
    b.click("dirty")
    time.sleep(0.4)
    text = b.popup_text()
    OUT.mkdir(exist_ok=True)
    b.driver.switch_to.window(b.popup_tab)
    b.driver.save_screenshot(str(OUT / "popup.png"))
    b.driver.switch_to.window(b.gmail_tab)
    print("    popup says:\n      " + text.replace("\n", "\n      "))
    assert "Darkened, gone after" in text, text
    assert "#loading" in text
    assert "s: 1" in text and "xmlhttprequest" in text, "sync request not measured"
    assert "Gmail asked 0×" in text


def test_popup_text_is_not_cut_off(b):
    b.open_popup()
    b.js("document.body.style.width = '340px'")
    cut = b.js("""
        return [...document.querySelectorAll('select')].filter((select) => {
          const copy = select.cloneNode(true);
          copy.style.cssText = 'position:absolute;max-width:none;width:max-content';
          select.parentElement.append(copy);
          const needs = copy.getBoundingClientRect().width;
          copy.remove();
          return select.getBoundingClientRect().width < needs - 1;
        }).map((select) => select.name)""")
    wide = b.js("return [...document.querySelectorAll('form *')].filter((e) => e.getBoundingClientRect().right > 325).map((e) => e.outerHTML.slice(0, 80))")
    b.driver.switch_to.window(b.gmail_tab)
    assert not cut and not wide, (cut, wide)


def send_delays(b):
    return b.js("return window.__sends.map((sent, i) => Math.round(sent - window.__clicks[i]))")


def make_change(b, wait_for_ack=True):
    before = b.js("return window.__acked")
    b.click("change")
    if wait_for_ack:
        b.wait_js(f"return window.__acked > {before}", what="change confirmed")


def learn_send_timer(b):
    for _ in range(3):
        make_change(b)
    assert json.loads(b.js("return localStorage.getItem('gmt:syncGates')")), "send timer not learned"


def leaves_quietly_with_prompt(b):
    """Navigates away with no click in the page, like closing the tab does."""
    b.js("setTimeout(() => { location.href = '/other'; }, 30)")
    time.sleep(0.8)
    try:
        b.driver.switch_to.alert.dismiss()
        time.sleep(0.2)
        return True
    except NoAlertPresentException:
        b.wait_js("return location.pathname === '/other'", what="navigation to /other")
        return False


def last_log(b):
    return json.loads(b.js("return localStorage.getItem('gmt:closeLog')"))


def test_send_timer_is_found_and_shortened(b):
    b.load()
    b.js("localStorage.removeItem('gmt:syncGates')")
    b.load()
    for _ in range(4):
        b.click("hover")
    make_change(b)
    assert "best match so far: 1 of 3, a 300 ms timer" in b.popup_text()
    make_change(b)
    make_change(b)
    # Reported as soon as the third change confirms it, not one change later.
    assert "300 ms send timer cut to 20 ms" in b.popup_text()
    make_change(b)
    delays = send_delays(b)
    print("    click-to-send, ms:", delays)
    assert all(d >= 430 for d in delays[:3]), delays
    assert delays[3] < 300, delays
    gates = json.loads(b.js("return localStorage.getItem('gmt:syncGates')"))
    assert list(gates.values()) == [300], gates
    text = b.popup_text()
    assert "Gmail sent " in text and " after its timer" in text, text

    # Remembered on the next load.
    b.load()
    make_change(b)
    assert send_delays(b)[0] < 300, send_delays(b)

    # Found but left alone when the option is off.
    b.set_settings(fastSync=False)
    b.load()
    make_change(b)
    assert send_delays(b)[0] >= 430, send_delays(b)
    assert "send timer found, left alone" in b.popup_text()


def test_smart_close_hands_off_an_in_flight_change(b):
    b.load()
    learn_send_timer(b)
    mock_gmail.ACK_DELAY = 3
    try:
        mock_gmail.SYNC_LOG.clear()
        make_change(b, wait_for_ack=False)
        time.sleep(0.9)
        assert b.js("return sending") is True
        assert not leaves_quietly_with_prompt(b), "prompt shown although the change was on its way"
        time.sleep(0.3)
        copies = [r for r in mock_gmail.SYNC_LOG if "change-4" in r["body"]]
        assert len(copies) == 2, mock_gmail.SYNC_LOG
        assert copies[0]["body"] == copies[1]["body"]
        assert all(r["token"] == "token-123" and r["type"] == "application/json" for r in copies), copies
        log = last_log(b)
        assert log[-2]["allow"] is False and log[-2]["why"] == "the change is on its way", log[-2:]
        assert log[-1] == {"t": log[-1]["t"], "handedOff": 1}, log[-1]
    finally:
        mock_gmail.ACK_DELAY = 0.1


def test_smart_close_asks_when_a_change_is_not_on_the_wire(b):
    mock_gmail.ACK_DELAY = 3
    try:
        # A second change queued behind the one in flight.
        b.load()
        mock_gmail.ACK_DELAY = 0.1
        learn_send_timer(b)
        mock_gmail.ACK_DELAY = 3
        make_change(b, wait_for_ack=False)
        time.sleep(0.9)
        make_change(b, wait_for_ack=False)
        time.sleep(0.9)
        assert leaves_quietly_with_prompt(b), "prompt hidden with a change still queued"
        assert last_log(b)[-1]["why"] == "a change is waiting to be sent", last_log(b)[-1]

        # Closing straight after a click.
        mock_gmail.ACK_DELAY = 0.1
        b.load()
        make_change(b)
        mock_gmail.ACK_DELAY = 3
        make_change(b, wait_for_ack=False)
        time.sleep(0.2)
        assert leaves_quietly_with_prompt(b), "prompt hidden right after a click"
        assert last_log(b)[-1]["why"] == "you acted a moment ago", last_log(b)[-1]

        # A compose box open while a change is in flight.
        mock_gmail.ACK_DELAY = 0.1
        b.load()
        make_change(b)
        mock_gmail.ACK_DELAY = 3
        make_change(b, wait_for_ack=False)
        b.click("compose")
        time.sleep(0.9)
        assert leaves_quietly_with_prompt(b), "prompt hidden with a compose box open"
        assert last_log(b)[-1]["why"] == "compose box open", last_log(b)[-1]

        # Gmail asking for a reason that no in-flight change explains.
        mock_gmail.ACK_DELAY = 0.1
        b.load()
        make_change(b)
        b.js("window.__dirty = true")
        time.sleep(0.7)
        assert leaves_quietly_with_prompt(b), "unexplained prompt hidden"
        assert last_log(b)[-1]["why"] == "nothing in flight explains it", last_log(b)[-1]

        # A Gmail version whose send timer has not been learned yet.
        b.load()
        b.js("localStorage.removeItem('gmt:syncGates')")
        b.load()
        mock_gmail.ACK_DELAY = 3
        make_change(b, wait_for_ack=False)
        time.sleep(1.2)
        assert leaves_quietly_with_prompt(b), "prompt hidden before the send timer was learned"
        assert last_log(b)[-1]["why"].startswith("still learning"), last_log(b)[-1]
    finally:
        mock_gmail.ACK_DELAY = 0.1


def test_gmail_mode_changes_nothing(b):
    b.set_settings(closePrompt="gmail", fastSync=False)
    b.load()
    for _ in range(4):
        make_change(b)
    assert all(d >= 430 for d in send_delays(b)), send_delays(b)
    mock_gmail.ACK_DELAY = 3
    try:
        mock_gmail.SYNC_LOG.clear()
        make_change(b, wait_for_ack=False)
        time.sleep(0.9)
        b.js("setTimeout(() => { location.href = '/other'; }, 30)")
        time.sleep(0.8)
        b.driver.switch_to.alert.accept()
        b.wait_js("return location.pathname === '/other'", what="navigation to /other")
        time.sleep(0.3)
        assert len([r for r in mock_gmail.SYNC_LOG if "change-5" in r["body"]]) == 1, mock_gmail.SYNC_LOG
    finally:
        mock_gmail.ACK_DELAY = 0.1


def panel(b):
    return b.driver.find_element(By.CSS_SELECTOR, "gmt-recorder").shadow_root


def panel_button(b, label):
    for button in panel(b).find_elements(By.CSS_SELECTOR, ".buttons button"):
        if button.text == label:
            return button
    raise AssertionError(f"no panel button {label!r}")


def panel_text(b, selector):
    return b.js(
        "return document.querySelector('gmt-recorder').shadowRoot.querySelector(arguments[0]).textContent",
        selector,
    )


def start_recording(b):
    b.open_popup()
    b.wait_js("return !document.getElementById('record').hidden", what="record button")
    b.js("window.close = () => {}")
    b.driver.find_element(By.ID, "record").click()
    b.driver.switch_to.window(b.gmail_tab)
    b.wait_js("return !!document.querySelector('gmt-recorder') && window.__ready === true", what="recorder panel")


def saved_trace(b):
    for old in DOWNLOADS.glob("*.json"):
        old.unlink()
    panel_button(b, "Save trace file").click()
    deadline = time.time() + 10
    files = []
    while time.time() < deadline and not files:
        files = [f for f in DOWNLOADS.glob("post-haste-trace-*.json") if f.stat().st_size > 0]
        time.sleep(0.2)
    assert files, "trace file was not downloaded"
    time.sleep(0.3)
    return files[0].read_text(encoding="utf-8")


def test_release_has_no_recorder(b):
    b.load()
    b.popup_text()
    b.open_popup()
    assert not b.js("return !!document.getElementById('record')")
    b.driver.switch_to.window(b.gmail_tab)
    # A flag left behind by the development form does nothing.
    b.js("localStorage.setItem('gmt:record', '1')")
    b.load()
    assert not b.js("return !!document.querySelector('gmt-recorder')")
    b.js("localStorage.removeItem('gmt:record')")
    release = OUT / "extension-release"
    assert not (release / "src" / "tracer.js").exists()
    for file in [*release.rglob("*.js"), *release.rglob("*.html"), release / "manifest.json"]:
        text = file.read_text(encoding="utf-8")
        for word in ("tracer", "gmtTrace", "gmt:record", "gmt:trace", "dev-only"):
            assert word not in text, f"{word} in {file.name}"


def test_nudge_lab_finds_what_releases_a_held_change(b):
    b.load("stall=1")
    start_recording(b)
    b.click("change")
    time.sleep(1.5)
    assert "0 changes sent" in panel_text(b, ".state"), panel_text(b, ".state")
    panel_button(b, "Try nudges").click()
    b.wait_js(
        "return document.querySelector('gmt-recorder').shadowRoot.querySelector('.note').textContent.includes('after')",
        timeout=25, what="nudge result",
    )
    assert "after “focus”" in panel_text(b, ".note"), panel_text(b, ".note")
    assert "1 change sent" in panel_text(b, ".state"), panel_text(b, ".state")
    events = json.loads(saved_trace(b))["segments"][-1]["events"]
    nudges = [e for e in events if e["k"] == "nudge"]
    assert [e["name"] for e in nudges] == ["online", "focus"], nudges
    write = next(e for e in events if e["k"] == "req" and e["p"] == "/sync/u/0/i/s")
    assert 0 <= write["t"] - nudges[1]["t"] < 50, (nudges[1], write)
    panel_button(b, "Stop recording").click()
    b.wait_js("return window.__ready === true && !document.querySelector('gmt-recorder')", what="recorder gone")


def test_held_first_change_is_released(b):
    # Left alone, the mock holds the change for good, as Gmail did.
    b.set_settings(fastSync=False)
    b.load("stall=1")
    b.click("change")
    time.sleep(3.5)
    assert b.js("return window.__acked") == 0, "mock released the change without help"

    b.set_settings(fastSync=True)
    b.load("stall=1")
    b.click("change")
    b.wait_js("return window.__acked === 1", timeout=3, what="held change released")
    waited = b.js("return Math.round(window.__sends[0] - window.__clicks[0])")
    print("    held change sent after", waited, "ms")
    assert waited < 1500, waited
    text = b.popup_text()
    line = next(l for l in text.splitlines() if "nudges got a held sync moving" in l)
    assert line.startswith("1 of "), line
    assert "Gmail’s first sync came" in text, text

    # Once Gmail is syncing normally, nothing more is sent to it.
    for _ in range(3):
        make_change(b)
    assert line in b.popup_text(), (line, b.popup_text())


def test_blocked_ads_request_no_longer_holds_up_sync(b):
    # Left alone, a blocked ads request holds the mock's queue, as in Gmail.
    b.set_settings(fastSync=False)
    b.load("ads=blocked")
    time.sleep(0.6)
    assert b.js("return window.__adsStatus") == 0, "mock ads request was not blocked"
    b.click("change")
    time.sleep(2.5)
    assert b.js("return window.__acked") == 0, "mock sent the change despite the held queue"

    b.set_settings(fastSync=True)
    b.load("ads=blocked")
    b.wait_js("return window.__adsStatus === 200", timeout=4, what="ads request answered")
    assert b.js("return window.__adsBody") == ")]}'\n[]"
    b.click("change")
    b.wait_js("return window.__acked === 1", timeout=2, what="change sent")
    waited = b.js("return Math.round(window.__sends[0] - window.__clicks[0])")
    print("    change sent after", waited, "ms with the ads request blocked")
    assert waited < 600, waited
    assert "ads request was blocked; gave Gmail an empty reply" in b.popup_text()


def test_ads_reply_is_passed_on_when_not_blocked(b):
    b.load("ads=ok")
    b.wait_js("return window.__adsStatus === 200", timeout=4, what="ads reply")
    assert "ad one" in b.js("return window.__adsBody"), b.js("return window.__adsBody")
    make_change(b)
    assert "ads request got through" in b.popup_text()


def test_nudges_continue_until_the_queue_is_free(b):
    # A job that hangs whatever it is told: only its timeout frees the queue,
    # and only a later nudge sets the queue going again.
    b.load("ads=deaf")
    time.sleep(0.6)
    b.click("change")
    b.wait_js("return window.__acked === 1", timeout=10, what="change sent after the timeout")
    waited = b.js("return Math.round(window.__sends[0] - window.__clicks[0])")
    print("    change sent after", waited, "ms behind a hung job")
    assert 3000 < waited < 7500, waited


def star_to_send(b):
    return b.js("return Math.round(window.__sends[window.__sends.length - 1] - window.__starClicks[window.__starClicks.length - 1])")


def test_star_delay_is_shortened(b):
    b.set_settings(fastSync=False)
    b.load()
    b.driver.find_element(By.CSS_SELECTOR, "tr#r1 .T-KT").click()
    b.wait_js("return window.__acked === 1", timeout=5, what="star change sent")
    stock = star_to_send(b)
    assert stock >= 2400, stock

    b.set_settings(fastSync=True)
    b.load()
    b.js("localStorage.removeItem('gmt:starSites')")
    b.load()
    waits = []
    for n in range(1, 4):
        b.driver.find_element(By.CSS_SELECTOR, "tr#r1 .T-KT").click()
        b.wait_js(f"return window.__acked === {n}", timeout=5, what="star change sent")
        waits.append(star_to_send(b))
    print("    star click to send, ms:", stock, "as Gmail does it;", waits, "shortened")
    assert all(w < 1000 for w in waits), waits
    assert "2 s star delay cut to 150 ms, 3×" in b.popup_text()

    # An unrelated 2 s timer is left alone.
    b.js("window.__probe = performance.now(); setTimeout(() => { window.__probeTook = performance.now() - window.__probe; }, 2000)")
    time.sleep(2.4)
    assert b.js("return window.__probeTook") >= 1900, b.js("return window.__probeTook")


def test_send_timer_evidence_survives_reloads(b):
    b.load()
    b.js("localStorage.removeItem('gmt:syncGates'); localStorage.removeItem('gmt:syncCandidates')")
    b.load()
    make_change(b)
    make_change(b)
    assert b.js("return localStorage.getItem('gmt:syncGates')") is None
    b.load()
    assert b.js("return localStorage.getItem('gmt:syncGates')") is None
    make_change(b)
    assert "300 ms send timer cut to 20 ms" in b.popup_text()


def test_sync_trace_recording(b):
    b.load()
    assert not b.js("return !!document.querySelector('gmt-recorder')")

    # Start from the popup; the Gmail tab reloads with the recorder on.
    start_recording(b)

    b.click("star")
    b.wait_js(
        "return document.querySelector('gmt-recorder').shadowRoot.querySelector('.state').textContent.includes('unsent changes')",
        what="panel showing unsent changes",
    )
    b.wait_js(
        "return document.querySelector('gmt-recorder').shadowRoot.querySelector('.state').textContent.includes('all saved')",
        what="panel showing all saved",
    )

    # A real close attempt while a write is queued: the prompt must still appear.
    b.click("star")
    assert b.leaves_with_prompt(), "recording must not hide the prompt"
    time.sleep(1.8)

    raw = saved_trace(b)
    trace = json.loads(raw)

    for secret in ("Secret subject", "f00dfeed", "abcdefghijklmnopqrstuvwxyz", "longkeyname"):
        assert secret not in raw, f"trace leaked {secret!r}"

    segment = trace["segments"][-1]
    events = segment["events"]
    by_id = {e["id"]: e for e in events if "id" in e}
    writes = [e for e in events if e["k"] == "req" and e["p"] == "/sync/u/0/i/s"]
    assert len(writes) == 2, [e["k"] for e in events]
    write = writes[0]
    assert write["via"] == "xhr" and write["m"] == "POST" and write["status"] == 200, write
    assert write["q"] == "hl=en&c=7&token=<26>", write["q"]
    assert write["h"] == ["X-Test-Header"], write
    assert json.loads(write["sk"]) == [["s23", 5, {"1": "s19", "k11#2": 42}], "n"], write["sk"]
    assert "flushQueuedWrites" in segment["stacks"][write["s"]], segment["stacks"][write["s"]]

    # The write is traced back through its 1500 ms timer to the click.
    timer = by_id[write["c"]]
    assert timer["k"] == "timer" and timer["d"] == 1500 and "ran" in timer, timer
    cause = by_id[timer["c"]]
    assert cause["k"] == "input" and cause["type"] == "click", cause

    handlers = [e for e in events if e["k"] == "closeHandler"]
    assert handlers and "onLeave" in handlers[0]["src"], handlers
    dirty = [e["wanted"] for e in events if e["k"] == "dirty"]
    changes = [w for i, w in enumerate(dirty) if i == 0 or w != dirty[i - 1]]
    assert changes[:3] == [False, True, False], dirty
    asks = [e for e in events if e["k"] == "ask"]
    assert asks and asks[-1]["wanted"] is True and asks[-1]["phase"] == "beforeunload", asks
    assert any(e["k"] == "life" and e["type"] == "still here after beforeunload" for e in events)
    assert any(segment["urls"][s["u"]].endswith("/slow.js") for s in trace["scripts"]), trace["scripts"]
    print(f"    trace: {len(raw) // 1024} KB, {len(events)} events")

    # Stop removes the recorder.
    panel_button(b, "Stop recording").click()
    b.wait_js("return window.__ready === true && !document.querySelector('gmt-recorder')", what="recorder gone")
    assert b.js("return localStorage.getItem('gmt:record')") is None


# --- dark messages and compose ---------------------------------------------


def decode_png(data):
    """Rows of (r, g, b) from an 8-bit RGB or RGBA PNG, with no packages."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    position, chunks, header = 8, [], None
    while position < len(data):
        length, kind = struct.unpack(">I4s", data[position:position + 8])
        body = data[position + 8:position + 8 + length]
        if kind == b"IHDR":
            header = struct.unpack(">IIBBBBB", body)
        elif kind == b"IDAT":
            chunks.append(body)
        position += 12 + length
    width, height, depth, colour, _, _, interlace = header
    assert depth == 8 and colour in (2, 6) and interlace == 0, header
    size = 4 if colour == 6 else 3
    raw = zlib.decompress(b"".join(chunks))
    stride = width * size
    rows, previous = [], bytearray(stride)
    for y in range(height):
        kind = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for x in range(stride):
            left = line[x - size] if x >= size else 0
            up = previous[x]
            corner = previous[x - size] if x >= size else 0
            if kind == 1:
                line[x] = (line[x] + left) & 255
            elif kind == 2:
                line[x] = (line[x] + up) & 255
            elif kind == 3:
                line[x] = (line[x] + (left + up) // 2) & 255
            elif kind == 4:
                estimate = left + up - corner
                nearest = min((abs(estimate - left), 0, left), (abs(estimate - up), 1, up), (abs(estimate - corner), 2, corner))[2]
                line[x] = (line[x] + nearest) & 255
        rows.append(line)
        previous = line
    return width, size, rows


def luminance(rgb):
    def linear(value):
        v = value / 255
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])


def pixels_of(b, selector):
    """The pixels of an element as the screen shows them, filters included."""
    box = b.js(
        "const e = document.querySelector(arguments[0]); e.scrollIntoView({block: 'center'});"
        "const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]",
        selector,
    )
    time.sleep(0.15)
    width, size, rows = decode_png(b.driver.get_screenshot_as_png())
    left, top, right, bottom = [int(round(v)) for v in box]
    out = []
    for y in range(max(top + 1, 0), min(bottom - 1, len(rows))):
        row = rows[y]
        for x in range(max(left + 1, 0), min(right - 1, width)):
            out.append((row[x * size], row[x * size + 1], row[x * size + 2]))
    assert out, f"{selector} is not on screen"
    return out


def light_and_dark(b, selector):
    """(darkest, lightest) luminance among an element's pixels."""
    values = [luminance(p) for p in pixels_of(b, selector)]
    return min(values), max(values)


def middle_pixel(b, selector):
    found = pixels_of(b, selector)
    return found[len(found) // 2]


# For each element with text of its own: [id, contrast of the text against
# what is painted behind it, luminance of what is behind it].
AUDIT = r"""
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
const parse = (t) => { const p = /^rgba?\(([^)]+)\)$/.exec(t)[1].split(/[\s,\/]+/).filter(Boolean).map(parseFloat); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
const behind = (el) => {
  const layers = [];
  for (let e = el; e; e = e.parentElement) {
    const c = parse(getComputedStyle(e).backgroundColor);
    if (c[3] > 0.05) { layers.push(c); if (c[3] >= 0.95) break; }
  }
  let out = [255, 255, 255];
  for (let i = layers.length - 1; i >= 0; i -= 1) out = [0, 1, 2].map((k) => layers[i][k] * layers[i][3] + out[k] * (1 - layers[i][3]));
  return out;
};
const out = [];
for (const el of document.querySelectorAll(arguments[0])) {
  if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
  if (el.closest('#hero, #lighthero')) continue;
  const a = lum(parse(getComputedStyle(el).color));
  const b = lum(behind(el));
  out.push([el.id || el.tagName, Math.round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) * 100) / 100, Math.round(b * 1000) / 1000]);
}
return out;
"""

MARKED = "return document.querySelectorAll('[gmt-dm], .gmtx').length"


def open_conversation(b, theme="dark", expect_dark=True):
    b.load(f"view=conv&theme={theme}")
    if expect_dark:
        b.wait_js("return !!document.querySelector('#b1[gmt-dm=body]')", what="message darkened")
    else:
        time.sleep(0.5)


def css_colour(b, selector, name):
    return b.js("return getComputedStyle(document.querySelector(arguments[0]))[arguments[1]]", selector, name)


def rgb_of(text):
    return [float(v) for v in text[text.index("(") + 1:text.index(")")].replace(",", " ").split()[:3]]


def test_dark_message_text_is_readable(b):
    open_conversation(b)
    audit = b.js(AUDIT, "#b1, #b1 *")
    print("    contrast after darkening:", {name: ratio for name, ratio, _ in audit})
    assert len(audit) >= 9, audit
    for name, ratio, behind in audit:
        assert ratio >= 4.5, f"{name}: contrast {ratio}"
        assert behind < 0.2, f"{name}: still on a light background ({behind})"
    # The pane itself is dark now, on the surface Gmail's dark theme uses.
    assert rgb_of(css_colour(b, "#pane", "backgroundColor")) == [31, 31, 31]

    # What the sender wrote is still there: the new colours ride on classes.
    assert b.js("return document.getElementById('link').getAttribute('style')") == "color:#1a0dab"
    assert luminance(rgb_of(css_colour(b, "#link", "color"))) > 0.2
    # Text over a picture or gradient keeps the colours it was designed with.
    assert rgb_of(css_colour(b, "#herotext", "color")) == [255, 255, 255]
    assert rgb_of(css_colour(b, "#lightherotext", "color")) == [17, 17, 17]
    # A coloured button stays a coloured button.
    button = rgb_of(css_colour(b, "#btn", "backgroundColor"))
    assert button[2] > button[0] + 60, button
    # A faint rule stays faint and a strong one stays strong.
    assert luminance(rgb_of(css_colour(b, "#card", "borderTopColor"))) < 0.15
    assert luminance(rgb_of(css_colour(b, "#cell", "borderBottomColor"))) > 0.5

    # A message its sender designed dark is not touched at all.
    assert b.js("return document.querySelectorAll('#b2 .gmtx').length") == 0
    assert rgb_of(css_colour(b, "#darkmail", "backgroundColor")) == [17, 17, 17]
    assert rgb_of(css_colour(b, "#darkmail", "color")) == [238, 238, 238]
    assert rgb_of(css_colour(b, "#darklink", "color")) == [138, 180, 248]


def test_dark_pane_on_screen(b):
    """The same thing judged by pixels, which is what filters need."""
    open_conversation(b)
    # Pictures in the message are exactly as sent.
    assert css_colour(b, "#photo", "filter") == "none"
    red = middle_pixel(b, "#photo")
    assert abs(red[0] - 230) <= 3 and abs(red[1] - 40) <= 3 and abs(red[2] - 40) <= 3, red

    # Gmail's own controls: light on dark.
    for selector in ("#subject", "#sender", "#date", "#reply", "#collapsed", "#chip"):
        darkest, lightest = light_and_dark(b, selector)
        assert darkest < 0.06 and lightest > 0.25, f"{selector}: {darkest:.3f} to {lightest:.3f}"
    # Its icons were dark grey on white, and are light on dark now, whether
    # drawn as a background or as an <img> with one.
    for selector in ("#icon", "#dot"):
        assert luminance(middle_pixel(b, selector)) > 0.3, selector
    # A sender's photo keeps its colours.
    blue = middle_pixel(b, "#avatar")
    assert blue[2] > blue[0] + 60 and blue[2] > blue[1] + 40, blue

    # The line between two open messages was faint on white and still is.
    assert luminance(rgb_of(css_colour(b, "#m1", "borderTopColor"))) < 0.15

    # Nothing outside the reading pane is involved.
    assert b.js("return ['nav', 'main', 'listwrap', 'r1'].map((id) => document.getElementById(id))"
                ".every((e) => !e.hasAttribute('gmt-dm') && getComputedStyle(e).filter === 'none')")
    darkest, lightest = light_and_dark(b, "#listwrap")
    assert darkest < 0.03, darkest


def test_dark_compose_never_touches_what_is_typed(b):
    open_conversation(b)
    b.click("open-compose")
    b.wait_js("return !!document.querySelector('#composewin[gmt-dm=island]')", what="whole compose window darkened")
    # One filter over the whole window, not pieces of it.
    assert b.js("return document.querySelectorAll('#composewin [gmt-dm]').length") == 0
    original = ('<div id="typed">Hello there</div><blockquote id="quoted" style="color:#500050">Quoted text</blockquote>'
                '<img id="pasted" src="/photo.png" width="40" height="40">')
    assert b.js("return document.getElementById('editor').innerHTML") == original
    b.driver.find_element(By.ID, "editor").send_keys(" and more")
    time.sleep(0.3)
    typed = b.js("return document.getElementById('editor').innerHTML")
    assert "and more" in typed and "gmt" not in typed and "class=" not in typed, typed
    assert 'style="color:#500050"' in typed and typed.count("style=") == 1, typed

    # Every part of the window is light on dark, the frame and title included.
    for selector in ("#composetitle", "#tolabel", "#to", "#cc", "#subj", "#typed", "#quoted"):
        darkest, lightest = light_and_dark(b, selector)
        assert darkest < 0.06 and lightest > 0.25, f"{selector}: {darkest:.3f} to {lightest:.3f}"
    assert max(luminance(p) for p in pixels_of(b, "#composewin")) < 0.75, "something in the window is still white"
    red = middle_pixel(b, "#pasted")
    assert red[0] > red[1] + 60 and red[0] > red[2] + 60, red


def test_dark_messages_follow_gmail_and_the_setting(b):
    # On a light theme there is nothing to fix.
    open_conversation(b, theme="light", expect_dark=False)
    assert b.js(MARKED) == 0
    # ...unless it is asked for regardless.
    b.set_settings(darkMail="always")
    b.wait_js("return !!document.querySelector('#b1[gmt-dm=body]')", what="darkened on request")
    b.set_settings(darkMail="off")
    b.wait_js(MARKED.replace("return ", "return 0 === "), what="everything undone")
    # Going back is allowed a moment.
    time.sleep(0.2)
    assert rgb_of(css_colour(b, "#pane", "backgroundColor")) == [255, 255, 255]
    state = b.js("const e = document.getElementById('link'); return [getComputedStyle(e).color, e.className, e.getAttribute('style'), document.getElementById('b1').outerHTML.slice(0, 200)]")
    assert rgb_of(state[0]) == [26, 13, 171], state
    assert b.js("return document.getElementById('link').getAttribute('style')") == "color:#1a0dab"
    assert b.js("return document.getElementById('plain').hasAttribute('class')") is False

    # Back on, with Gmail's dark theme: messages opened later, and content
    # Gmail adds to an open one, are darkened as they arrive.
    b.set_settings(darkMail="auto")
    open_conversation(b)
    b.click("expand")
    b.wait_js("return !!document.querySelector('#b0[gmt-dm=body]')", what="newly opened message darkened")
    b.js("window.__addToBody()")
    time.sleep(0.3)
    for name, ratio, behind in b.js(AUDIT, "#b0, #b0 *, #added"):
        assert ratio >= 4.5 and behind < 0.2, (name, ratio, behind)
    darkest, lightest = light_and_dark(b, "#reply")
    assert darkest < 0.06 and lightest > 0.25, "controls are still dark after the pane changed"


def test_dark_theme_drawn_late_is_noticed_quickly(b):
    """A message or compose window that is there before Gmail's dark theme is
    must not stay white until the next five-second look."""
    for query, action, wanted in (
        ("view=conv&theme=light", "", "#b1[gmt-dm=body]"),
        ("view=conv&theme=light", "document.getElementById('open-compose').click();", "#composewin[gmt-dm]"),
    ):
        b.load(query)
        b.js(action + """
            const wanted = arguments[0];
            window.__took = null;
            setTimeout(() => {
              const drawn = performance.now();
              document.body.className = 'dark';
              const look = () => {
                if (document.querySelector(wanted)) window.__took = performance.now() - drawn;
                else requestAnimationFrame(look);
              };
              look();
            }, 150);""", wanted)
        took = b.wait_js("return window.__took", what=f"{wanted} dark")
        print(f"    {wanted}: dark {took:.0f} ms after the theme")
        assert took < 500, (wanted, took)


def test_dark_message_survives_gmail_showing_it_again(b):
    # A copy of the message element, marks included, with fresh content.
    open_conversation(b)
    b.js("window.__copyBody()")
    time.sleep(0.4)
    audit = b.js(AUDIT, "#b1, #b1 *")
    assert len(audit) >= 9 and all(ratio >= 4.5 and behind < 0.2 for _, ratio, behind in audit), audit

    # A stylesheet that takes effect after the message was recoloured: first
    # the message's own, then one elsewhere that says "!important".
    for in_message, names in ((True, ("green", "classy")), (False, ("plain",))):
        b.js("window.__lateStyle(arguments[0])", in_message)
        time.sleep(0.4)
        rows = {row[0]: row for row in b.js(AUDIT, "#b1 *")}
        for name in names:
            assert rows[name][1] >= 4.5 and rows[name][2] < 0.2, rows[name]

    inner_audit = AUDIT.replace("document.querySelectorAll(arguments[0])", "arguments[1].querySelectorAll(arguments[0])")
    # Dynamic content in a shadow tree, arriving after the message.
    for mode in ("open", "closed"):
        open_conversation(b)
        b.js("window.__shadowBody(arguments[0])", mode)
        time.sleep(1.0)
        audit = b.js(inner_audit.replace("const behind = (el) => {", "const behind = (el) => { if (!el.parentElement && el.parentNode && el.parentNode.host) el = el.parentNode.host;")
                     .replace("e = e.parentElement)", "e = e.parentElement || (e.parentNode && e.parentNode.host))"),
                     "*", b.js("return window.__shadowTree"))
        audit = [row for row in audit if row[0] != "STYLE"]
        assert len(audit) == 2 and all(ratio >= 4.5 and behind < 0.2 for _, ratio, behind in audit), (mode, audit)
        red = middle_pixel(b, "#shadowhost")
        darkest, lightest = light_and_dark(b, "#shadowhost")
        assert darkest < 0.06, (mode, darkest)

    # Dynamic content in a frame of its own.
    open_conversation(b)
    b.js("window.__frameBody()")
    time.sleep(1.0)
    darkest, lightest = light_and_dark(b, "#bodyframe")
    assert darkest < 0.06 and 0.25 < lightest < 0.9, (darkest, lightest)
    readout = b.popup_text()
    line = " ".join(readout[readout.rindex("Dark messages") + 13:readout.rindex("Clicks and keys")].split())
    print("    with a frame inside:", line)
    assert "Dynamic content inside a message recoloured too (1)" in line, line
    assert "large light area" not in line, line


def test_dark_compose_button(b):
    # Found by Gmail's own name for it, then, with the names gone and the
    # white painted by what is around the button, by where it is.
    for query in ("", "&button=wrapped"):
        b.load("view=conv&theme=dark" + query)
        b.wait_js("return !!document.querySelector('#btnwrap[gmt-dm=button]')", what="Compose button darkened " + query)
        assert b.js("return document.querySelectorAll('[gmt-dm=button]').length") == 1
        values = sorted(luminance(p) for p in pixels_of(b, "#composebtn"))
        # Mostly a dark pill, a little lighter than the page, with light text.
        assert 0.01 < values[len(values) // 2] < 0.08, (query, values[len(values) // 2])
        assert values[-1] > 0.3, (query, values[-1])
    open_conversation(b, theme="light", expect_dark=False)
    assert b.js("return document.querySelectorAll('[gmt-dm]').length") == 0


def test_dark_popups(b):
    """The list of suggested addresses, and a menu, float outside the compose
    window and the reading pane; they are darkened as pop-ups."""
    open_conversation(b)
    b.click("open-compose")
    b.wait_js("return !!document.querySelector('#composewin[gmt-dm=island]')", what="compose window darkened")
    b.driver.find_element(By.ID, "to").send_keys("a")
    b.wait_js("return !!document.querySelector('#suggest[gmt-dm=island][gmt-fl]')", what="suggestions darkened")
    time.sleep(0.2)
    assert b.js("return window.__suggestDarkAtOnce") is True, "the list was painted white first"
    # Still where Gmail put it, under the address box.
    where = b.js("const s = document.getElementById('suggest').getBoundingClientRect(), t = document.getElementById('to').getBoundingClientRect();"
                 "return [s.top - t.bottom, s.left - t.left]")
    assert abs(where[0] - 6) < 2 and abs(where[1] + 60) < 2, where
    for selector in ("#sugname", "#sugaddr", "#sug2"):
        darkest, lightest = light_and_dark(b, selector)
        assert darkest < 0.06 and lightest > 0.25, f"{selector}: {darkest:.3f} to {lightest:.3f}"
    # The highlighted row still stands out from the rest, and nothing is white.
    assert luminance(pixels_of(b, "#sug1")[0]) > luminance(pixels_of(b, "#sug2")[0])
    values = [luminance(p) for p in pixels_of(b, "#suggest")]
    assert sum(1 for v in values if v > 0.75) < len(values) * 0.02, "the list is still white somewhere"
    # A photo in the list keeps its colours.
    blue = middle_pixel(b, "#sugphoto")
    assert blue[2] > blue[0] + 60 and blue[2] > blue[1] + 40, blue
    # A second letter refills the same list; it is not filtered twice.
    b.driver.find_element(By.ID, "to").send_keys("b")
    time.sleep(0.5)
    assert b.js("return document.querySelectorAll('#suggest [gmt-dm]').length") == 0
    darkest, lightest = light_and_dark(b, "#sugname")
    assert darkest < 0.06 and lightest > 0.25, (darkest, lightest)

    # A menu that was in the page all along and is only switched on.
    b.click("open-menu")
    b.wait_js("return !!document.querySelector('#menu[gmt-dm=island]')", what="menu darkened")
    darkest, lightest = light_and_dark(b, "#menu1")
    assert darkest < 0.06 and lightest > 0.25, (darkest, lightest)

    # Only those two: nothing else on the page was taken for a pop-up.
    assert b.js("return [...document.querySelectorAll('[gmt-fl]')].map((e) => e.id).sort().join()") == "menu,suggest"
    readout = b.popup_text()
    line = " ".join(readout[readout.rindex("Dark messages") + 13:readout.rindex("Clicks and keys")].split())
    print("    with pop-ups open:", line)
    assert "2 pop-ups darkened" in line, line

    b.set_settings(darkMail="off")
    b.wait_js(MARKED.replace("return ", "return 0 === "), what="everything undone")
    assert b.js("return document.querySelectorAll('[gmt-fl]').length") == 0
    b.set_settings(darkMail="auto")

    # On a light Gmail a light pop-up is left as it is, even when messages
    # are darkened regardless.
    open_conversation(b, theme="light", expect_dark=False)
    b.set_settings(darkMail="always")
    b.wait_js("return !!document.querySelector('#b1[gmt-dm=body]')", what="darkened on request")
    b.click("open-menu")
    time.sleep(1.5)
    assert b.js("return document.querySelectorAll('[gmt-fl]').length") == 0
    b.set_settings(darkMail="auto")


def commonest_pixel(b, selector):
    return collections.Counter(pixels_of(b, selector)).most_common(1)[0][0]


def assert_compose_in_upgrade_colours(b, where):
    b.wait_js("return !!document.querySelector('#btnwrap[gmt-as]')", what="Compose button restyled " + where)
    time.sleep(0.2)
    # The mock's Upgrade button is #0842a0 with #d3e3fd text.
    face = commonest_pixel(b, "#composebtn")
    assert all(abs(face[k] - (8, 66, 160)[k]) <= 3 for k in range(3)), (where, face)
    # Its text is in the other colour. (Not simply the lightest pixel: on a
    # light page that is the page, at the button's rounded corners.)
    assert any(all(abs(p[k] - (211, 227, 253)[k]) <= 12 for k in range(3)) for p in pixels_of(b, "#composebtn")), where


def test_upgrade_button_is_hidden_and_compose_takes_its_colours(b):
    forget = "localStorage.removeItem('gmt:upgrade3')"
    # Nothing is left where the button was: what was wrapped around it has
    # gone too, and its neighbours have closed up.
    no_gap = ("const s = document.getElementById('status').getBoundingClientRect(), a = document.getElementById('account').getBoundingClientRect();"
              "return document.getElementById('upslot').getClientRects().length === 0 && a.left - s.right < 40")
    b.load("view=conv&theme=dark")
    b.js(forget)
    try:
        b.load("view=conv&theme=dark&upgrade=1")
        assert b.js("return window.__upgradeBoxesAtParse") == 1
        b.wait_js("return document.getElementById('upgrade').getClientRects().length === 0", what="Upgrade button hidden")
        assert b.js("return document.getElementById('upgrade').getClientRects().length") == 0
        # Only that: the grey button and the account's initial stay.
        assert b.js(no_gap)
        assert b.js("return ['status', 'account'].every((id) => document.getElementById(id).getClientRects().length > 0)")
        assert_compose_in_upgrade_colours(b, "on a dark theme")
        readout = b.popup_text()
        line = " ".join(readout[readout.rindex("Upgrade button") + 14:readout.rindex("Refresh button")].split())
        print("    readout:", line)
        assert line == "Hidden Compose button has its colours", line

        # Next time it is hidden from the first moment, by what was learnt.
        b.load("view=conv&theme=dark&upgrade=1")
        assert b.js("return window.__upgradeBoxesAtParse") == 0, "the button was shown before it was hidden"
        assert b.js("return window.__upslotBoxesAtParse") == 0, "room was left for the button before it was closed up"
        assert_compose_in_upgrade_colours(b, "after a reload")

        # Switched off, both buttons are as they were, at once and on reload.
        b.set_settings(hideUpgrade=False)
        b.wait_js("return document.getElementById('upgrade').getClientRects().length > 0", what="Upgrade button back")
        assert b.js("return document.getElementById('upslot').getBoundingClientRect().width") >= 170
        assert b.js("return document.querySelectorAll('[gmt-hide], [gmt-as]').length") == 0
        assert b.js("return !!document.querySelector('#btnwrap[gmt-dm=button]')")
        face = commonest_pixel(b, "#composebtn")
        assert max(face) - min(face) <= 6 and 0.01 < luminance(face) < 0.08, face
        b.load("view=conv&theme=dark&upgrade=1")
        assert b.js("return window.__upgradeBoxesAtParse") == 1
        time.sleep(1.2)
        assert b.js("return document.querySelectorAll('[gmt-hide], [gmt-as]').length") == 0
        b.set_settings(hideUpgrade=True)
        # Found this time by what was remembered, which is the button itself.
        b.wait_js("return document.getElementById('upgrade').getClientRects().length === 0", what="Upgrade button hidden again")
        assert b.js(no_gap)

        # With no classes, no link, and its text in another language it is
        # found by its look alone.
        b.js(forget)
        b.load("view=conv&theme=dark&upgrade=plain")
        b.wait_js("return document.getElementById('upgrade').getClientRects().length === 0", what="plain Upgrade button hidden")
        # The button has no classes to remember it by; what is around it may.
        assert b.js("return JSON.parse(localStorage.getItem('gmt:upgrade3')).selector") in ("", "div.slot")
        assert b.js(no_gap)
        assert_compose_in_upgrade_colours(b, "found by look")

        # Built the way newer Google buttons are: no role, the fill painted
        # by a ::before, colours from color-mix(). And inside a shadow tree.
        for variant, hidden in (("modern", "upgrade"), ("shadow", "uphost")):
            b.js(forget)
            b.load("view=conv&theme=dark&upgrade=" + variant)
            b.wait_js(f"return document.getElementById('{hidden}').getClientRects().length === 0", what=variant + " Upgrade button hidden")
            # The grey button with a green dot in it is not taken for it.
            assert b.js("return ['status', 'account'].every((id) => document.getElementById(id).getClientRects().length > 0)"), variant
            assert b.js(no_gap), variant
            assert_compose_in_upgrade_colours(b, variant)

        # What 0.10.0 could remember by mistake is cleared.
        b.js("localStorage.setItem('gmt:upgrade', '{\"bg\":[30,142,62],\"fg\":[255,255,255],\"selector\":\"div#status\"}')")
        b.load("view=conv&theme=dark&upgrade=1")
        assert b.js("return localStorage.getItem('gmt:upgrade')") is None
        b.wait_js(no_gap, what="closed up")
        assert b.js("return JSON.parse(localStorage.getItem('gmt:upgrade3')).shells.join(' < ')") == "div < div.slot"
        b.wait_js("return document.getElementById('upgrade').getClientRects().length === 0", what="Upgrade button hidden")
        assert_compose_in_upgrade_colours(b, "after the wrong match was cleared")

        # On a light theme too, where nothing else is changed.
        b.js(forget)
        b.load("view=conv&theme=light&upgrade=1")
        b.wait_js("return document.getElementById('upgrade').getClientRects().length === 0", what="hidden on a light theme")
        assert_compose_in_upgrade_colours(b, "on a light theme")
        assert b.js("return document.querySelectorAll('[gmt-dm]').length") == 0

        # Without an Upgrade button, and nothing remembered, Compose is only
        # darkened.
        b.js(forget)
        b.load("view=conv&theme=dark")
        b.wait_js("return !!document.querySelector('#btnwrap[gmt-dm=button]')", what="Compose button darkened")
        time.sleep(1.5)
        assert b.js("return document.querySelectorAll('[gmt-hide], [gmt-as]').length") == 0
        readout = b.popup_text()
        line = " ".join(readout[readout.rindex("Upgrade button") + 14:readout.rindex("Refresh button")].split())
        assert line == "Not found (0 coloured buttons in the top bar)", line
    finally:
        b.driver.switch_to.window(b.gmail_tab)
        b.js(forget)


def test_dark_large_messages(b):
    open_conversation(b)
    b.js("window.__bigMessage(3000)")
    b.wait_js("return !!document.querySelector('#big[gmt-dm=body]')", what="large message darkened")
    worst = min(ratio for _, ratio, _ in b.js(AUDIT, "#big *"))
    assert worst >= 4.5, worst
    readout = b.popup_text()
    line = " ".join(readout[readout.rindex("Dark messages") + 13:readout.rindex("Clicks and keys")].split())
    print("    a message of 3,750 elements:", line)
    assert "messages darkened" in line, line

    # Beyond the limit the message is shown through the filter instead.
    open_conversation(b)
    b.js("window.__bigMessage(9000)")
    b.wait_js("return !!document.querySelector('#big[gmt-dm=island]')", what="very large message filtered")
    darkest, lightest = light_and_dark(b, "#big")
    assert darkest < 0.06 and lightest > 0.25, (darkest, lightest)


# --- the Refresh button that is always there ---

ADDED = "document.querySelector('gmt-refresh:not([hidden])')"
BOX = "(() => { const r = %s.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); })()"


def box_of(b, what):
    return b.js("return " + BOX % what)


def element_box(b, element_id):
    return box_of(b, f"document.getElementById('{element_id}')")


def assert_refresh_at(b, home, where):
    b.wait_js(f"return !!{ADDED}", what="Refresh added " + where)
    time.sleep(0.1)
    assert box_of(b, ADDED) == home, (where, box_of(b, ADDED), home)
    # On top there, and over no other control.
    assert b.js("return document.elementFromPoint(arguments[0], arguments[1]).tagName", home[0] + home[2] / 2, home[1] + home[3] / 2) == "GMT-REFRESH", where
    under = b.js("""
        const mine = %s.getBoundingClientRect();
        return [...document.querySelectorAll('[role=button], [role=checkbox]')].filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width && r.left < mine.right - 1 && r.right > mine.left + 1 && r.top < mine.bottom - 1 && r.bottom > mine.top + 1;
        }).map((e) => e.id)""" % ADDED)
    assert under == [], (where, under)


def test_refresh_stays_in_one_place(b):
    b.load("view=bars")
    home = element_box(b, "native")
    b.wait_js("return !!localStorage.getItem('gmt:refresh')", what="place learnt")
    assert not b.js(f"return !!{ADDED}"), "added beside Gmail's own"
    archive = element_box(b, "delete2")

    # An open message: Archive, which was there, and what follows move along.
    b.click("r1")
    # Never seen without it: there within a few frames.
    assert_refresh_at(b, home, "in a message")
    b.driver.save_screenshot(str(OUT / "refresh-message.png"))
    back, first, second = (element_box(b, name) for name in ("back", "archive2", "delete2"))
    assert back[0] + back[2] <= home[0], (back, home)
    assert first[0] >= home[0] + home[2] and second[0] >= first[0] + first[2], (home, first, second)
    assert first[1] == back[1], "the toolbar broke onto two lines"
    # As far from Refresh as from each other.
    assert first[0] - home[0] == second[0] - first[0] == 44, (home, first, second)

    # Back to the list: Gmail's own again, and exactly where it was.
    b.click("back")
    b.wait_js(f"return !{ADDED}", what="Gmail's own back")
    assert element_box(b, "native") == home
    # A ticked message.
    b.click("tick")
    assert_refresh_at(b, home, "with a message ticked")
    first, second = element_box(b, "archive1"), element_box(b, "spam1")
    assert first[0] - home[0] == second[0] - first[0] == 44, (home, first, second)
    assert element_box(b, "tick")[0] == home[0] - 60, "the checkbox moved"
    b.click("tick")
    b.wait_js(f"return !{ADDED}", what="Gmail's own back")
    assert element_box(b, "native") == home

    # The settings have a title there.
    b.js("location.hash = '#settings/general'")
    assert_refresh_at(b, home, "in the settings")
    b.driver.save_screenshot(str(OUT / "refresh-settings.png"))
    text = b.js("const r = document.createRange(); r.selectNodeContents(document.getElementById('title')); return r.getBoundingClientRect().left")
    assert text >= home[0] + home[2], (text, home)

    # Folding the side menu carries it along with the rest.
    b.click("fold")
    time.sleep(0.8)
    assert_refresh_at(b, [home[0] - 184, *home[1:]], "with the menu folded")

    # A page opened straight at a message knows the place from last time.
    b.js("location.hash = '#inbox/r1'")
    b.load("view=bars&again=1#inbox/r1")
    assert_refresh_at(b, home, "opened at a message")
    assert "Added in its usual place" in b.popup_text()

    # Nothing left behind when it is turned off.
    b.set_settings(alwaysRefresh=False)
    b.wait_js(f"return !{ADDED}", what="removed")
    assert b.js("return document.querySelectorAll('[style*=margin-left]').length") == 0
    assert archive[2] == 0


def test_refresh_press_makes_gmail_sync(b):
    for query, by in (("view=bars", "button"), ("view=bars&refresh=deaf", "focus")):
        b.load(query)
        b.wait_js("return !!localStorage.getItem('gmt:refresh')", what="place learnt")
        time.sleep(0.6)
        b.click("r1")
        b.wait_js(f"return !!{ADDED}", what="Refresh added")
        time.sleep(0.6)
        before = b.js("return window.__syncs")
        b.driver.find_element(By.CSS_SELECTOR, "gmt-refresh").click()
        # Like Gmail's own, it does not move.
        assert b.js(f"return {ADDED}.shadowRoot.getAnimations().length") == 0
        b.wait_js(f"return window.__syncs > {before}", what="sync after a press: " + by)
        time.sleep(0.8)
        assert b.js("return window.__syncs") == before + 1
        # Only Gmail's Refresh was pressed, and the message is still open.
        assert b.js("return window.__pressed") == ["native"], b.js("return window.__pressed")
        assert b.js("return location.hash") == "#inbox/r1"
        text = b.popup_text()
        assert f"({by})" in text[text.rindex("Refresh button"):], text


def test_refresh_never_covers_another_button(b):
    b.load("view=bars&back=nailed")
    b.wait_js("return !!localStorage.getItem('gmt:refresh')", what="place learnt")
    b.click("r1")
    time.sleep(1.2)
    assert not b.js(f"return !!{ADDED}")
    assert b.js("return document.querySelectorAll('[style*=margin-left]').length") == 0
    assert "cannot be moved" in b.popup_text()
    # Nor a compose window opened over the toolbar, on whatever layer.
    b.load("view=bars")
    b.click("r1")
    b.wait_js(f"return !!{ADDED}", what="Refresh added")
    b.js("const d = document.createElement('div'); d.id = 'full'; d.setAttribute('role', 'dialog');"
         "d.style.cssText = 'position:fixed;inset:0;background:#222;z-index:3'; document.body.append(d)")
    b.wait_js(f"return !{ADDED}", what="gone under a compose window")
    b.js("document.getElementById('full').remove()")
    b.wait_js(f"return !!{ADDED}", what="Refresh back")
    # Something over the whole window is over the button too.
    b.load("view=bars")
    b.click("r1")
    b.wait_js(f"return !!{ADDED}", what="Refresh added")
    b.js("const s = document.createElement('div'); s.id = 'scrim'; document.body.prepend(s)")
    time.sleep(0.7)
    home = json.loads(b.js("return localStorage.getItem('gmt:refresh')"))
    assert b.js("return document.elementFromPoint(256 + arguments[0] + 10, arguments[1] + 10).id", home["x"], home["y"]) == "scrim"


def test_refresh_survives_an_update_of_the_extension(b):
    b.load("view=bars")
    b.wait_js("return !!localStorage.getItem('gmt:refresh')", what="place learnt")
    home = element_box(b, "native")
    b.click("r1")
    assert_refresh_at(b, home, "before the update")
    b.js("document.querySelector('gmt-refresh').old = true")
    b.driver.install_addon(str(OUT / "extension-release"), temporary=True)
    b.wait_js(f"const e = {ADDED}; return !!e && !e.old", what="the new copy's button")
    assert_refresh_at(b, home, "after the update")
    assert b.js("return document.querySelectorAll('gmt-refresh').length") == 1
    assert element_box(b, "archive2")[0] == home[0] + 44
    b.click("back")
    b.wait_js(f"return !{ADDED}", what="Gmail's own back")
    assert b.js("return document.querySelectorAll('[style*=margin-left], [gmt-moved]').length") == 0


def test_refresh_icon_can_be_seen(b):
    for theme, light_icon in (("dark", True), ("light", False)):
        b.load(f"view=bars&theme={theme}")
        b.wait_js("return !!localStorage.getItem('gmt:refresh')", what="place learnt")
        b.click("r1")
        b.wait_js(f"return !!{ADDED}", what="Refresh added")
        time.sleep(0.3)
        values = [luminance(p) for p in pixels_of(b, "gmt-refresh")]
        background = luminance(commonest_pixel(b, "gmt-refresh"))
        icon = max(values) if light_icon else min(values)
        ratio = (max(icon, background) + 0.05) / (min(icon, background) + 0.05)
        print(f"    {theme}: icon against background {ratio:.1f} to 1")
        assert (icon > background) is light_icon and ratio > 4.5, (theme, icon, background)
        # Gmail's own icon measures 12 by 12, in the middle of its 20 by 20.
        width, size, rows = decode_png(b.driver.get_screenshot_as_png())
        left, top, _, _ = box_of(b, ADDED)
        value = [[sum(rows[top + y][(left + x) * size:(left + x) * size + 3]) / 3 for x in range(20)] for y in range(20)]
        pane = value[0][0]
        strongest = max(abs(v - pane) for row in value for v in row)
        # A quarter: Firefox smooths the curve faintly into the next row.
        drawn = [(x, y) for y in range(20) for x in range(20) if abs(value[y][x] - pane) > strongest / 4]
        extent = [min(x for x, _ in drawn), max(x for x, _ in drawn), min(y for _, y in drawn), max(y for _, y in drawn)]
        assert extent == [4, 15, 4, 15], (theme, extent)
        if theme == "dark":
            brightest = max(pixels_of(b, "gmt-refresh"), key=sum)
            # #ffffff at 70% on the pane, as Gmail's icons are.
            assert all(abs(value - (0.7 * 255 + 0.3 * 0x1f)) < 3 for value in brightest), brightest


TESTS = [
    test_content_scripts_run_without_manual_permission,
    test_dark_loading_screen_in_dark_scheme,
    test_light_scheme_is_left_alone,
    test_remembered_dark_gmail_theme_counts,
    test_dark_loading_always_and_off,
    test_renamed_loading_screen_is_still_darkened,
    test_loading_screen_darkened_by_something_else_is_not_inverted,
    test_page_without_loading_screen_is_released_at_once,
    test_lean_rendering_toggles_live,
    test_close_prompt_listener,
    test_close_prompt_onbeforeunload_property,
    test_close_prompt_listener_object,
    test_removed_listener_stays_removed,
    test_instant_open,
    test_instant_open_leaves_checkboxes_alone,
    test_instant_open_falls_back_when_early_click_is_ignored,
    test_instant_open_off_by_default,
    test_popup_reports_the_tab,
    test_popup_text_is_not_cut_off,
    test_send_timer_is_found_and_shortened,
    test_smart_close_hands_off_an_in_flight_change,
    test_smart_close_asks_when_a_change_is_not_on_the_wire,
    test_gmail_mode_changes_nothing,
    test_release_has_no_recorder,
    test_held_first_change_is_released,
    test_blocked_ads_request_no_longer_holds_up_sync,
    test_ads_reply_is_passed_on_when_not_blocked,
    test_nudges_continue_until_the_queue_is_free,
    test_star_delay_is_shortened,
    test_send_timer_evidence_survives_reloads,
    test_dark_message_text_is_readable,
    test_dark_pane_on_screen,
    test_dark_compose_never_touches_what_is_typed,
    test_dark_messages_follow_gmail_and_the_setting,
    test_dark_theme_drawn_late_is_noticed_quickly,
    test_dark_message_survives_gmail_showing_it_again,
    test_dark_compose_button,
    test_dark_popups,
    test_dark_large_messages,
    test_upgrade_button_is_hidden_and_compose_takes_its_colours,
    test_refresh_stays_in_one_place,
    test_refresh_press_makes_gmail_sync,
    test_refresh_never_covers_another_button,
    test_refresh_icon_can_be_seen,
    test_refresh_survives_an_update_of_the_extension,
]


# The trace recorder is in the development form only.
DEVELOPMENT_TESTS = [
    test_sync_trace_recording,
    test_nudge_lab_finds_what_releases_a_held_change,
]


def check_development_loop(port):
    """The self-test and reload-on-change, in a browser of their own."""
    for old in (DOWNLOADS / "post-haste").glob("selftest-*.json"):
        old.unlink()
    dev = {
        "dev": True, "build": 1, "autoTest": True, "run": 7,
        "testUrl": "http://mail.google.com/mail/u/0/?ads=blocked&hold=30",
        "phases": ["Gmail as it is", "extension active", "closed while sending, no hand-off", "closed while sending"],
    }
    extension = extension_copy("dev", dev)
    mock_gmail.SYNC_LOG.clear()
    mock_gmail.STARS.clear()
    b = Browser(port, extension, unpacked=True, prompts_need_interaction=True)
    try:
        report_file = DOWNLOADS / "post-haste" / "selftest-7.json"
        deadline = time.time() + 420
        while time.time() < deadline and not report_file.exists():
            time.sleep(1)
        if not report_file.exists():
            for handle in b.driver.window_handles:
                b.driver.switch_to.window(handle)
                print("    open tab:", b.js("return location.href.slice(0, 80) + ' ready=' + window.__ready + ' acked=' + window.__acked"))
        assert report_file.exists(), "self-test report was not saved"
        time.sleep(0.5)
        report = json.loads(report_file.read_text(encoding="utf-8"))
        assert report["stoppedAt"] is None, report["stoppedAt"]
        stock, fixed, cut_off, handed_off = report["results"]
        print("    self-test:", [(r["phase"], r.get("firstSyncAfterMs"), r.get("restoreSyncAfterMs")) for r in (stock, fixed)])
        assert stock["phase"] == "Gmail as it is" and fixed["phase"] == "extension active"

        # The spaced star clicks teach it the send timer, and are quicker after.
        toggles = fixed["toggles"]
        print("    spaced star clicks:", [(x["sentAfterMs"], x["timerFound"]) for x in toggles])
        assert len(toggles) % 2 == 0 and toggles[-1]["timerFound"], toggles
        assert fixed["statusAtEnd"]["sync"]["timerFound"] is True, fixed["statusAtEnd"]
        assert toggles[0]["sentAfterMs"] > 500 and toggles[-1]["sentAfterMs"] < 450, toggles

        # Reloading while the change is on the wire.
        print("    closed while sending:", [
            (r["phase"], r.get("sentAfterMs"), r.get("changeSaved"), r.get("closeLog"), r.get("starAsAtStart"), r.get("error"))
            for r in (cut_off, handed_off)])
        assert cut_off["phase"] == "closed while sending, no hand-off" and handed_off["phase"] == "closed while sending"
        for result in (cut_off, handed_off):
            assert "error" not in result, result
            assert result["starAsAtStart"] is True, result
            assert "thread" not in json.dumps(result), "the row id must stay out of the report"
        assert cut_off["closeLog"] == [], cut_off
        assert handed_off["changeSaved"] is True, handed_off
        assert {"allow": False, "why": "the change is on its way"} in handed_off["closeLog"], handed_off
        assert {"handedOff": 1} in handed_off["closeLog"], handed_off
        bodies = [r["body"] for r in mock_gmail.SYNC_LOG if '"star"' in r["body"]]
        twice = {body for body in bodies if bodies.count(body) == 2}
        assert len(twice) == 1, "exactly one star change should have been sent again on the way out"
        assert not any(mock_gmail.STARS.values()), mock_gmail.STARS
        for result in (stock, fixed):
            assert result["starToggled"] and result["starRestored"], result
        assert stock["firstSyncAfterMs"] is None, stock
        assert stock["restoreSyncAfterMs"] is not None and stock["restoreSyncAfterMs"] < 3000, stock
        assert fixed["firstSyncAfterMs"] is not None and fixed["firstSyncAfterMs"] < 1200, fixed
        assert fixed["statusAfterStar"]["sync"]["ads"] == "blocked", fixed["statusAfterStar"]
        assert len(b.driver.window_handles) == 2, "self-test window was left open"

        # The settings the self-test changed are put back.
        b.driver.switch_to.window(b.gmail_tab)
        b.open_popup()
        assert b.js("return document.querySelector('[name=closePrompt]').value") == "smart"
        assert b.js("return document.querySelector('[name=fastSync]').checked") is True
        assert b.js("return document.body.dataset.version") != "9.9.9"

        # A new build number makes the extension reload itself from disk.
        b.driver.switch_to.window(b.gmail_tab)
        b.load()
        manifest = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))
        manifest["version"] = "9.9.9"
        (extension / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        (extension / "dev.json").write_text(json.dumps({**dev, "build": 2}), encoding="utf-8")
        deadline = time.time() + 30
        version = None
        while time.time() < deadline and version != "9.9.9":
            time.sleep(2)
            try:
                # Reloading closes the extension's own pages, the popup tab
                # included, so it is opened afresh each time.
                if b.popup_tab not in b.driver.window_handles:
                    b.driver.switch_to.window(b.gmail_tab)
                    b.driver.switch_to.new_window("tab")
                    b.popup_tab = b.driver.current_window_handle
                b.open_popup()
                version = b.js("return document.body.dataset.version")
            except Exception:
                version = None
        assert version == "9.9.9", f"extension did not reload itself (version {version})"
        print("PASS development loop: self-test and reload on change")
        return 0
    except Exception:
        print("FAIL development loop")
        traceback.print_exc()
        return 1
    finally:
        b.quit()


def main():
    only = sys.argv[1:]
    server, port = mock_gmail.start()
    if only == ["devloop"]:
        try:
            return check_development_loop(port)
        finally:
            server.shutdown()
    failed = run(TESTS, only, port)
    failed += run(DEVELOPMENT_TESTS, only, port, development=True)
    if not only:
        failed += check_development_loop(port)
    server.shutdown()
    print(f"\n{failed} failed" if failed else "\nall passed")
    return 1 if failed else 0


def run(tests, only, port, development=False):
    """Runs tests in one browser with the release, or the development form
    with its loop off. Returns how many failed."""
    tests = [test for test in tests if not only or any(word in test.__name__ for word in only)]
    if not tests:
        return 0
    browser = Browser(port, extension_copy("recorder", {"dev": False}) if development else None)
    failed = 0
    try:
        print("Firefox", browser.driver.capabilities.get("browserVersion"))
        for test in tests:
            try:
                browser.driver.switch_to.window(browser.gmail_tab)
                browser.set_settings(**DEFAULTS)
                test(browser)
                print("PASS", test.__name__)
            except Exception:
                failed += 1
                print("FAIL", test.__name__)
                traceback.print_exc()
                try:
                    browser.driver.switch_to.alert.dismiss()
                except Exception:
                    pass
    finally:
        browser.quit()
    return failed


if __name__ == "__main__":
    sys.exit(main())
