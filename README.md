# Post Haste

A Firefox extension that makes Gmail quicker to load, to use, and to leave.
Firefox 140 or later.

Not affiliated with or endorsed by Google. Gmail is a trademark of Google LLC.

## What it does

| Problem in Gmail | Fix |
| --- | --- |
| White loading screen in dark mode | Darkened before the first paint. |
| White messages, compose box, and pop-ups in the dark theme | Darkened, with pictures kept as they are and text kept readable. |
| Laggy interface | Transitions and smooth scrolling removed. |
| Changes saved slowly | Read flags, stars, and the like reach Google in a fraction of a second. With an ad blocker on, Gmail can otherwise hold them for 30 seconds or more. |
| "Leave page?" prompt on closing the tab | A change still being sent is finished after the tab closes. The prompt appears only if something would be lost. |
| Upgrade button in the top bar | Hidden, and its colours given to the Compose button. |
| No Refresh button with a message open or ticked, or in the settings | Always shown, in the place Gmail gives it above the inbox. |

Google changes Gmail's page without notice. Where the extension no longer
recognises something, it stands back and Gmail behaves as it does without it.

## Install

1. Build it: `python tools/build.py` (Python 3.9 or later, no packages
   needed). This writes `dist/post-haste-<version>.zip`.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Click **Load Temporary Add-on…** and pick the zip.
4. Reload any open Gmail tab.

A temporary add-on is removed when Firefox closes. To keep it installed, sign
the build with `npx web-ext sign --channel unlisted --source-dir dist/release`
(needs free API keys from addons.mozilla.org).

## Settings

The toolbar button opens the settings and shows what the extension has done on
the current Gmail tab.

| Setting | Default | Notes |
| --- | --- | --- |
| Dark loading screen | In dark mode | Or *Always*, or *Never*. |
| Dark messages and compose | With Gmail's dark theme | Or *Always*, or *Never*. |
| Hide the Upgrade button | On | |
| Always show Refresh | On | The buttons beside it move along to make room. |
| Lean rendering | On | Removes transitions and smooth scrolling. |
| Open mail on mouse-down | Off | Experimental. Dragging mail onto a label stops working. |
| Send changes sooner | On | |
| "Leave page?" prompt | Only if a change would be lost | *Whenever Gmail asks* is Gmail's own behaviour. *Never* also stays quiet about an unsent draft, which is then lost. |

In the default mode the prompt still appears when a compose or reply box is
open, when the browser is offline, or when a change has not yet been sent.

## Limits

- Most of Gmail's lag is its own code and network round trips, which an
  extension cannot speed up.
- Pop-ups drawn by another Google site, such as the account menu, stay light.
- Dark logos with a transparent background can be hard to see once a message
  is darkened.

## Privacy

The extension sends nothing anywhere. It makes only requests to Google that
Gmail itself was making: Gmail's ads request, and a change Gmail had sent that
got no answer before the page closed. Settings are stored in the browser.

It asks for the `storage` permission and access to `mail.google.com`, and
nothing else.

## Development

Load `post-haste/manifest.json` as the temporary add-on to work on the code.
This form also has a **Record a sync trace** button, for studying how Gmail
saves changes. Releases leave it out.

- **Build:** `python tools/build.py` writes the release to `dist/`, leaving
  out the development-only code and permissions.
- **Lint:** `npx web-ext lint --source-dir dist/release`.
- **Tests:** `python tests/run_tests.py` drives a headless Firefox against a
  mock Gmail page. No real account is involved. Needs Firefox and the
  `selenium` package; takes about eight minutes.
- **Icons:** `python tools/render_icons.py` redraws the PNGs from
  `post-haste/icons/icon.svg`.

Setting `"dev": true` in `post-haste/dev.json` turns on reload-on-change and a
self-test. The self-test runs on the Gmail account Firefox is signed in to,
where it stars and unstars the first inbox message and nothing else. Keep
`"dev"` false in what is committed.

## Licence

MIT. See [LICENSE](LICENSE).
