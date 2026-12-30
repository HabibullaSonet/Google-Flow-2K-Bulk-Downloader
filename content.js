(function () {
  if (window.__flow2KExtLoaded) return;
  window.__flow2KExtLoaded = true;

  let stopRequested = false;
  let currentRunId = 0;
  window.__flowMissingItems = window.__flowMissingItems || [];
  window.__flowSkippedItems = window.__flowSkippedItems || [];

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'STOP_FLOW_2K') {
      stopRequested = true;
      window.stopFlowDownloader = true;
      updateStatus({ running: false, statusText: 'Stopped by user' });
    } else if (message.type === 'RUN_FLOW_2K') {
      stopRequested = false;
      window.stopFlowDownloader = false;
      runFlow2K(message.config || {});
    } else if (message.type === 'RETRY_MISSING_FLOW_2K') {
      stopRequested = false;
      window.stopFlowDownloader = false;
      retryMissingItems(
        message.delayMs || 8000,
        message.resolution || '2k',
        Boolean(message.waitForComplete),
        message.reportWaitSec ?? 20
      );
    }
  });

  function updateStatus(payload) {
    chrome.runtime.sendMessage({ type: 'UPDATE_STATUS', payload }).catch(() => {});
  }

  function waitForRealDownload(timeoutMs = 60000, uniqueKey = null) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'WAIT_FOR_DOWNLOAD', timeoutMs, uniqueKey }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ status: 'error', error: chrome.runtime.lastError.message });
        } else {
          resolve(res || { status: 'unknown' });
        }
      });
    });
  }

  async function runFlow2K(userConfig) {
    const runId = Date.now();
    currentRunId = runId;
    window.__flowRunId = runId;

    const CONFIG = {
      DELAY_BETWEEN_CARDS_MS: userConfig.delayMs ?? 8000,
      OVERLAY_TIMEOUT_MS: 12000,
      DOWNLOAD_TIMEOUT_MS: 60000,
      TARGET_UNIQUE_IMAGES: userConfig.targetImages ?? 50,
      MAX_SCROLL_ATTEMPTS: 8,
      REPORT_WAIT_MS: (userConfig.reportWaitSec ?? 20) * 1000,
      WAIT_FOR_COMPLETE: Boolean(userConfig.waitForComplete),
      SKIP_EXISTING: userConfig.skipExisting !== false
    };

    const isStopped = () => stopRequested || window.stopFlowDownloader || currentRunId !== runId;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
          await sleep(220);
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
        await sleep(180);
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

        const uniqueKey = mainImg.currentSrc || mainImg.getAttribute('src') || card;
        cards.push({ card, menuBtn: btn, uniqueKey });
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
      return document.scrollingElement || document.body;
    }

    async function scrollToTop() {
      const sample = getGalleryCards()[0]?.card;
      const scroller = getScrollContainer(sample);
      scroller.scrollTo({ top: 0, behavior: 'instant' });
      window.scrollTo({ top: 0, behavior: 'instant' });
      await sleep(700);
    }

    async function waitForNewMenuPanel(beforeSet) {
      const start = Date.now();
      while (Date.now() - start < CONFIG.OVERLAY_TIMEOUT_MS) {
        if (isStopped()) return null;
        const fresh = getVisibleMenus().filter((el) => !beforeSet.has(el));
        if (fresh.length > 0) return fresh[fresh.length - 1];
        await sleep(60);
      }
      return null;
    }

    async function waitForNewSubmenu2K(beforeSet) {
      const start = Date.now();
      while (Date.now() - start < CONFIG.OVERLAY_TIMEOUT_MS) {
        if (isStopped()) return null;
        const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane, .mat-mdc-menu-panel, [role="menu"]'))
          .filter((el) => !beforeSet.has(el) && el.offsetHeight > 0);
        for (const pane of panes) {
          const items = Array.from(pane.querySelectorAll('button, [role="menuitem"], flow-menu-item, .mat-mdc-menu-item'));
          for (const el of items) {
            const t = el.textContent.toLowerCase();
            if (t.includes('2k') && t.includes('upscaled')) {
              return el.tagName === 'BUTTON' ? el : (el.querySelector('button') || el);
            }
          }
        }
        await sleep(60);
      }
      return null;
    }

    function getCardTitle(card, img) {
      const ignore = new Set(['more_vert', 'favorite', 'favorite_border', 'download', '2k', 'hd', 'upscaled', 'undo', 'redo', 'reply', 'auto_awesome']);
      const isGeneric = (s) =>
        !s ||
        ignore.has(s.toLowerCase()) ||
        /^tile displaying/i.test(s) ||
        /^(generated|flow)?\s*image$/i.test(s);

      // 1. Try visible innerText lines
      const lines = (card.innerText || '')
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 4 && !isGeneric(s));
      if (lines.length > 0) {
        return lines[0];
      }

      // 2. Fallback: scan textContent of child elements (works even if hidden by CSS :hover)
      const candidates = Array.from(card.querySelectorAll('span, p, div'))
        .filter((el) => el.children.length === 0)
        .map((el) => (el.textContent || '').trim())
        .filter((s) => s.length > 4 && s.length < 120 && !isGeneric(s));
      if (candidates.length > 0) {
        return candidates[0];
      }

      const alt = img?.getAttribute('alt')?.trim();
      if (alt && !isGeneric(alt)) return alt;
      const aria = card.getAttribute('aria-label')?.trim();
      if (aria && !isGeneric(aria)) return aria;
      return '';
    }

    async function waitForCardTitle(card, img) {
      for (let i = 0; i < 6; i++) {
        dispatchHover(card);
        dispatchHover(img);
        await sleep(120);
        const t = getCardTitle(card, img);
        if (t) return t;
      }
      return '';
    }

    async function processCard(item, waitForComplete) {
      await forceCloseAllMenus();

      item.card.scrollIntoView({ behavior: 'instant', block: 'center' });
      await sleep(250);
      dispatchHover(item.card);
      await sleep(150);

      const mainImg = item.card.querySelector('img');
      const title = getCardTitle(item.card, mainImg);
      if (!waitForComplete && title) {
        chrome.runtime.sendMessage({
          type: 'REGISTER_EXPECTED_DOWNLOAD',
          key: item.uniqueKey,
          title
        }).catch(() => {});
      }

      const beforeMenus = new Set(document.querySelectorAll('.mat-mdc-menu-panel, [role="menu"]'));
      item.menuBtn.click();

      const menuPanel = await waitForNewMenuPanel(beforeMenus);
      if (!menuPanel) throw new Error('Menu panel did not open');

      const downloadItem = Array.from(menuPanel.querySelectorAll('button, flow-menu-item, [role="menuitem"], .mat-mdc-menu-item'))
        .find((el) => el.textContent.toLowerCase().includes('download'));
      if (!downloadItem) throw new Error('Download button not found');

      const dlBtn = downloadItem.tagName === 'BUTTON' ? downloadItem : (downloadItem.querySelector('button') || downloadItem);
      const beforeSub = new Set(document.querySelectorAll('.cdk-overlay-pane, .mat-mdc-menu-panel, [role="menu"]'));
      dispatchHover(dlBtn);
      await sleep(150);
      if (!await waitForNewSubmenu2K(beforeSub)) {
        dlBtn.click();
      }

      const twoKBtn = await waitForNewSubmenu2K(beforeSub);
      if (!twoKBtn) throw new Error('2K Upscaled button not found');

      if (waitForComplete) {
        const downloadPromise = waitForRealDownload(CONFIG.DOWNLOAD_TIMEOUT_MS, item.uniqueKey);
        twoKBtn.click();
        await sleep(300);
        await forceCloseAllMenus();

        updateStatus({ statusText: `Waiting for 2K file download...` });
        const dlResult = await downloadPromise;
        if (dlResult.status !== 'complete') {
          throw new Error(`Download ${dlResult.status}${dlResult.error ? ': ' + dlResult.error : ''}`);
        }
      } else {
        twoKBtn.click();
        await sleep(300);
        await forceCloseAllMenus();
      }
    }

    const processedKeys = new Set();
    const triggeredItems = new Map();
    const failedItems = [];
    window.__flowMissingItems = [];
    window.__flowSkippedItems = [];
    let triggeredCount = 0;
    let downloadedCount = 0;
    let skippedCount = 0;
    let emptyScrolls = 0;

    updateStatus({
      running: true,
      downloaded: 0,
      target: CONFIG.TARGET_UNIQUE_IMAGES,
      skipped: 0,
      missingCount: 0,
      missingTitles: [],
      statusText: CONFIG.WAIT_FOR_COMPLETE ? 'Scrolling to top (Safe Mode)...' : 'Scrolling to top (Timer Mode)...'
    });

    await scrollToTop();

    while (triggeredCount + skippedCount < CONFIG.TARGET_UNIQUE_IMAGES && !isStopped()) {
      const allVisible = getGalleryCards();
      const pending = allVisible.filter((item) => !processedKeys.has(item.uniqueKey));

      if (pending.length === 0) {
        emptyScrolls++;
        if (emptyScrolls >= CONFIG.MAX_SCROLL_ATTEMPTS) {
          break;
        }
        updateStatus({ statusText: `Scrolling gallery (${emptyScrolls}/${CONFIG.MAX_SCROLL_ATTEMPTS})...` });
        const scroller = getScrollContainer(allVisible[0]?.card);
        scroller.scrollBy({ top: scroller.clientHeight * 0.75, behavior: 'smooth' });
        await sleep(1800);
        continue;
      }

      emptyScrolls = 0;

      for (const item of pending) {
        if (triggeredCount + skippedCount >= CONFIG.TARGET_UNIQUE_IMAGES || isStopped()) break;
        processedKeys.add(item.uniqueKey);

        let cardTitle = '';
        if (CONFIG.SKIP_EXISTING) {
          item.card.scrollIntoView({ behavior: 'instant', block: 'center' });
          const mainImg = item.card.querySelector('img');
          cardTitle = await waitForCardTitle(item.card, mainImg);
          if (cardTitle || item.uniqueKey) {
            const already = await new Promise((resolve) => {
              chrome.runtime.sendMessage({ type: 'IS_ALREADY_DOWNLOADED', title: cardTitle, uniqueKey: item.uniqueKey }, (res) => {
                resolve(Boolean(res?.downloaded));
              });
            });
            console.log('[Flow 2K Ext] Skip check:', cardTitle, '-> already:', already);
            if (already) {
              item.title = cardTitle || 'Skipped item';
              item.isSkipped = true;
              window.__flowSkippedItems.push(item);
              skippedCount++;
              updateStatus({
                skipped: skippedCount,
                statusText: `Skipped (${skippedCount}): ${cardTitle.slice(0, 25)}...`
              });
              continue;
            }
          }
        }

        item.title = cardTitle || getCardTitle(item.card, item.card.querySelector('img')) || 'Untitled';
        triggeredItems.set(item.uniqueKey, item);

        updateStatus({ statusText: `Triggering card (${triggeredCount + 1})...` });

        try {
          await processCard(item, CONFIG.WAIT_FOR_COMPLETE);
          triggeredCount++;
          if (CONFIG.WAIT_FOR_COMPLETE) {
            downloadedCount++;
            updateStatus({
              downloaded: downloadedCount,
              statusText: `Downloaded ${downloadedCount}`
            });
          } else {
            updateStatus({
              statusText: `Triggered ${triggeredCount} (waiting ${CONFIG.DELAY_BETWEEN_CARDS_MS}ms)...`
            });
          }
          await sleep(CONFIG.DELAY_BETWEEN_CARDS_MS);
        } catch (err) {
          console.log('[Flow 2K Ext] Card failed:', err.message);
          failedItems.push(item);
          await forceCloseAllMenus();
          await sleep(1000);
        }
      }
    }

    // In Timer Mode, wait 10s for in-flight downloads, then build missing report (NO auto-retry)
    const missingMap = new Map();
    for (const item of failedItems) {
      missingMap.set(item.uniqueKey, item);
    }

    if (!CONFIG.WAIT_FOR_COMPLETE && !isStopped()) {
      if (CONFIG.REPORT_WAIT_MS > 0) {
        const waitSec = Math.round(CONFIG.REPORT_WAIT_MS / 1000);
        updateStatus({ statusText: `Waiting ${waitSec}s for in-flight downloads before report...` });
        await sleep(CONFIG.REPORT_WAIT_MS);
      }

      const missingKeys = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_UNCOMPLETED_DOWNLOADS' }, (res) => {
          resolve(res?.uncompleted || []);
        });
      });

      for (const key of missingKeys) {
        const item = triggeredItems.get(key);
        if (item) missingMap.set(key, item);
      }
    }

    for (const item of window.__flowSkippedItems) {
      missingMap.set(item.uniqueKey, item);
    }

    window.__flowMissingItems = Array.from(missingMap.values());
    const missingTitles = window.__flowMissingItems.map((i) => i.title || 'Untitled');

    await forceCloseAllMenus();

    const finalPayload = {
      running: false,
      skipped: skippedCount,
      missingCount: window.__flowMissingItems.length,
      missingTitles,
      statusText: isStopped()
        ? `Stopped. Skipped: ${skippedCount}, Missing: ${window.__flowMissingItems.length}`
        : `Report: Triggered ${triggeredCount}, Skipped ${skippedCount}, Missing ${window.__flowMissingItems.length}.`
    };
    if (CONFIG.WAIT_FOR_COMPLETE) {
      finalPayload.downloaded = downloadedCount;
    }
    updateStatus(finalPayload);
  }

  async function retryMissingItems(delayMs, resolution = '2k', waitForComplete = false, reportWaitSec = 20) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let items = window.__flowMissingItems || [];

    // Filter out items that finished downloading after the report was generated
    const uncompletedKeys = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_UNCOMPLETED_DOWNLOADS' }, (res) => {
        resolve(res?.uncompleted || null);
      });
    });
    if (Array.isArray(uncompletedKeys)) {
      const uncompletedSet = new Set(uncompletedKeys);
      items = items.filter((it) => it.isSkipped || uncompletedSet.has(it.uniqueKey));
      window.__flowMissingItems = items;
    }

    if (items.length === 0) {
      updateStatus({ running: false, missingCount: 0, missingTitles: [], statusText: 'All missing items already downloaded!' });
      return;
    }

    const findScroller = () => {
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
    };

    const findLiveCard = async (targetItem) => {
      if (targetItem.menuBtn && targetItem.menuBtn.isConnected && targetItem.card && targetItem.card.isConnected) {
        return { card: targetItem.card, menuBtn: targetItem.menuBtn };
      }

      const matchCard = () => {
        const buttons = Array.from(document.querySelectorAll('button')).filter((b) => {
          const rect = b.getBoundingClientRect();
          if (rect.top < 75 || rect.width === 0 || rect.height === 0) return false;
          const label = (b.getAttribute('aria-label') || '').toLowerCase();
          const text = b.textContent.trim().toLowerCase();
          return text === 'more_vert' || text.includes('more_vert') || label.includes('more') || label.includes('option');
        });
        for (const btn of buttons) {
          let p = btn.parentElement;
          while (p && p !== document.body) {
            const img = Array.from(p.querySelectorAll('img')).find((i) => {
              const r = i.getBoundingClientRect();
              return r.width > 120 && r.height > 120;
            });
            if (img) {
              const pRect = p.getBoundingClientRect();
              if (pRect.width < 650 && pRect.height < 650) {
                const key = img.currentSrc || img.getAttribute('src');
                if (key === targetItem.uniqueKey) return { card: p, menuBtn: btn };
                if (targetItem.title && (p.textContent || '').includes(targetItem.title)) {
                  return { card: p, menuBtn: btn };
                }
                break;
              }
            }
            p = p.parentElement;
          }
        }
        return null;
      };

      for (let scrollTry = 0; scrollTry < 8; scrollTry++) {
        const found = matchCard();
        if (found) return found;
        const scroller = findScroller();
        scroller.scrollBy({ top: scroller.clientHeight * 0.75, behavior: 'smooth' });
        await sleep(1200);
      }
      return null;
    };

    // Scroll to top before starting retry
    updateStatus({ statusText: 'Scrolling to top for retry...' });
    const topScroller = findScroller();
    topScroller.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(700);

    const stillMissing = [];
    let retriedOk = 0;

    for (let i = 0; i < items.length; i++) {
      if (stopRequested || window.stopFlowDownloader) {
        stillMissing.push(...items.slice(i));
        break;
      }
      const item = items[i];
      updateStatus({ statusText: `Retrying ${resolution.toUpperCase()} (${i + 1}/${items.length}): ${(item.title || '').slice(0, 22)}...` });

      try {
        const live = await findLiveCard(item);
        if (!live) throw new Error('Card not found after scrolling');

        live.card.scrollIntoView({ behavior: 'instant', block: 'center' });
        await sleep(250);
        live.menuBtn.click();
        await sleep(500);
        const menus = Array.from(document.querySelectorAll('.mat-mdc-menu-panel, [role="menu"]')).filter((el) => el.offsetHeight > 0);
        const menuPanel = menus[menus.length - 1];
        if (!menuPanel) throw new Error('Menu did not open');

        const downloadItem = Array.from(menuPanel.querySelectorAll('button, flow-menu-item, [role="menuitem"], .mat-mdc-menu-item'))
          .find((el) => el.textContent.toLowerCase().includes('download'));
        if (!downloadItem) throw new Error('Download button not found');
        const dlBtn = downloadItem.tagName === 'BUTTON' ? downloadItem : (downloadItem.querySelector('button') || downloadItem);
        dlBtn.click();
        await sleep(500);

        const allItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane flow-menu-item'));
        const targetEl = allItems.find((el) => {
          const t = el.textContent.toLowerCase();
          if (resolution === '1k') {
            return (t.includes('1k') || t.includes('original') || t.includes('standard')) && !t.includes('2k') && !t.includes('4k');
          }
          return t.includes('2k') && t.includes('upscaled');
        });
        const targetBtn = targetEl ? (targetEl.tagName === 'BUTTON' ? targetEl : (targetEl.querySelector('button') || targetEl)) : null;
        if (!targetBtn) throw new Error(`${resolution.toUpperCase()} button not found`);

        if (waitForComplete) {
          const dlPromise = waitForRealDownload(60000, item.uniqueKey);
          targetBtn.click();
          await sleep(300);
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));

          const res = await dlPromise;
          if (res.status !== 'complete') throw new Error(`Download ${res.status}`);
          retriedOk++;
          await sleep(delayMs);
        } else {
          if (item.title) {
            chrome.runtime.sendMessage({
              type: 'REGISTER_EXPECTED_DOWNLOAD',
              key: item.uniqueKey,
              title: item.title
            }).catch(() => {});
          }
          targetBtn.click();
          await sleep(300);
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
          retriedOk++;
          await sleep(delayMs);
        }
      } catch (err) {
        stillMissing.push(item);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        await sleep(1000);
      }
    }

    if (!waitForComplete && !(stopRequested || window.stopFlowDownloader)) {
      const waitMs = Math.max(0, reportWaitSec) * 1000;
      if (waitMs > 0) {
        updateStatus({ statusText: `Waiting ${reportWaitSec}s for retry downloads to finish...` });
        await sleep(waitMs);
      }
      const remainingKeys = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_UNCOMPLETED_DOWNLOADS' }, (res) => {
          resolve(res?.uncompleted || null);
        });
      });
      if (Array.isArray(remainingKeys)) {
        const remSet = new Set(remainingKeys);
        const triggeredUncompleted = items.filter((it) => !stillMissing.includes(it) && remSet.has(it.uniqueKey));
        stillMissing.push(...triggeredUncompleted);
      }
    }

    window.__flowMissingItems = stillMissing;
    updateStatus({
      running: false,
      missingCount: stillMissing.length,
      missingTitles: stillMissing.map((i) => i.title || 'Untitled'),
      statusText: `Retry done: ${items.length - stillMissing.length} downloaded, ${stillMissing.length} still missing.`
    });
  }
})();
