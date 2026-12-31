(function () {
  if (window.__flow2KExtLoaded) return;
  window.__flow2KExtLoaded = true;

  let stopRequested = false;
  let currentRunId = 0;
  window.__flowMissingItems = window.__flowMissingItems || [];
  window.__flowSkippedItems = window.__flowSkippedItems || [];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function sendMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ __error: chrome.runtime.lastError.message });
          } else {
            resolve(res);
          }
        });
      } catch (err) {
        resolve({ __error: err.message });
      }
    });
  }

  function updateStatus(payload) {
    sendMessage({ type: 'UPDATE_STATUS', payload });
  }

  function buildStableKey(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return '';
    if (rawKey.startsWith('data:') || rawKey.startsWith('blob:')) return rawKey;
    try {
      const u = new URL(rawKey);
      const idParam = u.searchParams.get('name') || u.searchParams.get('id') || u.searchParams.get('mediaId');
      if (idParam) {
        return `${u.origin}${u.pathname}?id=${idParam}`;
      }
      return `${u.origin}${u.pathname}`;
    } catch {
      return rawKey;
    }
  }

  function extractHexIdsFromText(text) {
    const ids = new Set();
    if (!text || typeof text !== 'string') return ids;

    // Full UUIDs -> store both full hex-stripped prefix (8 chars) and full lower UUID
    const uuidMatches = text.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi) || [];
    for (const u of uuidMatches) {
      const lower = u.toLowerCase();
      ids.add(lower.slice(0, 8));
      ids.add(lower);
    }

    // Standalone 8-32 char hex tokens containing both letters and digits
    const hexMatches = text.match(/(?:^|[^a-f0-9])([a-f0-9]{8,32})(?=[^a-f0-9]|$)/gi) || [];
    for (const raw of hexMatches) {
      const clean = raw.replace(/[^a-f0-9]/gi, '').toLowerCase();
      if (clean.length >= 8 && /[a-f]/.test(clean) && /\d/.test(clean)) {
        ids.add(clean);
        if (clean.length > 8) {
          ids.add(clean.slice(0, 8));
        }
      }
    }

    return ids;
  }

  function extractCardIds(card, img) {
    const ids = new Set();
    const sources = [];

    if (img) {
      sources.push(img.currentSrc || '', img.getAttribute('src') || '');
      for (const attr of Array.from(img.attributes || [])) {
        if (attr.name.startsWith('data-') || attr.name === 'id') {
          sources.push(attr.value || '');
        }
      }
    }

    if (card) {
      for (const attr of Array.from(card.attributes || [])) {
        if (attr.name.startsWith('data-') || attr.name === 'id' || attr.name === 'aria-describedby') {
          sources.push(attr.value || '');
        }
      }
      const links = card.querySelectorAll('a[href]');
      for (const a of links) {
        sources.push(a.getAttribute('href') || '');
      }
    }

    for (const s of sources) {
      for (const id of extractHexIdsFromText(s)) {
        ids.add(id);
      }
    }
    return Array.from(ids).slice(0, 12);
  }

  function getVisibleMenus() {
    return Array.from(document.querySelectorAll('.mat-mdc-menu-panel, [role="menu"]')).filter((el) => {
      if (!el.isConnected) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0.1 && el.offsetHeight > 0;
    });
  }

  async function forceCloseAllMenus() {
    for (let attempt = 0; attempt < 15; attempt++) {
      const openMenus = getVisibleMenus();
      if (openMenus.length === 0) {
        await sleep(200);
        return true;
      }
      for (const m of openMenus) {
        m.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));

      const backdrop = document.querySelector('.cdk-overlay-backdrop');
      if (backdrop) {
        backdrop.click();
      } else {
        const safeTarget = document.elementFromPoint(5, 5) || document.body;
        ['pointerdown', 'mousedown', 'mouseup', 'click'].forEach((type) =>
          safeTarget.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: 5, clientY: 5 }))
        );
      }
      await sleep(160);
    }
    return getVisibleMenus().length === 0;
  }

  function dispatchHover(el) {
    if (!el) return;
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window }));
  }

  function getGalleryCards() {
    const buttons = Array.from(document.querySelectorAll('button')).filter((b) => {
      const rect = b.getBoundingClientRect();
      if (rect.top < 75 || rect.width === 0 || rect.height === 0) return false;
      const label = (b.getAttribute('aria-label') || '').toLowerCase();
      const text = b.textContent.trim().toLowerCase();
      return text === 'more_vert' || text.includes('more_vert') || label.includes('more') || label.includes('option');
    });

    const cards = [];
    const seenCardEls = new Set();

    for (const btn of buttons) {
      let card = null;
      let p = btn.parentElement;
      while (p && p !== document.body) {
        const bigImgs = Array.from(p.querySelectorAll('img')).filter((i) => {
          const r = i.getBoundingClientRect();
          return r.width > 120 && r.height > 120;
        });
        if (bigImgs.length > 0) {
          const pRect = p.getBoundingClientRect();
          if (pRect.width < 650 && pRect.height < 650) {
            card = p;
            break;
          }
        }
        p = p.parentElement;
      }

      if (!card || seenCardEls.has(card)) continue;
      seenCardEls.add(card);

      const mainImg = Array.from(card.querySelectorAll('img')).find((i) => {
        const r = i.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
      if (!mainImg) continue;

      const rawKey = mainImg.currentSrc || mainImg.getAttribute('src') || '';
      const uniqueKey = rawKey || `card_${cards.length}`;
      const stableKey = buildStableKey(rawKey) || uniqueKey;
      const cardIds = extractCardIds(card, mainImg);
      cards.push({ card, menuBtn: btn, img: mainImg, uniqueKey, stableKey, cardIds });
    }
    return cards;
  }

  function getScrollContainer(sampleCard) {
    if (sampleCard) {
      let p = sampleCard.parentElement;
      while (p && p !== document.body) {
        const st = window.getComputedStyle(p);
        if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 50) {
          return p;
        }
        p = p.parentElement;
      }
    }
    const imgs = Array.from(document.querySelectorAll('img')).filter((i) => {
      const r = i.getBoundingClientRect();
      return r.width > 120 && r.height > 120;
    });
    let p = imgs[0]?.parentElement;
    while (p && p !== document.body) {
      const st = window.getComputedStyle(p);
      if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 50) {
        return p;
      }
      p = p.parentElement;
    }
    return document.scrollingElement || document.body;
  }

  async function waitForNewMenuPanel(beforeSet, timeoutMs = 12000, isStopped = () => false) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (isStopped()) return null;
      const fresh = getVisibleMenus().filter((el) => !beforeSet.has(el));
      if (fresh.length > 0) return fresh[fresh.length - 1];
      await sleep(60);
    }
    return null;
  }

  async function waitForNewSubmenu(beforeSet, resolution = '2k', timeoutMs = 12000, isStopped = () => false) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (isStopped()) return null;
      const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane, .mat-mdc-menu-panel, [role="menu"]'))
        .filter((el) => !beforeSet.has(el) && el.offsetHeight > 0);
      for (const pane of panes) {
        const items = Array.from(pane.querySelectorAll('button, [role="menuitem"], flow-menu-item, .mat-mdc-menu-item'));
        for (const el of items) {
          const t = el.textContent.toLowerCase();
          const match = resolution === '1k'
            ? (t.includes('1k') || t.includes('original') || t.includes('standard')) && !t.includes('2k') && !t.includes('4k')
            : t.includes('2k') && t.includes('upscaled');
          if (match) {
            return el.tagName === 'BUTTON' ? el : (el.querySelector('button') || el);
          }
        }
      }
      await sleep(60);
    }
    return null;
  }

  function getCardTitle(card, img) {
    const ignore = new Set([
      'more_vert', 'favorite', 'favorite_border', 'download', '2k', '1k', '4k', 'hd', 'upscaled',
      'undo', 'redo', 'reply', 'auto_awesome', 'animate', 'reuse prompt', 'delete', 'trash',
      'edit', 'copy', 'share', 'movie', 'play_arrow', 'videocam', 'image', 'expand',
      'zoom_in', 'zoom_out', 'close', 'check', 'add', 'remove', 'create', 'generate',
      'retry', 'refresh', 'upscale', 'extend', 'crop', 'info', 'open_in_new'
    ]);
    const buttonTexts = new Set(
      Array.from(card.querySelectorAll('button, [role="button"]'))
        .map((btn) => (btn.textContent || '').trim().toLowerCase())
        .filter((t) => t.length > 0 && t.length < 30)
    );
    const isGeneric = (s) => {
      if (!s) return true;
      const trimmed = s.trim();
      const lower = trimmed.toLowerCase();
      if (trimmed.length <= 4) return true;
      if (ignore.has(lower) || buttonTexts.has(lower)) return true;
      if (/^[a-z0-9]+_[a-z0-9_]+$/.test(lower) && lower.length < 26) return true; // Material icon names
      if (/^tile displaying/i.test(trimmed)) return true;
      if (/^(generated|flow)?\s*image$/i.test(trimmed)) return true;
      if (/^\d+\s*[:x]\s*\d+$/i.test(trimmed)) return true; // aspect ratio / resolution
      if (/^\d+\s*(k|px|mb|kb|s|sec)$/i.test(trimmed)) return true;
      return false;
    };

    const pickBest = (list) => {
      const valid = list
        .map((s) => (s || '').replace(/\s+/g, ' ').trim())
        .filter((s) => s.length <= 300 && !isGeneric(s));
      if (valid.length === 0) return '';
      // Prefer more descriptive text over short UI labels
      valid.sort((a, b) => b.length - a.length);
      return valid[0];
    };

    // 1. Try visible innerText lines
    const lines = (card.innerText || '').split('\n');
    const fromLines = pickBest(lines);
    if (fromLines) return fromLines;

    // 2. Fallback: scan textContent of non-button leaf elements (works even if hidden by CSS :hover)
    const leafTexts = Array.from(card.querySelectorAll('span, p, div, h1, h2, h3, h4, figcaption'))
      .filter((el) => el.children.length === 0 && !el.closest('button, [role="button"]'))
      .map((el) => el.textContent || '');
    const fromLeaves = pickBest(leafTexts);
    if (fromLeaves) return fromLeaves;

    // 3. Fallback: image alt / card aria-label
    const alt = img?.getAttribute('alt')?.trim();
    if (alt && !isGeneric(alt)) return alt;
    const aria = card.getAttribute('aria-label')?.trim();
    if (aria && !isGeneric(aria)) return aria;

    return '';
  }

  async function waitForCardTitle(card, img) {
    for (let i = 0; i < 6; i++) {
      dispatchHover(card);
      if (img) dispatchHover(img);
      await sleep(110);
      const t = getCardTitle(card, img);
      if (t) return t;
    }
    return '';
  }

  async function triggerDownloadForCard({ card, menuBtn, img, uniqueKey, stableKey, cardIds, title }, options) {
    const {
      resolution = '2k',
      waitForComplete = true,
      overlayTimeoutMs = 12000,
      downloadTimeoutMs = 90000,
      isStopped = () => false
    } = options;

    await forceCloseAllMenus();

    card.scrollIntoView({ behavior: 'instant', block: 'center' });
    await sleep(250);
    dispatchHover(card);
    if (img) dispatchHover(img);
    await sleep(150);

    const resolvedTitle = title || getCardTitle(card, img) || '';
    const resolvedIds = Array.isArray(cardIds) && cardIds.length > 0 ? cardIds : extractCardIds(card, img);

    const beforeMenus = new Set(document.querySelectorAll('.mat-mdc-menu-panel, [role="menu"]'));
    menuBtn.click();

    const menuPanel = await waitForNewMenuPanel(beforeMenus, overlayTimeoutMs, isStopped);
    if (!menuPanel) throw new Error('Menu panel did not open');

    const downloadItem = Array.from(menuPanel.querySelectorAll('button, flow-menu-item, [role="menuitem"], .mat-mdc-menu-item'))
      .find((el) => el.textContent.toLowerCase().includes('download'));
    if (!downloadItem) throw new Error('Download button not found');

    const dlBtn = downloadItem.tagName === 'BUTTON' ? downloadItem : (downloadItem.querySelector('button') || downloadItem);
    const beforeSub = new Set(document.querySelectorAll('.cdk-overlay-pane, .mat-mdc-menu-panel, [role="menu"]'));
    dispatchHover(dlBtn);
    await sleep(150);
    let targetBtn = await waitForNewSubmenu(beforeSub, resolution, 900, isStopped);
    if (!targetBtn) {
      dlBtn.click();
      targetBtn = await waitForNewSubmenu(beforeSub, resolution, overlayTimeoutMs, isStopped);
    }
    if (!targetBtn) throw new Error(`${resolution.toUpperCase()} button not found`);

    if (waitForComplete) {
      // Step 1: Arm Safe Mode listener in service worker BEFORE clicking! (zero race condition)
      const prep = await sendMessage({
        type: 'PREPARE_DOWNLOAD',
        uniqueKey,
        stableKey,
        cardIds: resolvedIds,
        title: resolvedTitle,
        resolution
      });
      if (!prep || !prep.ok || !prep.token) {
        throw new Error(prep?.__error || 'Could not arm download tracker');
      }

      // Step 2: Trigger download
      targetBtn.click();
      await sleep(300);
      await forceCloseAllMenus();

      // Step 3: Wait for real browser download completion
      if (!isStopped()) {
        updateStatus({ running: true, statusText: `Waiting for ${resolution.toUpperCase()} file download...` });
      }
      const dlResult = await sendMessage({
        type: 'WAIT_FOR_DOWNLOAD',
        token: prep.token,
        timeoutMs: downloadTimeoutMs
      });
      if (!dlResult || dlResult.status !== 'complete') {
        throw new Error(`Download ${dlResult?.status || 'failed'}${dlResult?.error ? ': ' + dlResult.error : ''}`);
      }
      return dlResult;
    }

    // Timer Mode: register expected download BEFORE clicking
    await sendMessage({
      type: 'REGISTER_EXPECTED_DOWNLOAD',
      key: stableKey,
      stableKey,
      uniqueKey,
      cardIds: resolvedIds,
      title: resolvedTitle,
      resolution
    });

    targetBtn.click();
    await sleep(300);
    await forceCloseAllMenus();
    return { status: 'triggered' };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return false;
    if (message.type === 'STOP_FLOW_2K') {
      stopRequested = true;
      window.stopFlowDownloader = true;
      updateStatus({ running: false, scanning: false, retrying: false, statusText: 'Stopped by user' });
      sendResponse({ ok: true });
      return false;
    } else if (message.type === 'RUN_FLOW_2K') {
      stopRequested = false;
      window.stopFlowDownloader = false;
      sendResponse({ ok: true });
      runFlow2K(message.config || {});
      return false;
    } else if (message.type === 'SCAN_FLOW_2K') {
      stopRequested = false;
      window.stopFlowDownloader = false;
      sendResponse({ ok: true });
      scanGallery(message.historyLimit);
      return false;
    } else if (message.type === 'RETRY_MISSING_FLOW_2K') {
      stopRequested = false;
      window.stopFlowDownloader = false;
      sendResponse({ ok: true });
      retryMissingItems(
        message.delayMs || 8000,
        message.resolution || '2k',
        Boolean(message.waitForComplete),
        message.reportWaitSec ?? 20,
        message.missingKeys || null
      );
      return false;
    }
    return false;
  });

  async function waitForInFlightDownloads(maxWaitMs, targetKeys, isStopped, label = 'in-flight downloads') {
    const keySet = new Set(targetKeys || []);
    const deadline = Date.now() + Math.max(0, maxWaitMs);
    let lastShownSec = -1;

    while (true) {
      const res = await sendMessage({ type: 'GET_UNCOMPLETED_DOWNLOADS' });
      const uncompleted = Array.isArray(res?.uncompleted) ? res.uncompleted : [];
      const pendingCount = Array.isArray(targetKeys)
        ? uncompleted.filter((k) => keySet.has(k)).length
        : uncompleted.length;

      // Finish immediately if all downloads are done, stopped, or wait window expired
      if (pendingCount === 0 || isStopped() || Date.now() >= deadline) {
        return res;
      }

      const leftSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      if (leftSec !== lastShownSec) {
        lastShownSec = leftSec;
        updateStatus({
          running: true,
          statusText: `Waiting up to ${leftSec}s for ${pendingCount} ${label}...`
        });
      }

      await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    }
  }

  async function scanGallery(historyLimit) {
    const runId = Date.now();
    currentRunId = runId;
    window.__flowRunId = runId;

    const isStopped = () => stopRequested || window.stopFlowDownloader || currentRunId !== runId;
    const discovered = new Map(); // stableKey -> { ...item, title, completed }
    let alreadyDownloadedCount = 0;
    let emptyScrolls = 0;
    let lastScrollHeight = 0;
    const MAX_SCAN_EMPTY_SCROLLS = 6;

    updateStatus({
      running: true,
      scanning: true,
      retrying: false,
      autoDetect: true,
      downloaded: 0,
      skipped: 0,
      missingCount: 0,
      missingKeys: [],
      missingTitles: [],
      target: 0,
      statusText: `Scanning gallery (last ${historyLimit || 60} history)...`
    });

    const sample = getGalleryCards()[0]?.card;
    const scroller = getScrollContainer(sample);
    scroller.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(500);

    while (!isStopped()) {
      const cards = getGalleryCards();
      const prevCount = discovered.size;

      for (const c of cards) {
        if (isStopped()) break;
        if (discovered.has(c.stableKey)) continue;

        let cardTitle = getCardTitle(c.card, c.img);
        if (!cardTitle) {
          dispatchHover(c.card);
          if (c.img) dispatchHover(c.img);
          await sleep(60);
          cardTitle = getCardTitle(c.card, c.img);
        }

        const checkRes = await sendMessage({
          type: 'IS_ALREADY_DOWNLOADED',
          title: cardTitle || '',
          uniqueKey: c.uniqueKey,
          stableKey: c.stableKey,
          cardIds: c.cardIds
        });

        const completed = Boolean(checkRes && checkRes.downloaded);
        if (completed) alreadyDownloadedCount++;

        discovered.set(c.stableKey, {
          ...c,
          title: cardTitle || 'Untitled',
          completed
        });

        if (!isStopped()) {
          updateStatus({
            running: true,
            scanning: true,
            target: discovered.size,
            downloaded: alreadyDownloadedCount,
            statusText: `Scanning... found ${discovered.size} (${alreadyDownloadedCount} downloaded)`
          });
        }
      }

      if (isStopped()) break;

      const curScroller = getScrollContainer(cards[0]?.card);
      const curHeight = curScroller.scrollHeight || 0;
      const prevTop = curScroller.scrollTop || 0;

      if (discovered.size > prevCount || curHeight > lastScrollHeight + 50) {
        emptyScrolls = 0;
        lastScrollHeight = Math.max(lastScrollHeight, curHeight);
      } else {
        emptyScrolls++;
      }

      if (emptyScrolls >= MAX_SCAN_EMPTY_SCROLLS) {
        break;
      }

      curScroller.scrollBy({ top: Math.max(curScroller.clientHeight * 0.85, 500), behavior: 'instant' });
      await sleep(650);

      if ((curScroller.scrollTop || 0) > prevTop + 20) {
        emptyScrolls = Math.max(0, emptyScrolls - 1);
      }
    }

    const endScroller = getScrollContainer();
    endScroller.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });

    const allItems = Array.from(discovered.values());
    const total = allItems.length;
    const missingItems = allItems.filter((it) => !it.completed);

    // Register scanned state with background so Retry 2K / 1K Retry works cleanly
    await sendMessage({
      type: 'FINISH_SCAN',
      items: allItems.map((it) => ({
        stableKey: it.stableKey,
        uniqueKey: it.uniqueKey,
        title: it.title,
        cardIds: it.cardIds,
        completed: it.completed
      }))
    });

    if (isStopped()) {
      window.__flowMissingItems = [];
      updateStatus({
        running: false,
        scanning: false,
        retrying: false,
        autoDetect: true,
        target: total,
        downloaded: alreadyDownloadedCount,
        missingCount: 0,
        missingKeys: [],
        missingTitles: [],
        statusText: `Scan stopped: Found ${total} (${alreadyDownloadedCount} downloaded).`
      });
      return;
    }

    // Case A: Fresh gallery (0 downloaded yet) -> don't show Retry buttons, just prompt Start Download
    if (alreadyDownloadedCount === 0) {
      window.__flowMissingItems = [];
      updateStatus({
        running: false,
        scanning: false,
        retrying: false,
        autoDetect: true,
        target: total,
        downloaded: 0,
        skipped: 0,
        missingCount: 0,
        missingKeys: [],
        missingTitles: [],
        statusText: total > 0
          ? `Scan complete: ${total} images found (none downloaded yet). Click Start Download.`
          : 'Scan complete: No images found on this page.'
      });
      return;
    }

    // Case B: All images already downloaded
    if (missingItems.length === 0) {
      window.__flowMissingItems = [];
      updateStatus({
        running: false,
        scanning: false,
        retrying: false,
        autoDetect: true,
        target: total,
        downloaded: alreadyDownloadedCount,
        skipped: 0,
        missingCount: 0,
        missingKeys: [],
        missingTitles: [],
        statusText: `All ${total} images are already downloaded!`
      });
      return;
    }

    // Case C: Partially downloaded -> show ONLY genuinely missing items in Retry!
    window.__flowMissingItems = missingItems.map((it) => ({ ...it, isSkipped: false }));
    updateStatus({
      running: false,
      scanning: false,
      retrying: false,
      autoDetect: true,
      target: total,
      downloaded: alreadyDownloadedCount,
      skipped: 0,
      missingCount: missingItems.length,
      missingKeys: missingItems.map((it) => it.stableKey),
      missingTitles: missingItems.map((it) => it.title || 'Untitled'),
      statusText: `Scan complete: ${alreadyDownloadedCount}/${total} downloaded, ${missingItems.length} missing. Click Retry.`
    });
  }

  async function runFlow2K(userConfig) {
    const runId = Date.now();
    currentRunId = runId;
    window.__flowRunId = runId;

    const CONFIG = {
      DELAY_BETWEEN_CARDS_MS: userConfig.delayMs ?? 8000,
      OVERLAY_TIMEOUT_MS: 12000,
      DOWNLOAD_TIMEOUT_MS: 90000,
      AUTO_DETECT: Boolean(userConfig.autoDetect),
      TARGET_UNIQUE_IMAGES: Boolean(userConfig.autoDetect) ? Infinity : (userConfig.targetImages ?? 50),
      MAX_SCROLL_ATTEMPTS: 8,
      REPORT_WAIT_MS: Math.max(0, userConfig.reportWaitSec ?? 20) * 1000,
      WAIT_FOR_COMPLETE: Boolean(userConfig.waitForComplete),
      SKIP_EXISTING: userConfig.skipExisting !== false
    };

    const isStopped = () => stopRequested || window.stopFlowDownloader || currentRunId !== runId;

    const processedKeys = new Set();
    const discoveredKeys = new Set();
    const triggeredItems = new Map(); // stableKey -> item
    const failedItems = new Map();    // stableKey -> item
    window.__flowMissingItems = [];
    window.__flowSkippedItems = [];
    let triggeredCount = 0;
    let downloadedCount = 0;
    let skippedCount = 0;
    let emptyScrolls = 0;
    let lastScrollHeight = 0;

    const getDisplayTarget = () => (CONFIG.AUTO_DETECT ? discoveredKeys.size : CONFIG.TARGET_UNIQUE_IMAGES);

    updateStatus({
      running: true,
      retrying: false,
      mode: CONFIG.WAIT_FOR_COMPLETE ? 'safe' : 'timer',
      autoDetect: CONFIG.AUTO_DETECT,
      downloaded: 0,
      target: CONFIG.AUTO_DETECT ? 0 : CONFIG.TARGET_UNIQUE_IMAGES,
      skipped: 0,
      triggered: 0,
      unmatchedCompleted: 0,
      missingCount: 0,
      missingTitles: [],
      missingKeys: [],
      statusText: CONFIG.WAIT_FOR_COMPLETE ? 'Scrolling to top (Safe Mode)...' : 'Scrolling to top (Timer Mode)...'
    });

    const sample = getGalleryCards()[0]?.card;
    const scroller = getScrollContainer(sample);
    scroller.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(700);

    while (triggeredCount + skippedCount < CONFIG.TARGET_UNIQUE_IMAGES && !isStopped()) {
      const allVisible = getGalleryCards();
      for (const c of allVisible) {
        discoveredKeys.add(c.stableKey);
      }
      if (CONFIG.AUTO_DETECT && discoveredKeys.size > 0) {
        updateStatus({ target: discoveredKeys.size });
      }

      const pending = allVisible.filter((item) => !processedKeys.has(item.stableKey));

      if (pending.length === 0) {
        const curScroller = getScrollContainer(allVisible[0]?.card);
        const curHeight = curScroller.scrollHeight || 0;
        const prevTop = curScroller.scrollTop || 0;

        if (curHeight > lastScrollHeight + 50) {
          lastScrollHeight = curHeight;
          emptyScrolls = 0;
        } else {
          emptyScrolls++;
        }

        if (emptyScrolls >= CONFIG.MAX_SCROLL_ATTEMPTS) {
          break;
        }

        updateStatus({
          target: getDisplayTarget(),
          statusText: CONFIG.AUTO_DETECT
            ? `Scanning gallery (found ${discoveredKeys.size}, scroll ${emptyScrolls}/${CONFIG.MAX_SCROLL_ATTEMPTS})...`
            : `Scrolling gallery (${emptyScrolls}/${CONFIG.MAX_SCROLL_ATTEMPTS})...`
        });
        curScroller.scrollBy({ top: Math.max(curScroller.clientHeight * 0.75, 400), behavior: 'smooth' });
        await sleep(1800);

        // If scroll actually moved downward on a tall gallery, give it fresh attempts to load cards
        if ((curScroller.scrollTop || 0) > prevTop + 20) {
          emptyScrolls = Math.max(0, emptyScrolls - 1);
        }
        continue;
      }

      emptyScrolls = 0;
      lastScrollHeight = Math.max(lastScrollHeight, getScrollContainer(allVisible[0]?.card).scrollHeight || 0);

      for (const item of pending) {
        if (triggeredCount + skippedCount >= CONFIG.TARGET_UNIQUE_IMAGES || isStopped()) break;
        processedKeys.add(item.stableKey);

        let cardTitle = '';
        if (CONFIG.SKIP_EXISTING) {
          item.card.scrollIntoView({ behavior: 'instant', block: 'center' });
          cardTitle = await waitForCardTitle(item.card, item.img);
          const skipRes = await sendMessage({
            type: 'IS_ALREADY_DOWNLOADED',
            title: cardTitle,
            uniqueKey: item.uniqueKey,
            stableKey: item.stableKey,
            cardIds: item.cardIds
          });
          console.log('[Flow 2K Ext] Skip check:', cardTitle || item.cardIds[0] || item.stableKey, '->', skipRes);
          if (skipRes && skipRes.downloaded) {
            item.title = cardTitle || 'Already downloaded';
            item.isSkipped = true;
            window.__flowSkippedItems.push(item);
            skippedCount++;
            updateStatus({
              skipped: skippedCount,
              statusText: `Skipped (${skippedCount}): ${(item.title || '').slice(0, 28)}...`
            });
            continue;
          }
        }

        item.title = cardTitle || getCardTitle(item.card, item.img) || 'Untitled';
        triggeredItems.set(item.stableKey, item);

        updateStatus({
          running: true,
          target: getDisplayTarget(),
          statusText: CONFIG.WAIT_FOR_COMPLETE
            ? CONFIG.AUTO_DETECT
              ? `Safe download (${downloadedCount + 1}, found ${discoveredKeys.size}): ${item.title.slice(0, 22)}...`
              : `Safe download (${downloadedCount + 1}/${Math.max(1, CONFIG.TARGET_UNIQUE_IMAGES - skippedCount)}): ${item.title.slice(0, 22)}...`
            : `Triggering card (${triggeredCount + 1})...`
        });

        try {
          await triggerDownloadForCard(item, {
            resolution: '2k',
            waitForComplete: CONFIG.WAIT_FOR_COMPLETE,
            overlayTimeoutMs: CONFIG.OVERLAY_TIMEOUT_MS,
            downloadTimeoutMs: CONFIG.DOWNLOAD_TIMEOUT_MS,
            isStopped
          });
          triggeredCount++;
          if (CONFIG.WAIT_FOR_COMPLETE) {
            downloadedCount++;
            updateStatus({
              downloaded: downloadedCount,
              triggered: triggeredCount,
              statusText: `Downloaded ${downloadedCount} (Skipped: ${skippedCount})`
            });
          } else {
            updateStatus({
              triggered: triggeredCount,
              statusText: `Triggered ${triggeredCount} (waiting ${CONFIG.DELAY_BETWEEN_CARDS_MS}ms)...`
            });
          }
          if (!isStopped()) {
            const afterDelayMs = CONFIG.WAIT_FOR_COMPLETE ? 1000 : CONFIG.DELAY_BETWEEN_CARDS_MS;
            await sleep(afterDelayMs);
          }
        } catch (err) {
          console.log('[Flow 2K Ext] Card failed:', err.message);
          if (!isStopped()) {
            failedItems.set(item.stableKey, item);
          }
          await forceCloseAllMenus();
          await sleep(1000);
        }
      }
    }

    // Build missing report: ONLY items that actually failed or did not finish downloading!
    // Skipped items are ALREADY downloaded on disk and MUST NEVER appear in missing / retry.
    const missingMap = new Map();
    for (const [key, item] of failedItems.entries()) {
      missingMap.set(key, item);
    }

    let unmatchedCompleted = 0;

    if (!CONFIG.WAIT_FOR_COMPLETE && !isStopped()) {
      const uncompRes = await waitForInFlightDownloads(
        CONFIG.REPORT_WAIT_MS,
        Array.from(triggeredItems.keys()),
        isStopped,
        'in-flight download(s)'
      );
      const missingKeysFromBg = Array.isArray(uncompRes?.uncompleted) ? uncompRes.uncompleted : [];
      unmatchedCompleted = uncompRes?.unmatchedCompleted || 0;

      for (const key of missingKeysFromBg) {
        const item = triggeredItems.get(key);
        if (item && !item.isSkipped) {
          missingMap.set(key, item);
        }
      }
    }

    // Clean guarantee: exclude any skipped item from missing list
    for (const [key, item] of Array.from(missingMap.entries())) {
      if (item?.isSkipped) missingMap.delete(key);
    }

    window.__flowMissingItems = Array.from(missingMap.values());
    const missingKeys = window.__flowMissingItems.map((i) => i.stableKey);
    const missingTitles = window.__flowMissingItems.map((i) => i.title || 'Untitled');

    await forceCloseAllMenus();

    const finalPayload = {
      running: false,
      retrying: false,
      autoDetect: CONFIG.AUTO_DETECT,
      target: getDisplayTarget(),
      skipped: skippedCount,
      triggered: triggeredCount,
      unmatchedCompleted,
      missingCount: window.__flowMissingItems.length,
      missingKeys,
      missingTitles,
      statusText: isStopped()
        ? `Stopped. Skipped: ${skippedCount}, Missing: ${window.__flowMissingItems.length}`
        : CONFIG.WAIT_FOR_COMPLETE
          ? `Done (Safe): Downloaded ${downloadedCount}, Skipped ${skippedCount}, Missing ${window.__flowMissingItems.length}.`
          : `Report: Triggered ${triggeredCount}, Skipped ${skippedCount}, Missing ${window.__flowMissingItems.length}.`
    };
    if (CONFIG.WAIT_FOR_COMPLETE) {
      finalPayload.downloaded = downloadedCount;
    }
    updateStatus(finalPayload);
  }

  async function retryMissingItems(delayMs, resolution = '2k', waitForComplete = false, reportWaitSec = 20, bgMissingKeys = null) {
    const runId = Date.now();
    currentRunId = runId;
    window.__flowRunId = runId;

    const isStopped = () => stopRequested || window.stopFlowDownloader || currentRunId !== runId;

    // Never include skipped items in retry
    let items = (window.__flowMissingItems || []).filter((it) => it && !it.isSkipped);

    // Filter out items that already finished downloading since the report was generated
    const uncompRes = await sendMessage({ type: 'GET_UNCOMPLETED_DOWNLOADS' });
    if (Array.isArray(uncompRes?.uncompleted)) {
      const uncompletedSet = new Set(uncompRes.uncompleted);
      items = items.filter((it) => uncompletedSet.has(it.stableKey));
    } else if (Array.isArray(bgMissingKeys) && bgMissingKeys.length > 0) {
      const bgSet = new Set(bgMissingKeys);
      items = items.filter((it) => bgSet.has(it.stableKey));
    }

    // Deduplicate by stableKey
    const uniqueMap = new Map();
    for (const it of items) {
      if (!uniqueMap.has(it.stableKey)) uniqueMap.set(it.stableKey, it);
    }
    items = Array.from(uniqueMap.values());
    window.__flowMissingItems = items;

    if (items.length === 0) {
      updateStatus({
        running: false,
        retrying: false,
        missingCount: 0,
        missingKeys: [],
        missingTitles: [],
        statusText: 'All missing items are already downloaded!'
      });
      return;
    }

    const findLiveCard = async (targetItem) => {
      if (targetItem.menuBtn && targetItem.menuBtn.isConnected && targetItem.card && targetItem.card.isConnected) {
        return {
          card: targetItem.card,
          menuBtn: targetItem.menuBtn,
          img: targetItem.img?.isConnected ? targetItem.img : targetItem.card.querySelector('img')
        };
      }

      const matchCard = () => {
        const cards = getGalleryCards();
        for (const c of cards) {
          if (c.stableKey === targetItem.stableKey || c.uniqueKey === targetItem.uniqueKey) {
            return c;
          }
          if (Array.isArray(targetItem.cardIds) && targetItem.cardIds.length > 0) {
            const targetIdSet = new Set(targetItem.cardIds);
            if (c.cardIds.some((id) => id.length >= 8 && targetIdSet.has(id))) {
              return c;
            }
          }
          if (targetItem.title && targetItem.title !== 'Untitled' && (c.card.textContent || '').includes(targetItem.title)) {
            return c;
          }
        }
        return null;
      };

      for (let scrollTry = 0; scrollTry < 10; scrollTry++) {
        if (isStopped()) return null;
        const found = matchCard();
        if (found) return found;
        const scroller = getScrollContainer();
        scroller.scrollBy({ top: scroller.clientHeight * 0.75, behavior: 'smooth' });
        await sleep(1200);
      }
      return null;
    };

    updateStatus({
      running: true,
      retrying: true,
      statusText: 'Scrolling to top for retry...'
    });
    const topScroller = getScrollContainer();
    topScroller.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(700);

    const failedMap = new Map();
    const attemptedItems = new Map();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (isStopped()) {
        for (let j = i; j < items.length; j++) {
          failedMap.set(items[j].stableKey, items[j]);
        }
        break;
      }

      updateStatus({
        statusText: `Retrying ${resolution.toUpperCase()} (${i + 1}/${items.length}): ${(item.title || '').slice(0, 22)}...`
      });

      try {
        const live = await findLiveCard(item);
        if (!live) throw new Error('Card not found after scrolling');

        const merged = {
          ...item,
          card: live.card,
          menuBtn: live.menuBtn,
          img: live.img || item.img,
          cardIds: Array.from(new Set([...(item.cardIds || []), ...(live.cardIds || [])]))
        };
        attemptedItems.set(merged.stableKey, merged);

        await triggerDownloadForCard(merged, {
          resolution,
          waitForComplete,
          overlayTimeoutMs: 12000,
          downloadTimeoutMs: 90000,
          isStopped
        });

        if (!isStopped()) {
          const afterDelayMs = waitForComplete ? 1000 : delayMs;
          await sleep(afterDelayMs);
        }
      } catch (err) {
        console.log('[Flow 2K Ext] Retry failed:', err.message);
        failedMap.set(item.stableKey, item);
        await forceCloseAllMenus();
        await sleep(1000);
      }
    }

    if (!waitForComplete && !isStopped()) {
      const waitMs = Math.max(0, reportWaitSec) * 1000;
      const afterRes = await waitForInFlightDownloads(
        waitMs,
        Array.from(attemptedItems.keys()),
        isStopped,
        'retry download(s)'
      );
      if (Array.isArray(afterRes?.uncompleted)) {
        const remSet = new Set(afterRes.uncompleted);
        for (const [key, item] of attemptedItems.entries()) {
          if (remSet.has(key)) {
            failedMap.set(key, item);
          }
        }
      }
    }

    const stillMissing = Array.from(failedMap.values()).filter((it) => !it.isSkipped);
    window.__flowMissingItems = stillMissing;
    const okCount = Math.max(0, items.length - stillMissing.length);

    await forceCloseAllMenus();

    updateStatus({
      running: false,
      retrying: false,
      missingCount: stillMissing.length,
      missingKeys: stillMissing.map((i) => i.stableKey),
      missingTitles: stillMissing.map((i) => i.title || 'Untitled'),
      statusText: isStopped()
        ? `Retry stopped: ${okCount} downloaded, ${stillMissing.length} still missing.`
        : `Retry done (${resolution.toUpperCase()}): ${okCount} downloaded, ${stillMissing.length} still missing.`
    });
  }
})();
