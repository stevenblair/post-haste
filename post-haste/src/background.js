// Development loop. Does nothing unless dev.json in the extension folder says
// { "dev": true }.
//
//  - Reloads the extension from disk when dev.json's "build" number changes,
//    so edits to the files reach the browser without a visit to
//    about:debugging.
//  - Runs a self-test when dev.json's "run" number changes: it opens Gmail in
//    a window of its own, has content.js star one message and remove the star
//    again under each group of settings, saves the timings as a file in the
//    downloads folder, and closes the window. The "closed while sending"
//    phases also reload that page while a star change is on the wire, to see
//    whether the change survives. It opens no message, touches no compose
//    box, and records no mail text.
(() => {
  'use strict';

  const api = globalThis.browser ?? globalThis.chrome;
  const DEV_URL = api.runtime.getURL('dev.json');
  const ALARM = 'gmt-dev';
  // A self-test that has not finished by then is wound up as it stands.
  const SELF_TEST_LIMIT_MS = 10 * 60 * 1000;

  // Each phase runs under these settings. A 'close' phase reloads the page
  // twice along the way; the others are one load of Gmail each.
  const PHASES = [
    { name: 'Gmail as it is', settings: { fastSync: false, closePrompt: 'gmail' } },
    // The extra pairs of star clicks let page.js learn Gmail's send timer.
    { name: 'extension active', settings: { fastSync: true, closePrompt: 'smart' }, extraPairs: 5 },
    // 'gmail' leaves closing to Gmail, so nothing re-sends the change.
    { name: 'closed while sending, no hand-off', kind: 'close', settings: { fastSync: true, closePrompt: 'gmail' } },
    { name: 'closed while sending', kind: 'close', settings: { fastSync: true, closePrompt: 'smart' } },
    // These change nothing. They report what the dark-mode and button code
    // made of the page: once on a first load, once with what that remembered.
    { name: 'look at the page', kind: 'survey', settings: {} },
    { name: 'look at the page again', kind: 'survey', settings: {} },
  ];

  async function readDev() {
    try {
      const response = await fetch(DEV_URL, { cache: 'no-store' });
      return await response.json();
    } catch {
      return null;
    }
  }

  const get = async (key) => (await api.storage.local.get(key))[key];
  const set = (key, value) => api.storage.local.set({ [key]: value });

  // --- reloading on a new build ----------------------------------------------

  // The build this copy of the extension was loaded as. Stored, because the
  // background page is unloaded when idle and would otherwise forget.
  async function rememberBuild() {
    const dev = await readDev();
    if (dev && dev.dev) await set('devBuild', dev.build);
    return dev;
  }

  async function reloadIfNewBuild() {
    const dev = await readDev();
    if (!dev || !dev.dev) return;
    const loaded = await get('devBuild');
    if (loaded === undefined) await set('devBuild', dev.build);
    else if (dev.build !== loaded) api.runtime.reload();
  }

  // --- self-test -------------------------------------------------------------

  async function applySettings(original, override) {
    await set('settings', { ...(original || {}), ...override });
  }

  // Set while a self-test is being set up, so a page that says hello before
  // the set-up is recorded waits for it.
  let starting = null;

  function startSelfTest(dev) {
    starting = createSelfTest(dev).finally(() => { starting = null; });
    return starting;
  }

  const phaseNamed = (name) => PHASES.find((phase) => phase.name === name);

  async function createSelfTest(dev) {
    const original = await get('settings');
    // dev.json may name the phases to run; otherwise all of them, in order.
    const names = PHASES.map((phase) => phase.name).filter((name) => !dev.phases || dev.phases.includes(name));
    await applySettings(original, phaseNamed(names[0]).settings);
    const created = await api.windows.create({ url: dev.testUrl, focused: true, width: 1300, height: 900 });
    await set('selfTest', {
      run: dev.run,
      phase: 0,
      names,
      windowId: created.id,
      tabId: created.tabs[0].id,
      original: original || null,
      startedAt: Date.now(),
      results: [],
    });
  }

  const pause = (duration) => new Promise((resolve) => { setTimeout(resolve, duration); });

  // The test page is about to be reloaded or closed. Its changes have been
  // sent by now, so it must not stop to ask "Leave page?" with nobody there
  // to answer.
  async function silenceTestPage(state) {
    await applySettings(state.original, { closePrompt: 'never' });
    await pause(500);
  }

  async function finishSelfTest(state, note) {
    await api.storage.local.remove('selfTest');
    await set('devRun', state.run);
    await silenceTestPage(state);
    try {
      await api.windows.remove(state.windowId);
    } catch {
      // Already closed by hand.
    }
    if (state.original) await set('settings', state.original);
    else await api.storage.local.remove('settings');
    const report = {
      run: state.run,
      // Set only when the test stopped part-way through a 'close' phase.
      stoppedAt: state.checkpoint ? { phase: state.names[state.phase], stage: state.checkpoint.stage, result: state.checkpoint.result } : null,
      extension: api.runtime.getManifest().version,
      browser: navigator.userAgent,
      finishedAt: new Date().toISOString(),
      note: note || null,
      results: state.results,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    try {
      await api.downloads.download({
        url,
        filename: `post-haste/selftest-${state.run}.json`,
        conflictAction: 'overwrite',
        saveAs: false,
      });
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  }

  // Reloads the test page without a prompt, then puts the current phase's
  // settings back.
  async function reloadTestPage(state) {
    await silenceTestPage(state);
    await api.tabs.reload(state.tabId);
    await applySettings(state.original, phaseNamed(state.names[state.phase]).settings);
  }

  async function onResult(result) {
    const state = await get('selfTest');
    if (!state) return;
    state.results.push({ phase: state.names[state.phase], ...result });
    state.phase += 1;
    delete state.checkpoint;
    if (state.phase >= state.names.length) {
      await finishSelfTest(state);
      return;
    }
    await set('selfTest', state);
    await reloadTestPage(state);
  }

  // The test's own state, from the page running it.
  async function fromTestPage(sender) {
    const state = await get('selfTest');
    return state && sender.tab && sender.tab.id === state.tabId ? state : null;
  }

  async function checkSelfTest() {
    const dev = await readDev();
    if (!dev || !dev.dev) return;
    const state = await get('selfTest');
    if (state) {
      if (Date.now() - state.startedAt > SELF_TEST_LIMIT_MS) await finishSelfTest(state, 'timed out');
      return;
    }
    if (dev.autoTest && dev.run !== (await get('devRun'))) await startSelfTest(dev);
  }

  // --- wiring ----------------------------------------------------------------

  // Leaves a small file in the downloads folder saying which build is now
  // running, so whoever is editing the files can tell the reload happened.
  async function announceBuild(dev) {
    const text = JSON.stringify({ build: dev.build, extension: api.runtime.getManifest().version });
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    try {
      await api.downloads.download({
        url, filename: `post-haste/build-${dev.build}.json`, conflictAction: 'overwrite', saveAs: false,
      });
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  }

  api.runtime.onInstalled.addListener(async () => {
    const dev = await rememberBuild();
    if (dev && dev.dev) {
      api.alarms.create(ALARM, { periodInMinutes: 1 });
      await announceBuild(dev).catch(() => {});
      await checkSelfTest();
    } else {
      api.alarms.clear(ALARM);
    }
  });

  api.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== ALARM) return;
    await reloadIfNewBuild();
    await checkSelfTest();
  });

  api.runtime.onMessage.addListener((message, sender) => {
    if (!message || typeof message.type !== 'string') return undefined;
    if (message.type === 'gmt:dev:config') {
      return readDev().then((dev) => ({ dev: Boolean(dev && dev.dev) }));
    }
    if (message.type === 'gmt:dev:page') {
      return readDev().then((dev) => {
        if (!dev || !dev.dev) return null;
        const report = { build: dev.build, extension: api.runtime.getManifest().version, savedAt: new Date().toISOString(), ...message.report };
        const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        // Numbered, so that a second load of the page does not replace the
        // report of the first.
        return get('pageReports').then((count) => {
          const number = (count && count.build === dev.build ? count.number : 0) + 1;
          return set('pageReports', { build: dev.build, number }).then(() => api.downloads.download({
            url, filename: `post-haste/page-${dev.build}-${number}.json`, conflictAction: 'overwrite', saveAs: false,
          }));
        }).then(() => null);
      });
    }
    if (message.type === 'gmt:dev:tick') {
      return reloadIfNewBuild().then(checkSelfTest).then(() => null);
    }
    if (message.type === 'gmt:selftest:hello') {
      return Promise.resolve(starting).catch(() => {}).then(() => get('selfTest')).then((state) => {
        if (!state || !sender.tab || sender.tab.id !== state.tabId) return null;
        const phase = phaseNamed(state.names[state.phase]);
        return {
          phase: phase.name,
          kind: phase.kind || 'timing',
          starAtMs: 9000,
          watchMs: 45000,
          extraPairs: phase.extraPairs || 0,
          spacingMs: 3000,
          checkpoint: state.checkpoint || null,
        };
      });
    }
    if (message.type === 'gmt:selftest:checkpoint') {
      return fromTestPage(sender).then((state) => {
        if (!state) return null;
        state.checkpoint = message.checkpoint;
        return set('selfTest', state).then(() => null);
      });
    }
    if (message.type === 'gmt:selftest:reload') {
      return fromTestPage(sender).then((state) => (state ? reloadTestPage(state) : null)).then(() => null);
    }
    if (message.type === 'gmt:selftest:result') {
      return onResult(message.result).then(() => null);
    }
    return undefined;
  });
})();
