// Sync trace recorder.
//
// Runs in Gmail's own JavaScript world, before page.js. Dormant unless a
// recording was started from the popup (localStorage 'gmt:record' is '1' when
// the page loads), in which case it records how Gmail schedules and sends its
// requests: timers and where they were set, requests and what led to them,
// what Gmail's close handler says over time, and what happens during unload.
//
// It records structure, never content: no request or response text, no page
// text, no typed characters. Bodies are reduced to a skeleton of types and
// lengths; long URL parts are replaced by their length.
(() => {
  'use strict';

  if (window.top !== window) return;

  const RECORD_KEY = 'gmt:record';
  const TRACE_KEY = 'gmt:trace';

  let recording = false;
  try {
    recording = localStorage.getItem(RECORD_KEY) === '1';
  } catch {
    // Storage blocked: no recording.
  }

  // What page.js talks to. It takes the reference and deletes the global.
  const hub = {
    on: recording,
    note() { return null; },
    stack() { return undefined; },
    setProbe() {},
  };
  Object.defineProperty(window, '__gmtTrace', { value: hub, configurable: true });
  if (!recording) return;

  const MAX_EVENTS = 12000;
  // Timers shorter than this only pass their cause along; they are not listed.
  const TIMER_MIN_MS = 100;
  const STACK_FRAMES = 30;
  const SKELETON_CHARS = 3000;
  // Gmail counts and logs every time its close check runs, so not too often.
  const PROBE_EVERY_MS = 1000;
  // Kinds dropped first once the trace is full.
  const BULKY = new Set(['timer', 'interval', 'idle', 'input']);

  const native = {
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    setInterval: window.setInterval,
    clearInterval: window.clearInterval,
    requestAnimationFrame: window.requestAnimationFrame,
    requestIdleCallback: window.requestIdleCallback,
    queueMicrotask: window.queueMicrotask,
    fetch: window.fetch,
    then: Promise.prototype.then,
    windowAdd: window.addEventListener,
    documentAdd: document.addEventListener,
  };

  const startedAt = Date.now();
  const events = [];
  let dropped = 0;
  let ids = 0;
  // Id of the timer, request, or input whose callback is running now; 0 if unknown.
  let cause = 0;
  // Set while a real unload step is being dispatched.
  let phase = '';
  // Set while Gmail's close handler is being asked by the recorder itself.
  let probing = false;

  const now = () => Math.round(performance.now() * 10) / 10;

  // --- compact tables ------------------------------------------------------

  function table() {
    const list = [];
    const index = new Map();
    return {
      list,
      add(value) {
        let position = index.get(value);
        if (position === undefined) {
          position = list.length;
          list.push(value);
          index.set(value, position);
        }
        return position;
      },
    };
  }

  const urls = table();
  const stacks = table();

  // Script URLs are kept whole so the code can be fetched and read, except for
  // long query values, which can identify an account.
  function addUrl(raw) {
    const cut = raw.indexOf('?');
    if (cut < 0) return urls.add(raw);
    const query = raw
      .slice(cut + 1)
      .split('&')
      .map((pair) => {
        const [key, value = ''] = pair.split('=');
        return `${key}=${/^[\w.-]{0,12}$/.test(value) ? value : `<${value.length}>`}`;
      })
      .join('&');
    return urls.add(`${raw.slice(0, cut)}?${query}`);
  }

  // --- events --------------------------------------------------------------

  function note(kind, data) {
    if (events.length >= MAX_EVENTS && BULKY.has(kind)) {
      dropped += 1;
      return null;
    }
    const event = { k: kind, t: now(), ...data };
    if (cause && event.c === undefined) event.c = cause;
    if (probing) event.inProbe = true;
    if (phase) event.phase = phase;
    events.push(event);
    return event;
  }

  const FRAME = /(https?:\/\/[^\s)]+?):(\d+):(\d+)\)?$/;

  // The current call stack, without this extension's own frames, as an index
  // into the stacks table. Frames read "function@urlIndex:line:column".
  function stack() {
    const lines = String(new Error().stack || '').split('\n');
    const frames = [];
    for (const line of lines) {
      if (line.includes('-extension://')) continue;
      const match = FRAME.exec(line.trim());
      if (!match) continue;
      const text = line.trim();
      let name = '';
      const at = text.indexOf('@');
      if (at >= 0 && at < text.indexOf(match[1])) name = text.slice(0, at);
      else if (text.startsWith('at ')) name = text.slice(3, text.indexOf(match[1])).replace(/[\s(]+$/, '');
      frames.push(`${name.slice(0, 80)}@${addUrl(match[1])}:${match[2]}:${match[3]}`);
      if (frames.length >= STACK_FRAMES) break;
    }
    return frames.length ? stacks.add(frames.join(' < ')) : undefined;
  }

  function run(id, fn, self, args) {
    const previous = cause;
    cause = id;
    try {
      return fn.apply(self, args);
    } finally {
      cause = previous;
    }
  }

  function carrying(id, fn) {
    return function () {
      return run(id, fn, this, arguments);
    };
  }

  function source(fn, limit) {
    try {
      const target = typeof fn === 'function' ? fn : fn.handleEvent;
      return Function.prototype.toString.call(target).slice(0, limit);
    } catch {
      return '';
    }
  }

  // --- timers --------------------------------------------------------------

  const liveTimers = new Map();

  function wrapTimer(kind, nativeSet) {
    return function (handler, delay, ...rest) {
      if (typeof handler !== 'function') return nativeSet.call(window, handler, delay, ...rest);
      const ms = Number(delay) || 0;
      const parent = cause;
      const record = ms >= TIMER_MIN_MS || kind === 'interval'
        ? note(kind, { id: ++ids, d: ms, s: stack() })
        : null;
      const timerId = nativeSet.call(window, function () {
        if (!record) return run(parent, handler, this, arguments);
        if (kind === 'timer') {
          liveTimers.delete(timerId);
          record.ran = now();
        } else {
          record.runs = (record.runs || 0) + 1;
        }
        return run(record.id, handler, this, arguments);
      }, delay, ...rest);
      if (record) liveTimers.set(timerId, record);
      return timerId;
    };
  }

  function wrapClear(nativeClear) {
    return function (timerId) {
      const record = liveTimers.get(timerId);
      if (record) {
        record.cleared = now();
        liveTimers.delete(timerId);
      }
      return nativeClear.call(window, timerId);
    };
  }

  window.setTimeout = wrapTimer('timer', native.setTimeout);
  window.setInterval = wrapTimer('interval', native.setInterval);
  window.clearTimeout = wrapClear(native.clearTimeout);
  window.clearInterval = wrapClear(native.clearInterval);

  window.requestAnimationFrame = function (callback) {
    const wrapped = typeof callback === 'function' ? carrying(cause, callback) : callback;
    return native.requestAnimationFrame.call(window, wrapped);
  };

  if (native.requestIdleCallback) {
    window.requestIdleCallback = function (callback, options) {
      if (typeof callback !== 'function') return native.requestIdleCallback.call(window, callback, options);
      const record = note('idle', { id: ++ids, d: options && options.timeout, s: stack() });
      const id = record ? record.id : cause;
      return native.requestIdleCallback.call(window, function () {
        if (record) record.ran = now();
        return run(id, callback, this, arguments);
      }, options);
    };
  }

  if (native.queueMicrotask) {
    window.queueMicrotask = function (callback) {
      const wrapped = typeof callback === 'function' ? carrying(cause, callback) : callback;
      return native.queueMicrotask.call(window, wrapped);
    };
  }

  // Promise reactions keep the cause that was current when they were attached.
  Promise.prototype.then = function (onFulfilled, onRejected) {
    if (!cause) return native.then.call(this, onFulfilled, onRejected);
    return native.then.call(
      this,
      typeof onFulfilled === 'function' ? carrying(cause, onFulfilled) : onFulfilled,
      typeof onRejected === 'function' ? carrying(cause, onRejected) : onRejected
    );
  };

  // --- requests ------------------------------------------------------------

  function describeUrl(raw) {
    try {
      const url = new URL(String(raw), location.href);
      const path = url.pathname
        .split('/')
        .map((part) => (part.length > 24 ? `<${part.length}>` : part))
        .join('/');
      const query = [...url.searchParams]
        .map(([key, value]) => `${key.slice(0, 24)}=${/^[\w.-]{0,12}$/.test(value) ? value : `<${value.length}>`}`)
        .join('&');
      return { o: url.origin === location.origin ? '' : url.host, p: path, q: query || undefined };
    } catch {
      return { p: '<unparsed>' };
    }
  }

  function isSync(described) {
    return described.o === '' && typeof described.p === 'string' && described.p.startsWith('/sync/');
  }

  // Types and lengths only: "s12" is a 12-character string, "n" a number that
  // is not a small integer, "k9" a 9-character key.
  function skeleton(value, depth) {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') return `s${value.length}`;
    if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 1000 ? value : 'n';
    if (depth > 8) return '…';
    if (Array.isArray(value)) {
      const head = value.slice(0, 12).map((item) => skeleton(item, depth + 1));
      if (value.length > 12) head.push(`+${value.length - 12}`);
      return head;
    }
    if (typeof value === 'object') {
      const out = {};
      let count = 0;
      for (const [key, item] of Object.entries(value)) {
        if (count++ >= 24) {
          out['+'] = Object.keys(value).length - 24;
          break;
        }
        out[key.length <= 4 ? key : `k${key.length}#${count}`] = skeleton(item, depth + 1);
      }
      return out;
    }
    return typeof value;
  }

  function skeletonOfText(text) {
    if (text.length > 200000) return undefined;
    try {
      // Google's JSON responses start with an anti-hijacking prefix.
      const json = text.replace(/^\)\]\}'\n?/, '');
      return JSON.stringify(skeleton(JSON.parse(json), 0)).slice(0, SKELETON_CHARS);
    } catch {
      return undefined;
    }
  }

  function describeBody(body, detailed) {
    if (body == null) return { len: 0 };
    if (typeof body === 'string') {
      return { len: body.length, sk: detailed ? skeletonOfText(body) : undefined };
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return { len: body.byteLength, bt: 'bytes' };
    if (typeof Blob !== 'undefined' && body instanceof Blob) return { len: body.size, bt: 'blob' };
    return { bt: Object.prototype.toString.call(body).slice(8, -1) };
  }

  const xhr = XMLHttpRequest.prototype;
  const xhrNative = {
    open: xhr.open,
    send: xhr.send,
    setRequestHeader: xhr.setRequestHeader,
    add: xhr.addEventListener,
    remove: xhr.removeEventListener,
  };
  const xhrMeta = new WeakMap();

  xhr.open = function (method, url) {
    xhrMeta.set(this, { method: String(method).toUpperCase(), url, headers: [] });
    return xhrNative.open.apply(this, arguments);
  };

  xhr.setRequestHeader = function (name) {
    const meta = xhrMeta.get(this);
    if (meta) meta.headers.push(String(name).slice(0, 40));
    return xhrNative.setRequestHeader.apply(this, arguments);
  };

  xhr.send = function (body) {
    const meta = xhrMeta.get(this);
    if (meta) {
      const where = describeUrl(meta.url);
      const detailed = isSync(where);
      const record = note('req', {
        id: ++ids, via: 'xhr', m: meta.method, ...where, h: meta.headers,
        ...describeBody(body, detailed), s: stack(),
      });
      meta.record = record;
      if (record) {
        xhrNative.add.call(this, 'readystatechange', () => {
          if (this.readyState === 2) record.hdr = now();
        });
        xhrNative.add.call(this, 'loadend', () => {
          record.end = now();
          record.status = this.status;
          try {
            if (this.responseType === '' || this.responseType === 'text') {
              record.rlen = this.responseText.length;
              if (detailed) record.rsk = skeletonOfText(this.responseText);
            }
          } catch {
            // Response not readable as text.
          }
        });
      }
    }
    return xhrNative.send.apply(this, arguments);
  };

  // Callbacks of a request run with that request as their cause.
  function forRequest(listener) {
    return function () {
      const meta = xhrMeta.get(this);
      const id = meta && meta.record ? meta.record.id : cause;
      return run(id, listener, this, arguments);
    };
  }

  const xhrWrappers = new WeakMap();

  xhr.addEventListener = function (type, listener, options) {
    if (typeof listener !== 'function') return xhrNative.add.call(this, type, listener, options);
    let wrapper = xhrWrappers.get(listener);
    if (!wrapper) {
      wrapper = forRequest(listener);
      xhrWrappers.set(listener, wrapper);
    }
    return xhrNative.add.call(this, type, wrapper, options);
  };

  xhr.removeEventListener = function (type, listener, options) {
    return xhrNative.remove.call(this, type, xhrWrappers.get(listener) || listener, options);
  };

  const handlerOriginals = new WeakMap();

  function wrapHandlerProperty(owner, name) {
    const descriptor = owner && Object.getOwnPropertyDescriptor(owner, name);
    if (!descriptor || !descriptor.set || !descriptor.configurable) return;
    Object.defineProperty(owner, name, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        const current = descriptor.get.call(this);
        return handlerOriginals.get(current) || current;
      },
      set(handler) {
        if (typeof handler !== 'function') return descriptor.set.call(this, handler);
        const wrapper = forRequest(handler);
        handlerOriginals.set(wrapper, handler);
        return descriptor.set.call(this, wrapper);
      },
    });
  }

  wrapHandlerProperty(xhr, 'onreadystatechange');
  for (const name of ['onload', 'onloadend', 'onerror', 'onabort', 'ontimeout', 'onprogress']) {
    wrapHandlerProperty(window.XMLHttpRequestEventTarget && XMLHttpRequestEventTarget.prototype, name);
  }

  if (native.fetch) {
    window.fetch = function (input, init) {
      let record = null;
      try {
        const url = typeof input === 'string' || input instanceof URL ? input : input.url;
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const where = describeUrl(url);
        record = note('req', {
          id: ++ids, via: 'fetch', m: method, ...where,
          keepalive: Boolean((init && init.keepalive) || (input && input.keepalive)) || undefined,
          ...describeBody(init && init.body, isSync(where)), s: stack(),
        });
      } catch {
        // Unusual arguments: let the real fetch deal with them.
      }
      const promise = native.fetch.apply(this === undefined ? window : this, arguments);
      if (record) {
        native.then.call(
          promise,
          (response) => { record.hdr = now(); record.status = response.status; },
          (error) => { record.end = now(); record.err = String(error && error.name); }
        );
      }
      return promise;
    };
  }

  if (navigator.sendBeacon) {
    const nativeBeacon = Navigator.prototype.sendBeacon;
    Navigator.prototype.sendBeacon = function (url, data) {
      const where = describeUrl(url);
      note('req', { id: ++ids, via: 'beacon', m: 'POST', ...where, ...describeBody(data, isSync(where)), s: stack() });
      return nativeBeacon.apply(this, arguments);
    };
  }

  for (const name of ['WebSocket', 'EventSource']) {
    if (typeof window[name] !== 'function') continue;
    window[name] = new Proxy(window[name], {
      construct(target, args, newTarget) {
        note('socket', { type: name, ...describeUrl(args[0]), s: stack() });
        return Reflect.construct(target, args, newTarget);
      },
    });
  }

  // --- what Gmail listens for around closing ---------------------------------

  const LIFECYCLE = new Set([
    'pagehide', 'pageshow', 'unload', 'visibilitychange', 'freeze', 'blur', 'online', 'offline',
  ]);

  function recordListeners(target, label, nativeAdd) {
    Object.defineProperty(target, 'addEventListener', {
      configurable: true,
      writable: true,
      value: function addEventListener(type, listener, options) {
        const self = this == null ? target : this;
        if (self === target && LIFECYCLE.has(type) && listener) {
          note('listen', { on: label, type, src: source(listener, 800), s: stack() });
        }
        return nativeAdd.call(self, type, listener, options);
      },
    });
  }

  recordListeners(window, 'window', native.windowAdd);
  recordListeners(document, 'document', native.documentAdd);

  // --- input ---------------------------------------------------------------

  function describeElement(element) {
    const parts = [];
    for (let node = element, depth = 0; node && depth < 4; node = node.parentElement, depth += 1) {
      const role = node.getAttribute('role');
      const classes = [...node.classList].slice(0, 4).join('.');
      parts.push(node.tagName.toLowerCase() + (role ? `[${role}]` : '') + (classes ? `.${classes}` : ''));
    }
    return parts.join(' < ');
  }

  function onInput(event) {
    if (!event.isTrusted) return;
    const element = event.target instanceof Element ? event.target : null;
    if (element && element.closest('gmt-recorder')) return;
    const id = ++ids;
    const row = element && element.closest('tr.zA');
    let key;
    if (event.type === 'keydown') {
      // Named keys only; a typed character is recorded as "char".
      const name = event.key.length > 1 ? event.key : 'char';
      key = (event.ctrlKey ? 'Ctrl+' : '') + (event.altKey ? 'Alt+' : '') + (event.metaKey ? 'Meta+' : '') + name;
    }
    note('input', {
      id, c: 0, type: event.type, key,
      el: element ? describeElement(element) : undefined,
      row: row ? { unread: row.classList.contains('zE') } : undefined,
    });
    // Gmail's own listeners for this event run next, with it as their cause.
    cause = id;
    native.setTimeout.call(window, () => { if (cause === id) cause = 0; }, 0);
  }

  for (const type of ['pointerdown', 'pointerup', 'click', 'keydown']) {
    native.windowAdd.call(window, type, onInput, true);
  }

  // --- the real unload sequence ----------------------------------------------

  let previous = [];
  try {
    const stored = JSON.parse(localStorage.getItem(TRACE_KEY));
    if (stored && Array.isArray(stored.segments)) previous = stored.segments.slice(-3);
  } catch {
    // No earlier segment.
  }

  function segment() {
    return {
      startedAt,
      path: location.pathname,
      hash: location.hash.replace(/\/.*$/, '/…'),
      events,
      dropped,
      urls: urls.list,
      stacks: stacks.list,
    };
  }

  // Kept across a real close so the next page load can include it.
  function persist() {
    try {
      localStorage.setItem(TRACE_KEY, JSON.stringify({ segments: [...previous, segment()] }));
    } catch {
      // Too large for storage: only the live segment is saved from the panel.
    }
  }

  native.windowAdd.call(window, 'beforeunload', () => {
    phase = 'beforeunload';
    note('life', { type: 'beforeunload' });
    // Runs only if the page was not torn down straight away.
    native.setTimeout.call(window, () => {
      phase = '';
      note('life', { type: 'still here after beforeunload' });
      persist();
    }, 0);
  }, true);

  native.windowAdd.call(window, 'pagehide', (event) => {
    phase = 'pagehide';
    note('life', { type: 'pagehide', persisted: event.persisted });
    persist();
    native.setTimeout.call(window, persist, 0);
  }, true);

  native.windowAdd.call(window, 'unload', () => {
    phase = 'unload';
    note('life', { type: 'unload' });
    persist();
  }, true);

  native.documentAdd.call(document, 'visibilitychange', () => {
    note('life', { type: 'visibilitychange', state: document.visibilityState });
    if (document.visibilityState === 'hidden') persist();
  }, true);

  // --- Gmail's close handler, asked continuously ------------------------------

  let probe = null;
  let lastAnswer = '';
  let dirty = false;

  native.setInterval.call(window, () => {
    if (!probe) return;
    let answer;
    probing = true;
    try {
      answer = probe();
    } catch (error) {
      answer = { error: String(error).slice(0, 200) };
    }
    probing = false;
    const key = JSON.stringify(answer);
    if (key === lastAnswer) return;
    lastAnswer = key;
    dirty = Boolean(answer.wanted);
    const event = note('dirty', { wanted: answer.wanted, msg: answer.message, handlers: answer.count, err: answer.error });
    if (event) delete event.c;
  }, PROBE_EVERY_MS);

  // --- output --------------------------------------------------------------

  async function dump() {
    const scripts = performance
      .getEntriesByType('resource')
      .filter((entry) => entry.initiatorType === 'script' || /\.js(\?|$)/.test(entry.name))
      .map((entry) => ({ u: addUrl(entry.name), ms: Math.round(entry.duration), size: entry.transferSize }));
    let databases;
    try {
      databases = (await indexedDB.databases()).map((db) => String(db.name).replace(/[^@\s/]+@[^@\s/]+/g, '<address>'));
    } catch {
      databases = undefined;
    }
    const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
    const current = segment();
    return {
      format: 1,
      savedAt: Date.now(),
      userAgent: navigator.userAgent,
      online: navigator.onLine,
      serviceWorker: worker ? addUrl(worker.scriptURL) : null,
      databases,
      scripts,
      segments: [...previous, current],
    };
  }

  // Sync POSTs seen, and how many of them carried changes (a body whose
  // second element is set).
  function requestCounts() {
    let posts = 0;
    let writes = 0;
    for (const event of events) {
      if (event.k !== 'req' || event.m !== 'POST' || event.o !== '') continue;
      if (!String(event.p).startsWith('/sync/')) continue;
      posts += 1;
      if (/\/i\/s$/.test(event.p) && typeof event.sk === 'string' && !event.sk.startsWith('[null,null')
          && event.sk.startsWith('[null,')) writes += 1;
    }
    return { posts, writes };
  }

  // Harmless events Gmail listens for, sent on request from the panel to find
  // out whether any of them makes Gmail send a change it is sitting on.
  const NUDGES = {
    online: () => window.dispatchEvent(new Event('online')),
    focus: () => window.dispatchEvent(new Event('focus')),
    visibilitychange: () => document.dispatchEvent(new Event('visibilitychange')),
    pageshow: () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false })),
  };

  document.addEventListener('gmt:trace:nudge', (event) => {
    const name = String(event.detail);
    if (!NUDGES[name]) return;
    const marker = note('nudge', { name });
    if (marker) delete marker.c;
    try {
      NUDGES[name]();
    } catch (error) {
      if (marker) marker.err = String(error).slice(0, 200);
    }
  });

  // The panel in content.js asks through DOM events and gets JSON text back.
  document.addEventListener('gmt:trace:status', () => {
    const counts = requestCounts();
    const detail = JSON.stringify({
      events: events.length, dropped, syncPosts: counts.posts, writes: counts.writes, dirty,
      probing: Boolean(probe),
    });
    document.dispatchEvent(new CustomEvent('gmt:trace:status:reply', { detail }));
  });

  document.addEventListener('gmt:trace:dump', async () => {
    const detail = JSON.stringify(await dump());
    document.dispatchEvent(new CustomEvent('gmt:trace:dump:reply', { detail }));
  });

  hub.note = note;
  hub.stack = stack;
  hub.setProbe = (fn) => { probe = fn; };
})();
