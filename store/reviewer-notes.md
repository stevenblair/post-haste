# Notes for reviewers

Paste everything below the line into "Notes for Reviewers".

---

**Testing.** Any Gmail account will do. Open https://mail.google.com with Firefox in dark mode. The toolbar button holds every setting and shows what was done on the current tab.

**Source.** Nothing is minified, bundled, or third-party. The uploaded files are the source with development-only parts removed: `src/background.js`, `src/tracer.js`, `dev.json`, the `downloads` and `alarms` permissions, and anything between `@dev-only` and `@end-dev-only` comments. Those parts are a self-test and a recorder used to study how Gmail syncs. To rebuild, run `python3 tools/build.py` in the source package (Python 3.9 or later, no packages, no network). Compare `dist/release/` with the upload.

**Page-world script.** `src/page.js` runs in Gmail's own JavaScript world because it wraps functions Gmail calls: `XMLHttpRequest`, `setTimeout`, and `beforeunload` handlers. It does three things:

1. *Saves sooner.* It shortens Gmail's 300 ms wait before sending a change, and its 2 s wait after a star. If Gmail still holds a change back, it sends the window a synthetic `focus` event, which makes Gmail sync.
2. *Answers a blocked ads request.* When an ad blocker stops Gmail's request to mail-ads.google.com, Gmail's sync queue stalls for 30 s. The script makes that same request on Gmail's behalf. If it succeeds, Gmail gets the real reply and shows its ads. If it is blocked, Gmail gets an empty reply. The extension blocks no ads.
3. *Finishes a change on closing.* A change Gmail has sent but had no answer to when the tab closes is sent again, unaltered, with `fetch` and `keepalive`. The "Leave page?" prompt is hidden only in that case. It still appears for open drafts, offline use, and unsent changes, unless the user chooses "Never".

**Data.** `data_collection_permissions` is `none`. The only requests made are those in points 2 and 3. Both are Gmail's own, go to the Google address Gmail chose, and carry only what Gmail put in them. There are no analytics and no servers of ours. Settings are kept in `storage.local`. A copy, with what was learnt about Gmail's timers and buttons, is kept in Gmail's `localStorage` under keys starting `gmt:`, because it must be readable before the first paint.

**Changes to the page.** The hidden Upgrade button and the recoloured Compose button are both described in the listing, and have a setting of their own.
