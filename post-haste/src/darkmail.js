// Dark messages and compose. Content script, isolated world, document_start.
//
// Gmail's dark theme leaves an open message, and the compose box, black on
// white. This makes them dark too, in three different ways for three kinds of
// content:
//
//  - The message itself (.a3s) is static HTML with its own colours and
//    pictures. Each element's colours are read and remapped: light
//    backgrounds become dark, and any text that no longer has a contrast of
//    4.5:1 against what is now behind it is lightened until it has. Pictures
//    are not touched, and a message that was designed dark stays as it is.
//    The new colours are applied through classes, so the message's own
//    style attributes stay exactly as the sender wrote them.
//  - Gmail's own controls around the message (subject, sender, buttons) are
//    live and change with every Gmail release, so they are not picked apart.
//    They are shown through a colour-inverting filter, pictures excepted.
//  - A compose box is shown through the same filter and never written to:
//    anything added to what is being typed would be sent with the mail.
//  - So is any light pop-up Gmail floats over the page: the list of
//    addresses suggested while typing one, a menu, a dialog.
//
// It also hides the Upgrade button in the top bar and gives its colours to
// the Compose button, which is a setting of its own and works on any theme.
(() => {
  'use strict';

  if (window.top !== window) return;

  const { normalize } = globalThis.GMT;
  const root = document.documentElement;

  const MIRROR_KEY = 'gmt:settings';
  const MARK = 'gmt-dm';
  // On an island that is a pop-up rather than a compose window or a message.
  const FLOAT = 'gmt-fl';
  const BODY = '.a3s';
  const ROW = 'tr.zA';
  const EDITOR = '[contenteditable="true"], [contenteditable="plaintext-only"], [g_editable="true"]';
  const DIALOG = '[role="dialog"], .AD, .M9';
  // Gmail's Compose button, by the attribute and the class it has carried for
  // many years. The class is shared with its other main buttons.
  const COMPOSE_BUTTON = '[gh="cm"], .T-I-KE';
  const WATCHED = `${BODY}, ${ROW}, ${EDITOR}, ${COMPOSE_BUTTON}`;
  // WCAG AA for body text.
  const TEXT_CONTRAST = 4.5;
  // Above this a message is shown through the filter instead: reading the
  // colours of every element would hold up opening it.
  const MAX_ELEMENTS = 4000;
  // Nothing in these has colours of its own worth reading.
  const SKIPPED = new Set(['IMG', 'BR', 'WBR', 'VIDEO', 'CANVAS', 'STYLE', 'SCRIPT']);

  // --- colour arithmetic -----------------------------------------------------

  const parsed = new Map();

  // 'rgb(1, 2, 3)' or 'rgba(1, 2, 3, 0.5)' to [r, g, b, a], and likewise
  // 'color(srgb 0.1 0.2 0.3 / 0.5)', which is how the browser reports a
  // colour made with color-mix(). Null for anything else, which is then left
  // alone.
  function parseColor(text) {
    if (parsed.has(text)) return parsed.get(text);
    let out = null;
    const match = /^rgba?\(([^)]+)\)$/.exec(text);
    const mixed = match ? null : /^color\(srgb\s+([^)]+)\)$/.exec(text);
    if (match) {
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      if (parts.length >= 3 && !parts.some(Number.isNaN)) {
        out = [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
      }
    } else if (mixed) {
      const parts = mixed[1].split(/[\s/]+/).filter(Boolean)
        .map((part) => (part.endsWith('%') ? parseFloat(part) / 100 : parseFloat(part)));
      if (parts.length >= 3 && !parts.some(Number.isNaN)) {
        out = [parts[0] * 255, parts[1] * 255, parts[2] * 255, parts.length > 3 ? parts[3] : 1];
      }
    }
    if (parsed.size > 2000) parsed.clear();
    parsed.set(text, out);
    return out;
  }

  const css = (c) => `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${c[3]})`;
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1 && Math.abs(a[1] - b[1]) < 1 && Math.abs(a[2] - b[2]) < 1 && Math.abs(a[3] - b[3]) < 0.01;

  function linear(value) {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }

  // Relative luminance and contrast ratio, as WCAG defines them.
  const luminance = (c) => 0.2126 * linear(c[0]) + 0.7152 * linear(c[1]) + 0.0722 * linear(c[2]);

  function contrast(a, b) {
    const x = luminance(a);
    const y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  // `top` painted over the opaque colour `under`.
  function over(top, under) {
    const a = top[3];
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
  }

  function toHsl(c) {
    const r = c[0] / 255;
    const g = c[1] / 255;
    const b = c[2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h / 6, s, l];
  }

  function fromHsl(h, s, l) {
    if (s === 0) return [l * 255, l * 255, l * 255];
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const channel = (t) => {
      const x = (t + 1) % 1;
      if (x < 1 / 6) return p + (q - p) * 6 * x;
      if (x < 1 / 2) return q;
      if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
      return p;
    };
    return [channel(h + 1 / 3) * 255, channel(h) * 255, channel(h - 1 / 3) * 255];
  }

  // A light background becomes a dark one of the same hue: white lands on
  // #1f1f1f, the surface Gmail's own dark theme uses, and tints stay a little
  // apart from it. Backgrounds that are already dark or mid-tone are kept,
  // which is what leaves coloured buttons and dark-designed mail alone.
  function mapBackground(c) {
    const [h, s, l] = toHsl(c);
    if (l <= 0.45) return c;
    return [...fromHsl(h, s * 0.75, 0.12 + (1 - l) * 0.6), c[3]];
  }

  const readableCache = new Map();

  // The text colour to use on `background`: the original if it still reads,
  // otherwise the same hue moved towards light (or dark) until it does.
  function readable(c, background) {
    if (contrast(c, background) >= TEXT_CONTRAST) return c;
    const key = `${c.join()}|${background.slice(0, 3).map(Math.round).join()}`;
    if (readableCache.has(key)) return readableCache.get(key);
    const hsl = toHsl(c);
    const onDark = luminance(background) < 0.18;
    let l = onDark ? Math.max(hsl[2], Math.min(1 - hsl[2], 0.89)) : Math.min(hsl[2], Math.max(1 - hsl[2], 0.11));
    let out = onDark ? [255, 255, 255, c[3]] : [0, 0, 0, c[3]];
    for (let step = 0; step < 50 && l >= 0 && l <= 1; step += 1) {
      const candidate = fromHsl(hsl[0], hsl[1] * 0.9, l);
      if (contrast(candidate, background) >= TEXT_CONTRAST) {
        out = [...candidate, c[3]];
        break;
      }
      l += onDark ? 0.02 : -0.02;
    }
    if (readableCache.size > 2000) readableCache.clear();
    readableCache.set(key, out);
    return out;
  }

  // A rule that was faint on white stays faint on dark, and a strong one
  // stays strong.
  function mapBorder(c) {
    const [h, s, l] = toHsl(c);
    return [...fromHsl(h, s * 0.8, Math.min(0.8, Math.max(0.26, 1 - l))), c[3]];
  }

  // --- settings --------------------------------------------------------------

  function parseJSON(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function readMirror() {
    try {
      return parseJSON(localStorage.getItem(MIRROR_KEY));
    } catch {
      return null;
    }
  }

  let mode = normalize(readMirror()).darkMail;
  let hideUpgrade = normalize(readMirror()).hideUpgrade;

  // --- what is behind an element ---------------------------------------------

  // Backgrounds this script has replaced, as they were.
  const originalBackground = new WeakMap();

  // The colour behind `element`'s content before this script changed anything.
  function backdrop(element) {
    const layers = [];
    for (let e = element; e; e = e.parentElement) {
      const c = parseColor(originalBackground.get(e) ?? getComputedStyle(e).backgroundColor);
      if (c && c[3] > 0.05) {
        layers.push(c);
        if (c[3] >= 0.95) break;
      }
    }
    // With nothing painted, the browser's own white canvas shows.
    let out = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) out = over(layers[i], out);
    return out;
  }

  // Inside something this script already shows dark.
  function isDarkened(element) {
    for (let e = element; e && e !== root; e = e.parentElement) {
      if (e.hasAttribute(MARK)) return true;
      const parent = e.parentElement;
      if (parent && parent.getAttribute(MARK) === 'path') return true;
    }
    return false;
  }

  let themeDark = false;
  let themeCheckedAt = -Infinity;
  // While Gmail is still loading, "not dark" may only mean "not drawn yet",
  // so that answer is soon out of date.
  const LOADING_MS = 30000;
  const LOADING_LOOK_MS = 100;
  const THEME_LOOK_MS = 2000;

  // Whether the rest of Gmail is on a dark theme, judged by what is behind
  // the message list and the edges of the window.
  function gmailIsDark() {
    const now = performance.now();
    if (now - themeCheckedAt < (themeDark || now > LOADING_MS ? THEME_LOOK_MS : LOADING_LOOK_MS)) return themeDark;
    const probes = [
      document.querySelector(ROW),
      document.elementFromPoint(4, window.innerHeight - 4),
      document.elementFromPoint(window.innerWidth / 2, 4),
    ].filter((element) => element && !isDarkened(element));
    // With nothing to judge by, the last answer stands.
    if (probes.length) themeDark = probes.some((element) => luminance(backdrop(element)) < 0.2);
    themeCheckedAt = now;
    return themeDark;
  }

  const wanted = () => mode === 'always' || (mode === 'auto' && gmailIsDark());

  // Every element that has the message list somewhere inside it.
  function listAncestors() {
    const found = new Set();
    let lastParent = null;
    for (const row of document.querySelectorAll(ROW)) {
      if (row.parentElement === lastParent) continue;
      lastParent = row.parentElement;
      for (let e = lastParent; e && !found.has(e); e = e.parentElement) found.add(e);
    }
    return found;
  }

  // --- the message itself ----------------------------------------------------

  const stats = {
    messages: 0, elements: 0, lastMs: 0, worstMs: 0, filtered: 0, composeBoxes: 0, popups: 0,
    // Content Gmail put in a shadow tree or a frame of its own, as it does
    // for "dynamic" mail: how many of each were recoloured, and how many
    // frames belong to another site and cannot be reached.
    shadowTrees: 0, framesRead: 0, framesClosed: 0,
  };

  // One class per colour, in a stylesheet of this script's own. A changed
  // element carries that class and the marker class gmtx, and nothing else.
  // The id part of the selector matches nothing; it is there to outrank any
  // "!important" rule in the message's own stylesheet.
  const PROPERTY = { c: 'color', b: 'background-color', o: 'border-color' };
  const classes = new Map();
  // A new colour must not fade in from the old one: with a transition, even
  // one of a millisecond, the first frame painted is still the old colour.
  const rules = [
    '.gmtx{transition-property:none!important}',
    // The Compose button in the Upgrade button's colours; see setComposeFilter.
    '[gmt-as]{filter:url(#gmt-compose-colours)!important}',
  ];
  // A stylesheet per tree: the page, and each shadow tree or frame inside a
  // message. { sheet, written }
  const sheets = new WeakMap();
  const ownSheets = new WeakSet();

  function classFor(kind, value) {
    const key = kind + value;
    let name = classes.get(key);
    if (!name) {
      name = `gmt${kind}${classes.size.toString(36)}`;
      classes.set(key, name);
      rules.push(`.${name}:is(.${name},#gmt#gmt#gmt){${PROPERTY[kind]}:${value}!important}`);
    }
    return name;
  }

  // Adds the rules made since last time, one by one so the browser only has
  // to look again at the elements that use them.
  function flushRules(tree) {
    let entry = sheets.get(tree);
    if (!entry) {
      entry = { sheet: (tree.ownerDocument || tree).createElement('style'), written: 0 };
      ownSheets.add(entry.sheet);
      sheets.set(tree, entry);
    }
    // Rules go in one at a time through the stylesheet object. Text handed
    // to a <style> element is parsed a moment later in Firefox, which would
    // leave the first message white for that moment.
    if (!entry.sheet.isConnected) {
      entry.sheet.textContent = '';
      (tree.nodeType === 9 ? tree.documentElement : tree).append(entry.sheet);
      entry.written = 0;
    }
    const live = entry.sheet.sheet;
    if (!live) {
      entry.sheet.textContent = rules.join('\n');
      entry.written = rules.length;
      return;
    }
    for (; entry.written < rules.length; entry.written += 1) {
      live.insertRule(rules[entry.written], live.cssRules.length);
    }
  }

  // Style attributes this script had to change, as they were.
  const styleBefore = new WeakMap();

  function apply(element, kind, value) {
    element.classList.add('gmtx', classFor(kind, value));
    // An inline "!important" beats any stylesheet; only then is the
    // message's own declaration replaced.
    const property = PROPERTY[kind];
    if (element.style.getPropertyPriority(property) === 'important') {
      if (!styleBefore.has(element)) styleBefore.set(element, element.getAttribute('style'));
      element.style.setProperty(property, value, 'important');
    }
  }

  function clearElement(element) {
    const ours = [...element.classList].filter((name) => /^gmt[xcbo]/.test(name));
    if (ours.length) element.classList.remove(...ours);
    if (element.getAttribute('class') === '') element.removeAttribute('class');
    if (styleBefore.has(element)) {
      element.setAttribute('style', styleBefore.get(element));
      styleBefore.delete(element);
    }
  }

  // The shadow tree or frame document inside an element, if it has one that
  // can be read. Firefox lets an extension see closed shadow trees.
  function innerTree(element) {
    if (element.tagName === 'IFRAME') {
      try {
        const inner = element.contentDocument;
        return inner && inner.documentElement ? inner : null;
      } catch {
        return null;
      }
    }
    return element.openOrClosedShadowRoot || element.shadowRoot || null;
  }

  function clearBody(body) {
    const trees = [body];
    while (trees.length) {
      const tree = trees.pop();
      if (tree.nodeType === 1) clearElement(tree);
      for (const element of tree.querySelectorAll('*')) {
        if (element.classList.contains('gmtx')) clearElement(element);
        const inner = innerTree(element);
        if (inner) trees.push(inner);
      }
    }
  }

  // Shadow trees and frame documents inside a message, and the message each
  // belongs to.
  const innerOwner = new WeakMap();
  const framesWatched = new WeakSet();

  // Works out and applies new colours for a message. Safe to run again on a
  // message already done: what is already right produces no change, and
  // anything Gmail has added or restyled since is picked up.
  function darkenBody(body) {
    const started = performance.now();
    const parent = body.parentElement;
    if (!parent) return;
    const behind = backdrop(parent);
    const parentColor = getComputedStyle(parent).color;
    // items[0] stands for everything above the message.
    const items = [{
      color: parentColor, final: parseColor(parentColor) || [34, 34, 34, 1],
      was: behind, now: mapBackground(behind), frozen: false,
    }];
    const trees = new Set([document]);
    const inside = [];
    const counts = { shadow: 0, read: 0, closed: 0 };

    // Read everything first, so the browser works the styles out once.
    function read(start, parentIndex, canvas) {
      const doc = start.ownerDocument;
      const view = doc.defaultView;
      if (!view) return;
      const walker = doc.createTreeWalker(start, NodeFilter.SHOW_ELEMENT, {
        acceptNode: (node) => (SKIPPED.has(node.tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
      });
      const open = [[start.parentNode, parentIndex]];
      for (let node = start; node; node = walker.nextNode()) {
        while (open[open.length - 1][0] !== node.parentNode) open.pop();
        const style = view.getComputedStyle(node);
        items.push({
          el: node,
          parent: open[open.length - 1][1],
          color: style.color,
          bg: style.backgroundColor,
          image: style.backgroundImage !== 'none',
          border: style.borderWidth !== '0px' ? style.borderColor : null,
          // A frame's own page is white where nothing is painted.
          canvas: canvas && node === start,
        });
        const index = items.length - 1;
        open.push([node, index]);
        const inner = innerTree(node);
        if (inner) inside.push([inner, index]);
        else if (node.tagName === 'IFRAME') counts.closed += 1;
        if (node.tagName === 'IFRAME' && !framesWatched.has(node)) {
          framesWatched.add(node);
          node.addEventListener('load', () => redo(body));
        }
      }
    }

    read(body, 0, false);
    while (inside.length) {
      const [inner, hostIndex] = inside.shift();
      trees.add(inner);
      if (!innerOwner.has(inner)) {
        innerOwner.set(inner, body);
        innerObserver.observe(inner, { childList: true, subtree: true });
      }
      if (inner.nodeType === 9) {
        counts.read += 1;
        read(inner.documentElement, hostIndex, true);
      } else {
        counts.shadow += 1;
        for (const child of inner.children) read(child, hostIndex, false);
      }
    }

    // Work out the new colours, parents before children.
    const writes = [];
    for (let i = 1; i < items.length; i += 1) {
      const item = items[i];
      const above = items[item.parent];
      item.was = above.was;
      item.now = above.now;
      // Text over a picture or gradient is left as designed: what is behind
      // it cannot be known.
      item.frozen = above.frozen || item.image;
      let bg = parseColor(item.bg);
      if (item.canvas && !(bg && bg[3] > 0.05)) bg = [255, 255, 255, 1];
      if (bg && bg[3] > 0.05) {
        const mapped = item.frozen ? bg : mapBackground(bg);
        if (!same(mapped, bg)) writes.push([item.el, 'b', css(mapped)]);
        item.was = over(bg, item.was);
        item.now = over(mapped, item.now);
      }
      const color = parseColor(item.color);
      if (color) {
        item.final = item.frozen ? color : readable(color, item.now);
        // What it would show if left alone: its parent's new colour if it
        // inherits, its own otherwise.
        const alone = item.color === above.color ? above.final : color;
        if (!same(item.final, alone)) writes.push([item.el, 'c', css(item.final)]);
      } else {
        item.final = above.final;
      }
      // Borders only where the surface under them went from light to dark.
      if (item.border && !item.frozen && luminance(item.was) > 0.4 && luminance(item.now) < 0.3) {
        const sides = item.border.match(/rgba?\([^)]+\)/g);
        if (sides) writes.push([item.el, 'o', sides.map((side) => css(mapBorder(parseColor(side)))).join(' ')]);
      }
    }
    for (const write of writes) apply(...write);
    for (const tree of trees) flushRules(tree);

    // An element that declares the same colour as its parent looks, from its
    // computed style, as if it inherits. Those did not follow their parent's
    // new colour; this second look finds them.
    const late = [];
    for (let i = 1; i < items.length; i += 1) {
      const item = items[i];
      if (!item.final || item.color !== items[item.parent].color) continue;
      const shown = parseColor(item.el.ownerDocument.defaultView.getComputedStyle(item.el).color);
      if (shown && !same(shown, item.final)) late.push([item.el, 'c', css(item.final)]);
    }
    for (const write of late) apply(...write);
    if (late.length) for (const tree of trees) flushRules(tree);

    const record = bodies.get(body);
    const took = Math.round(performance.now() - started);
    if (record) Object.assign(record, { elements: items.length - 1, ms: took, ...counts });
    stats.lastMs = took;
    stats.worstMs = Math.max(stats.worstMs, took);
  }

  // Messages this script has darkened. An element Gmail makes by copying one
  // carries the attribute without being in here.
  const bodies = new WeakMap();
  const REDO_GAP_MS = 150;

  // The colours a spread of a message's elements have right now. When this
  // changes without this script having done it, something restyled the
  // message.
  function colourPrint(body) {
    const all = body.getElementsByTagName('*');
    const step = Math.max(1, Math.floor(all.length / 16));
    let out = '';
    for (let i = 0; i < all.length; i += step) {
      const style = getComputedStyle(all[i]);
      out += style.backgroundColor + style.color;
    }
    return out;
  }

  // A message's own stylesheet takes effect a moment after the message is
  // inserted, because Firefox parses it off to one side, and until then the
  // message's elements have none of their colours. For a second and a half
  // after a message arrives or changes, this checks before every paint
  // whether its colours have moved, and recolours it there and then if so.
  const WATCH_FRAMES = 90;

  function watchForRestyle(body) {
    const record = bodies.get(body);
    if (!record) return;
    const watching = record.frames > 0;
    record.frames = WATCH_FRAMES;
    record.print = colourPrint(body);
    if (watching) return;
    const frame = () => {
      if (!body.isConnected || bodies.get(body) !== record || body.getAttribute(MARK) !== 'body') {
        record.frames = 0;
        return;
      }
      if (colourPrint(body) !== record.print) {
        redo(body, true);
        record.print = colourPrint(body);
      }
      record.frames -= 1;
      if (record.frames > 0) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  // Looks at a message again: at most once every REDO_GAP_MS, or at once if
  // `now` is set.
  function redo(body, now) {
    const record = bodies.get(body);
    if (!record || !body.isConnected || body.getAttribute(MARK) !== 'body' || !wanted()) return;
    const wait = now ? 0 : record.ranAt + REDO_GAP_MS - performance.now();
    if (wait > 0) {
      if (!record.timer) {
        record.timer = setTimeout(() => {
          record.timer = 0;
          redo(body);
        }, wait);
      }
      return;
    }
    record.ranAt = performance.now();
    record.runs += 1;
    darkenBody(body);
  }

  const innerObserver = new MutationObserver((records) => {
    const seen = new Set();
    for (const record of records) {
      if ([...record.addedNodes].every((node) => ownSheets.has(node)) && !record.removedNodes.length) continue;
      const tree = record.target.getRootNode();
      const body = innerOwner.get(tree);
      if (body) seen.add(body);
    }
    for (const body of seen) redo(body);
  });

  // --- finding what to darken ------------------------------------------------

  // These are Gmail's elements, not the message's, so the new colours can
  // ride on the element itself.
  function markPath(element) {
    element.setAttribute(MARK, 'path');
    const style = getComputedStyle(element);
    // Its own rules, such as the line between two messages.
    const sides = style.borderWidth !== '0px' ? style.borderColor.match(/rgba?\([^)]+\)/g) : null;
    if (sides) {
      element.style.setProperty('--gmt-o', sides.map((side) => css(mapBorder(parseColor(side)))).join(' '));
      element.setAttribute('gmt-bd', '');
    }
    const text = style.backgroundColor;
    const bg = parseColor(text);
    if (!bg || bg[3] <= 0.05) return;
    const mapped = mapBackground(bg);
    if (same(mapped, bg)) return;
    originalBackground.set(element, text);
    element.style.setProperty('--gmt-b', css(mapped));
    element.setAttribute('gmt-bg', '');
  }

  function unmarkPath(element) {
    element.removeAttribute(MARK);
    element.removeAttribute('gmt-bg');
    element.removeAttribute('gmt-bd');
    element.style.removeProperty('--gmt-b');
    element.style.removeProperty('--gmt-o');
    originalBackground.delete(element);
  }

  // A message that is not dark yet. The pane it sits in is everything from
  // the element that paints the white behind it up to Gmail's main area,
  // stopping short of anything that also holds the message list. Along that
  // line of ancestors the backgrounds are remapped; whatever hangs off it to
  // the side is Gmail's own controls, which the stylesheet shows through the
  // filter.
  function adoptBody(body, lists) {
    const parent = body.parentElement;
    // Inside a compose window or another message there is nothing to do. A
    // message that has just been opened inside one of Gmail's controls is
    // different: its ancestors join the line below.
    if (!parent || parent.closest(`[${MARK}="island"], [${MARK}="body"]`)) return;
    if (luminance(backdrop(parent)) <= 0.5) return;

    let painter = null;
    for (let e = parent; e && e !== document.body && e !== root; e = e.parentElement) {
      if (e.getAttribute(MARK) === 'path') {
        painter = e;
        break;
      }
      const bg = parseColor(getComputedStyle(e).backgroundColor);
      if (bg && bg[3] >= 0.5 && luminance(bg) > 0.5) {
        painter = e;
        break;
      }
    }
    if (!painter || lists.has(painter)) return;

    let top = painter;
    const main = body.closest('[role="main"]');
    if (main && main.contains(top)) {
      while (top !== main && top.parentElement && !lists.has(top.parentElement)) top = top.parentElement;
      if (lists.has(top)) top = painter;
    }

    for (let e = parent; e; e = e.parentElement) {
      if (e.getAttribute(MARK) !== 'path') markPath(e);
      if (e === top) break;
    }

    stats.messages += 1;
    const record = {
      ranAt: performance.now(), runs: 1, timer: 0, frames: 0, print: '',
      elements: 0, ms: 0, shadow: 0, read: 0, closed: 0,
    };
    bodies.set(body, record);
    if (body.getElementsByTagName('*').length > MAX_ELEMENTS) {
      body.setAttribute(MARK, 'island');
      stats.filtered += 1;
      return;
    }
    body.setAttribute(MARK, 'body');
    darkenBody(body);
    watchForRestyle(body);
    // Whatever Gmail does to "enhance" a message can come later still.
    setTimeout(() => redo(body), 1200);
    setTimeout(() => redo(body), 4000);
  }

  const coversWindow = (box) => box.width >= window.innerWidth * 0.97 && box.height >= window.innerHeight * 0.97;

  // The whole compose window an editor sits in. Not found by Gmail's class
  // names: it is the outermost thing around the editor that paints a light
  // background or calls itself a dialog, then whatever is wrapped closely
  // around that, then anything light that still shows just beyond its edges.
  function composeWindow(editor) {
    let top = null;
    for (let e = editor; e && e !== document.body && e !== root; e = e.parentElement) {
      const bg = parseColor(getComputedStyle(e).backgroundColor);
      const light = bg && bg[3] >= 0.5 && luminance(bg) > 0.5;
      if ((light || e.getAttribute('role') === 'dialog') && !coversWindow(e.getBoundingClientRect())) top = e;
    }
    if (!top) return null;

    const hugs = (outer, inner) => {
      const a = outer.getBoundingClientRect();
      const b = inner.getBoundingClientRect();
      return a.width <= b.width + 48 && a.height <= b.height + 160 && !coversWindow(a);
    };
    while (top.parentElement && top.parentElement !== document.body && hugs(top.parentElement, top)) top = top.parentElement;

    for (let round = 0; round < 5; round += 1) {
      const box = top.getBoundingClientRect();
      const middleX = box.left + box.width / 2;
      const middleY = box.top + box.height / 2;
      const points = [
        [middleX, box.top - 8], [middleX, box.bottom + 8], [box.left - 8, middleY], [box.right + 8, middleY],
        [box.left + 16, box.top - 8], [box.right - 16, box.top - 8],
      ];
      let wider = null;
      for (const [x, y] of points) {
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
        const hit = document.elementFromPoint(x, y);
        if (!hit || top.contains(hit) || isDarkened(hit) || luminance(backdrop(hit)) <= 0.5) continue;
        let shared = hit;
        while (shared && !shared.contains(top)) shared = shared.parentElement;
        if (shared && shared !== document.body && shared !== root && !coversWindow(shared.getBoundingClientRect())) {
          wider = shared;
          break;
        }
      }
      if (!wider) break;
      top = wider;
    }
    return top;
  }

  // What was last taken to be a compose window, for the popup's report.
  let lastCompose = null;

  // A compose box that is not inside a darkened pane: the whole window it
  // sits in goes behind the filter.
  function adoptEditor(editor) {
    if (isDarkened(editor) || !editor.getClientRects().length) return;
    if (luminance(backdrop(editor)) <= 0.5) return;
    const found = composeWindow(editor);
    if (!found || found.closest(`[${MARK}]`)) return;
    // A piece of the window may have been taken for a pop-up before the
    // editor was there. One filter inside another would undo it.
    for (const inner of found.querySelectorAll(`[${MARK}="island"]`)) {
      inner.removeAttribute(MARK);
      inner.removeAttribute(FLOAT);
    }
    found.setAttribute(MARK, 'island');
    stats.composeBoxes += 1;
    const box = found.getBoundingClientRect();
    lastCompose = {
      tag: found.tagName, classes: found.className, role: found.getAttribute('role'),
      width: Math.round(box.width), height: Math.round(box.height),
    };
  }

  // The light colour an element paints, if it paints one: its background
  // colour, a light gradient, or the same on its ::before or ::after.
  function lightFill(element) {
    const light = (text) => {
      const c = parseColor(text);
      return c && c[3] >= 0.5 && luminance(c) > 0.5 ? c : null;
    };
    for (const pseudo of [null, '::before', '::after']) {
      const style = getComputedStyle(element, pseudo);
      const own = light(style.backgroundColor);
      if (own) return own;
      const stops = style.backgroundImage.includes('gradient') ? style.backgroundImage.match(/rgba?\([^)]+\)/g) : null;
      if (stops && stops.every(light)) return light(stops[0]);
    }
    return null;
  }

  const describe = (element) => `${element.tagName}.${String(element.className).slice(0, 60)}`;
  // What the last look for the Compose button found, for the popup's report.
  const buttonReport = { bySelector: 0, byPosition: 0, marked: null, passedOver: [] };

  // Gmail's Compose button is white in its dark theme. A button counts if
  // something in or closely around it paints a light surface, or failing
  // that if its text is dark, which on a dark page means the same thing.
  // The filter goes on the outermost element wrapped closely around it, so
  // that whichever of them paints the surface is covered. Returns that
  // element, the button, and the light colour found, or null.
  function composeAround(button) {
    if (isDarkened(button)) return null;
    const box = button.getBoundingClientRect();
    if (box.width < 40 || box.height < 24 || box.width > 400 || box.height > 140) return null;
    // A photo, such as an account picture, is not a button face to invert.
    if ([...button.querySelectorAll('img')].some((img) => !/cleardot|gstatic\.com/.test(img.src))) return null;
    let top = button;
    for (let depth = 0; depth < 3 && top.parentElement; depth += 1) {
      const outer = top.parentElement.getBoundingClientRect();
      if (outer.width > box.width + 24 || outer.height > box.height + 24) break;
      top = top.parentElement;
    }
    let pill = null;
    for (let e = button; e && !pill; e = e === top ? null : e.parentElement) pill = lightFill(e);
    for (const inner of [...button.querySelectorAll('*')].slice(0, 20)) {
      if (pill) break;
      pill = lightFill(inner);
    }
    const text = parseColor(getComputedStyle(button).color);
    if (!pill && !(text && luminance(text) < 0.2)) {
      if (buttonReport.passedOver.length < 4) buttonReport.passedOver.push(describe(button));
      return null;
    }
    buttonReport.marked = describe(top);
    return { top, button, pill };
  }

  let buttonsCheckedAt = -Infinity;
  // The Compose button as last found: { top, button, pill }.
  let composeFound = null;

  // Looks for the Compose button two ways: by the names Gmail has given it
  // for years, and by where it is, at the top of the column beside the
  // message list, in case those names have gone.
  function findComposeButton() {
    if (composeFound && composeFound.top.isConnected) return composeFound;
    composeFound = null;
    const now = performance.now();
    if (now - buttonsCheckedAt < 1000) return null;
    buttonsCheckedAt = now;
    buttonReport.passedOver = [];
    const named = document.querySelectorAll(COMPOSE_BUTTON);
    buttonReport.bySelector = named.length;
    for (const button of named) {
      composeFound = composeAround(button);
      if (composeFound) return composeFound;
    }

    const fromRight = getComputedStyle(root).direction === 'rtl';
    const seen = new Set();
    buttonReport.byPosition = 0;
    for (let y = 64; y <= 320; y += 16) {
      for (const offset of [40, 90, 150]) {
        const x = fromRight ? window.innerWidth - offset : offset;
        const hit = document.elementFromPoint(x, y);
        const button = hit && hit.closest('[role="button"], button');
        if (!button || seen.has(button)) continue;
        seen.add(button);
        buttonReport.byPosition += 1;
        composeFound = composeAround(button);
        if (composeFound) return composeFound;
      }
    }
    return null;
  }

  // --- the Upgrade button ----------------------------------------------------

  // Gmail's top bar carries a filled, coloured Upgrade button. It is hidden,
  // and its colours are given to the Compose button, which is the one thing
  // on the page that deserves them.
  //
  // It is recognised by its look: the only thing of a button's size in the
  // top bar that is filled with a saturated colour, over at least half of
  // itself, and has text that reads on it. Its text or link is used to
  // choose between candidates if there are several, not to find it, since
  // the text depends on the language.
  const UPGRADE_KEY = 'gmt:upgrade3';
  // What earlier versions remembered: 0.10.0 could have the wrong button,
  // and 0.10.1 knew nothing of what is wrapped around it.
  try {
    localStorage.removeItem('gmt:upgrade');
    localStorage.removeItem('gmt:upgrade2');
  } catch {
    // Storage is closed; there is nothing to clear.
  }
  const HIDE = 'gmt-hide';
  const AS = 'gmt-as';
  const FILTER_ID = 'gmt-compose-colours';
  const SVG = 'http://www.w3.org/2000/svg';

  const isRgb = (c) => Array.isArray(c) && c.length === 3 && c.every((v) => typeof v === 'number' && v >= 0 && v <= 255);

  // What was learnt about the button last time, so that it can be hidden and
  // the Compose button coloured before Gmail has drawn either:
  // { bg, fg, selector, shells }. `shells` names, by tag and classes, the
  // otherwise empty elements wrapped around the button, innermost first.
  // This is kept in Gmail's own storage, so it is checked before use.
  function readUpgrade() {
    let saved = null;
    try {
      saved = parseJSON(localStorage.getItem(UPGRADE_KEY));
    } catch {
      saved = null;
    }
    if (!saved || !isRgb(saved.bg) || !isRgb(saved.fg)) return null;
    let selector = typeof saved.selector === 'string' && !/[{},;<>]/.test(saved.selector) ? saved.selector : '';
    try {
      if (selector) document.querySelector(selector);
    } catch {
      selector = '';
    }
    const shells = selector && Array.isArray(saved.shells) && saved.shells.length <= 8
      && saved.shells.every((shell) => typeof shell === 'string' && /^[a-z][a-z0-9-]*(\.[^\s{},;<>:()[\]]+)*$/i.test(shell))
      ? saved.shells : [];
    return { bg: saved.bg, fg: saved.fg, selector, shells };
  }

  let upgrade = readUpgrade();
  let upgradeEl = null;
  // The element upgrade.selector picks out, and whether it was found afresh
  // on this page and is still to be remembered.
  let upgradeAnchor = null;
  let upgradeFresh = false;
  let upgradeLookedAt = -Infinity;
  // `log` is when each step happened, in ms since the page began to load.
  const upgradeReport = { candidates: 0, by: '', log: [] };
  const logUpgrade = (event) => {
    if (upgradeReport.log.length < 30) upgradeReport.log.push({ at: Math.round(performance.now()), event });
  };

  function saveUpgrade() {
    try {
      localStorage.setItem(UPGRADE_KEY, JSON.stringify(upgrade));
    } catch {
      // Storage is full or closed: it is found again by its look next time.
    }
  }

  // Hides the button from the first moment of the next load, by the tag and
  // classes it had this time, and with it each empty element that was
  // wrapped around it: "a parent of this kind whose child is that".
  const earlyHide = document.createElement('style');
  ownSheets.add(earlyHide);

  function setEarlyHide() {
    let text = '';
    if (hideUpgrade && upgrade && upgrade.selector) {
      text = `${upgrade.selector}{display:none!important}`;
      // One :has() cannot sit inside another, so each rule spells out the
      // whole line of children down to the button.
      let down = `> ${upgrade.selector}`;
      for (const shell of upgrade.shells) {
        text += `\n${shell}:has(${down}){display:none!important}`;
        down = `> ${shell} ${down}`;
      }
    }
    if (earlyHide.textContent !== text) earlyHide.textContent = text;
    if (!earlyHide.isConnected) root.append(earlyHide);
  }

  // An opaque, saturated colour, or null.
  function saturated(c) {
    if (!c || c[3] < 0.9) return null;
    const [, s, l] = toHsl(c);
    return s >= 0.4 && l >= 0.12 && l <= 0.9 ? c : null;
  }

  function paintOf(style) {
    const own = saturated(parseColor(style.backgroundColor));
    if (own) return own;
    const stops = style.backgroundImage.includes('gradient') ? style.backgroundImage.match(/rgba?\([^)]+\)/g) : null;
    return stops && stops.every((stop) => saturated(parseColor(stop))) ? parseColor(stops[0]) : null;
  }

  // The saturated colour an element fills itself with, as a background or
  // through its ::before or ::after. With `within`, a box, the colour must
  // cover at least half of that box: a small coloured dot inside a grey
  // button does not make it a coloured button.
  function colouredFill(element, within) {
    const covers = (width, height) => !within || width * height >= within.width * within.height * 0.5;
    const own = paintOf(getComputedStyle(element));
    if (own) {
      const box = within ? element.getBoundingClientRect() : null;
      if (!box || covers(box.width, box.height)) return own;
    }
    for (const pseudo of ['::before', '::after']) {
      const style = getComputedStyle(element, pseudo);
      if (style.content === 'none') continue;
      const paint = paintOf(style);
      if (paint && covers(parseFloat(style.width), parseFloat(style.height))) return paint;
    }
    return null;
  }

  // The element's children, and those of a shadow tree it has.
  function insideOf(element, limit) {
    const tree = element.openOrClosedShadowRoot || element.shadowRoot;
    const found = [...element.querySelectorAll('*')].slice(0, limit);
    return tree ? found.concat([...tree.querySelectorAll('*')].slice(0, limit)) : found;
  }

  function fillOf(element, within) {
    let fill = colouredFill(element, within);
    for (const inner of insideOf(element, 16)) {
      if (fill) break;
      fill = colouredFill(inner, within);
    }
    return fill;
  }

  // The colour of the first text inside an element.
  function textColour(element) {
    const tree = element.openOrClosedShadowRoot || element.shadowRoot;
    for (const start of tree ? [element, tree] : [element]) {
      const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent.trim() && node.parentElement) return parseColor(getComputedStyle(node.parentElement).color);
      }
    }
    return parseColor(getComputedStyle(element).color);
  }

  // The innermost element at a point, looking into shadow trees.
  function deepHit(x, y) {
    let hit = document.elementFromPoint(x, y);
    for (let depth = 0; hit && depth < 4; depth += 1) {
      const tree = hit.openOrClosedShadowRoot || hit.shadowRoot;
      const deeper = tree && tree.elementFromPoint ? tree.elementFromPoint(x, y) : null;
      if (!deeper || deeper === hit) break;
      hit = deeper;
    }
    return hit;
  }

  // The parent, stepping out of a shadow tree to the element that holds it.
  const outOf = (element) => element.parentElement || element.getRootNode().host || null;

  const textOf = (element) => {
    const tree = element.openOrClosedShadowRoot || element.shadowRoot;
    return (element.textContent + (tree ? tree.textContent : '')).trim();
  };

  // Whether what is at a point in the top bar is, or is inside, a filled,
  // coloured button. No role or tag is asked for: its size, its fill, and its
  // text are what make it one.
  function upgradeAround(hit) {
    const chain = [];
    for (let e = hit; e && e !== document.body && e !== root && chain.length < 8; e = outOf(e)) chain.push(e);
    // Innermost first: that is the button itself, whose classes can be
    // remembered, rather than something wrapped around it.
    for (const button of chain) {
      const box = button.getBoundingClientRect();
      if (box.width < 56 || box.width > 280 || box.height < 24 || box.height > 64 || box.bottom > 110) continue;
      const fill = fillOf(button, box);
      if (!fill) continue;
      const text = textOf(button);
      if (text.length < 2 || text.length > 40) continue;
      if (insideOf(button, 16).some((inner) => inner.tagName === 'IMG' && !/cleardot|gstatic\.com/.test(inner.src))) continue;
      const fg = textColour(button);
      if (!fg || contrast(fg, fill) < 3) continue;
      let top = button;
      for (let depth = 0; depth < 3 && outOf(top) && outOf(top) !== document.body; depth += 1) {
        const outer = outOf(top).getBoundingClientRect();
        if (outer.width > box.width + 24 || outer.height > box.height + 24) break;
        top = outOf(top);
      }
      const link = button.closest('a') || button.querySelector('a') || button;
      const hinted = /upgrade/i.test(text) || /one\.google\.com|upgrade|storage/i.test(link.getAttribute('href') || '');
      return { button, top, fill, fg, hinted };
    }
    return null;
  }

  // A selector for an element from its tag and classes, if that picks out
  // the element and nothing else.
  function selectorFor(element) {
    const names = [...element.classList];
    if (!names.length) return '';
    const selector = element.tagName.toLowerCase() + names.map((name) => `.${CSS.escape(name)}`).join('');
    return /[{},;<>]/.test(selector) || document.querySelectorAll(selector).length !== 1 ? '' : selector;
  }

  const rgb = (c) => [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])];

  const sameRgb = (a, b) => Math.abs(a[0] - b[0]) <= 2 && Math.abs(a[1] - b[1]) <= 2 && Math.abs(a[2] - b[2]) <= 2;

  // Whether an element still paints the colour remembered for the button.
  // A hidden element has no size to judge by, but it still has its colours.
  function stillUpgrade(element) {
    return [element, ...insideOf(element, 16)].some((e) => {
      const fill = colouredFill(e, null);
      return fill && sameRgb(fill, upgrade.bg);
    });
  }

  const TOP_BAR_ROWS = [12, 24, 36, 48, 60, 72];
  let upgradeLooks = 0;

  function findUpgrade() {
    if (upgradeEl && upgradeEl.isConnected) return;
    upgradeEl = null;
    if (upgrade && upgrade.selector) {
      const known = document.querySelector(upgrade.selector);
      if (known && stillUpgrade(known)) {
        upgradeEl = known;
        upgradeAnchor = known;
        upgradeReport.by = 'remembered';
        logUpgrade('found from what was remembered');
        return;
      }
      if (known) {
        // The classes now belong to something else, or Gmail's theme and
        // with it the button's colours have changed.
        upgrade.selector = '';
        upgrade.shells = [];
        saveUpgrade();
        setEarlyHide();
      }
    }
    // Often at first, while the page is being drawn; then, for an account
    // that has no such button, only now and again.
    const now = performance.now();
    if (now - upgradeLookedAt < (upgradeLooks < 40 ? 1000 : 20000)) return;
    upgradeLookedAt = now;
    upgradeLooks += 1;
    const seen = new Set();
    const candidates = [];
    for (const y of TOP_BAR_ROWS) {
      for (let x = 8; x < window.innerWidth - 4; x += 24) {
        const hit = deepHit(x, y);
        if (!hit || seen.has(hit)) continue;
        seen.add(hit);
        const found = upgradeAround(hit);
        if (!found) continue;
        // The same button can be reached from the edge of what is wrapped
        // around it. Keep one entry, for the innermost element.
        const twin = candidates.findIndex((c) => c.top.contains(found.button) || found.top.contains(c.button));
        if (twin < 0) candidates.push(found);
        else if (candidates[twin].button.contains(found.button)) {
          candidates[twin] = { ...found, top: found.top.contains(candidates[twin].top) ? found.top : candidates[twin].top };
        }
      }
    }
    upgradeReport.candidates = candidates.length;
    const chosen = candidates.find((candidate) => candidate.hinted) || (candidates.length === 1 ? candidates[0] : null);
    if (!chosen) return;
    upgradeEl = chosen.top;
    upgradeReport.by = chosen.hinted ? 'name' : 'look';
    upgradeReport.before = describeAround(chosen.button);
    logUpgrade(`found by ${upgradeReport.by}`);
    const selector = selectorFor(chosen.top) || selectorFor(chosen.button);
    // The element that selector picks out; what is hidden may be wrapped
    // around it.
    upgradeAnchor = selectorFor(chosen.top) ? chosen.top : chosen.button;
    upgrade = { bg: rgb(chosen.fill), fg: rgb(chosen.fg), selector, shells: [] };
    upgradeFresh = true;
  }

  // An element by its tag and classes, as a selector.
  const kindOf = (element) => element.tagName.toLowerCase() + [...element.classList].map((name) => `.${CSS.escape(name)}`).join('');

  // Everything hidden for the Upgrade button: the button and its shells.
  const hiddenForUpgrade = new Set();

  function hide(element) {
    hiddenForUpgrade.add(element);
    if (!element.hasAttribute(HIDE)) element.setAttribute(HIDE, '');
    // The stylesheet's rule for gmt-hide does not reach into a shadow tree.
    if (element.getRootNode() !== document) element.style.setProperty('display', 'none', 'important');
  }

  function showAll() {
    for (const element of [...hiddenForUpgrade, ...document.querySelectorAll(`[${HIDE}]`)]) {
      element.removeAttribute(HIDE);
      if (element.getRootNode() !== document) element.style.removeProperty('display');
    }
    hiddenForUpgrade.clear();
  }

  const takesRoom = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };

  // With the button hidden, what was wrapped around it can still take up
  // room: a width, a margin, or padding of its own. Each element up from the
  // button that is no bigger than a button's surroundings and now shows
  // nothing else is hidden too. Returns the ones hidden this time.
  function collapseShells(from) {
    const shells = [];
    let inner = from;
    for (let depth = 0; depth < 5; depth += 1) {
      const outer = outOf(inner);
      if (!outer || outer === document.body || outer === root) break;
      // Hidden already, by this or by the rule made from last time.
      if (!outer.getClientRects().length) break;
      const box = outer.getBoundingClientRect();
      if (box.width > 320 || box.height > 80) break;
      const beside = inner.parentNode;
      if ([...beside.children].some((child) => child !== inner && takesRoom(child))) break;
      if ([...beside.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())) break;
      hide(outer);
      shells.push(outer);
      inner = outer;
    }
    return shells;
  }

  function tendUpgrade() {
    if (!hideUpgrade) {
      showAll();
      return;
    }
    // Gmail's theme changed and the button's colours with it: show it, and
    // find it again for its new colours.
    if (upgradeEl && upgradeEl.isConnected && !stillUpgrade(upgradeEl)) {
      showAll();
      upgradeEl = null;
      upgrade.selector = '';
      upgrade.shells = [];
      saveUpgrade();
      setEarlyHide();
      upgradeLookedAt = -Infinity;
      return;
    }
    for (const element of hiddenForUpgrade) if (!element.isConnected) hiddenForUpgrade.delete(element);
    findUpgrade();
    if (!upgradeEl) return;
    hide(upgradeEl);
    const shells = collapseShells(upgradeEl);
    if (shells.length) logUpgrade(`hid ${shells.length} of what was around it`);
    if (!shells.length && !upgradeFresh) return;
    upgradeFresh = false;
    // Remember what was hidden, as the line of elements from the one the
    // selector picks out up to the outermost shell.
    const outermost = [...hiddenForUpgrade].find((element) => !hiddenForUpgrade.has(outOf(element)) && element.isConnected);
    const line = [];
    if (upgrade.selector && upgradeAnchor && outermost && outermost.contains(upgradeAnchor)) {
      for (let e = upgradeAnchor; e !== outermost && e.parentElement && line.length < 8;) {
        e = e.parentElement;
        line.push(kindOf(e));
      }
    }
    upgrade.shells = line;
    upgradeReport.shellsHidden = [...hiddenForUpgrade].filter((element) => element !== upgradeEl).map(describe);
    saveUpgrade();
    setEarlyHide();
  }

  // The button's surroundings, for working out what still takes up room
  // once it is hidden: each element up from it with its size and the styles
  // that give it one, and its children's sizes. No text.
  function describeAround(element) {
    const out = [];
    const size = (e) => {
      const box = e.getBoundingClientRect();
      return `${Math.round(box.width)}x${Math.round(box.height)}@${Math.round(box.left)},${Math.round(box.top)}`;
    };
    for (let e = element; e && e !== document.body && e !== root && out.length < 8; e = outOf(e)) {
      const style = getComputedStyle(e);
      out.push({
        el: describe(e),
        box: size(e),
        display: style.display,
        width: `${style.width} min ${style.minWidth}`,
        margin: `${style.marginLeft} ${style.marginRight}`,
        padding: `${style.paddingLeft} ${style.paddingRight}`,
        flex: `${style.flexGrow} ${style.flexShrink} ${style.flexBasis}`,
        layout: `${style.justifyContent} gap ${style.columnGap}`,
        inline: (e.getAttribute('style') || '').slice(0, 120),
        hiddenByUs: e.hasAttribute(HIDE),
        children: [...e.children].slice(0, 10).map((child) => `${describe(child).slice(0, 40)} ${size(child)}`),
      });
    }
    return out;
  }

  // What is in the top bar, for working out why a button was or was not
  // taken for the Upgrade button: tags, classes, sizes, and colours of
  // whatever is the size of a button there. No text, labels, or addresses.
  function surveyTopBar() {
    const seen = new Set();
    const out = [];
    const paints = (style) => `${style.backgroundColor}${style.backgroundImage === 'none' ? '' : ` ${style.backgroundImage.slice(0, 70)}`}`;
    for (const y of TOP_BAR_ROWS) {
      for (let x = 8; x < window.innerWidth - 4; x += 24) {
        let depth = 0;
        for (let e = deepHit(x, y); e && e !== document.body && e !== root && depth < 8; e = outOf(e), depth += 1) {
          if (seen.has(e)) continue;
          seen.add(e);
          const box = e.getBoundingClientRect();
          if (box.width < 28 || box.width > 320 || box.height < 20 || box.height > 70 || out.length >= 70) continue;
          const style = getComputedStyle(e);
          const entry = {
            el: `${e.tagName}.${String(e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className).slice(0, 70)}`,
            role: e.getAttribute('role'),
            box: [box.left, box.top, box.width, box.height].map(Math.round),
            bg: paints(style),
            color: style.color,
            textLength: textOf(e).length,
            children: e.childElementCount,
          };
          for (const pseudo of ['::before', '::after']) {
            const extra = getComputedStyle(e, pseudo);
            if (extra.content !== 'none') entry[pseudo] = `${paints(extra)} ${extra.width} x ${extra.height}`;
          }
          if (e.getRootNode() !== document) entry.inShadowTree = true;
          if (e.openOrClosedShadowRoot || e.shadowRoot) entry.hasShadowTree = true;
          if (e.tagName === 'IFRAME') entry.frame = true;
          if (e.hasAttribute('href')) entry.linksTo = (/^https?:\/\/([^/?#]+)/.exec(e.getAttribute('href')) || [])[1] || 'same site';
          const found = upgradeAround(e);
          if (found && found.button === e) entry.candidate = found.hinted ? 'named' : 'by look';
          if (e.hasAttribute(HIDE)) entry.hiddenByUs = true;
          out.push(entry);
        }
      }
    }
    return out;
  }

  let filterHolder = null;
  let filterMatrix = null;

  // The Compose button is drawn in two colours, a surface and what is on it.
  // This builds a filter that turns the first into the Upgrade button's
  // background and the second into its text colour, whatever element paints
  // them: every pixel is reduced to its brightness, and that brightness is
  // placed on the line between the two new colours. Anything faint around
  // the button, its shadow, is dropped, as it would come out as a pale glow.
  function setComposeFilter(found) {
    const pill = found.pill || [255, 255, 255, 1];
    const text = textColour(found.button) || [31, 31, 31, 1];
    const grey = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
    let surface = grey(pill);
    let ink = grey(text);
    if (Math.abs(surface - ink) < 0.25) {
      surface = 1;
      ink = 0.12;
    }
    const rows = [0, 1, 2].map((k) => {
      const slope = (upgrade.bg[k] - upgrade.fg[k]) / 255 / (surface - ink);
      const offset = upgrade.fg[k] / 255 - slope * ink;
      return [slope * 0.2126, slope * 0.7152, slope * 0.0722, 0, offset].map((n) => n.toFixed(4)).join(' ');
    });
    const values = `${rows.join(' ')} 0 0 0 4 -3`;
    if (!filterHolder) {
      filterHolder = document.createElementNS(SVG, 'svg');
      filterHolder.setAttribute('aria-hidden', 'true');
      filterHolder.setAttribute('width', '0');
      filterHolder.setAttribute('height', '0');
      filterHolder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
      const filter = document.createElementNS(SVG, 'filter');
      filter.id = FILTER_ID;
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      filterMatrix = document.createElementNS(SVG, 'feColorMatrix');
      filterMatrix.setAttribute('type', 'matrix');
      filter.append(filterMatrix);
      filterHolder.append(filter);
    }
    if (filterMatrix.getAttribute('values') !== values) filterMatrix.setAttribute('values', values);
    if (!filterHolder.isConnected) root.append(filterHolder);
  }

  // Darkens the Compose button on a dark Gmail, and on any theme gives it
  // the Upgrade button's colours once those are known.
  function tendComposeButton() {
    const dark = wanted();
    const restyle = hideUpgrade && Boolean(upgrade);
    const found = dark || restyle ? findComposeButton() : null;
    for (const element of document.querySelectorAll(`[${AS}]`)) {
      if (!restyle || !found || element !== found.top) element.removeAttribute(AS);
    }
    if (!found) return;
    const marked = found.top.getAttribute(MARK) === 'button';
    if (dark && !marked) found.top.setAttribute(MARK, 'button');
    if (!dark && marked) found.top.removeAttribute(MARK);
    if (!restyle) return;
    setComposeFilter(found);
    if (!found.top.hasAttribute(AS)) found.top.setAttribute(AS, '');
  }

  // --- pop-ups ---------------------------------------------------------------

  // Gmail floats its lists of suggestions, menus, and dialogs over the page,
  // outside the window they belong to, and leaves them white in its dark
  // theme. A pop-up is recognised by what it is rather than by name: an
  // element positioned out of the flow of the page, smaller than the window,
  // that itself paints something light, and that holds no message, message
  // list, or compose box.
  const NOT_A_POPUP = `${ROW}, ${BODY}, ${EDITOR}, [${MARK}]`;
  const popupReport = [];

  // Whether `hit` shows a light surface painted by `top` or something in it.
  // What is behind `top` does not count.
  function paintedLight(hit, top) {
    const layers = [];
    for (let e = hit; e; e = e === top ? null : e.parentElement) {
      const c = parseColor(getComputedStyle(e).backgroundColor);
      if (c && c[3] > 0.05) {
        layers.push(c);
        if (c[3] >= 0.95) break;
      }
    }
    if (!layers.length) return false;
    let out = [0, 0, 0, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) out = over(layers[i], out);
    return luminance(out) > 0.5;
  }

  // Whether an element is on screen and light at two of three places in it.
  function showsLight(element, box) {
    let light = 0;
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.3], [0.75, 0.7]]) {
      const x = box.left + box.width * fx;
      const y = box.top + box.height * fy;
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && element.contains(hit) && paintedLight(hit, element)) light += 1;
    }
    return light >= 2;
  }

  // Told when a floating element that is hidden for now is shown: Gmail
  // builds some pop-ups once and only switches them on and off.
  const shownWatched = new WeakSet();
  const shownObserver = new MutationObserver((records) => {
    for (const record of records) lookForPopups(record.target);
  });

  function watchForShowing(element) {
    if (shownWatched.has(element)) return;
    shownWatched.add(element);
    shownObserver.observe(element, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }

  // The pop-up `start` is in or is, if any: the outermost floating element
  // around it that fits the description.
  function popupAround(start) {
    if (!start || !start.isConnected || start.closest(ROW)) return null;
    const floating = [];
    for (let e = start; e && e !== document.body && e !== root; e = e.parentElement) {
      if (e.hasAttribute(MARK)) return null;
      const parent = e.parentElement;
      if (parent && parent.getAttribute(MARK) === 'path') return null;
      const position = getComputedStyle(e).position;
      if (position === 'absolute' || position === 'fixed') floating.push(e);
    }
    for (let i = floating.length - 1; i >= 0; i -= 1) {
      const element = floating[i];
      const box = element.getBoundingClientRect();
      if (box.width < 60 || box.height < 24) {
        watchForShowing(element);
        continue;
      }
      if (coversWindow(box) || element.querySelector(NOT_A_POPUP)) continue;
      if (showsLight(element, box)) return element;
    }
    return null;
  }

  function adoptPopup(start) {
    const found = popupAround(start);
    if (!found) return false;
    found.setAttribute(MARK, 'island');
    found.setAttribute(FLOAT, '');
    stats.popups += 1;
    const box = found.getBoundingClientRect();
    popupReport.unshift(`${describe(found)} ${Math.round(box.width)}x${Math.round(box.height)}`);
    popupReport.length = Math.min(popupReport.length, 5);
    return true;
  }

  // Where the pointer last went down or up: menus open there.
  let pointer = null;

  // Looks for pop-ups without being told where: near the top of the page's
  // tree, where Gmail keeps them, then next to the box being typed in and
  // under the pointer.
  function sweepPopups() {
    // One that is showing but no longer light has been restyled by Gmail.
    for (const element of document.querySelectorAll(`[${FLOAT}]`)) {
      const box = element.getBoundingClientRect();
      if (box.width < 60 || box.height < 24 || showsLight(element, box)) continue;
      const middle = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (!middle || !element.contains(middle) || paintedLight(middle, element)) continue;
      element.removeAttribute(MARK);
      element.removeAttribute(FLOAT);
    }
    if (!document.body) return;
    const queue = [[document.body, 0]];
    for (let looked = 0; queue.length && looked < 150;) {
      const [node, depth] = queue.shift();
      for (const child of node.children) {
        looked += 1;
        if (child.hasAttribute(MARK) || SKIPPED.has(child.tagName)) continue;
        const position = getComputedStyle(child).position;
        if (position === 'absolute' || position === 'fixed') {
          if (adoptPopup(child)) continue;
          watchForShowing(child);
        }
        if (depth < 2 && child.children.length <= 40) queue.push([child, depth + 1]);
      }
    }
    const points = [];
    const active = document.activeElement;
    if (active && active !== document.body && active.getClientRects().length) {
      const box = active.getBoundingClientRect();
      points.push([box.left + 24, box.bottom + 14], [box.left + 24, box.bottom + 48], [box.left + 24, box.top - 14]);
    }
    if (pointer) points.push(pointer, [pointer[0] + 12, pointer[1] + 16]);
    for (const [x, y] of points) {
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
      adoptPopup(document.elementFromPoint(x, y));
    }
  }

  const popupStarts = new Set();
  let popupFrame = 0;
  let sweepWanted = false;

  // Asks for a look for pop-ups just before the next paint: at `start`, or
  // everywhere if there is none. Waiting for that moment costs nothing, as
  // the browser has to work the styles out then anyway, and a pop-up that
  // has just appeared is never painted white first.
  function lookForPopups(start) {
    if (start && popupStarts.size < 40) popupStarts.add(start);
    else sweepWanted = true;
    if (popupFrame) return;
    popupFrame = requestAnimationFrame(() => {
      popupFrame = 0;
      const starts = [...popupStarts];
      popupStarts.clear();
      const sweep = sweepWanted;
      sweepWanted = false;
      // Only over a dark Gmail: on a light one a light pop-up is in keeping.
      if (!wanted() || !gmailIsDark()) return;
      for (const element of starts) adoptPopup(element);
      if (sweep) sweepPopups();
    });
  }

  // Typing and clicking are what open pop-ups. Some arrive a moment later,
  // once Gmail has fetched what goes in them.
  const laterLooks = new Set();

  function lookAfterInput() {
    if (mode === 'off') return;
    lookForPopups(null);
    for (const delay of [120, 400, 1000]) {
      if (laterLooks.has(delay)) continue;
      laterLooks.add(delay);
      setTimeout(() => {
        laterLooks.delete(delay);
        lookForPopups(null);
      }, delay);
    }
  }

  function undoAll() {
    for (const element of document.querySelectorAll(`[${MARK}]`)) {
      element.removeAttribute(FLOAT);
      const kind = element.getAttribute(MARK);
      if (kind === 'path') unmarkPath(element);
      else {
        if (kind === 'body') clearBody(element);
        bodies.delete(element);
        element.removeAttribute(MARK);
      }
    }
  }

  // A message or compose window that is there before Gmail's theme is would
  // otherwise stay white until the next look every 5 s.
  let themeTimer = 0;
  function awaitTheme() {
    if (themeTimer || mode !== 'auto' || performance.now() > LOADING_MS) return;
    if (!document.querySelector(`${BODY}, ${EDITOR}`)) return;
    themeTimer = setTimeout(() => {
      themeTimer = 0;
      if (document.visibilityState === 'visible' && wanted()) scan();
      else awaitTheme();
    }, LOADING_LOOK_MS);
  }

  function scan() {
    tendUpgrade();
    if (!wanted()) {
      awaitTheme();
      if (document.querySelector(`[${MARK}]`)) undoAll();
      tendComposeButton();
      return;
    }
    const lists = listAncestors();
    // A darkened pane that has lost its message, or gained the message list,
    // is no longer what it was when it was marked: start again.
    for (const element of document.querySelectorAll(`[${MARK}="path"]`)) {
      if (lists.has(element) || !element.querySelector(BODY)) {
        undoAll();
        break;
      }
    }
    for (const body of document.querySelectorAll(BODY)) {
      if (bodies.has(body)) continue;
      // Marked, but not by this script: a copy Gmail made of a message that
      // was. Its marks say nothing about its content.
      if (body.hasAttribute(MARK)) {
        clearBody(body);
        body.removeAttribute(MARK);
      }
      adoptBody(body, lists);
    }
    for (const editor of document.querySelectorAll(EDITOR)) adoptEditor(editor);
    tendComposeButton();
    lookForPopups(null);
  }

  // Runs before the browser paints what Gmail has just inserted, so a message
  // is never seen white first.
  const observer = new MutationObserver((records) => {
    if (mode === 'off') return;
    let look = false;
    let restyled = false;
    const changed = new Set();
    for (const record of records) {
      const target = record.target;
      const body = target.nodeType === 1 ? target.closest(`[${MARK}="body"]`) : null;
      if (body) {
        changed.add(body);
        continue;
      }
      for (const list of [record.addedNodes, record.removedNodes]) {
        for (const node of list) {
          if (node.nodeType !== 1 || ownSheets.has(node)) continue;
          if (node.tagName === 'STYLE' || node.tagName === 'LINK') restyled = true;
          else if (!look && (node.matches(WATCHED) || node.querySelector(WATCHED))) look = true;
        }
      }
      // Something new outside what is already dark may be a pop-up, or
      // another row in one.
      const first = [...record.addedNodes].find((node) => node.nodeType === 1 && !SKIPPED.has(node.tagName));
      if (first && !popupStarts.has(first) && !isDarkened(first) && !first.closest(ROW)) lookForPopups(first);
    }
    // Gmail filled in more of a message, e.g. after "display images".
    for (const body of changed) {
      redo(body, true);
      watchForRestyle(body);
    }
    if (look) scan();
    // A stylesheet came or went: colours anywhere may be about to change.
    if (restyled) for (const body of document.querySelectorAll(`[${MARK}="body"]`)) watchForRestyle(body);
  });

  function start() {
    setEarlyHide();
    flushRules(document);
    observer.observe(root, { childList: true, subtree: true });
    scan();
  }

  document.addEventListener('gmt:settings', (event) => {
    const next = normalize(parseJSON(event.detail));
    if (next.darkMail === mode && next.hideUpgrade === hideUpgrade) return;
    mode = next.darkMail;
    hideUpgrade = next.hideUpgrade;
    setEarlyHide();
    themeCheckedAt = -Infinity;
    scan();
  });

  // Gmail can change theme without a reload, and can show a compose box it
  // had built earlier without adding anything to the page.
  setInterval(() => {
    if ((mode !== 'off' || hideUpgrade) && document.visibilityState === 'visible') scan();
  }, 5000);

  // The top bar and the Compose button are drawn some way into loading, and
  // nothing announces them. For the first half minute, look twice a second
  // until both are dealt with.
  let earlyLooks = 0;
  const earlyTimer = setInterval(() => {
    earlyLooks += 1;
    if (earlyLooks >= 60) clearInterval(earlyTimer);
    if (!hideUpgrade || document.visibilityState !== 'visible') return;
    // Also once it is found: what is wrapped around the button can be given
    // its size a moment after the button itself appears.
    tendUpgrade();
    if (!document.querySelector(`[${AS}]`)) tendComposeButton();
  }, 500);

  document.addEventListener('focusin', (event) => {
    if (mode === 'off' || !(event.target instanceof Element)) return;
    const editor = event.target.closest(EDITOR);
    if (editor && wanted()) adoptEditor(editor);
    lookAfterInput();
  }, true);

  for (const type of ['input', 'keyup']) document.addEventListener(type, lookAfterInput, true);
  for (const type of ['pointerdown', 'pointerup', 'contextmenu']) {
    document.addEventListener(type, (event) => {
      pointer = [event.clientX, event.clientY];
      lookAfterInput();
    }, true);
  }

  start();

  // What a large light area inside a darkened message would look like to a
  // reader: something this script missed.
  function lightAreas(body) {
    const whole = body.getBoundingClientRect();
    let count = 0;
    for (const element of [...body.querySelectorAll('*')].slice(0, 1500)) {
      const bg = parseColor(getComputedStyle(element).backgroundColor);
      if (!bg || bg[3] < 0.5 || luminance(bg) <= 0.5) continue;
      const box = element.getBoundingClientRect();
      if (box.width * box.height > whole.width * whole.height * 0.05) count += 1;
    }
    return count;
  }

  // For the popup's readout, by way of content.js. The detail is about
  // structure only: element names, class names, and sizes, never mail text.
  globalThis.GMT_DARK = () => {
    for (const key of ['elements', 'shadowTrees', 'framesRead', 'framesClosed']) stats[key] = 0;
    const messages = [];
    for (const body of document.querySelectorAll(BODY)) {
      const record = bodies.get(body);
      if (record) {
        stats.elements += record.elements;
        stats.shadowTrees += record.shadow;
        stats.framesRead += record.read;
        stats.framesClosed += record.closed;
      }
      messages.push({
        mark: body.getAttribute(MARK),
        ours: Boolean(record),
        runs: record ? record.runs : 0,
        elements: body.getElementsByTagName('*').length,
        recoloured: body.querySelectorAll('.gmtx').length,
        shown: body.getClientRects().length > 0,
        lightAreas: lightAreas(body),
        children: [...body.children].slice(0, 6).map((child) => `${child.tagName}.${child.className}`.slice(0, 60)),
        frames: [...body.querySelectorAll('iframe')].map((frame) => {
          let host = 'none';
          try {
            host = frame.src ? new URL(frame.src).host : (frame.hasAttribute('srcdoc') ? 'srcdoc' : 'none');
          } catch {
            host = 'unreadable';
          }
          return { host, readable: Boolean(innerTree(frame)), sandbox: frame.getAttribute('sandbox') };
        }),
        // Frames Gmail put next to the message rather than in it.
        framesNearby: body.parentElement && body.parentElement.parentElement
          ? body.parentElement.parentElement.querySelectorAll('iframe').length : 0,
      });
    }
    return {
      mode,
      gmailDark: mode === 'auto' ? gmailIsDark() : null,
      active: Boolean(document.querySelector(`[${MARK}]`)),
      ...stats,
      composeButton: Boolean(document.querySelector(`[${MARK}="button"]`)),
      upgrade: {
        on: hideUpgrade,
        hidden: Boolean(upgradeEl && upgradeEl.isConnected && upgradeEl.hasAttribute(HIDE)),
        coloursKnown: Boolean(upgrade),
        remembered: Boolean(upgrade && upgrade.selector),
        foundBy: upgradeReport.by,
        candidates: upgradeReport.candidates,
        composeStyled: Boolean(document.querySelector(`[${AS}]`)),
        colours: upgrade ? { background: upgrade.bg, text: upgrade.fg } : null,
        shellsRemembered: upgrade ? upgrade.shells : null,
        shellsHidden: upgradeReport.shellsHidden || null,
        // Its surroundings when it was found, and as they are now.
        log: upgradeReport.log,
        before: upgradeReport.before || null,
        now: upgradeEl && upgradeEl.isConnected ? describeAround(upgradeEl) : null,
      },
      detail: { messages, compose: lastCompose, button: buttonReport, popups: popupReport, topBar: surveyTopBar() },
    };
  };
})();
