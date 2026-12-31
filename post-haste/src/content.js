// Content script, isolated world, document_start.
//
// Owns the settings, the dark loading screen, lean rendering, instant open,
// and the measurements the popup shows. The close-prompt guard lives in
// page.js because it has to wrap Gmail's own functions.
(() => {
  'use strict';

  if (window.top !== window) return;

  const api = globalThis.browser ?? globalThis.chrome;
  const { normalize } = globalThis.GMT;
  const root = document.documentElement;

  const KEYS = {
    mirror: 'gmt:settings',
    theme: 'gmt:gmailDark',
    closeLog: 'gmt:closeLog',
    // @dev-only
    record: 'gmt:record',
    trace: 'gmt:trace',
    // @end-dev-only
  };

  // Gmail's own localStorage: the only store readable synchronously at
  // document_start, which is what beating the first paint needs.
  const local = {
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
        // Storage blocked: settings still apply once extension storage answers.
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
      } catch {
        // Nothing to remove.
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

  let settings = normalize(parseJSON(local.get(KEYS.mirror)));

  // === Dark loading screen ==================================================

  const BOOT_MAX_MS = 30000;
  const BOOT_AFTER_LOAD_MS = 8000;

  const boot = { active: true, dark: false, found: null, endedBy: null, ms: null, hiddenMs: 0 };
  let loadedAt = null;

  // Gmail does not finish loading in a background tab, so time spent there is
  // reported separately from time the loading screen was actually on show.
  let hiddenSince = document.visibilityState === 'hidden' ? performance.now() : null;
  document.addEventListener('visibilitychange', () => {
    if (!boot.active) return;
    if (document.visibilityState === 'hidden') {
      hiddenSince = performance.now();
    } else if (hiddenSince !== null) {
      boot.hiddenMs += Math.round(performance.now() - hiddenSince);
      hiddenSince = null;
    }
  });

  function wantDark() {
    if (settings.darkLoading === 'always') return true;
    if (settings.darkLoading === 'off') return false;
    // Gmail's theme is independent of the system one, so either counts.
    return (
      window.matchMedia('(prefers-color-scheme: dark)').matches || local.get(KEYS.theme) === '1'
    );
  }

  // Whether the loading screen is light, and so needs inverting. Something
  // else may have darkened it already: another dark-mode extension can paint
  // every element dark for a moment while it starts. Inverting that would
  // turn the screen white.
  function screenIsLight() {
    const screen = document.getElementById('loading') || document.querySelector('[gmt-overlay]');
    if (!screen) return true;
    const colour = parseColor(getComputedStyle(screen).backgroundColor);
    return !colour || colour.a < 0.5 || luminance(colour) > 0.5;
  }

  // gmt-boot="dark" darkens the page and inverts the loading screen;
  // gmt-boot="dim" darkens the page and leaves the loading screen as it is.
  function applyBootState() {
    if (!boot.active) return;
    boot.dark = wantDark();
    const state = !boot.dark ? null : screenIsLight() ? 'dark' : 'dim';
    if (root.getAttribute('gmt-boot') === state) return;
    if (state) root.setAttribute('gmt-boot', state);
    else root.removeAttribute('gmt-boot');
    if (state === 'dim') boot.dimmed = (boot.dimmed || 0) + 1;
  }

  function parseColor(text) {
    const match = /^rgba?\(([^)]+)\)$/.exec(text);
    if (!match) return null;
    const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some(Number.isNaN)) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  }

  function luminance({ r, g, b }) {
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  function isHidden(element) {
    if (!element.isConnected) return true;
    const style = getComputedStyle(element);
    return style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0;
  }

  // Fallback for a loading screen that is no longer called #loading: a small,
  // light, full-viewport layer sitting directly in <body>.
  function looksLikeLoadingScreen(element) {
    const style = getComputedStyle(element);
    if (style.position !== 'absolute' && style.position !== 'fixed') return false;
    const box = element.getBoundingClientRect();
    if (box.width < window.innerWidth * 0.9 || box.height < window.innerHeight * 0.9) return false;
    const colour = parseColor(style.backgroundColor);
    if (!colour || colour.a < 0.9 || luminance(colour) < 0.85) return false;
    return element.getElementsByTagName('*').length < 300;
  }

  function tagOverlays() {
    for (const child of document.body.children) {
      if (!child.hasAttribute('gmt-overlay') && looksLikeLoadingScreen(child)) {
        child.setAttribute('gmt-overlay', '');
        boot.found = 'overlay';
      }
    }
  }

  function endBoot(reason) {
    clearInterval(bootTimer);
    bootWatch.disconnect();
    boot.active = false;
    boot.endedBy = reason;
    boot.ms = Math.round(performance.now());
    if (hiddenSince !== null) boot.hiddenMs += Math.round(performance.now() - hiddenSince);
    root.removeAttribute('gmt-boot');
    for (const element of document.querySelectorAll('[gmt-overlay]')) {
      element.removeAttribute('gmt-overlay');
    }
    // Give Gmail's theme a moment to paint before sampling it.
    setTimeout(rememberGmailTheme, 2500);
  }

  function bootTick() {
    applyBootState();
    const loading = document.getElementById('loading');
    if (loading) {
      boot.found = '#loading';
      if (isHidden(loading)) return endBoot('loading screen hidden');
    } else if (boot.found === '#loading') {
      return endBoot('loading screen removed');
    } else if (document.body) {
      if (boot.dark) tagOverlays();
      const tagged = document.querySelectorAll('[gmt-overlay]');
      if (boot.found === 'overlay' && [...tagged].every(isHidden)) {
        return endBoot('loading screen hidden');
      }
      // A page with no loading screen (print view, attachment viewer): stop
      // as soon as that is certain.
      if (!boot.found && document.readyState !== 'loading') {
        return endBoot('no loading screen');
      }
    }
    const now = performance.now();
    if (now > BOOT_MAX_MS || (loadedAt !== null && now - loadedAt > BOOT_AFTER_LOAD_MS)) {
      return endBoot('timed out');
    }
    return undefined;
  }

  // Remembers whether Gmail itself is on a dark theme, for the next load.
  function rememberGmailTheme() {
    const stack = document.elementsFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    for (const element of stack) {
      const colour = parseColor(getComputedStyle(element).backgroundColor);
      if (colour && colour.a >= 0.6) {
        local.set(KEYS.theme, luminance(colour) < 0.3 ? '1' : '0');
        return;
      }
    }
    // Nothing painted there: the page is showing the default light canvas.
    local.set(KEYS.theme, '0');
  }

  window.addEventListener('load', () => { loadedAt = performance.now(); }, { once: true });
  applyBootState();
  const bootTimer = setInterval(bootTick, 50);

  // The loading screen is looked at again before every frame, and whenever a
  // stylesheet is added to or taken out of the page, so that a change in its
  // colour never reaches the screen inverted the wrong way.
  const bootWatch = new MutationObserver(() => {
    if (document.head && !bootWatch.head) {
      bootWatch.head = true;
      bootWatch.observe(document.head, { childList: true });
    }
    applyBootState();
  });
  bootWatch.observe(root, { childList: true });
  function bootFrame() {
    if (!boot.active) return;
    applyBootState();
    requestAnimationFrame(bootFrame);
  }
  requestAnimationFrame(bootFrame);

  // @dev-only (tools/build.py leaves this block out of a release)
  // What shows at five points of the window on each frame while Gmail loads,
  // kept as the moments it changed: the element that paints there (tag, id,
  // and classes; no text), its colour, and whether the loading-screen filter
  // is over it. For finding a white frame that gets past the dark screen.
  const frameLog = {
    scheme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    visibleAtStart: document.visibilityState,
    scriptStartedMs: Math.round(performance.now()),
    firstFrameMs: null,
    endedMs: null,
    samples: 0,
    lightSamples: 0,
    lightMs: 0,
    changes: [],
  };
  // How many transitions the page ran while loading, for judging lean rendering.
  const fades = { started: 0, ended: 0 };
  document.addEventListener('transitionrun', () => { fades.started += 1; }, true);
  document.addEventListener('transitionend', () => { fades.ended += 1; }, true);
  const FRAME_POINTS = [[0.5, 0.5], [0.15, 0.2], [0.85, 0.2], [0.15, 0.85], [0.85, 0.85]];

  function nameOf(element) {
    const classes = typeof element.className === 'string' ? element.className.trim() : '';
    return element.tagName
      + (element.id ? `#${element.id}` : '')
      + (classes ? `.${classes.split(/\s+/).slice(0, 3).join('.')}` : '');
  }

  function shownAt(x, y) {
    for (const element of document.elementsFromPoint(x, y)) {
      const style = getComputedStyle(element);
      if (style.visibility === 'hidden' || Number(style.opacity) < 0.1) continue;
      const picture = style.backgroundImage !== 'none';
      const colour = parseColor(style.backgroundColor);
      if (!picture && (!colour || colour.a < 0.5)) continue;
      // Read from the screen's style as it stands this frame, not from the
      // attribute: a filter that is still fading in does not invert yet.
      const host = element.closest('#loading, [gmt-overlay]');
      const invert = host ? /invert\(([\d.]+)(%?)\)/.exec(getComputedStyle(host).filter) : null;
      const filtered = Boolean(invert) && Number(invert[1]) / (invert[2] ? 100 : 1) > 0.5;
      let light = picture ? null : luminance(colour) > 0.6;
      if (filtered && light !== null) light = !light;
      const look = light === null ? 'picture' : light ? 'LIGHT' : 'dark';
      return `${look} ${nameOf(element)} ${picture ? 'image' : style.backgroundColor}${filtered ? ' filtered' : ''}`;
    }
    // Nothing paints there, so the browser's own canvas shows through.
    const scheme = getComputedStyle(root).colorScheme;
    const darkCanvas = /dark/.test(scheme) && (frameLog.scheme === 'dark' || !/light/.test(scheme));
    return `${darkCanvas ? 'dark' : 'LIGHT'} canvas (color-scheme: ${scheme})`;
  }

  let lastShown = '';
  let lastFrameAt = null;
  let lastWasLight = false;
  // Sampled on a timer as well as on each frame: Firefox runs no frame
  // callbacks until the page's first scripts have finished, which is the
  // stretch a white frame is most likely in.
  function sample(now, onFrame) {
    if (frameLog.endedMs !== null) return;
    // Between frames, show what the next frame would.
    if (!onFrame) applyBootState();
    if (onFrame && frameLog.firstFrameMs === null) frameLog.firstFrameMs = Math.round(now);
    frameLog.samples += 1;
    if (lastWasLight) {
      frameLog.lightSamples += 1;
      frameLog.lightMs += Math.round(now - lastFrameAt);
    }
    const seen = FRAME_POINTS.map(([fx, fy]) => shownAt(window.innerWidth * fx, window.innerHeight * fy));
    const screen = document.getElementById('loading');
    const others = document.querySelectorAll('style[class*="darkreader"], meta[name="darkreader"]').length;
    const shown = [...new Set(seen)].join(' | ')
      + ` [boot ${root.getAttribute('gmt-boot') || 'off'}]`
      + (screen ? ` [#loading ${getComputedStyle(screen).backgroundColor}]` : '')
      + (others ? ` [${others} Dark Reader marks]` : '');
    if (shown !== lastShown && frameLog.changes.length < 150) {
      frameLog.changes.push({ ms: Math.round(now), shows: shown });
      lastShown = shown;
    }
    lastWasLight = seen.some((text) => text.startsWith('LIGHT'));
    lastFrameAt = now;
    if (now > 25000 || (boot.ms !== null && now > boot.ms + 4000)) {
      frameLog.endedMs = Math.round(now);
      clearInterval(sampleTimer);
    }
  }
  function logFrame(now) {
    sample(now, true);
    if (frameLog.endedMs === null) requestAnimationFrame(logFrame);
  }
  const sampleTimer = setInterval(() => sample(performance.now(), false), 16);
  sample(performance.now(), false);
  requestAnimationFrame(logFrame);

  function frameReport() {
    const [nav] = performance.getEntriesByType('navigation');
    return {
      ...frameLog,
      boot: { ...boot },
      transitions: { ...fades, countedForMs: Math.round(performance.now()), lean: settings.lean },
      gmailTheme: local.get(KEYS.theme),
      navigation: nav ? {
        redirects: nav.redirectCount,
        responseStartMs: Math.round(nav.responseStart),
        domInteractiveMs: Math.round(nav.domInteractive),
        loadMs: Math.round(nav.loadEventEnd),
      } : null,
      paints: performance.getEntriesByType('paint').map((entry) => [entry.name, Math.round(entry.startTime)]),
    };
  }
  // @end-dev-only

  // === Lean rendering =======================================================

  // content.css makes every transition jump straight to its end. Gmail may be
  // waiting for one to end before it tidies up, so each is also finished as
  // soon as it starts, not left to run out its time unseen. Elements Gmail
  // never animated are not touched.
  document.addEventListener('transitionrun', (event) => {
    const target = event.target;
    if (!settings.lean || !target || typeof target.getAnimations !== 'function') return;
    // A pseudo-element's transitions are only listed with its element's subtree.
    for (const animation of target.getAnimations(event.pseudoElement ? { subtree: true } : {})) {
      if ('transitionProperty' in animation && animation.playState !== 'finished') animation.finish();
    }
  }, true);

  // === Settings =============================================================

  function applySettings() {
    root.toggleAttribute('gmt-lean', settings.lean);
    applyBootState();
  }

  // Mirrors the settings for the next page load and tells page.js.
  function publish() {
    const json = JSON.stringify(settings);
    local.set(KEYS.mirror, json);
    document.dispatchEvent(new CustomEvent('gmt:settings', { detail: json }));
  }

  function adopt(stored) {
    settings = normalize(stored);
    applySettings();
    publish();
  }

  applySettings();
  api.storage.local.get('settings').then(
    (items) => adopt(items.settings),
    () => {}
  );
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) adopt(changes.settings.newValue);
  });

  // === Instant open =========================================================
  //
  // Gmail opens a conversation on click, i.e. when the button is released.
  // Sending it the release and click at press time takes the length of the
  // press, typically around 100 ms, off every open.

  const ROW = 'tr.zA';
  // Parts of a row with their own click behaviour, or that start a drag.
  const NOT_OPENERS = [
    'a[href]', 'button', 'input', 'label',
    '[role="checkbox"]', '[role="button"]', '[role="toolbar"]', '[role="switch"]',
    '[draggable="true"]',
  ].join(',');

  // Set once the early click has been sent: { before, until }.
  let early = null;

  window.addEventListener('mousedown', (event) => {
    early = null;
    if (!settings.instantOpen || !event.isTrusted || event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const row = target && target.closest(ROW);
    if (!row) return;
    const control = target.closest(NOT_OPENERS);
    if (control && row.contains(control)) return;

    const init = {
      bubbles: true, cancelable: true, composed: true, view: window, detail: 1, button: 0,
      clientX: event.clientX, clientY: event.clientY,
      screenX: event.screenX, screenY: event.screenY,
    };
    const before = location.href;
    // After the real mousedown has finished reaching Gmail.
    setTimeout(() => {
      if (!target.isConnected) return;
      target.dispatchEvent(new MouseEvent('mouseup', init));
      target.dispatchEvent(new MouseEvent('click', init));
      early = { before, until: performance.now() + 1500 };
    }, 0);
  }, true);

  // Drops the real release and click, but only once the early click has
  // demonstrably opened something; otherwise Gmail gets them as usual.
  function dropRealClick(event) {
    if (!early || !event.isTrusted || event.button !== 0) return;
    if (performance.now() > early.until || location.href === early.before) {
      early = null;
      return;
    }
    event.stopImmediatePropagation();
    event.preventDefault();
    if (event.type === 'click') early = null;
  }

  window.addEventListener('mouseup', dropRealClick, true);
  window.addEventListener('click', dropRealClick, true);

  // @dev-only
  // === Sync trace recorder ==================================================
  //
  // tracer.js does the recording inside Gmail's page; this is its switch and
  // its on-page panel. The flag lives in Gmail's localStorage because tracer.js
  // has to read it synchronously before any Gmail code runs.

  const isRecording = local.get(KEYS.record) === '1';

  function startRecording() {
    local.set(KEYS.record, '1');
    local.remove(KEYS.trace);
    location.reload();
  }

  function stopRecording() {
    local.remove(KEYS.record);
    local.remove(KEYS.trace);
    location.reload();
  }

  // Sends a DOM event to tracer.js and resolves with the JSON text it answers.
  function askTracer(name) {
    return new Promise((resolve) => {
      const onReply = (event) => {
        clearTimeout(timer);
        document.removeEventListener(`${name}:reply`, onReply);
        resolve(typeof event.detail === 'string' ? event.detail : null);
      };
      const timer = setTimeout(() => {
        document.removeEventListener(`${name}:reply`, onReply);
        resolve(null);
      }, 5000);
      document.addEventListener(`${name}:reply`, onReply);
      document.dispatchEvent(new CustomEvent(name));
    });
  }

  const RECORDER_STEPS = [
    'Wait for the inbox to finish loading. Keep this tab in front.',
    'Open one unread message. Then do nothing for 15 seconds.',
    'If the line above still says “0 changes sent”, click Try nudges and wait for it to finish.',
    'If it is still 0: click Gmail’s Refresh button and wait 5 seconds; then switch to another tab and back and wait 5 seconds; then open a second unread message.',
    'Click Save trace file.',
  ];

  // Tried in this order, a few seconds apart, until Gmail sends the change.
  const NUDGES = ['online', 'focus', 'visibilitychange', 'pageshow'];
  const NUDGE_WAIT_MS = 4000;

  const RECORDER_CSS = `
    :host { all: initial; position: fixed; left: 12px; bottom: 12px; z-index: 2147483647; }
    .card { width: 300px; padding: 10px 12px; border-radius: 8px; background: #1f1f1f; color: #e3e3e3;
      font: 12px/1.4 system-ui, "Segoe UI", sans-serif; box-shadow: 0 2px 12px rgba(0,0,0,.5); }
    .head { display: flex; align-items: center; gap: 8px; font-weight: 600; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #f28b82; }
    .head span { flex: 1; }
    .state { margin: 6px 0; padding: 4px 8px; border-radius: 4px; background: #2d2d2d; }
    .state[data-dirty="true"] { background: #5c3a00; }
    ol { margin: 6px 0; padding-left: 18px; }
    li { margin: 3px 0; }
    .buttons { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    button { padding: 4px 8px; border: 1px solid #5f6368; border-radius: 4px; background: transparent;
      color: #a8c7fa; font: inherit; cursor: pointer; }
    button:hover { border-color: #a8c7fa; }
    button:disabled { opacity: .5; cursor: default; }
    .fold { padding: 0 6px; }
    .note { margin-top: 6px; color: #a8abb0; }
    [hidden] { display: none !important; }
  `;

  function buildRecorderPanel() {
    const host = document.createElement('gmt-recorder');
    const shadow = host.attachShadow({ mode: 'open' });

    const make = (tag, className, text) => {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text) element.textContent = text;
      return element;
    };

    const style = make('style', '', RECORDER_CSS);
    const card = make('div', 'card');
    const head = make('div', 'head');
    const fold = make('button', 'fold', '–');
    fold.title = 'Collapse';
    head.append(make('div', 'dot'), make('span', '', 'Recording Gmail sync'), fold);

    const state = make('div', 'state', 'Starting…');
    const body = make('div');
    const steps = make('ol');
    for (const step of RECORDER_STEPS) steps.append(make('li', '', step));
    const buttons = make('div', 'buttons');
    const nudge = make('button', '', 'Try nudges');
    const save = make('button', '', 'Save trace file');
    const copy = make('button', '', 'Copy trace');
    const stop = make('button', '', 'Stop recording');
    buttons.append(nudge, save, copy, stop);
    const noteLine = make('div', 'note', 'No mail content, addresses, or typed text are recorded.');
    body.append(steps, buttons, noteLine);
    card.append(head, state, body);
    shadow.append(style, card);

    fold.addEventListener('click', () => { body.hidden = !body.hidden; });
    stop.addEventListener('click', stopRecording);

    const pause = (duration) => new Promise((resolve) => { setTimeout(resolve, duration); });
    const changesSent = async () => {
      const status = parseJSON(await askTracer('gmt:trace:status'));
      return status ? status.writes : 0;
    };

    nudge.addEventListener('click', async () => {
      nudge.disabled = true;
      const before = await changesSent();
      let released = null;
      for (const name of NUDGES) {
        noteLine.textContent = `Trying “${name}”…`;
        document.dispatchEvent(new CustomEvent('gmt:trace:nudge', { detail: name }));
        await pause(NUDGE_WAIT_MS);
        if (await changesSent() > before) {
          released = name;
          break;
        }
      }
      noteLine.textContent = released
        ? `Gmail sent the change after “${released}”. Now click Save trace file.`
        : 'None of the nudges made Gmail send it. Carry on with the next step.';
      nudge.disabled = false;
    });

    async function traceText() {
      const json = await askTracer('gmt:trace:dump');
      const trace = parseJSON(json);
      if (!trace) {
        noteLine.textContent = 'The recorder did not answer. Reload Gmail and try again.';
        return null;
      }
      return JSON.stringify({ extension: api.runtime.getManifest().version, settings, ...trace });
    }

    save.addEventListener('click', async () => {
      const text = await traceText();
      if (!text) return;
      const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `post-haste-trace-${stamp}.json`;
      // Inside the shadow root, so Gmail's own click handling never sees a link.
      shadow.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      noteLine.textContent = `Saved to your downloads folder as ${link.download}.`;
    });

    copy.addEventListener('click', async () => {
      const text = await traceText();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        noteLine.textContent = `Copied (${Math.round(text.length / 1024)} KB).`;
      } catch {
        noteLine.textContent = 'Copying was blocked. Use Save trace file instead.';
      }
    });

    setInterval(async () => {
      const status = parseJSON(await askTracer('gmt:trace:status'));
      if (!status) return;
      state.dataset.dirty = String(status.dirty);
      const saved = !status.probing
        ? 'Gmail has not set up its close check yet'
        : status.dirty ? 'Gmail says: unsent changes' : 'Gmail says: all saved';
      const sent = status.writes === 1 ? '1 change sent' : `${status.writes} changes sent`;
      state.textContent = `${saved} · ${sent} · ${status.events} events`;
    }, 500);

    // On <html>, not <body>, so Gmail rebuilding its body cannot remove it.
    root.append(host);
  }

  if (isRecording) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', buildRecorderPanel, { once: true });
    } else {
      buildRecorderPanel();
    }
  }
  // @end-dev-only

  // === Measurements for the popup ===========================================

  const SAMPLE_LIMIT = 300;
  const interactions = [];
  const syncs = [];

  function keep(list, sample) {
    list.push(sample);
    if (list.length > SAMPLE_LIMIT) list.shift();
  }

  function observe(type, options, onEntry) {
    try {
      const observer = new PerformanceObserver((list) => list.getEntries().forEach(onEntry));
      observer.observe({ type, buffered: true, ...options });
    } catch {
      // Entry type not supported by this browser: that section stays empty.
    }
  }

  // Time from input to the next paint, for inputs slower than one frame.
  observe('event', { durationThreshold: 16 }, (entry) => {
    if (entry.name === 'click' || entry.name === 'mousedown' || entry.name === 'keydown') {
      keep(interactions, Math.round(entry.duration));
    }
  });

  // Gmail's sync requests: how long they take and how they are sent.
  observe('resource', {}, (entry) => {
    const match = /^https?:\/\/[^/]+\/sync\/(?:u\/\d+\/)?(?:i\/)?([a-z]+)/.exec(entry.name);
    if (!match) return;
    keep(syncs, {
      kind: match[1], via: entry.initiatorType, ms: Math.round(entry.duration),
      at: Math.round(entry.startTime),
    });
  });

  function percentile(sorted, fraction) {
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
  }

  function summarise(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return {
      count: sorted.length,
      median: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      max: sorted.length ? sorted[sorted.length - 1] : null,
    };
  }

  function summariseSyncs() {
    const kinds = {};
    for (const sample of syncs) {
      const group = (kinds[sample.kind] ||= { via: {}, ms: [] });
      group.via[sample.via] = (group.via[sample.via] || 0) + 1;
      group.ms.push(sample.ms);
    }
    return Object.entries(kinds).map(([kind, group]) => ({
      kind,
      via: Object.keys(group.via).join(', '),
      ...summarise(group.ms),
    }));
  }

  // @dev-only (tools/build.py leaves this block out of a release)
  // === Self-test and reload-on-change (development builds only) =============
  //
  // background.js decides whether either applies; see the notes there. The
  // self-test stars one message in the inbox and removes the star again, and
  // times how long Gmail takes to send each change. It reads no mail text.

  const STAR = 'tr.zA td.apU span.T-KT';
  const SELF_TEST_KEY = 'gmt:selftest';
  const pause = (duration) => new Promise((resolve) => { setTimeout(resolve, duration); });

  async function until(test, limit) {
    const deadline = performance.now() + limit;
    while (performance.now() < deadline) {
      const value = test();
      if (value) return value;
      await pause(100);
    }
    return null;
  }

  // The events a real click produces, in order, as two halves.
  function pointAt(element) {
    const box = element.getBoundingClientRect();
    return {
      bubbles: true, cancelable: true, composed: true, view: window, button: 0, detail: 1,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2,
    };
  }

  function pressOn(element) {
    const init = pointAt(element);
    element.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerId: 1, isPrimary: true }));
    element.dispatchEvent(new MouseEvent('mousedown', init));
  }

  function releaseOn(element) {
    const init = pointAt(element);
    element.dispatchEvent(new PointerEvent('pointerup', { ...init, pointerId: 1, isPrimary: true }));
    element.dispatchEvent(new MouseEvent('mouseup', init));
    element.dispatchEvent(new MouseEvent('click', init));
  }

  function clickOn(element) {
    pressOn(element);
    releaseOn(element);
  }

  const firstSyncSince = (time) => syncs.find((sample) => sample.kind === 's' && sample.at >= time);

  // When page.js saw Gmail send a change, in ms since the page loaded.
  const writesAt = [];
  const writeSince = (time) => writesAt.find((at) => at >= time);

  // Clicks the star and waits for Gmail to send the change. Returns how long
  // that took, or null if nothing was sent.
  async function toggleStar(star) {
    const at = performance.now();
    clickOn(star);
    const sent = await until(() => writeSince(at), 20000);
    return sent ? Math.round(sent - at) : null;
  }

  // Stars and unstars the same message a few more times, far enough apart
  // for each change to travel alone. That is what page.js needs to see to
  // recognise Gmail's send timer; once it has, the later ones show the gain.
  async function runSpacedToggles(plan, findStar) {
    const toggles = [];
    for (let pair = 0; pair < plan.extraPairs; pair += 1) {
      for (let half = 0; half < 2; half += 1) {
        await pause(plan.spacingMs);
        const star = findStar();
        if (!star) return toggles;
        const sentAfterMs = await toggleStar(star);
        const status = askPage();
        toggles.push({ sentAfterMs, timerFound: Boolean(status && status.sync.timerFound) });
      }
      if (toggles.filter((toggle) => toggle.timerFound).length >= 3) break;
    }
    return toggles;
  }

  async function runSelfTest(plan) {
    const result = { visible: document.visibilityState };
    const star = await until(() => document.querySelector(STAR), 90000);
    if (!star) return { ...result, error: 'no inbox rows with a star were found' };
    const rowId = star.closest('tr.zA').id;
    const findStar = () => {
      const row = document.getElementById(rowId);
      return row && row.querySelector('td.apU span.T-KT');
    };
    await until(() => performance.now() >= plan.starAtMs, plan.starAtMs + 1000);

    const classBefore = star.className;
    const starredAt = Math.round(performance.now());
    clickOn(star);
    await pause(400);
    result.starredAt = starredAt;
    result.starToggled = Boolean(findStar()) && findStar().className !== classBefore;
    const first = await until(() => firstSyncSince(starredAt), plan.watchMs);
    result.firstSyncAfterMs = first ? first.at - starredAt : null;
    result.statusAfterStar = askPage();

    // Put the star back, and wait for that to be sent too.
    const restoredAt = Math.round(performance.now());
    if (findStar()) clickOn(findStar());
    const second = await until(() => firstSyncSince(restoredAt), 60000);
    result.restoreSyncAfterMs = second ? second.at - restoredAt : null;
    await pause(3000);

    if (plan.extraPairs) {
      result.toggles = await runSpacedToggles(plan, findStar);
      await pause(3000);
      // An odd number of clicks got through: one more puts the star back.
      if (findStar() && findStar().className !== classBefore) {
        result.extraRestore = await toggleStar(findStar());
        await pause(3000);
      }
    }
    result.starRestored = Boolean(findStar()) && findStar().className === classBefore;
    result.statusAtEnd = askPage();
    result.settings = settings;
    result.interactions = summarise(interactions);
    result.syncRequests = syncs.filter((sample) => sample.kind === 's').map((sample) => [sample.at, sample.ms]);
    result.boot = { ...boot };
    return result;
  }

  // --- closing the page while a change is being sent --------------------------
  //
  // Stars one message and reloads the page at the moment Gmail sends the
  // change, which cuts the request off just as closing the tab would. After
  // the reload it looks at whether the star is there, i.e. whether Google got
  // the change, then removes the star and reloads once more to make sure the
  // message is as it was found.

  // An id Gmail puts on each row, used to find the same message again after a
  // reload. It is kept in the extension's storage until the self-test ends
  // and is not written to the report.
  function threadKey(row) {
    const holder = row.querySelector('[data-legacy-thread-id], [data-thread-id]');
    if (!holder) return null;
    return holder.getAttribute('data-legacy-thread-id') || holder.getAttribute('data-thread-id');
  }

  function starOf(key) {
    let found = null;
    for (const row of document.querySelectorAll('tr.zA')) {
      if (threadKey(row) !== key) continue;
      const star = row.querySelector('td.apU span.T-KT');
      // Gmail keeps hidden copies of lists it has shown before.
      if (star && row.offsetParent !== null) return star;
      found = found || star;
    }
    return found;
  }

  const closeLogSince = (time) => (parseJSON(local.get(KEYS.closeLog)) || [])
    .filter((entry) => entry.t >= time)
    .map(({ allow, why, handedOff }) => ({ allow, why, handedOff }));

  const saveCheckpoint = (checkpoint) => api.runtime.sendMessage({ type: 'gmt:selftest:checkpoint', checkpoint });

  // Returns the result, or null when the page is about to reload and the test
  // carries on from its checkpoint afterwards.
  async function runCloseTest(plan) {
    const saved = plan.checkpoint;
    if (!saved) return startCloseTest(plan);

    const result = saved.result;
    const star = await until(() => starOf(saved.thread), 90000);
    if (!star) return { ...result, error: `the message could not be found again (${saved.stage})` };
    await until(() => performance.now() >= plan.starAtMs, plan.starAtMs + 1000);
    const current = () => starOf(saved.thread);

    if (saved.stage === 'closed') {
      result.changeSaved = current().className !== saved.before;
      result.closeLog = closeLogSince(saved.closedAt);
      result.sentAfterMs = (parseJSON(local.get(SELF_TEST_KEY)) || {}).sentAfterMs ?? null;
      local.remove(SELF_TEST_KEY);
      if (result.changeSaved) {
        result.restoreSentAfterMs = await toggleStar(current());
        await pause(3000);
      }
      await saveCheckpoint({ ...saved, stage: 'restored', result });
      await api.runtime.sendMessage({ type: 'gmt:selftest:reload' });
      return null;
    }

    result.starAsAtStart = current().className === saved.before;
    if (!result.starAsAtStart) {
      // A copy of the change arrived after the first look. Put it right.
      result.secondRestoreSentAfterMs = await toggleStar(current());
      await pause(3000);
      result.starAsAtStartNow = Boolean(current()) && current().className === saved.before;
    }
    result.statusAtEnd = askPage();
    result.settings = settings;
    return result;
  }

  async function startCloseTest(plan) {
    const result = { visible: document.visibilityState };
    const star = await until(() => document.querySelector(STAR), 90000);
    if (!star) return { ...result, error: 'no inbox rows with a star were found' };
    const row = star.closest('tr.zA');
    const thread = threadKey(row);
    if (!thread) {
      // Names only, to show what Gmail does offer for telling rows apart.
      const names = new Set();
      for (const element of row.querySelectorAll('*')) {
        for (const attribute of element.attributes) {
          if (attribute.name.startsWith('data-')) names.add(attribute.name);
        }
      }
      return { ...result, error: 'cannot tell messages apart across a reload', rowData: [...names] };
    }
    await until(() => performance.now() >= plan.starAtMs, plan.starAtMs + 1000);
    const before = star.className;
    const closedAt = Date.now();
    result.statusBefore = askPage();
    await saveCheckpoint({ stage: 'closed', thread, before, closedAt, result });

    let clickedAt = 0;
    let reloading = false;
    document.addEventListener('gmt:write', () => {
      reloading = true;
      local.set(SELF_TEST_KEY, JSON.stringify({ sentAfterMs: Math.round(performance.now() - clickedAt) }));
      // On the next task, so Gmail has finished its own sending code.
      setTimeout(() => location.reload(), 0);
    }, { once: true });

    // A slow click: the guard asks before closing for half a second after
    // any input, and the point here is what it does once that has passed.
    pressOn(star);
    await pause(600);
    clickedAt = performance.now();
    releaseOn(star);

    await until(() => reloading, 20000);
    // From here on the page should be gone. If it is not, either Gmail sent
    // nothing or a "Leave page?" prompt was answered with "stay".
    if (reloading) await pause(8000);
    result.error = reloading ? 'the page did not reload' : 'Gmail sent nothing within 20 s of the click';
    result.closeLog = closeLogSince(closedAt);
    const now = starOf(thread);
    if (now && now.className !== before) {
      result.restoreSentAfterMs = await toggleStar(now);
      await pause(3000);
    }
    result.starAsAtStart = Boolean(starOf(thread)) && starOf(thread).className === before;
    return result;
  }

  // Touches nothing: waits for Gmail to draw itself, then reports what the
  // dark-mode and button code made of the page. Structure only, no mail text.
  async function runSurvey() {
    const drawn = await until(() => document.querySelector('tr.zA'), 90000);
    await pause(7000);
    return {
      visible: document.visibilityState,
      inboxDrawn: Boolean(drawn),
      window: [window.innerWidth, window.innerHeight],
      loading: frameReport(),
      dark: typeof globalThis.GMT_DARK === 'function' ? globalThis.GMT_DARK() : null,
    };
  }

  // Which part of Gmail is open: the kind of place and how deep, never a
  // label's name, a search, or a message's id.
  function viewKind() {
    const steps = location.hash.slice(1).split('/').filter(Boolean);
    const known = ['inbox', 'starred', 'snoozed', 'sent', 'drafts', 'imp', 'all', 'spam', 'trash', 'scheduled',
      'settings', 'search', 'label', 'category', 'chat', 'contacts'];
    return `${known.includes(steps[0]) ? steps[0] : 'other'} depth ${steps.length}`;
  }

  api.runtime.sendMessage({ type: 'gmt:selftest:hello' }).then(async (plan) => {
    if (!plan) return;
    document.addEventListener('gmt:write', () => { writesAt.push(performance.now()); });
    const run = { close: runCloseTest, survey: runSurvey }[plan.kind] || runSelfTest;
    const result = await run(plan);
    if (result) api.runtime.sendMessage({ type: 'gmt:selftest:result', result });
  }, () => {});

  api.runtime.sendMessage({ type: 'gmt:dev:config' }).then((config) => {
    if (!config || !config.dev) return;
    // What the dark-mode and button code made of this page, saved as a file
    // once Gmail has drawn itself. Structure only, no mail text.
    setTimeout(() => {
      if (typeof globalThis.GMT_DARK !== 'function' || !document.querySelector('tr.zA')) return;
      api.runtime.sendMessage({
        type: 'gmt:dev:page',
        report: { loadedMsAgo: Math.round(performance.now()), window: [window.innerWidth, window.innerHeight], loading: frameReport(), dark: globalThis.GMT_DARK() },
      }).catch(() => {});
    }, 12000);
    // The same for the Refresh button, each time it or the view changes.
    let lastView = '';
    let reported = '';
    let reports = 0;
    setInterval(() => {
      if (document.visibilityState !== 'visible' || reports >= 40) return;
      const refresh = globalThis.GMT_REFRESH();
      const view = JSON.stringify([viewKind(), refresh.state, refresh.moved.length, refresh.lastPress]);
      const settled = view === lastView;
      lastView = view;
      if (!settled || view === reported) return;
      reported = view;
      reports += 1;
      api.runtime.sendMessage({
        type: 'gmt:dev:page',
        report: { view: viewKind(), window: [window.innerWidth, window.innerHeight], refresh: globalThis.GMT_REFRESH_SURVEY() },
      }).catch(() => {});
    }, 1000);
    setInterval(() => {
      api.runtime.sendMessage({ type: 'gmt:dev:tick' }).catch(() => {});
    }, 3000);
  }, () => {});
  // @end-dev-only

  // Asks page.js for its state; null means its hooks are not installed.
  function askPage() {
    let reply = null;
    const onPong = (event) => { reply = parseJSON(event.detail); };
    document.addEventListener('gmt:pong', onPong);
    document.dispatchEvent(new CustomEvent('gmt:ping'));
    document.removeEventListener('gmt:pong', onPong);
    return reply;
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // @dev-only
    if (message && message.type === 'gmt:record:start') {
      startRecording();
      return;
    }
    // @end-dev-only
    if (!message || message.type !== 'gmt:diagnostics') return;
    sendResponse({
      // @dev-only
      recording: isRecording,
      // @end-dev-only
      settings,
      boot: { ...boot },
      // @dev-only
      loading: frameReport(),
      // @end-dev-only
      gmailTheme: local.get(KEYS.theme),
      interactions: summarise(interactions),
      syncs: summariseSyncs(),
      closeGuard: askPage(),
      dark: typeof globalThis.GMT_DARK === 'function' ? globalThis.GMT_DARK() : null,
      refresh: typeof globalThis.GMT_REFRESH === 'function' ? globalThis.GMT_REFRESH() : null,
      closeLog: parseJSON(local.get(KEYS.closeLog)) || [],
    });
  });
})();
