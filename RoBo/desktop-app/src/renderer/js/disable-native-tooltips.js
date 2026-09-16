/** Disable all native browser tooltips (title attribute) across the app.
 *  RoBo has many `title="..."` attributes (sidebar, chain cards, provider toggles, etc.)
 *  that show the OS-native small tooltip on hover. User requested to hide all of them.
 *  This script removes existing titles and intercepts future ones via
 *  MutationObserver + prototype override, storing the original value in
 *  `data-native-title` for potential custom tooltip use later without ever
 *  exposing the native tooltip.
 */
(function () {
  const STORE = 'data-native-title';

  function stripTitle(el) {
    if (!el || el.nodeType !== 1) return;
    if (el.hasAttribute('title')) {
      const v = el.getAttribute('title');
      // keep non-empty for debugging / future custom tooltip
      if (v) {
        try { el.setAttribute(STORE, v); } catch {}
      }
      el.removeAttribute('title');
    }
    // Also clear the DOM property if set via el.title = "..."
    try {
      if (el.title) el.title = '';
    } catch {}
  }

  function sweep(root) {
    // Attribute loop is enough: the setAttribute/property interceptions above
    // make it impossible for a title to survive, so no full-DOM '*' scan.
    const nodes = root.querySelectorAll ? root.querySelectorAll('[title]') : [];
    for (let i = 0; i < nodes.length; i++) stripTitle(nodes[i]);
  }

  // Intercept setAttribute('title', ...) globally
  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (name === 'title') {
      if (value) {
        try { origSetAttr.call(this, STORE, String(value)); } catch {}
      }
      // never actually set title — keep native tooltip hidden
      return;
    }
    return origSetAttr.call(this, name, value);
  };

  // Intercept el.title = "..." setter
  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'title');
    if (desc && desc.set) {
      Object.defineProperty(HTMLElement.prototype, 'title', {
        get: desc.get,
        set: function (v) {
          if (v) {
            try { this.setAttribute(STORE, String(v)); } catch {}
          }
          // call original setter with empty to ensure attribute stays removed
          try { desc.set.call(this, ''); } catch {}
          // ensure attribute is gone
          try { this.removeAttribute('title'); } catch {}
        },
        configurable: true,
        enumerable: desc.enumerable
      });
    }
  } catch {}

  // Initial sweep
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { sweep(document); });
  } else {
    sweep(document);
  }

  // Watch for future titles (JS-created chain cards, provider rows, etc.)
  const obs = new MutationObserver(function (muts) {
    for (let i = 0; i < muts.length; i++) {
      const m = muts[i];
      if (m.type === 'attributes' && m.attributeName === 'title') {
        stripTitle(m.target);
      }
      if (m.type === 'childList') {
        for (let j = 0; j < m.addedNodes.length; j++) {
          const n = m.addedNodes[j];
          if (!n || n.nodeType !== 1) continue;
          if (n.hasAttribute && n.hasAttribute('title')) stripTitle(n);
          sweep(n);
        }
      }
    }
  });

  function startObs() {
    try {
      obs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['title'],
        childList: true,
        subtree: true
      });
    } catch {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObs);
  } else {
    startObs();
  }

  // Periodic safety net (was: 1500ms full sweep + 800ms full-DOM style scan
  // with getComputedStyle/getBoundingClientRect per element — the biggest
  // renderer jank source). Interceptions above already block new titles, so
  // a slow targeted pass is plenty.
  setInterval(function () {
    try { sweep(document); } catch {}
    try {
      const tip = document.querySelector('[role="tooltip"]');
      if (tip && tip.textContent && tip.textContent.indexOf('kaydırma') !== -1) tip.style.display = 'none';
    } catch {}
  }, 3000);
})();
