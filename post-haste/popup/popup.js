(() => {
  'use strict';

  const api = globalThis.browser ?? globalThis.chrome;
  const { normalize } = globalThis.GMT;
  const GMAIL = '*://mail.google.com/*';

  document.body.dataset.version = api.runtime.getManifest().version;

  const form = document.getElementById('settings');
  const closeNote = document.getElementById('closeNote');
  const status = document.getElementById('status');
  const facts = document.getElementById('facts');
  const copyButton = document.getElementById('copy');

  // @dev-only
  const recordButton = document.getElementById('record');
  const recordNote = document.getElementById('recordNote');
  // @end-dev-only

  const CLOSE_NOTES = {
    smart:
      'Stays quiet when the only thing pending is a change already on its way to Google, and has the browser finish sending it after the tab closes. Asks whenever Gmail asks for any other reason.',
    gmail: 'Gmail’s own behaviour, untouched.',
    never:
      'Never asks, even with an unsent draft open. Changes already on their way are still finished; anything else is lost.',
  };

  // --- settings ------------------------------------------------------------

  function show(settings) {
    for (const [name, value] of Object.entries(settings)) {
      const field = form.elements[name];
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value;
    }
    closeNote.textContent = CLOSE_NOTES[settings.closePrompt];
  }

  function read() {
    const settings = {};
    for (const name of Object.keys(GMT.DEFAULTS)) {
      const field = form.elements[name];
      settings[name] = field.type === 'checkbox' ? field.checked : field.value;
    }
    return normalize(settings);
  }

  form.addEventListener('change', () => {
    const settings = read();
    closeNote.textContent = CLOSE_NOTES[settings.closePrompt];
    api.storage.local.set({ settings });
  });

  api.storage.local.get('settings').then((items) => show(normalize(items.settings)));

  // --- diagnostics ---------------------------------------------------------

  let lastReport = null;
  let gmailTab = null;

  async function findGmailTab() {
    const [active] = await api.tabs.query({ active: true, currentWindow: true, url: GMAIL });
    if (active) return active;
    const [any] = await api.tabs.query({ url: GMAIL });
    return any || null;
  }

  function ms(value) {
    return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${value} ms`;
  }

  function describeBoot(boot) {
    if (boot.active) return 'Still loading';
    if (!boot.found) return 'This page has no loading screen';
    const shade = boot.dark ? 'Darkened' : 'Left as is';
    const background = boot.hiddenMs > 500 ? `, ${ms(boot.hiddenMs)} of it in a background tab` : '';
    return `${shade}, gone after ${ms(boot.ms)}${background} (${boot.found}, ${boot.endedBy})`;
  }

  function describeInteractions(stats) {
    if (!stats.count) return 'Nothing slower than a frame yet';
    return `${stats.count} slower than a frame · median ${ms(stats.median)} · 95th ${ms(stats.p95)} · worst ${ms(stats.max)}`;
  }

  function describeSyncs(syncs) {
    if (!syncs.length) return 'None seen yet';
    return syncs
      .map((s) => `${s.kind}: ${s.count} · median ${ms(s.median)} · worst ${ms(s.max)} · ${s.via}`)
      .join('\n');
  }

  function describeSync(guard) {
    if (!guard) return 'Not active on this page';
    const sync = guard.sync;
    const progress = sync.learning
      ? `best match so far: ${sync.learning.hits} of 3, a ${sync.learning.ms} ms timer`
      : 'no match yet';
    const timer = !sync.timerFound
      ? sync.timerKnown
        ? 'Gmail’s send timer is known; it has not run on this page yet'
        : `Looking for Gmail’s send timer (${progress})`
      : sync.fast
        ? `Gmail’s ${sync.timerMs} ms send timer cut to 20 ms`
        : `Gmail’s ${sync.timerMs} ms send timer found, left alone`;
    const first = sync.firstSyncAt === null
      ? 'Gmail has not synced yet on this page'
      : `Gmail’s first sync came ${ms(sync.firstSyncAt)} after the page loaded`;
    const ADS = {
      waiting: 'Gmail’s ads request has not been answered yet',
      delivered: 'Gmail’s ads request got through',
      blocked: 'Gmail’s ads request was blocked; gave Gmail an empty reply so its queue is not held up',
    };
    const parts = [first, timer, `${sync.writes} changes sent, ${sync.acked} confirmed`];
    if (sync.ads) parts.unshift(ADS[sync.ads]);
    if (sync.nudges) {
      parts.push(`${sync.released} of ${sync.nudges} nudges got a held sync moving`);
    }
    if (sync.starDelaysCut) {
      parts.push(`Gmail’s 2 s star delay cut to 150 ms, ${sync.starDelaysCut}×`);
    }
    if (sync.sendWaits.length) {
      parts.push(`Gmail sent ${sync.sendWaits.map(ms).join(', ')} after its timer`);
    }
    if (sync.waitingMs !== null) parts.push(`A change has been waiting ${ms(sync.waitingMs)} to be sent`);
    if (sync.inFlight) parts.push(`${sync.inFlight} on the way now`);
    return parts.join('\n');
  }

  function describeUpgrade(dark) {
    if (!dark) return 'Not active on this page';
    const upgrade = dark.upgrade;
    if (!upgrade.on) return 'Off';
    const compose = upgrade.composeStyled ? 'Compose button has its colours' : 'Compose button not found yet';
    if (upgrade.hidden) return `Hidden\n${compose}`;
    if (upgrade.coloursKnown) return `Not on this page; its colours are remembered\n${compose}`;
    return `Not found (${upgrade.candidates} coloured buttons in the top bar)`;
  }

  function describeRefresh(refresh) {
    if (!refresh) return 'Not active on this page';
    const STATES = {
      off: 'Off',
      waiting: 'Waiting for Gmail to load',
      native: 'Gmail’s own is on show',
      unknown: 'Waiting to see where Gmail puts its own; open the inbox once',
      covered: 'Something is open over it',
      blocked: `Not shown: something there cannot be moved (${refresh.blockedBy})`,
      shown: refresh.coveredBy ? `Added, but covered (${refresh.coveredBy})` : 'Added in its usual place',
    };
    const parts = [STATES[refresh.state]];
    const { by, syncAfterMs } = refresh.lastPress;
    if (by) parts.push(`Last press: Gmail synced after ${ms(syncAfterMs)} (${by})`);
    return parts.join('\n');
  }

  function describeDark(dark) {
    if (!dark) return 'Not active on this page';
    if (dark.mode === 'off') return 'Off';
    if (dark.mode === 'auto' && !dark.gmailDark) return 'Gmail is on a light theme; nothing changed';
    const parts = [];
    if (dark.messages) {
      parts.push(`${dark.messages} messages darkened (${dark.elements} elements on show, last took ${ms(dark.lastMs)}, slowest ${ms(dark.worstMs)})`);
    }
    if (dark.filtered) parts.push(`${dark.filtered} too large to recolour, shown through a filter instead`);
    const inner = dark.shadowTrees + dark.framesRead;
    if (inner) parts.push(`Dynamic content inside a message recoloured too (${inner})`);
    if (dark.framesClosed) parts.push(`Frames inside a message that belong to another site and cannot be recoloured: ${dark.framesClosed}`);
    const missed = dark.detail.messages.filter((message) => message.shown && message.lightAreas).length;
    if (missed) parts.push(`Messages on show that still have a large light area: ${missed}`);
    if (dark.composeBoxes) parts.push(`${dark.composeBoxes} compose windows darkened`);
    if (dark.popups) parts.push(`${dark.popups} pop-ups darkened`);
    const button = dark.detail.button;
    parts.push(dark.composeButton
      ? 'Compose button darkened'
      : `Compose button not darkened (${button.bySelector} found by name, ${button.byPosition} buttons looked at by position)`);
    return parts.length ? parts.join('\n') : 'No open message or compose box yet';
  }

  function describeGuard(guard) {
    if (!guard) return 'Not active on this page';
    if (!guard.hooked) return 'Ready; Gmail has not registered a close handler yet';
    return `Gmail asked ${guard.asked}× since this page loaded: ${guard.hidden} hidden, ${guard.shown} shown`;
  }

  function describeLog(log) {
    if (!log.length) return 'Nothing yet';
    return log
      .slice(-5)
      .reverse()
      .map((entry) => {
        const time = new Date(entry.t).toLocaleString([], {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
        if (entry.handedOff) return `${time}: ${entry.handedOff} handed to the browser to finish`;
        return `${time}: prompt ${entry.allow ? 'shown' : 'hidden'} (${entry.why})`;
      })
      .join('\n');
  }

  function render(report) {
    const rows = [
      ['Loading screen', describeBoot(report.boot)],
      ['Upgrade button', describeUpgrade(report.dark)],
      ['Refresh button', describeRefresh(report.refresh)],
      ['Dark messages', describeDark(report.dark)],
      ['Clicks and keys', describeInteractions(report.interactions)],
      ['Sync requests', describeSyncs(report.syncs)],
      ['Saving', describeSync(report.closeGuard)],
      ['Close guard', describeGuard(report.closeGuard)],
      ['Recent closes', describeLog(report.closeLog)],
    ];
    facts.replaceChildren();
    for (const [label, text] of rows) {
      const term = document.createElement('dt');
      term.textContent = label;
      const detail = document.createElement('dd');
      detail.textContent = text;
      detail.style.whiteSpace = 'pre-line';
      facts.append(term, detail);
    }
    facts.hidden = false;
    copyButton.hidden = false;
    status.hidden = true;
  }

  async function refresh() {
    const tab = await findGmailTab();
    gmailTab = tab;
    if (!tab) {
      status.textContent = 'Open Gmail to see how it is doing.';
      return;
    }
    try {
      lastReport = await api.tabs.sendMessage(tab.id, { type: 'gmt:diagnostics' });
    } catch {
      lastReport = null;
    }
    if (!lastReport) {
      status.textContent = 'Reload the Gmail tab to start the extension on it.';
      return;
    }
    render(lastReport);
    // @dev-only
    recordButton.hidden = lastReport.recording;
    recordNote.hidden = lastReport.recording;
    // @end-dev-only
  }

  // @dev-only
  recordButton.addEventListener('click', async () => {
    try {
      await api.tabs.sendMessage(gmailTab.id, { type: 'gmt:record:start' });
    } catch {
      // The tab reloads at once, which can drop the reply.
    }
    window.close();
  });
  // @end-dev-only

  copyButton.addEventListener('click', async () => {
    const report = {
      extension: api.runtime.getManifest().version,
      browser: navigator.userAgent,
      ...lastReport,
    };
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    copyButton.textContent = 'Copied';
    setTimeout(() => { copyButton.textContent = 'Copy diagnostics'; }, 1500);
  });

  refresh();
})();
