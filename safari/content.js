// Safari build of content.js — same as ../content.js except click-to-hide is
// removed (Safari has its own "Hide Distracting Items") and session storage
// is guarded (sessionGet/sessionSet). Port fixes across by hand.
//
// Content script: watches the LinkedIn feed, scores each post with local
// heuristics, escalates borderline posts to Ollama (via the background
// service worker, with optional Claude API backup), and collapses posts
// judged AI-generated.

(function () {
  'use strict';

  const DEFAULTS = {
    enabled: true,
    highThreshold: 55, // heuristic score at/above which a post is hidden immediately
    lowThreshold: 25, // heuristic score at/below which a post is passed as human
    model: 'qwen2.5:3b',
    hideAds: true, // silently hide promoted feed posts and right-rail ads
  };
  const VERDICT_CACHE_MAX = 500; // persisted URN->verdict entries, oldest trimmed
  const SHOWN_LOG_MAX = 200; // "Show" clicks kept as false-positive feedback
  // Deliberate rule: any post containing the word "promoted" anywhere (label,
  // body or comments) is hidden — this deliberately includes "I got promoted"
  // posts. "Sponsored" still counts only as a short label.
  const isAdLabel = (s) =>
    /\bpromoted\b/i.test(s) || (/^\s*Sponsored\b/i.test(s) && s.trim().length <= 80);
  // Creator "custom button" labels — posts carrying one are hidden like ads
  // (feed only; the same buttons on profile pages are left alone).
  const CTA_RE =
    /^\s*(Visit my (website|store)|Book an appointment|View my (newsletter|portfolio|services|blog|website))\s*$/i;

  let settings = { ...DEFAULTS };
  const verdictCache = new Map(); // post URN -> 'ai' | 'human'

  // Verdicts persist in session storage so a reload (or LinkedIn SPA
  // navigation) doesn't re-classify — and re-query Ollama for — the same posts.
  chrome.storage.local.get(DEFAULTS, (stored) => {
    settings = { ...DEFAULTS, ...stored };
    applyAdSetting();
    sessionGet({ verdicts: {} }, ({ verdicts }) => {
      for (const [urn, verdict] of Object.entries(verdicts)) {
        verdictCache.set(urn, verdict);
      }
      startObserver();
      scanFeed();
    });
  });

  function cacheVerdict(urn, verdict) {
    verdictCache.set(urn, verdict);
    while (verdictCache.size > VERDICT_CACHE_MAX) {
      verdictCache.delete(verdictCache.keys().next().value);
    }
    sessionSet({ verdicts: Object.fromEntries(verdictCache) });
  }

  // Safari may not expose storage.session to content scripts. Fall back to
  // defaults (in-memory only) rather than stall the whole filter.
  function sessionGet(defaults, cb) {
    try {
      chrome.storage.session.get(defaults, (r) => cb(chrome.runtime.lastError || !r ? defaults : r));
    } catch {
      cb(defaults);
    }
  }

  function sessionSet(items) {
    try {
      chrome.storage.session.set(items, () => void chrome.runtime.lastError);
    } catch {
      /* not available: verdicts just don't survive a reload */
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in settings) settings[key] = newValue;
    }
    if (changes.enabled) {
      if (changes.enabled.newValue === false) revealAll();
      else scanFeed();
    }
    if (changes.hideAds) applyAdSetting();
  });

  function startObserver() {
    const observer = new MutationObserver(
      throttle(() => {
        scanAds();
        scanFeed();
      }, 500)
    );
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function throttle(fn, ms) {
    let timer = null;
    return () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, ms);
    };
  }

  // Ad hiding is independent of the AI filter. Ads are tagged with .aif-ad
  // and hidden by CSS only while <html> has .aif-hide-ads, so toggling the
  // setting off reveals them instantly without rescanning.
  function applyAdSetting() {
    document.documentElement.classList.toggle('aif-hide-ads', !!settings.hideAds);
    if (settings.hideAds) scanAds();
  }

  function scanAds() {
    if (!settings.hideAds) return;
    // Match on visible text ("promoted" anywhere, or a "Sponsored" label) rather than
    // LinkedIn's class names, which change (and are obfuscated in newer
    // builds). Feed scanning is limited to /feed so promoted job cards on
    // job-search pages aren't hidden.
    // Walk text nodes, not leaf elements: the label can share an element
    // with other content (e.g. "280,113 followers<br>Promoted").
    const onFeed = location.pathname === '/' || location.pathname.startsWith('/feed');
    const roots = onFeed ? [document.body] : [...document.querySelectorAll('aside')];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const isAd = isAdLabel(node.nodeValue);
        if (!isAd && !CTA_RE.test(node.nodeValue)) continue;
        const label = node.parentElement;
        if (!label || label.closest('.aif-ad, .aif-bar, script, style')) continue;
        const inRail = !!label.closest('aside');
        if (!isAd && inRail) continue; // CTA buttons only count on feed posts
        const container = inRail ? railAdCard(label) : feedAdPost(label);
        if (container && isSafeToHide(container)) markAd(container);
      }
    }
  }

  // Every feed post has exactly one "Comment" action button, so it is the
  // unit count: the ad post is the largest ancestor of the label that still
  // holds exactly one. That can never span two posts. No button found (or
  // the label isn't inside a post) → hide nothing.
  function countPosts(el) {
    let n = 0;
    for (const b of el.querySelectorAll('button')) {
      const label = (b.getAttribute('aria-label') || b.textContent).trim();
      if (/^Comment\b/i.test(label)) n++;
    }
    return n;
  }

  function feedAdPost(label) {
    let best = null;
    for (let cur = label; cur && cur !== document.body; cur = cur.parentElement) {
      const n = countPosts(cur);
      if (n > 1) break;
      if (n === 1) best = cur;
    }
    return best;
  }

  function railAdCard(label) {
    const card = label.closest('section, .artdeco-card');
    return card && !card.matches('aside') ? card : null;
  }

  // Hard backstop against hiding page structure, whatever the DOM looks like.
  function isSafeToHide(el) {
    if (el.matches('body, main, aside, header, nav, [role="main"]')) return false;
    if (el.querySelector('main, aside, header, nav, [role="main"]')) return false;
    return el.offsetHeight <= Math.max(2500, window.innerHeight * 3);
  }

  function markAd(el) {
    if (el.classList.contains('aif-ad')) return;
    el.classList.add('aif-ad');
    // Keep the AI scanner from spending a classify call on an ad.
    if (!el.dataset.aif) el.dataset.aif = 'ad';
  }

  function scanFeed() {
    if (!settings.enabled) return;
    const posts = document.querySelectorAll(
      'div[data-id^="urn:li:activity"]:not([data-aif]), div[data-urn^="urn:li:activity"]:not([data-aif])'
    );
    posts.forEach(processPost);
  }

  function processPost(post) {
    post.dataset.aif = 'pending';
    const urn = post.getAttribute('data-id') || post.getAttribute('data-urn');
    const text = extractText(post);

    if (!text || text.trim().split(/\s+/).length < 10) {
      post.dataset.aif = 'clean';
      return;
    }

    if (verdictCache.has(urn)) {
      applyVerdict(post, urn, verdictCache.get(urn), null, 'cached');
      return;
    }

    const { score, signals, text: bestText } = bestScore(post, text);

    if (score >= settings.highThreshold) {
      cacheVerdict(urn, 'ai');
      applyVerdict(post, urn, 'ai', score, 'heuristics', signals);
    } else if (score <= settings.lowThreshold) {
      cacheVerdict(urn, 'human');
      post.dataset.aif = 'clean';
      rescanOnExpand(post, urn);
    } else {
      // Borderline: ask the model via the background worker, sending the
      // heuristic score and signals along so the model breaks the tie with
      // that context rather than classifying blind.
      chrome.runtime.sendMessage(
        {
          type: 'classify',
          urn,
          text: bestText.slice(0, 4000),
          score,
          signals,
          model: settings.model,
        },
        (response) => {
          if (chrome.runtime.lastError || !response || response.verdict === 'error') {
            // No model reachable — fall back to heuristics-only (don't hide).
            post.dataset.aif = 'clean';
            return;
          }
          cacheVerdict(urn, response.verdict);
          applyVerdict(post, urn, response.verdict, score, response.source, signals);
        }
      );
    }
  }

  // Score every text element in the post, not just the top-level commentary:
  // a human's two-line comment can wrap a reposted AI post, and LinkedIn
  // clamps long posts behind "…more" (innerText returns only the visible
  // portion; textContent has the full text but no line structure). Score all
  // candidates and keep the highest, along with the text that produced it.
  function bestScore(post, text) {
    let result = { ...self.scorePost(text), text };
    for (const el of post.querySelectorAll('.update-components-text')) {
      if (el.textContent.length < 40) continue;
      const alt = self.scorePost(el.textContent);
      if (alt.score > result.score) result = { ...alt, text: el.textContent };
    }
    return result;
  }

  // If a post passed while clamped, rescore it once the user expands it.
  function rescanOnExpand(post, urn) {
    const seeMore = post.querySelector(
      'button[class*="see-more"], .feed-shared-inline-show-more-text__see-more-less-toggle'
    );
    if (!seeMore) return;
    seeMore.addEventListener(
      'click',
      () => {
        setTimeout(() => {
          verdictCache.delete(urn);
          delete post.dataset.aif;
          processPost(post);
        }, 400);
      },
      { once: true }
    );
  }

  function extractText(post) {
    const el =
      post.querySelector('.update-components-text') ||
      post.querySelector('.feed-shared-inline-show-more-text') ||
      post.querySelector('[class*="update-components-update-v2__commentary"]');
    return el ? el.innerText : '';
  }

  function applyVerdict(post, urn, verdict, score, source, signals) {
    if (verdict !== 'ai') {
      post.dataset.aif = 'clean';
      return;
    }
    post.dataset.aif = 'hidden';
    collapse(post, urn, score, source, signals || []);
    // A cached verdict means this post was already counted (earlier this
    // page load, or in a previous one) — don't count re-renders again.
    if (source !== 'cached') bumpHiddenCount();
  }

  function collapse(post, urn, score, source, signals) {
    if (post.querySelector('.aif-bar')) return;
    post.classList.add('aif-collapsed');

    const bar = document.createElement('div');
    bar.className = 'aif-bar';

    const label = document.createElement('span');
    label.className = 'aif-label';
    const detail =
      source === 'ollama'
        ? 'flagged by local model'
        : source === 'claude'
          ? 'flagged by Claude'
          : score != null
            ? `heuristic score ${score}`
            : 'previously flagged';
    label.textContent = `🤖 Hidden — likely AI-generated (${detail})`;
    if (signals.length) label.title = 'Signals: ' + signals.join(', ');

    const btn = document.createElement('button');
    btn.className = 'aif-toggle';
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const collapsed = post.classList.toggle('aif-collapsed');
      btn.textContent = collapsed ? 'Show' : 'Hide again';
      if (!collapsed) logShown(urn, score, source, signals);
    });
    btn.textContent = 'Show';

    bar.append(label, btn);
    post.prepend(bar);
  }

  // Every "Show" click is a probable false positive — keep a capped log so
  // over-firing phrases/weights and thresholds can be tuned from real data.
  const shownLogged = new Set();
  function logShown(urn, score, source, signals) {
    if (shownLogged.has(urn)) return;
    shownLogged.add(urn);
    chrome.storage.local.get({ shownLog: [] }, ({ shownLog }) => {
      shownLog.push({ urn, score, source, signals, ts: Date.now() });
      if (shownLog.length > SHOWN_LOG_MAX) {
        shownLog = shownLog.slice(-SHOWN_LOG_MAX);
      }
      chrome.storage.local.set({ shownLog });
    });
  }

  function revealAll() {
    document.querySelectorAll('.aif-collapsed').forEach((post) => {
      post.classList.remove('aif-collapsed');
      const btn = post.querySelector('.aif-toggle');
      if (btn) btn.textContent = 'Hide again';
    });
  }

  function bumpHiddenCount() {
    sessionGet({ hiddenCount: 0 }, ({ hiddenCount }) => {
      sessionSet({ hiddenCount: hiddenCount + 1 });
    });
  }
})();
