// Sync accelerator and close-prompt guard.
//
// Runs in Gmail's own JavaScript world (world: MAIN) at document_start, before
// any Gmail code, so it can wrap the timers, requests, and beforeunload
// handlers Gmail uses.
//
// What this is built on (from a trace of the real page):
//
//  - Gmail sends a change (a read flag, a star, an archive) as a POST to
//    /sync/u/N/i/s whose JSON body has a non-null second element.
//  - Before sending, it waits behind a fixed 300 ms batching timer. That wait
//    is the part of a change's life nothing can protect: the change exists
//    only in the page. The write POST follows the timer within a few ms.
//  - Gmail's own "requests pending" check does not cover that wait, and asking
//    it is not free (it counts every call), so it cannot be polled.
//  - The sync task then waits in an internal queue shared with a job that
//    fetches ads ("PromotionalContentStartupJob") a few seconds after the page
//    loads. If that request is blocked, as ad blockers and tracking protection
//    do, the job never finishes: it holds the queue until a 30 s timeout, and
//    afterwards the queue is not run again until something else uses it. A
//    `focus` event on the window is enough for that.
//
// So this file does four things:
//
//  0. Answers a blocked ads request with an empty reply so that job finishes,
//     and sends Gmail a `focus` event when the user has acted and no sync has
//     followed.
//  1. Finds that timer by behaviour (function names change with every Gmail
//     build) and shortens it, so a change is on the wire almost at once.
//  2. Tracks write POSTs that are in flight, and on pagehide re-sends them
//     with fetch keepalive, which the browser completes after the tab is gone.
//  3. Lets Gmail's "Leave page?" request through unless every sign says the
//     only thing pending is such an in-flight write.
(() => {
  'use strict';

  if (window.top !== window || window.__gmtCloseGuard) return;
  Object.defineProperty(window, '__gmtCloseGuard', { value: true });

  const MIRROR_KEY = 'gmt:settings';
  const LOG_KEY = 'gmt:closeLog';
  const GATES_KEY = 'gmt:syncGates';
  const STAR_SITES_KEY = 'gmt:starSites';
  const CANDIDATES_KEY = 'gmt:syncCandidates';
  const LOG_SIZE = 20;
  const MODES = ['smart', 'gmail', 'never'];

  // How long after the last sign of a compose box a close still gets the prompt.
  const COMPOSE_GRACE_MS = 30000;
  // How long Gmail may take to turn a click into a queued change.
  const SETTLE_MS = 500;
  // Timers in this range are watched while looking for the send timer.
  const WATCH_MIN_MS = 200;
  const WATCH_MAX_MS = 1000;
  // A timer counts towards being the send timer if a write POST follows it
  // this closely...
  const CREDIT_MS = 25;
  // ...this many times, and at least this share of the times it fired.
  const CREDIT_HITS = 3;
  const CREDIT_SHARE = 0.5;
  // What the send timer is shortened to. Not zero, so changes made in the same
  // instant still travel together.
  const FAST_MS = 20;
  const MAX_HANDOFF_BYTES = 60000;
  // When to check whether Gmail has synced, in ms after the user acts: the
  // change reaches Gmail's queue about 450 ms after a click (160 ms once the
  // send timer is shortened). Each entry is a wait after the one before.
  const NUDGE_AFTER_INPUT_MS = [500, 500, 1000];
  // The same after the send timer fires, where a write normally follows
  // within a few ms.
  const NUDGE_AFTER_TIMER_MS = [150, 700, 1500];
  // After those, keep checking at this interval for this long: Gmail's queue
  // can be held for 30 s, and a nudge only works once it is free again.
  const NUDGE_EVERY_MS = 2500;
  const NUDGE_FOR_MS = 45000;
  // Gmail holds a star change for this long before it even queues it, so that
  // quick repeated clicks on a star travel as one change.
  const STAR_DELAY_MS = 2000;
  // What that is shortened to: still long enough to merge a double click.
  const STAR_FAST_MS = 150;
  // Gmail sets the timer within a few ms of the click on the star.
  const STAR_CLICK_WINDOW_MS = 150;
  const STAR_BUTTON = '.T-KT';
  // What a Gmail server reply with nothing in it looks like.
  const EMPTY_REPLY = ")]}'\n[]";
  const ADS_REPLY_TIMEOUT_MS = 8000;

  // True only while the trace recorder runs, which the development form alone
  // has. A recording must show Gmail as it is, so everything below then
  // stands back.
  let recording = false;
  // @dev-only
  const trace = window.__gmtTrace;
  delete window.__gmtTrace;
  recording = Boolean(trace && trace.on);
  // @end-dev-only

  const native = {
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    fetch: window.fetch,
    listen: EventTarget.prototype.addEventListener,
    windowAdd: window.addEventListener,
    windowRemove: window.removeEventListener,
  };

  const store = {
    get(key) {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch {
        // Storage blocked: nothing is remembered across loads.
      }
    },
  };

  function parseJSON(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // --- settings (mirrored into localStorage by content.js so they are readable
  // synchronously here, before the extension's own storage has answered) ------

  let mode = 'smart';
  let fastSync = true;

  function readSettings(json) {
    const settings = parseJSON(json);
    if (!settings || typeof settings !== 'object') return;
    if (MODES.includes(settings.closePrompt)) mode = settings.closePrompt;
    if (typeof settings.fastSync === 'boolean') fastSync = settings.fastSync;
  }

  readSettings(store.get(MIRROR_KEY));
  document.addEventListener('gmt:settings', (event) => readSettings(event.detail));

  // The send timer and write requests are watched unless Gmail is to be left
  // exactly as it is.
  const watching = () => !recording && (fastSync || mode === 'smart');

  // --- is the user writing something, or did they just act? -----------------

  function isVisible(element) {
    const box = element.getBoundingClientRect();
    if (box.width < 60 || box.height < 20) return false;
    if (typeof element.checkVisibility === 'function') {
      return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    }
    return element.getClientRects().length > 0;
  }

  // A visible rich-text editor or textarea means a compose or reply box.
  function composeOpen() {
    const editors = document.querySelectorAll(
      '[contenteditable]:not([contenteditable="false"]), textarea'
    );
    for (const editor of editors) {
      if (isVisible(editor)) return true;
    }
    return false;
  }

  let lastComposeSeen = -Infinity;
  let lastComposeCheck = -Infinity;
  let lastInput = -Infinity;

  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS']);

  // Checked on input, before Gmail reacts to it, so a click on Send still sees
  // the compose box that the click is about to close. Every click checks;
  // typing is rate-limited because it comes in bursts.
  function noteActivity(event) {
    const now = performance.now();
    const isKey = event.type === 'keydown';
    // Ctrl+W itself must not count as "the user just did something in Gmail".
    if (!isKey || !(MODIFIER_KEYS.has(event.key) || event.ctrlKey || event.metaKey)) {
      lastInput = now;
      watchForFirstSync();
    }
    if (isKey && now - lastComposeCheck < 1000) return;
    lastComposeCheck = now;
    if (composeOpen()) lastComposeSeen = now;
  }

  native.windowAdd.call(window, 'keydown', noteActivity, { capture: true, passive: true });
  native.windowAdd.call(window, 'pointerdown', noteActivity, { capture: true, passive: true });

  function composing() {
    return composeOpen() || performance.now() - lastComposeSeen < COMPOSE_GRACE_MS;
  }

  // --- write requests ------------------------------------------------------

  const SYNC_WRITE_PATH = /^\/sync\/u\/\d+\/i\/s$/;
  const sync = {
    posts: 0, writes: 0, acked: 0, handedOff: 0, stalls: 0, nudges: 0, released: 0,
    // What became of Gmail's ads request: null (none seen), 'waiting',
    // 'delivered' (it got through) or 'blocked' (answered with an empty reply).
    ads: null,
    // How many times Gmail has asked for ads on this page.
    adsRequests: 0,
    // How many star changes were let through early.
    starDelaysCut: 0,
  };
  // When this page's first sync request went out, in ms since it loaded.
  let firstSyncAt = null;
  let lastNudge = -Infinity;
  // For the last few times the send timer fired: ms until the write followed.
  const sendWaits = [];
  // Write POSTs sent and not yet answered: { url, headers, body }.
  const inFlight = new Set();
  // Write POSTs that ended with no answer at all, and when. Firefox cancels a
  // page's requests just before pagehide when it navigates away, so by then
  // the write being protected is here rather than in inFlight.
  let cutOff = [];
  let lastWriteSent = -Infinity;

  // A sync POST carries changes when the second element of its body is set;
  // otherwise it is only asking for news.
  function carriesChanges(body) {
    if (typeof body !== 'string' || body.length > 200000) return false;
    const parsed = parseJSON(body);
    return Array.isArray(parsed) && parsed[1] != null;
  }

  const xhr = XMLHttpRequest.prototype;
  const xhrNative = {
    open: xhr.open, send: xhr.send, setRequestHeader: xhr.setRequestHeader, abort: xhr.abort,
  };
  const syncRequests = new WeakMap();
  const adsRequests = new WeakMap();

  // Gmail's request for ads to show in the inbox.
  function adsUrl(text) {
    if (!text.includes('/adsfe/')) return null;
    try {
      const parsed = new URL(text, location.href);
      return parsed.hostname === 'mail-ads.google.com' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  // Finishes an XMLHttpRequest that was opened but never sent, as if this
  // reply had arrived for it.
  function completeWith(request, url, status, text, type) {
    const define = (name, value) => {
      Object.defineProperty(request, name, { configurable: true, get: () => value });
    };
    define('readyState', 4);
    define('status', status);
    define('statusText', status === 200 ? 'OK' : '');
    define('responseText', text);
    define('response', text);
    define('responseURL', url);
    request.getResponseHeader = (name) => (String(name).toLowerCase() === 'content-type' ? type : null);
    request.getAllResponseHeaders = () => (type ? `content-type: ${type}\r\n` : '');
    const progress = { lengthComputable: true, loaded: text.length, total: text.length };
    request.dispatchEvent(new Event('readystatechange'));
    request.dispatchEvent(new ProgressEvent('load', progress));
    request.dispatchEvent(new ProgressEvent('loadend', progress));
  }

  // Makes the ads request with fetch instead. If it gets through, Gmail is
  // given the real reply and shows its ads as usual. If it is blocked, Gmail
  // is given an empty reply rather than a network error, because on a network
  // error its ads job never finishes and holds up everything queued behind it.
  function answerAdsRequest(request, ads, body) {
    let settled = false;
    sync.ads = 'waiting';
    sync.adsRequests += 1;
    const empty = () => {
      if (settled) return;
      settled = true;
      sync.ads = 'blocked';
      completeWith(request, ads.url, 200, EMPTY_REPLY, 'application/json; charset=UTF-8');
    };
    const timer = native.setTimeout.call(window, empty, ADS_REPLY_TIMEOUT_MS);
    request.abort = function () {
      settled = true;
      native.clearTimeout.call(window, timer);
      return xhrNative.abort.call(this);
    };
    native.fetch.call(window, ads.url, {
      method: ads.method,
      headers: ads.headers,
      body: body == null ? undefined : body,
      credentials: request.withCredentials ? 'include' : 'same-origin',
    }).then((response) => response.text().then((text) => {
      if (settled) return;
      settled = true;
      native.clearTimeout.call(window, timer);
      sync.ads = 'delivered';
      completeWith(request, ads.url, response.status, text, response.headers.get('content-type') || '');
    })).catch(() => {
      native.clearTimeout.call(window, timer);
      empty();
    });
  }

  xhr.open = function (method, url) {
    syncRequests.delete(this);
    adsRequests.delete(this);
    if (!recording && fastSync && typeof method === 'string') {
      const href = adsUrl(String(url));
      if (href) adsRequests.set(this, { method: method.toUpperCase(), url: href, headers: [] });
    }
    if (watching() && typeof method === 'string' && method.toUpperCase() === 'POST') {
      const text = String(url);
      if (text.includes('/sync/')) {
        try {
          const parsed = new URL(text, location.href);
          if (parsed.origin === location.origin && SYNC_WRITE_PATH.test(parsed.pathname)) {
            syncRequests.set(this, { url: parsed.href, headers: [] });
          }
        } catch {
          // Not a URL this code understands.
        }
      }
    }
    return xhrNative.open.apply(this, arguments);
  };

  xhr.setRequestHeader = function (name, value) {
    const request = syncRequests.get(this) || adsRequests.get(this);
    if (request) request.headers.push([String(name), String(value)]);
    return xhrNative.setRequestHeader.apply(this, arguments);
  };

  xhr.send = function (body) {
    const ads = adsRequests.get(this);
    if (ads && typeof native.fetch === 'function') {
      answerAdsRequest(this, ads, body);
      return undefined;
    }
    const request = syncRequests.get(this);
    if (request) {
      sync.posts += 1;
      const now = performance.now();
      if (firstSyncAt === null) firstSyncAt = Math.round(now);
      // Gmail answered the nudge at once in the trace (11 ms).
      if (now - lastNudge < 300) {
        sync.released += 1;
        lastNudge = -Infinity;
      }
    }
    const isWrite = Boolean(request) && carriesChanges(body);
    if (isWrite) {
      request.body = body;
      inFlight.add(request);
      sync.writes += 1;
      const now = performance.now();
      // The first write after the send timer fired answers that firing.
      if (lastGateFired > lastWriteSent) {
        sendWaits.push(Math.round(now - lastGateFired));
        if (sendWaits.length > 10) sendWaits.shift();
      }
      lastWriteSent = now;
      creditRecentTimers(now);
      native.listen.call(this, 'loadend', () => {
        inFlight.delete(request);
        if (this.status >= 200 && this.status < 300) sync.acked += 1;
        else if (this.status === 0) cutOff.push({ request, at: performance.now() });
        if (cutOff.length > 8) cutOff.shift();
      });
    }
    if (request) {
      // For refresh.js, to tell whether a press made Gmail sync.
      document.dispatchEvent(new CustomEvent('gmt:sync'));
    }
    const result = xhrNative.send.apply(this, arguments);
    // @dev-only
    // For content.js, which times changes during a self-test.
    if (isWrite) document.dispatchEvent(new CustomEvent('gmt:write'));
    // @end-dev-only
    return result;
  };

  // --- getting a held sync moving -------------------------------------------

  // What released the held sync in the trace. Gmail runs a small task on
  // window focus, and that sets its queue going again. Nothing else about the
  // page changes: the real focus stays where it is.
  function nudge() {
    if (recording || !fastSync || document.visibilityState !== 'visible') return;
    sync.nudges += 1;
    lastNudge = performance.now();
    window.dispatchEvent(new Event('focus'));
  }

  // refresh.js, when pressing Gmail's own Refresh button started no sync.
  document.addEventListener('gmt:refresh', () => { window.dispatchEvent(new Event('focus')); });

  let firstSyncTimer = 0;

  // The wait before try number `tries`: the listed ones first, then a steady
  // interval until NUDGE_FOR_MS has passed since `started`. 0 means stop.
  function nextWait(waits, tries, started) {
    if (tries < waits.length) return waits[tries];
    return performance.now() - started < NUDGE_FOR_MS ? NUDGE_EVERY_MS : 0;
  }

  // Until this page has made its first sync request, every burst of input is
  // followed by a check, and by a nudge if Gmail still has not synced.
  function watchForFirstSync() {
    if (sync.posts || recording || !fastSync) return;
    native.clearTimeout.call(window, firstSyncTimer);
    const started = performance.now();
    let tries = 0;
    const check = () => {
      if (sync.posts) return;
      nudge();
      tries += 1;
      const wait = nextWait(NUDGE_AFTER_INPUT_MS, tries, started);
      if (wait) firstSyncTimer = native.setTimeout.call(window, check, wait);
    };
    firstSyncTimer = native.setTimeout.call(window, check, NUDGE_AFTER_INPUT_MS[0]);
  }

  // Later in the session the send timer says when a write is due. If none
  // follows, the sync is being held again.
  function watchForHeldWrite(firedAt) {
    let tries = 0;
    const check = () => {
      if (lastGateFired !== firedAt || lastWriteSent > firedAt) return;
      nudge();
      tries += 1;
      const wait = nextWait(NUDGE_AFTER_TIMER_MS, tries, firedAt);
      if (wait) native.setTimeout.call(window, check, wait);
    };
    native.setTimeout.call(window, check, NUDGE_AFTER_TIMER_MS[0]);
  }

  // --- the send timer ------------------------------------------------------
  //
  // Each watched timer is keyed by where in Gmail's code it was set. A site
  // whose timers are reliably followed at once by a write POST is the send
  // timer; it is remembered across page loads until Gmail's code changes.

  const sites = new Map();
  const knownGates = new Map(Object.entries(parseJSON(store.get(GATES_KEY)) || {}));
  // Evidence so far for timers that have been followed by a write at least
  // once: { key: [hits, fires] }. Kept across page loads, because Gmail often
  // sends only one or two changes in a session.
  const savedCandidates = parseJSON(store.get(CANDIDATES_KEY)) || {};

  function saveCandidates() {
    const out = {};
    let count = 0;
    for (const site of sites.values()) {
      if (site.gate || !site.hits || count >= 20) continue;
      out[site.key] = [site.hits, site.fires];
      count += 1;
    }
    store.set(CANDIDATES_KEY, JSON.stringify(out));
  }
  const liveGates = new Set();
  let recentFires = [];
  let gateDelay = null;
  let gateSeen = false;
  let lastGateFired = -Infinity;

  // A short hash of the calling code's position, skipping this extension.
  function callSite() {
    const stack = new Error().stack;
    if (!stack) return '';
    let hash = 2166136261;
    let frames = 0;
    for (const line of stack.split('\n', 24)) {
      if (!line.includes(':') || line.includes('-extension://')) continue;
      for (let i = 0; i < line.length; i += 1) {
        hash = Math.imul(hash ^ line.charCodeAt(i), 16777619);
      }
      frames += 1;
      // Deep enough to get past Gmail's shared scheduling helpers.
      if (frames === 10) break;
    }
    return frames ? (hash >>> 0).toString(36) : '';
  }

  function noteGate(site) {
    gateSeen = true;
    gateDelay = site.delay;
  }

  function promote(site) {
    site.gate = true;
    noteGate(site);
    knownGates.set(site.key, site.delay);
    while (knownGates.size > 12) knownGates.delete(knownGates.keys().next().value);
    store.set(GATES_KEY, JSON.stringify(Object.fromEntries(knownGates)));
  }

  // Called when a write POST is sent.
  function creditRecentTimers(now) {
    for (const fire of recentFires) {
      if (fire.credited || now - fire.at > CREDIT_MS) continue;
      fire.credited = true;
      const site = fire.site;
      site.hits += 1;
      if (!site.gate && site.hits >= CREDIT_HITS && site.hits >= site.fires * CREDIT_SHARE) {
        promote(site);
      }
      saveCandidates();
    }
  }

  function siteFor(key, delay) {
    let site = sites.get(key);
    if (!site) {
      // Forget the also-rans now and then; real candidates come straight back.
      if (sites.size > 300) {
        for (const [otherKey, other] of sites) if (!other.gate) sites.delete(otherKey);
      }
      const saved = Array.isArray(savedCandidates[key]) ? savedCandidates[key] : [0, 0];
      site = {
        key, delay,
        hits: Number(saved[0]) || 0,
        fires: Number(saved[1]) || 0,
        gate: knownGates.has(key),
      };
      sites.set(key, site);
      // Remembered from an earlier page load, and this Gmail build still has it.
      if (site.gate) noteGate(site);
    }
    return site;
  }

  // --- the star delay ------------------------------------------------------
  //
  // Found the first time by what it follows: a 2000 ms timer set straight
  // after a click on a star. Where in Gmail's code it is set is remembered,
  // and once that place has been seen twice it alone is trusted, so that the
  // keyboard shortcut is covered and no other 2000 ms timer can be mistaken.

  let starClickedAt = -Infinity;
  const starSites = new Map(Object.entries(parseJSON(store.get(STAR_SITES_KEY)) || {}));
  let starSiteConfirmed = false;

  native.windowAdd.call(window, 'click', (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest(STAR_BUTTON)) starClickedAt = performance.now();
  }, { capture: true, passive: true });

  function isStarDelay() {
    const key = callSite();
    if (!key) return false;
    const afterStarClick = performance.now() - starClickedAt < STAR_CLICK_WINDOW_MS;
    const sightings = starSites.get(key) || 0;
    if (sightings >= 2) {
      starSiteConfirmed = true;
      return true;
    }
    if (!afterStarClick) return false;
    starSites.set(key, sightings + 1);
    while (starSites.size > 8) starSites.delete(starSites.keys().next().value);
    store.set(STAR_SITES_KEY, JSON.stringify(Object.fromEntries(starSites)));
    return !starSiteConfirmed;
  }

  window.setTimeout = function (handler, delay) {
    const ms = Number(delay);
    if (ms === STAR_DELAY_MS && fastSync && !recording && typeof handler === 'function' && isStarDelay()) {
      sync.starDelaysCut += 1;
      const rest = Array.prototype.slice.call(arguments, 2);
      return native.setTimeout.call(window, handler, STAR_FAST_MS, ...rest);
    }
    // Once the send timer is known, only timers of its length need a look.
    const candidate = gateDelay === null ? ms >= WATCH_MIN_MS && ms <= WATCH_MAX_MS : ms === gateDelay;
    if (!candidate || typeof handler !== 'function' || !watching()) {
      return native.setTimeout.apply(window, arguments);
    }
    const key = callSite();
    if (!key) return native.setTimeout.apply(window, arguments);
    const site = siteFor(key, ms);
    const rest = Array.prototype.slice.call(arguments, 2);

    if (site.gate) {
      const id = native.setTimeout.call(window, function () {
        liveGates.delete(id);
        const now = performance.now();
        // The previous run was asked for and never produced a request.
        if (lastGateFired > lastWriteSent && now - lastGateFired > 2000) sync.stalls += 1;
        lastGateFired = now;
        watchForHeldWrite(now);
        site.fires += 1;
        recentFires = [{ site, at: now, credited: false }];
        return handler.apply(this, arguments);
      }, fastSync ? Math.min(ms, FAST_MS) : ms, ...rest);
      liveGates.add(id);
      return id;
    }

    return native.setTimeout.call(window, function () {
      site.fires += 1;
      recentFires.push({ site, at: performance.now(), credited: false });
      if (recentFires.length > 8) recentFires.shift();
      return handler.apply(this, arguments);
    }, delay, ...rest);
  };

  window.clearTimeout = function (id) {
    if (liveGates.size) liveGates.delete(id);
    return native.clearTimeout.call(window, id);
  };

  // --- handing in-flight writes to the browser -------------------------------

  const canHandOff =
    typeof native.fetch === 'function' &&
    typeof Request === 'function' &&
    'keepalive' in Request.prototype;

  // How recently a write must have been cut off to count as cut off by the
  // page going away, rather than by a network error Gmail will retry itself.
  const CUT_OFF_WINDOW_MS = 2000;

  // On the way out, re-send every write that got no answer. The page's own
  // request dies with the tab; a keepalive fetch does not. Gmail numbers its
  // changes, so one that did arrive the first time is recognised.
  native.windowAdd.call(window, 'pagehide', () => {
    if (watching() && !gateSeen) saveCandidates();
    if (recording || mode === 'gmail' || !canHandOff || composing()) return;
    const now = performance.now();
    const unanswered = new Map();
    for (const request of inFlight) unanswered.set(request.body, request);
    for (const { request, at } of cutOff) {
      if (now - at < CUT_OFF_WINDOW_MS) unanswered.set(request.body, request);
    }
    let count = 0;
    for (const request of unanswered.values()) {
      if (request.body.length > MAX_HANDOFF_BYTES) continue;
      try {
        native.fetch.call(window, request.url, {
          method: 'POST',
          headers: request.headers,
          body: request.body,
          keepalive: true,
          credentials: 'same-origin',
        });
        count += 1;
      } catch {
        // Refused by the browser: nothing more can be done from here.
      }
    }
    inFlight.clear();
    cutOff = [];
    if (count) {
      sync.handedOff += count;
      addLogEntry({ t: Date.now(), handedOff: count });
    }
  }, true);

  // --- the decision --------------------------------------------------------

  const show = (why) => ({ allow: true, why });
  const hide = (why) => ({ allow: false, why });

  // Called only when Gmail has asked for the prompt.
  function decide() {
    if (recording || mode === 'gmail') return show('Gmail asked');
    if (mode === 'never') return hide('set to never ask');
    if (!navigator.onLine) return show('offline');
    if (composeOpen()) return show('compose box open');
    const now = performance.now();
    if (now - lastComposeSeen < COMPOSE_GRACE_MS) return show('compose box just closed');
    if (!canHandOff) return show('browser cannot finish requests after closing');
    if (!gateSeen) return show('still learning how this Gmail version sends changes');
    if (now - lastInput < SETTLE_MS) return show('you acted a moment ago');
    if (liveGates.size) return show('a change is about to be sent');
    if (lastGateFired > lastWriteSent) return show('a change is waiting to be sent');
    if (!inFlight.size) return show('nothing in flight explains it');
    return hide(inFlight.size === 1 ? 'the change is on its way' : `${inFlight.size} changes are on their way`);
  }

  // --- log, read by the popup ----------------------------------------------

  const stats = { hooked: 0, asked: 0, hidden: 0, shown: 0 };
  let log = null;

  function saveLog() {
    store.set(LOG_KEY, JSON.stringify(log.slice(-LOG_SIZE)));
  }

  function addLogEntry(entry) {
    if (!log) {
      const stored = parseJSON(store.get(LOG_KEY));
      log = Array.isArray(stored) ? stored : [];
    }
    log.push(entry);
    saveLog();
  }

  // --- per-event bookkeeping -----------------------------------------------

  const records = new WeakMap();

  function recordFor(event) {
    let record = records.get(event);
    if (!record) {
      record = { wanted: false, message: '', verdict: null, entry: null };
      records.set(event, record);
    }
    return record;
  }

  // Gmail asked for the prompt.
  function want(record, message) {
    record.wanted = true;
    // @dev-only
    if (record.probe) {
      if (message && !record.message) record.message = message;
      return;
    }
    // @end-dev-only
    if (!record.verdict) {
      record.verdict = decide();
      stats.asked += 1;
      if (record.verdict.allow) stats.shown += 1;
      else stats.hidden += 1;
      record.entry = { t: Date.now(), allow: record.verdict.allow, why: record.verdict.why, msg: '' };
      addLogEntry(record.entry);
    }
    if (message && !record.message) {
      record.message = message;
      record.entry.msg = message.slice(0, 120);
      saveLog();
    }
  }

  // What the handler sees instead of the real event: identical, except that
  // asking for the prompt is recorded rather than passed to the browser.
  function shadowOf(event, record) {
    return new Proxy(event, {
      get(target, property) {
        if (property === 'preventDefault') return () => want(record, '');
        if (property === 'returnValue') return record.message;
        if (property === 'defaultPrevented') return record.wanted;
        // @dev-only
        if (property === 'isTrusted' && record.probe) return true;
        // @end-dev-only
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, property, value) {
        if (property === 'returnValue') {
          const text = String(value);
          if (text !== '') want(record, text);
          return true;
        }
        return Reflect.set(target, property, value, target);
      },
    });
  }

  // Passes the request on to the browser if the verdict allows it.
  function settle(event, record) {
    if (!record.wanted || !record.verdict.allow) return false;
    event.preventDefault();
    if (record.message) event.returnValue = record.message;
    return true;
  }

  // In "whenever Gmail asks" mode the handlers are called exactly as Gmail
  // registered them, with the real event.
  function isGuarded(event) {
    if (mode === 'gmail' && !recording) return false;
    return event instanceof Event && event.type === 'beforeunload';
  }

  // @dev-only
  function noteAnswer(record) {
    if (recording) trace.note('ask', { wanted: record.wanted, msg: record.message || undefined });
  }
  // @end-dev-only

  function call(listener, self, argument) {
    if (typeof listener === 'function') return listener.call(self, argument);
    return listener.handleEvent(argument);
  }

  // For addEventListener('beforeunload', listener).
  function wrapListener(listener) {
    return function (event) {
      if (!isGuarded(event)) return call(listener, this, event);
      const record = recordFor(event);
      call(listener, this, shadowOf(event, record));
      // @dev-only
      noteAnswer(record);
      // @end-dev-only
      settle(event, record);
      return undefined;
    };
  }

  // For window.onbeforeunload = handler, where returning anything but
  // null/undefined also asks for the prompt.
  function wrapHandler(handler) {
    return function (event) {
      if (!isGuarded(event)) return handler.call(this, event);
      const record = recordFor(event);
      const result = handler.call(this, shadowOf(event, record));
      if (result != null) want(record, typeof result === 'string' ? result : '');
      // @dev-only
      noteAnswer(record);
      // @end-dev-only
      return settle(event, record) ? result : undefined;
    };
  }

  // --- hooks ---------------------------------------------------------------

  const listenerWrappers = new WeakMap();

  function isListener(value) {
    return (
      typeof value === 'function' ||
      (value !== null && typeof value === 'object' && typeof value.handleEvent === 'function')
    );
  }

  // @dev-only
  // Gmail's close handlers as currently registered, for ask().
  const liveListeners = new Set();
  let liveHandler = null;

  function noteRegistration(how, handler) {
    if (!recording) return;
    let text = '';
    try {
      const fn = typeof handler === 'function' ? handler : handler.handleEvent;
      text = Function.prototype.toString.call(fn).slice(0, 4000);
    } catch {
      // Source not available.
    }
    trace.note('closeHandler', { how, src: text, s: trace.stack() });
  }
  // @end-dev-only

  function wrapperFor(listener, create) {
    let wrapper = listenerWrappers.get(listener);
    if (!wrapper && create) {
      wrapper = wrapListener(listener);
      listenerWrappers.set(listener, wrapper);
      stats.hooked += 1;
    }
    return wrapper;
  }

  // @dev-only
  // Asks Gmail's close handlers, outside any real unload, whether they would
  // want the prompt right now. Used by the recorder only: Gmail's handlers
  // count and log every call.
  function ask() {
    const event = new Event('beforeunload', { cancelable: true });
    const record = { wanted: false, message: '', probe: true };
    const shadow = shadowOf(event, record);
    let count = 0;
    for (const listener of liveListeners) {
      count += 1;
      call(listener, window, shadow);
    }
    if (liveHandler) {
      count += 1;
      const result = liveHandler.call(window, shadow);
      if (result != null) want(record, typeof result === 'string' ? result : '');
    }
    return { wanted: record.wanted, message: record.message, count };
  }

  if (recording) trace.setProbe(ask);
  // @end-dev-only

  // Defined on the window object itself, so listeners on every other target
  // keep going straight to the native method.
  Object.defineProperty(window, 'addEventListener', {
    configurable: true,
    writable: true,
    value: function addEventListener(type, listener, options) {
      const target = this == null ? window : this;
      if (target === window && type === 'beforeunload' && isListener(listener)) {
        // @dev-only
        if (!liveListeners.has(listener)) noteRegistration('addEventListener', listener);
        liveListeners.add(listener);
        // @end-dev-only
        return native.windowAdd.call(target, type, wrapperFor(listener, true), options);
      }
      return native.windowAdd.call(target, type, listener, options);
    },
  });

  Object.defineProperty(window, 'removeEventListener', {
    configurable: true,
    writable: true,
    value: function removeEventListener(type, listener, options) {
      const target = this == null ? window : this;
      if (target === window && type === 'beforeunload' && isListener(listener)) {
        const wrapper = wrapperFor(listener, false);
        // @dev-only
        liveListeners.delete(listener);
        // @end-dev-only
        if (wrapper) return native.windowRemove.call(target, type, wrapper, options);
      }
      return native.windowRemove.call(target, type, listener, options);
    },
  });

  const handlerOriginals = new WeakMap();

  function findDescriptor(object, name) {
    for (let owner = object; owner; owner = Object.getPrototypeOf(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name);
      if (descriptor) return { owner, descriptor };
    }
    return null;
  }

  // window.onbeforeunload, and document.body.onbeforeunload which sets the
  // same handler through a different accessor.
  function hookHandlerProperty(object) {
    const found = object && findDescriptor(object, 'onbeforeunload');
    if (!found || !found.descriptor.set || !found.descriptor.configurable) return;
    const { owner, descriptor } = found;
    Object.defineProperty(owner, 'onbeforeunload', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        const current = descriptor.get.call(this);
        return handlerOriginals.get(current) || current;
      },
      set(handler) {
        if (typeof handler !== 'function') {
          // @dev-only
          liveHandler = null;
          // @end-dev-only
          descriptor.set.call(this, handler);
          return;
        }
        // @dev-only
        liveHandler = handler;
        noteRegistration('onbeforeunload', handler);
        // @end-dev-only
        const wrapper = wrapHandler(handler);
        handlerOriginals.set(wrapper, handler);
        stats.hooked += 1;
        descriptor.set.call(this, wrapper);
      },
    });
  }

  hookHandlerProperty(window);
  hookHandlerProperty(window.HTMLBodyElement && HTMLBodyElement.prototype);

  // --- status for the popup, relayed by content.js ---------------------------

  // The timer closest to qualifying as the send timer, while still looking.
  function bestCandidate() {
    let best = null;
    for (const site of sites.values()) {
      if (site.hits && (!best || site.hits > best.hits)) best = site;
    }
    return best && { hits: best.hits, fires: best.fires, ms: best.delay };
  }

  document.addEventListener('gmt:ping', () => {
    const detail = JSON.stringify({
      mode,
      ...stats,
      composeOpen: composeOpen(),
      sync: {
        ...sync,
        fast: fastSync,
        timerFound: gateSeen,
        // Learnt on an earlier page load. It counts as found on this page once
        // Gmail has set it here, which it does with the first change.
        timerKnown: gateSeen || knownGates.size > 0,
        timerMs: gateDelay,
        firstSyncAt,
        learning: gateSeen || knownGates.size ? null : bestCandidate(),
        sendWaits,
        // Set while the send timer has fired and no write has followed yet.
        waitingMs: lastGateFired > lastWriteSent ? Math.round(performance.now() - lastGateFired) : null,
        inFlight: inFlight.size,
        canHandOff,
      },
    });
    document.dispatchEvent(new CustomEvent('gmt:pong', { detail }));
  });
})();
