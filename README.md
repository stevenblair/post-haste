# Post Haste

A browser extension that makes the Gmail web interface quicker to load, to use
and to leave. Firefox 140 or later.

Not affiliated with or endorsed by Google. Gmail is a trademark of Google LLC.

| Problem | What the extension does |
| --- | --- |
| White loading screen in dark mode | Darkens it before the first paint, and lets go the moment Gmail's own UI appears. |
| White message pane and compose box in Gmail's dark theme | Darkens them, keeps pictures as they are, and keeps text at a readable contrast. |
| Laggy UI | Removes transitions and smooth scrolling. Optionally opens mail as you press the mouse button rather than as you release it. |
| An Upgrade button in the top bar | Hides it, and gives its colours to the Compose button. |
| "Leave page?" prompt on closing | Gets changes to Google sooner, has the browser finish a change that is in flight when the tab closes, and stays quiet only in that case. |

It works by wrapping parts of Gmail's own page code, which Google changes
without notice. Where it no longer recognises what it is looking at, it stands
back and Gmail behaves as it does without the extension.

## Try it in Firefox

1. Build the release: `python tools/build.py` (Python 3.9 or later, no
   packages needed). This writes `dist/post-haste-<version>.zip`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and pick that zip.
4. Reload any open Gmail tab.

The toolbar button opens the settings and a readout for the current Gmail tab.

A temporary add-on is removed when Firefox closes. Release Firefox only keeps
signed extensions installed. To keep this one, sign the release for yourself
with `npx web-ext sign --channel unlisted --source-dir dist/release` (needs
free API keys from addons.mozilla.org), or use Firefox Developer Edition with
`xpinstall.signatures.required` set to `false`.

To work on the code, load `post-haste/manifest.json` instead. That is the
development form; see *Development* below for how it differs.

## Settings

**Dark loading screen**: *In dark mode* (default) applies when the system theme
is dark or Gmail was on a dark theme the last time it loaded. *Always* and
*Never* do what they say.

**Dark messages and compose**: *With Gmail's dark theme* (default) applies
when the rest of Gmail is dark and the open message is not. *Always* and
*Never* do what they say. See *Dark messages and compose* below.

**Hide the Upgrade button** (on): removes the filled Upgrade button from
Gmail's top bar and shows the Compose button in its colours instead, on any
theme. See *The Upgrade button* below.

**Lean rendering** (on): cuts every CSS transition to 1 ms and turns off smooth
scrolling.

**Open mail on mouse-down** (off, experimental): sends Gmail the click when the
button goes down. This saves the length of the press, roughly 100 ms, on every
open. Dragging mail onto a label stops working while it is on. If Gmail ignores
the early click, the normal click still goes through.

**Send changes sooner** (on): shortens the wait Gmail puts in front of every
change. See *How Gmail saves a change* below.

**"Leave page?" prompt**:

- *Only if a change would be lost* (default): stays quiet when the only thing
  pending is a change already on its way to Google, and has the browser finish
  sending it after the tab closes. Asks in every other case Gmail asks.
- *Whenever Gmail asks*: Gmail's own behaviour. Nothing is re-sent on closing.
- *Never*: no prompt at all, even with an unsent draft. Changes already on
  their way are still finished; anything else is lost.

In the default mode the prompt still appears when:

- a compose or reply box is open, or was closed in the last 30 seconds;
- the browser is offline;
- you acted in Gmail less than half a second ago;
- a change is queued but not yet sent;
- Gmail asks for a reason no in-flight change explains;
- Gmail's send timer has not been found yet on this Gmail version (it takes
  three changes after each Gmail update).

## How Gmail saves a change

This comes from a trace of the real page and from reading the Gmail code the
trace pointed to (build `ag70qH3b8xw`, December 2026).

1. A change (a read flag from opening mail, a star, an archive) is queued in
   the page.
2. Gmail then waits on a fixed 300 ms batching timer. In its code this is
   `scheduleAndRunSync`, which also has a zero-delay path for urgent syncs.
3. It sends the change as a POST to `/sync/u/0/i/s`. The answer took about
   250 ms in the trace.

Stars wait a further 2 seconds before step 1, in a debouncer only stars use.

Two things in that are worth knowing:

- Gmail's own "requests pending" check does not cover step 2. A tab closed
  during the wait loses the change without any prompt.
- **A blocked ads request stops Gmail syncing for 30 seconds or more.** A few
  seconds after the page loads, Gmail runs a `PromotionalContentStartupJob`
  that requests ads from `mail-ads.google.com/mail/u/0/adsfe/main_jspb`. It
  runs on the same internal queue as sync. In both traces that request failed
  at once with status 0, which is what an ad blocker or tracking protection
  produces, and the job then never finished: it held the queue until its own
  timeout, which both traces show firing exactly 30.000 s after the job began.
  Every change made in that time waits behind it.
- **After the timeout the queue stays idle.** Nothing runs the waiting sync
  until something else uses the queue: a second change, or the small task
  Gmail runs when the window gets a `focus` event. In the second trace a mail
  was opened at 13.4 s, the ads job timed out at 35.0 s, an `online` event at
  34.7 s made no difference, and a `focus` event at 38.7 s was followed 11 ms
  later by Gmail's first sync request and then the read flag. Gmail's own
  check reported nothing pending throughout.

That is why the prompt seemed to come and go. Switching windows, or opening
this extension's popup, gives Gmail a real `focus` event and sets the held
change moving, often just as the tab is being closed.

What the extension does about it:

- **Answers a blocked ads request.** The extension makes Gmail's ads request
  itself. If it gets through, Gmail receives the real reply and shows its ads
  as before. If it is blocked, Gmail receives an empty reply instead of a
  network error, so the job finishes and the queue is free at once. The
  extension blocks nothing itself.
- **Gets a held sync moving.** As a fallback, after the user acts in Gmail and
  the page has not made a sync request, the extension sends the window a
  `focus` event at 0.5, 1 and 2 seconds and then every 2.5 seconds for up to
  45 seconds, stopping as soon as Gmail syncs. Later in the session it does
  the same if the send timer fires and no write follows. The event is all it
  is: the real focus does not move.
- **Shortens the 300 ms timer to 20 ms.** Function names in Gmail's code change
  with every build, so the timer is found by behaviour: a timer of 200 to
  1000 ms whose firing is followed within 25 ms by a write POST, at least three
  times and at least half the times it fired. Run over the real trace, that
  rule picks the 300 ms timer (3 of 4) and nothing else; the nearest other
  timer scores 1 of 125. The result is remembered until Gmail's code changes.
- **Finishes in-flight changes on closing.** A write that has had no answer
  when the page goes away is sent again with `fetch(..., { keepalive: true })`,
  which the browser completes after the tab is gone. Gmail numbers its changes
  (the trace shows 1, 2, 3, 4), which is what lets a server discard a repeat.
- **Hides the prompt only when that is the whole story.**

- **Shortens the 2-second star delay to 150 ms.** It is recognised the first
  time as a 2000 ms timer set within 150 ms of a click on a star. The place in
  Gmail's code that sets it is remembered, and after two sightings only that
  place is trusted, which also covers the keyboard shortcut. 150 ms still
  merges a double click into one change.

Measured on the real Gmail, twice, by the extension's self-test (a star made
9 seconds after the page loaded, with uBlock Origin blocking the ads request):

| | Time until Gmail sent the change |
| --- | --- |
| Gmail as it is | not sent in 45 s; sent only when a second change was made |
| Ads request answered (0.6.0) | 2.4 s, of which 2 s is Gmail's own star delay |
| Star delay shortened as well (0.7.0) | 0.5 s |
| Send timer learnt and cut to 20 ms (0.7.1) | 0.2 s |

With the extension active Gmail asked for ads once, took the empty reply, and
sent and confirmed every change.

The send timer was learnt on the real Gmail by the self-test's spaced star
clicks: 515, 486 and 481 ms from click to send while learning, then 202, 222
and 221 ms. Gmail sent each change 3 to 4 ms after the shortened timer. The
first change after a page load still takes about 0.55 s, because Gmail's
queue has to be set going by a nudge first.

Closing while a change is on the wire, also on the real Gmail (one run each;
the page was reloaded on the task after Gmail sent a star):

| | Star arrived at Google | What the extension did |
| --- | --- | --- |
| Closing left to Gmail | yes | nothing |
| Close guard on | yes | sent the change again on the way out |

So the cut-off request reached Google by itself that time, and the repeat
sent by the guard did no harm: the star was there once, came off again with
one click, and was still off after a further reload. Gmail did not ask for the
"Leave page?" prompt at that moment in either run. It asked in the earlier
traces while a change was held unsent, which is the state the fixes above
shorten from 30 s or more to a fraction of a second.

Not verified: the guard hiding a prompt on the real Gmail, because Gmail did
not ask for one with only a write in flight; that branch has run only against
the mock. Nor whether Google discards a repeated change or applies it twice;
for read flags, stars, labels and archiving the result is the same either way.
Sending mail is kept out of it by the compose rule above.

## Dark messages and compose

Gmail's dark theme leaves an open message, and the compose box, black on
white. The extension darkens three kinds of content in three ways.

**The message itself** is recoloured element by element:

- A light background becomes a dark one of the same hue. White becomes
  `#1f1f1f`, the surface Gmail's dark theme uses. Backgrounds that are already
  dark or mid-tone are kept, so a coloured button stays a coloured button and
  a message its sender designed dark is not changed at all.
- Text is kept if it still has a contrast of 4.5:1 (WCAG AA) against what is
  now behind it. Otherwise it keeps its hue and is lightened until it has.
- Borders keep their weight: faint rules stay faint, strong ones stay strong.
- Pictures are not touched. Text over a background picture or gradient keeps
  the colours it was designed with, since what is behind it cannot be known.
- The new colours are carried by classes. The message's own `style`
  attributes stay as the sender wrote them, except where one says
  `!important`, which nothing else can override; those are put back when the
  feature is turned off.
- A message is recoloured again whenever its colours move. Firefox applies a
  message's own stylesheet a moment after the message is inserted, so the
  first pass sees none of the sender's class-based colours. For a second and
  a half after a message arrives or changes, a spread of its elements is
  checked before every paint, and the message is redone there and then if
  they have changed. Without this a message opens dark and flicks to white.
- "Dynamic" mail, which Gmail swaps in after the plain version, is followed
  into the shadow tree or frame it is drawn in, where Firefox lets an
  extension look. A frame that belongs to another site cannot be read and
  stays as it is; the popup says when that has happened.

**Gmail's controls around the message** (subject, sender, labels, buttons)
change with every Gmail release, so they are not picked apart. They are shown
through a filter, `invert(0.88) hue-rotate(180deg)`, which turns white into
`#1f1f1f` and black into `#e0e0e0` and leaves hues where they were. Contrast
between any two colours comes out about as Gmail designed it. Pictures inside
get the opposite filter, so a sender's photo keeps its colours.

**A compose window** goes behind the same filter, whole, and is never
written to. Anything added to what is being typed would be sent with the
mail. Which element is "the window" is not taken from Gmail's class names: it
is the outermost thing around the editor that paints a light background or
calls itself a dialog, then anything wrapped closely around that, then
anything light that still shows just beyond its edges.

**Gmail's Compose button**, which its dark theme leaves white, gets a
slightly weaker filter so that it still stands out from the page as a button.
It is looked for by the attribute and class Gmail has long given it and,
failing that, by position: a button near the top of the column beside the
message list that paints a light surface or has dark text. The filter goes on
the outermost element wrapped closely around it, so it covers whichever of
them paints the white.

**Pop-ups** that Gmail floats over the page and leaves white go behind the
filter too: the list of addresses suggested while typing one, menus, dialogs.
Gmail puts these at the end of the page, outside the window they belong to,
so darkening the compose window does not reach them. A pop-up is recognised
by what it is, not by name: an element positioned out of the flow of the
page, smaller than the window, that itself paints something light, and that
holds no message, message list or compose box. They are looked for where
something has just been added to the page, where a hidden floating element
has just been shown, and next to the box being typed in or under the pointer
after a key or a click. The look happens just before the browser's next
paint, so a pop-up is not shown white first. This applies only when Gmail
itself is dark; with "Always" on a light theme, pop-ups are left light.

Limits:

- A pop-up whose content is a frame from another Google site, such as a
  contact card or the account menu, cannot be read and stays as it is.
- In a darkened pop-up a coloured circle with an initial in it comes out
  paler, with a dark letter.
- A picture with a transparent background that was drawn for a white page,
  such as a dark logo, can be hard to see on the dark surface.
- Through the filter, strongly saturated colours in pictures (avatars, pasted
  images in a compose box) come out slightly muted, and background pictures
  are inverted rather than kept.
- Recolouring reads the colours of every element: about 16 ms per thousand
  elements when measured against the mock. A message of more than 4,000
  elements is shown through the filter instead.
- Which part of the page is "the pane" is worked out from what paints the
  white behind the message, not from Gmail's class names. The popup's **Dark
  messages** line says what was darkened on the current tab, and **Copy
  diagnostics** includes the shape of each open message (element and class
  names, sizes, frames; no mail text) for when something is missed.

## The Upgrade button

Free accounts get a filled, coloured **Upgrade** button in the top bar. It is
the most prominent button on the page and the one least often wanted. The
extension hides it and gives its colours to the Compose button.

**Finding it.** Not by its text, which depends on the language, nor by class
names, nor by its tag or role. It is something in the top 110 px of the
window, between 56 and 280 px wide, filled with an opaque, saturated colour
over at least half of itself, with text that reads on that colour at 3:1 or
better. The fill may be its own background, a child's, or a `::before` or
`::after`, and it may sit in a shadow tree. The round account picture is too
small to fit that, and the grey status button does not either: the green dot
inside it covers far less than half. If more than one thing does fit, the one
whose text says "upgrade" or whose link goes to Google One is taken; if none
of them says so, nothing is hidden. The popup's **Upgrade button** line says
what was found, and **Copy diagnostics** lists what is in the top bar by tag,
class, size and colour.

**Closing the gap.** With only the button hidden, what Gmail wraps around it
can still take up room, through a width, margin or padding of its own. Each
element up from the button that is no larger than 320 by 80 px and now shows
nothing else is hidden as well, so the buttons either side close up.

**Not showing it at all.** The first time, the button is on screen until the
top bar has been drawn and looked at. Its tag and classes, and its two
colours, are then remembered in Gmail's own storage (`gmt:upgrade`), and on
the next load a rule made from them hides it before Gmail draws anything.
The same rule hides the wrappers, each described as "an element of this kind
whose child is that one", so no gap opens when Gmail adds them. If
Gmail renames the classes the rule matches nothing and the button is found by
its look again; if the classes turn up on something that is not a filled
button, they are forgotten.

**The Compose button.** Which element paints the button's surface is not
known in advance, so nothing is repainted. The button is shown through a
filter built for its two colours: every pixel is reduced to its brightness,
and that brightness is placed on the line from the Upgrade button's text
colour to its background colour, so that the Compose button's surface comes
out as exactly that background and its label and icon as that text colour.
The button's shadow is dropped, since it would come out as a pale glow. Its
shape and size stay Gmail's.

If the account has no Upgrade button and nothing is remembered, the Compose
button is only darkened, as described above.

## Recording a sync trace

The popup's **Record a sync trace** button reloads Gmail with a recorder and a
small panel of steps to follow. **Save trace file** then writes
`post-haste-trace-<time>.json` to the downloads folder.

The panel's **Try nudges** button sends Gmail, one at a time, four harmless
events it already listens for (`online`, `focus`, `visibilitychange`,
`pageshow`) and reports which, if any, makes it send a change it is holding.

The trace lists the timers Gmail sets and where in its code, each request and
what led to it, what Gmail's close check answers over time, the source of that
check, and the URLs of Gmail's scripts. It holds no mail content: request and
response bodies are reduced to types and lengths, long URL parts to their
length, and typed characters are not recorded.

## What it cannot do

Most of Gmail's lag is its own JavaScript and its network round trips, which an
extension cannot speed up. The popup shows how long clicks and sync requests
take, so the effect of each setting can be measured rather than guessed.

These Gmail settings help more than any extension can:

- **Settings → Chat and Meet**: turn both off if you do not use them in Gmail.
  Each is a separate app loaded inside the page.
- **Hover actions**: every row has a *Mark as read* button on hover, which
  avoids opening the mail at all.
- **Keyboard shortcuts** (Settings → General): `x` selects, `Shift+I` marks as
  read.
- **Reading pane** (Settings → Inbox): opening mail no longer rebuilds the list.

## Privacy

The extension sends nothing anywhere. It makes two kinds of request, both to
Google and both ones Gmail itself was making: Gmail's own ads request (see
above), and a change Gmail had sent that got no answer before the page closed.
Its settings and what it has learnt about Gmail's timers are stored in the
browser. A sync trace is recorded only when asked for, holds no mail content,
and is saved only to a file on the same computer.

A release asks for the `storage` permission and access to `mail.google.com`,
and nothing else.

## How it works

Everything under `post-haste/`:

| File | Role |
| --- | --- |
| `src/page.js` | Runs inside Gmail's page. Finds and shortens the send timer, tracks write requests, hands unanswered ones to the browser on closing, and decides whether Gmail's request for the prompt reaches Firefox. |
| `src/tracer.js` | The sync trace recorder. Does nothing unless a recording is running. |
| `src/content.js` | Dark loading screen, lean rendering, instant open, measurements. |
| `src/darkmail.js` | Dark messages and compose, pop-ups, and the Upgrade and Compose buttons. |
| `src/defaults.js` | The settings and their defaults, shared with the popup. |
| `src/content.css` | The styles for the loading screen, lean rendering and the dark-pane filter. |
| `popup/` | Settings and the per-tab readout. |
| `src/background.js`, `dev.json` | The development loop. Not in a release. |

Names inside the code (events, storage keys, page attributes) start with
`gmt`, from the project's working title.

## Development

`post-haste/` is the development form of the extension. A release, built by
`python tools/build.py` into `dist/`, differs from it in three ways:

- `src/background.js` and `dev.json` are left out;
- the `downloads` and `alarms` permissions, which only the development loop
  uses, are removed from the manifest;
- code between `// @dev-only` and `// @end-dev-only` lines is removed.

`npx web-ext lint --source-dir dist/release` checks the result the way
addons.mozilla.org will. Raise `"version"` in `post-haste/manifest.json`
before building a release that is to be published.

### Self-test and reload-on-change

Both are off unless `post-haste/dev.json` says `"dev": true`, and both need
the extension loaded from the folder rather than from a zip. Keep `"dev"`
false in what is committed.

- When `"build"` changes, the extension reloads itself from the folder.
- When `"run"` changes and `"autoTest"` is true, it opens Gmail in a window of
  its own, runs the phases below, saves the results to
  `Downloads/post-haste/selftest-<run>.json`, and closes the window.
  `"phases"` may list the ones to run; otherwise all four run.

| Phase | What it does |
| --- | --- |
| Gmail as it is | Stars one message and removes the star, with the fixes off. |
| extension active | The same with the fixes on, then up to five more star/unstar pairs three seconds apart. Changes that travel alone are what `page.js` needs to see to recognise Gmail's send timer. |
| closed while sending, no hand-off | Stars the message and reloads the page at the moment Gmail sends the change, with closing left to Gmail. After the reload it notes whether the star arrived, removes it, and reloads once more to check the message is as it was found. |
| closed while sending | The same with the close guard on, so the cut-off change is sent again on the way out. Also notes what the guard decided about the prompt. |

The self-test acts on the real Gmail account that Firefox is signed in to: it
stars and unstars the first message in the inbox, and nothing else. It opens
no message, touches no compose box and records no mail text. To find the same message again after a reload it uses the id Gmail puts
on the row; that id stays in the extension's storage until the test ends and
is not written to the report.

If the extension was reloaded or Firefox restarted while `"dev"` was false,
the loop is not running: click **Reload** for the extension in
`about:debugging` once after setting `"dev": true`.

### Tests

`tests/run_tests.py` drives a headless Firefox with a throwaway profile against
`tests/mock_gmail.py`, a stand-in page served under the `mail.google.com` name.
No real account is involved. The tests run against the release form; the check
of the development loop runs against the development form. They need Firefox
and the `selenium` package, and take about eight minutes.

```
python -m venv .venv
.venv/Scripts/pip install selenium        (.venv/bin/pip on Linux and macOS)
.venv/Scripts/python tests/run_tests.py
```

On Windows, keep the virtual environment on a short path: Selenium's driver
manager fails beyond the 260-character limit.

The mock copies Gmail's loading screen (`#loading`, white, full-size), its row
markup (`tr.zA`), and the way it queues and sends a change as seen in the
traces, but it is not Gmail. What has been measured on the real Gmail is
listed under *How Gmail saves a change*.

## Licence

MIT. See [LICENSE](LICENSE).
