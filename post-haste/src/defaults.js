// Shared by the content script and the popup.
(() => {
  'use strict';

  const DEFAULTS = Object.freeze({
    // 'auto' | 'always' | 'off'
    darkLoading: 'auto',
    // Cut transitions and smooth scrolling.
    lean: true,
    // Open a conversation on mouse-down instead of on release.
    instantOpen: false,
    // Shorten Gmail's wait before it sends a change.
    fastSync: true,
    // 'smart' | 'gmail' | 'never'
    closePrompt: 'smart',
    // Dark message pane and compose box: 'auto' (with Gmail's dark theme) |
    // 'always' | 'off'
    darkMail: 'auto',
    // Hide the Upgrade button in the top bar and give the Compose button
    // its colours.
    hideUpgrade: true,
    // Keep a Refresh button on show, in one place, wherever Gmail has none.
    alwaysRefresh: true,
  });

  const CHOICES = {
    darkLoading: ['auto', 'always', 'off'],
    closePrompt: ['smart', 'gmail', 'never'],
    darkMail: ['auto', 'always', 'off'],
  };

  // Returns a complete settings object, ignoring unknown keys and bad values.
  function normalize(input) {
    const out = { ...DEFAULTS };
    if (!input || typeof input !== 'object') return out;
    for (const key of Object.keys(DEFAULTS)) {
      const value = input[key];
      if (typeof DEFAULTS[key] === 'boolean') {
        if (typeof value === 'boolean') out[key] = value;
      } else if (CHOICES[key].includes(value)) {
        out[key] = value;
      }
    }
    return out;
  }

  globalThis.GMT = Object.freeze({ DEFAULTS, normalize });
})();
