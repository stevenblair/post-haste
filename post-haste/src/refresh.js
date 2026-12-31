// Content script, isolated world, document_start.
//
// Keeps a Refresh button on show in every part of Gmail, always in the same
// place. Gmail has one above a list of messages, but takes it away when a
// message is open or ticked, and in the settings.
//
//  - While Gmail's own button is on show nothing is added; its place on the
//    screen is remembered.
//  - Otherwise a button is drawn in that place, and whatever Gmail has put
//    there (Archive, say, or a page title) is moved along to make room. If it
//    will not move, the button is not shown: it never covers another.
//  - A click presses Gmail's own button, which stays in the page while
//    hidden. If no sync follows, page.js gives Gmail the `focus` event that
//    makes it sync.
(() => {
  'use strict';

  if (window.top !== window) return;

  const { normalize } = globalThis.GMT;
  const PLACE_KEY = 'gmt:refresh';
  const MIRROR_KEY = 'gmt:settings';

  // Gmail's own button. "nu" and act="20" are its names in Gmail's code and
  // do not depend on the language; the labels are for if those change.
  const NATIVE = [
    '.T-I.nu', '[role="button"][act="20"]',
    '[role="button"][data-tooltip="Refresh"]', '[role="button"][aria-label="Refresh"]',
  ].join(',');
  const MAIN = '[role="main"]';
  const CONTROL = '[role="button"], [role="checkbox"], [role="link"], [role="tab"], button, a[href], input, select';
  const FLOATING = '[role="dialog"], [role="menu"], [role="listbox"], [role="alertdialog"]';
  // Taller than this is a pane or a page, not something in a toolbar.
  const ROW_HEIGHT = 80;
  // Gmail's icons are 20 px with about this much between them, and a pointer
  // target around each of about 40 px.
  const PITCH_GAP = 24;
  const TARGET = 40;

  const clean = (value) => Math.round(value * 10) / 10;

  function parseJSON(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function read(key) {
    try {
      return parseJSON(localStorage.getItem(key));
    } catch {
      return null;
    }
  }

  function readPlace() {
    const place = read(PLACE_KEY);
    const good = place && ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(place[key]));
    return good && place.w >= 12 && place.w <= 100 && place.h >= 12 && place.h <= 100 ? place : null;
  }

  let on = normalize(read(MIRROR_KEY)).alwaysRefresh;
  // Where Gmail's button was last seen: x from the left edge of the main
  // pane, so that folding the side menu carries it along, and y from the top
  // of the window. `label` is what Gmail calls it, in the user's language.
  let place = readPlace();
  let lastNative = null;
  let state = 'waiting';
  let blockedBy = null;
  const lastPress = { by: null, syncAfterMs: null };

  const nameOf = (element) => `${element.tagName}.${String(element.getAttribute('class') || '').trim()}`.slice(0, 60);

  function shown(element) {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0
      && box.left < window.innerWidth && box.top < window.innerHeight
      && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }

  function mainPane() {
    let best = null;
    let width = 0;
    for (const pane of document.querySelectorAll(MAIN)) {
      const box = pane.getBoundingClientRect();
      if (box.width > width && shown(pane)) {
        best = pane;
        width = box.width;
      }
    }
    return best;
  }

  // --- the button ------------------------------------------------------------

  const CSS = `
    :host { all: initial; position: fixed; z-index: 2; }
    :host([hidden]) { display: none !important; }
    button { all: unset; box-sizing: border-box; width: 100%; height: 100%; display: flex;
      align-items: center; justify-content: center; position: relative; cursor: pointer; color: #444746; }
    button.dark { color: #ffffff; }
    button.dark svg { opacity: .7; }
    button::before { content: ""; position: absolute; left: 50%; top: 50%; width: 40px; height: 40px;
      margin: -20px 0 0 -20px; border-radius: 50%; background: currentColor; opacity: 0; }
    button:hover::before { opacity: .1; }
    button:active::before, button:focus-visible::before { opacity: .2; }
    /* The drawing fills the middle 12 px, as in Gmail's own icon. */
    svg { width: 20px; height: 20px; }
  `;
  const SVG = 'http://www.w3.org/2000/svg';

  let host = null;
  let button = null;

  function build() {
    host = document.createElement('gmt-refresh');
    host.hidden = true;
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    button = document.createElement('button');
    button.type = 'button';
    const icon = document.createElementNS(SVG, 'svg');
    icon.setAttribute('viewBox', '0 0 20 20');
    const ring = document.createElementNS(SVG, 'path');
    ring.setAttribute('d', 'M15.03 11.5A5.25 5.25 0 1 1 13.71 6.29');
    ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', 'currentColor');
    ring.setAttribute('stroke-width', '1.5');
    const head = document.createElementNS(SVG, 'path');
    head.setAttribute('d', 'M16 4v5h-5z');
    head.setAttribute('fill', 'currentColor');
    icon.append(ring, head);
    button.append(icon);
    shadow.append(style, button);
    // Not Gmail's business, and typing in a compose box keeps its focus.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', press);
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keypress', 'keyup']) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
  }

  // --- making room -----------------------------------------------------------

  // What has been moved along: element -> { by, at, before }, where `by` is how
  // far in px, `at` where that put it, from the start of the slot, and `before`
  // its own inline margin.
  const moved = new Map();
  // On whatever has been moved, holding `before`, for clearLeftovers.
  const MOVED = 'gmt-moved';

  function restoreMargin(element, before) {
    element.removeAttribute(MOVED);
    if (before && before.value) element.style.setProperty('margin-left', before.value, before.priority);
    else element.style.removeProperty('margin-left');
  }

  function putBack(element) {
    const { before } = moved.get(element);
    moved.delete(element);
    restoreMargin(element, before);
  }

  // When the extension is updated Firefox starts it afresh in tabs that are
  // already open. What the old copy added is still there, with nothing
  // looking after it.
  function clearLeftovers() {
    for (const old of document.querySelectorAll('gmt-refresh')) old.remove();
    for (const element of document.querySelectorAll(`[${MOVED}]`)) {
      restoreMargin(element, parseJSON(element.getAttribute(MOVED)));
    }
  }

  function putAllBack() {
    for (const element of [...moved.keys()]) putBack(element);
  }

  function move(element, by) {
    const known = moved.get(element);
    const before = known ? known.before : {
      value: element.style.getPropertyValue('margin-left'),
      priority: element.style.getPropertyPriority('margin-left'),
    };
    const margin = parseFloat(getComputedStyle(element).marginLeft) || 0;
    element.style.setProperty('margin-left', `${clean(margin + by)}px`, 'important');
    element.setAttribute(MOVED, JSON.stringify(before));
    moved.set(element, { by: (known ? known.by : 0) + by, before });
  }

  const overlaps = (box, slot) => box.width > 0 && box.left < slot.right - 1 && box.right > slot.left + 1
    && box.top < slot.bottom - 1 && box.bottom > slot.top + 1;

  // The box of the control `hit` is part of, or of its own text, if that is in
  // the slot.
  function boxInSlot(hit, slot) {
    const control = hit.closest(CONTROL);
    if (control) {
      const box = control.getBoundingClientRect();
      return box.height <= ROW_HEIGHT && overlaps(box, slot) ? box : null;
    }
    for (const node of hit.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (box.height <= ROW_HEIGHT && overlaps(box, slot)) return box;
    }
    return null;
  }

  // The control or text in the slot, with its box, or null.
  function occupant(slot) {
    const seen = new Set();
    for (const y of [(slot.top + slot.bottom) / 2, slot.top + 3, slot.bottom - 3]) {
      const step = (slot.right - slot.left - 4) / 5;
      for (let x = slot.left + 2; x <= slot.right - 1; x += step) {
        // All the way down to the pane: a toolbar's containers are see-through
        // and can lie over a button.
        for (const hit of document.elementsFromPoint(x, y)) {
          if (hit === host || seen.has(hit)) continue;
          if (hit.getBoundingClientRect().height > ROW_HEIGHT) break;
          seen.add(hit);
          const box = boxInSlot(hit, slot);
          if (box) return { element: hit.closest(CONTROL) || hit, box };
        }
      }
    }
    return null;
  }

  // The largest thing that starts where the occupant does and is no more than
  // a toolbar row: moving that takes everything after it along too.
  function groupOf({ element, box }) {
    let group = element;
    for (let e = element.parentElement; e && e !== document.body; e = e.parentElement) {
      const outer = e.getBoundingClientRect();
      if (outer.left < box.left - 2 || outer.height > ROW_HEIGHT) break;
      group = e;
    }
    return group;
  }

  // How far apart Gmail sets the buttons of the toolbar `control` is in, from
  // the start of one to the start of the next.
  function pitchAt({ element, box }, slot) {
    for (let next = element.nextElementSibling; next; next = next.nextElementSibling) {
      if (!next.matches(CONTROL) || !shown(next)) continue;
      const pitch = next.getBoundingClientRect().left - box.left;
      if (pitch >= slot.width + 8 && pitch <= slot.width + 52) return pitch;
      break;
    }
    return slot.width + PITCH_GAP;
  }

  // Empties the slot, and enough on either side for the button to stand as far
  // from its neighbours as they do from each other. Returns what is in the way
  // if that cannot be done.
  function makeRoom(slot) {
    const clear = Math.max(0, (TARGET - slot.width) / 2) + 6;
    const zone = { left: slot.left - clear, right: slot.right + clear, top: slot.top, bottom: slot.bottom };
    for (const [element, { by, at }] of [...moved]) {
      const box = element.isConnected ? element.getBoundingClientRect() : null;
      // Gone, no longer where it was put, or no longer in the way even
      // without having been moved.
      if (!box || !box.width || Math.abs(box.left - slot.left - at) > 1 || !overlaps({
        left: box.left - by, right: box.right - by, top: box.top, bottom: box.bottom, width: box.width,
      }, zone)) putBack(element);
    }
    for (let tries = 0; tries < 4; tries += 1) {
      const found = occupant(zone);
      if (!found) return null;
      const group = groupOf(found);
      move(group, slot.left + pitchAt(found, slot) - found.box.left);
      moved.get(group).at = group.getBoundingClientRect().left - slot.left;
    }
    const left = occupant(zone);
    return left ? left.element : null;
  }

  // --- looking ---------------------------------------------------------------

  // Whether what is behind the slot looks dark. darkmail.js shows some of
  // Gmail through a filter that turns light into dark.
  function behindIsDark(slot) {
    const stack = document.elementsFromPoint((slot.left + slot.right) / 2, (slot.top + slot.bottom) / 2);
    for (const element of stack) {
      if (element === host) continue;
      const colour = /^rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[, /]+([\d.]+))?\)$/
        .exec(getComputedStyle(element).backgroundColor);
      if (!colour || (colour[4] !== undefined && Number(colour[4]) < 0.5)) continue;
      const light = (0.2126 * colour[1] + 0.7152 * colour[2] + 0.0722 * colour[3]) / 255 > 0.5;
      const mark = element.closest('[gmt-dm]');
      const filtered = mark && ((mark !== element && mark.getAttribute('gmt-dm') === 'path')
        || mark.getAttribute('gmt-dm') === 'island');
      return filtered ? light : !light;
    }
    return false;
  }

  // The layer just above the toolbar, or null with something floating over it.
  // Gmail gives its toolbars a low z-index; one of 10 or more is a pop-up,
  // which stays on top.
  function layerAt(slot) {
    const hit = document.elementsFromPoint((slot.left + slot.right) / 2, (slot.top + slot.bottom) / 2)
      .find((element) => element !== host);
    if (!hit) return 1;
    if (hit.closest(FLOATING)) return null;
    let layer = 0;
    for (let e = hit; e && e !== document.body; e = e.parentElement) {
      const { position, zIndex } = getComputedStyle(e);
      if (position !== 'static' && zIndex !== 'auto') layer = Math.max(0, Number(zIndex));
    }
    return layer < 10 ? layer + 1 : 1;
  }

  function standBack(why) {
    state = why;
    putAllBack();
    if (host) host.hidden = true;
  }

  function learn(native, pane) {
    lastNative = native;
    const box = native.getBoundingClientRect();
    const next = {
      x: clean(box.left - pane.getBoundingClientRect().left),
      y: clean(box.top),
      w: clean(box.width),
      h: clean(box.height),
      label: native.getAttribute('data-tooltip') || native.getAttribute('aria-label') || 'Refresh',
    };
    if (place && Object.keys(next).every((key) => next[key] === place[key])) return;
    place = next;
    try {
      localStorage.setItem(PLACE_KEY, JSON.stringify(place));
    } catch {
      // Storage blocked: the place is known until this page closes.
    }
  }

  function look() {
    if (!on) return standBack('off');
    const loading = document.getElementById('loading');
    const pane = document.body && !(loading && shown(loading)) ? mainPane() : null;
    if (!pane) return standBack('waiting');

    const native = [...document.querySelectorAll(NATIVE)].find(shown);
    if (native) {
      // Before measuring, in case something moved is beside it.
      standBack('native');
      return learn(native, pane);
    }
    if (!place) return standBack('unknown');

    const left = pane.getBoundingClientRect().left + place.x;
    const slot = { left, top: place.y, right: left + place.w, bottom: place.y + place.h, width: place.w };
    const layer = layerAt(slot);
    // A compose window or a dialog is over the toolbar.
    if (layer === null) return standBack('covered');
    const inTheWay = makeRoom(slot);
    blockedBy = inTheWay ? nameOf(inTheWay) : null;
    if (inTheWay) return standBack('blocked');

    if (!host) build();
    if (host.parentNode !== document.body) document.body.append(host);
    for (const [name, value] of [['left', slot.left], ['top', slot.top], ['width', place.w], ['height', place.h]]) {
      const text = `${clean(value)}px`;
      if (host.style.getPropertyValue(name) !== text) host.style.setProperty(name, text, 'important');
    }
    if (button.title !== place.label) {
      button.title = place.label;
      button.setAttribute('aria-label', place.label);
    }
    button.classList.toggle('dark', behindIsDark(slot));
    if (host.style.zIndex !== String(layer)) host.style.setProperty('z-index', layer, 'important');
    host.hidden = false;
    state = 'shown';
    return undefined;
  }

  // Gmail changes its toolbars a little after a click, a key, or a change of
  // address, sometimes by switching on one it made earlier. Look before each
  // frame for a short while, so the change is never seen without the button.
  let until = 0;
  let framing = false;
  function frame() {
    framing = false;
    look();
    if (performance.now() < until) queueFrame();
  }
  function queueFrame() {
    if (framing) return;
    framing = true;
    requestAnimationFrame(frame);
  }
  function lookFor(duration) {
    if (!on) return;
    until = Math.max(until, performance.now() + duration);
    queueFrame();
  }

  for (const type of ['click', 'keyup']) window.addEventListener(type, () => lookFor(500), true);
  for (const type of ['hashchange', 'popstate', 'resize']) window.addEventListener(type, () => lookFor(800));
  // For what no event announces: a slow answer, or the end of loading.
  setInterval(() => {
    if (on && document.visibilityState === 'visible') look();
  }, 500);

  document.addEventListener('gmt:settings', (event) => {
    on = normalize(parseJSON(event.detail)).alwaysRefresh;
    look();
  });

  // --- refreshing ------------------------------------------------------------

  // page.js says when a sync request goes out.
  let onSync = null;
  document.addEventListener('gmt:sync', () => { if (onSync) onSync(); });

  function syncStarts(within) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), within);
      onSync = () => {
        clearTimeout(timer);
        resolve(true);
      };
    });
  }

  // Gmail acts on the release that follows a press, not on "click" alone.
  function pressNative() {
    const native = lastNative && lastNative.isConnected ? lastNative : document.querySelector(NATIVE);
    if (!native) return false;
    const init = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, detail: 1 };
    for (const type of ['mouseover', 'mousedown', 'mouseup', 'click', 'mouseout']) {
      native.dispatchEvent(new MouseEvent(type, init));
    }
    return true;
  }

  let busy = false;
  async function press() {
    if (busy) return;
    busy = true;
    const started = performance.now();
    lastPress.by = null;
    lastPress.syncAfterMs = null;
    let heard = syncStarts(1000);
    let sent = pressNative() && await heard;
    if (sent) lastPress.by = 'button';
    else {
      heard = syncStarts(2000);
      document.dispatchEvent(new CustomEvent('gmt:refresh'));
      sent = await heard;
      if (sent) lastPress.by = 'focus';
    }
    if (sent) lastPress.syncAfterMs = Math.round(performance.now() - started);
    onSync = null;
    busy = false;
  }

  // For the popup's readout, by way of content.js. Structure only.
  globalThis.GMT_REFRESH = () => {
    let coveredBy = null;
    if (state === 'shown') {
      const box = host.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (top && top !== host) coveredBy = nameOf(top);
    }
    return {
      state,
      place: place && { x: place.x, y: place.y, w: place.w, h: place.h },
      moved: [...moved].map(([element, { by }]) => ({ element: nameOf(element), by: clean(by) })),
      blockedBy: state === 'blocked' ? blockedBy : null,
      coveredBy,
      nativeInPage: document.querySelectorAll(NATIVE).length,
      lastPress: { ...lastPress },
    };
  };

  // @dev-only (tools/build.py leaves this block out of a release)
  // How Gmail builds the strip the button sits in, for working out what to do
  // on a page this script gets wrong: names, roles, and boxes, no text.
  globalThis.GMT_REFRESH_SURVEY = () => {
    const pane = mainPane();
    const left = pane ? pane.getBoundingClientRect().left : 0;
    const strip = [];
    for (const element of document.body.querySelectorAll('*')) {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || box.height > ROW_HEIGHT || box.left < left - 40) continue;
      if (box.bottom < 60 || box.top > 130 || !shown(element) || strip.length >= 150) continue;
      const style = getComputedStyle(element);
      strip.push([
        nameOf(element), [box.left, box.top, box.width, box.height].map(Math.round).join(' '),
        element.getAttribute('role'), element.getAttribute('act'), element.getAttribute('gh'),
        style.display, style.position, style.zIndex, element.querySelectorAll('*').length,
      ].join(' | '));
    }
    return {
      ...globalThis.GMT_REFRESH(),
      panes: [...document.querySelectorAll(MAIN)].map((element) => {
        const box = element.getBoundingClientRect();
        return [nameOf(element), [box.left, box.top, box.width, box.height].map(Math.round).join(' ')].join(' | ');
      }),
      natives: [...document.querySelectorAll(NATIVE)].map((element) => {
        const box = element.getBoundingClientRect();
        return [nameOf(element), element.getAttribute('act'), [box.left, box.top, box.width, box.height].map(Math.round).join(' ')].join(' | ');
      }),
      strip,
      paint: [...document.querySelectorAll(NATIVE)].slice(0, 1).flatMap((native) => (
        [native, ...native.querySelectorAll('*')].flatMap((element) => [null, '::before', '::after'].map((part) => {
          const style = getComputedStyle(element, part);
          return [nameOf(element) + (part || ''), style.content, style.width, style.height, style.top, style.left,
            style.backgroundColor, style.backgroundSize, style.opacity, style.filter, style.borderRadius, style.transform].join(' | ');
        }))
      )),
    };
  };
  // @end-dev-only

  clearLeftovers();
  lookFor(100);
})();
