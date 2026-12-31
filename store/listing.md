# addons.mozilla.org listing

## Name

Post Haste

## Summary

Makes Gmail quicker to load, to use, and to leave: a dark loading screen, dark messages and compose, faster saving, fewer "Leave page?" prompts, and no Upgrade button.

## Description

Post Haste fixes a handful of everyday annoyances in Gmail on the web.

- **No white loading screen.** In dark mode, Gmail loads dark from the start.
- **Dark messages and compose.** In Gmail's dark theme, open messages, the compose box, and pop-ups are darkened too. Pictures keep their colours and text stays readable.
- **Changes saved sooner.** Stars, read flags, and archiving reach Google in a fraction of a second. With an ad blocker on, Gmail can otherwise hold them back for 30 seconds or more.
- **Fewer "Leave page?" prompts.** If a change is already on its way when you close the tab, Firefox finishes sending it. You are still asked when something could be lost, such as an open draft.
- **Less animation.** Transitions and smooth scrolling are removed.
- **Refresh always at hand.** The Refresh button stays in the same place when a message is open or ticked, and in the settings.
- **No Upgrade button.** It is hidden from the top bar, and the Compose button takes its colours.

Every feature can be turned off from the toolbar button.

Post Haste collects no data. It runs only on mail.google.com and contacts nobody but Google, repeating only requests that Gmail itself makes.

Most of Gmail's slowness is its own code, which an extension cannot speed up. Google also changes Gmail without notice, so a feature may stop working until it is updated.

Found a problem? Open an issue on the support site and paste what "Copy diagnostics" in the toolbar popup gives you. Issues are public, so please leave out screenshots and text of your mail.

Not affiliated with or endorsed by Google. Gmail is a trademark of Google LLC.

## Other fields

| Field | Value |
| --- | --- |
| Categories | Appearance; Social & Communication |
| Licence | MIT |
| Platforms | Firefox for desktop only |
| Privacy policy | None: no data is collected |
| Requires payment | No |
| Support website | https://github.com/stevenblair/post-haste/issues (make the repository public first) |
| Support email | Leave empty |

## Screenshots

In `store/screenshots/`, 1280 × 800. They show the real extension on a demo mailbox (`store/demo.html`) in which every name, address, and message is invented. `python store/screenshots.py` takes them again. Captions:

1. An open message in a dark mailbox, without and with Post Haste. (Demo mailbox)
2. The Upgrade button is gone, and Compose takes its colours. (Demo mailbox)
3. Compose and address suggestions, darkened to match. (Demo mailbox)
4. Every feature has its own setting.
