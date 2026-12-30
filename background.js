// Background service worker: tracks real browser downloads (both Safe Mode & Filename-matched Timer Mode)

let currentState = {
  running: false,
  downloaded: 0,
  target: 50,
  skipped: 0,
  missingCount: 0,
  missingTitles: [],
  statusText: 'Idle',
  activeTabId: null
};

let pendingDownloadResolve = null;
let pendingDownloadTimeout = null;
let trackedDownloadId = null;
let activeDownloadResolution = '2k';

// For Timer Mode filename tracking: key -> { normalizedTitle, completed }
const expectedDownloads = new Map();
let completedHistoryNames = [];
let currentHistoryLimit = 60;
let savedUniqueKeys = new Set();
let pendingUniqueKey = null;

function saveDownloadedKey(key) {
  if (!key || typeof key !== 'string') return;
  savedUniqueKeys.add(key);
  const arr = Array.from(savedUniqueKeys).slice(-500);
  savedUniqueKeys = new Set(arr);
  chrome.storage.local.set({ downloadedKeys: arr }).catch(() => {});
}

function normalizeText(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function clearPendingDownload(result) {
  if (pendingDownloadTimeout) {
    clearTimeout(pendingDownloadTimeout);
    pendingDownloadTimeout = null;
  }
  trackedDownloadId = null;
  if (pendingDownloadResolve) {
    const resolve = pendingDownloadResolve;
    pendingDownloadResolve = null;
    resolve(result);
  }
}

function matchCompletedFilename(filename) {
  if (!filename) return;
  const baseName = filename.split(/[\\/]/).pop();
  const normFile = normalizeText(baseName);

  for (const [key, entry] of expectedDownloads.entries()) {
    if (entry.completed) continue;
    const prefix = (entry.normalizedTitle || '').slice(0, 18);
    if (prefix.length >= 6 && normFile.includes(prefix)) {
      entry.completed = true;
      saveDownloadedKey(key);
      currentState.downloaded = Array.from(expectedDownloads.values()).filter((e) => e.completed).length;

      if (!currentState.running && Array.isArray(currentState.missingTitles) && currentState.missingTitles.length > 0) {
        currentState.missingTitles = currentState.missingTitles.filter((t) => {
          const nt = normalizeText(t).slice(0, 18);
          return !(nt.length >= 6 && normFile.includes(nt));
        });
        currentState.missingCount = currentState.missingTitles.length;
      }
      break;
    }
  }
}

chrome.downloads.onCreated.addListener((downloadItem) => {
  if (pendingDownloadResolve && trackedDownloadId === null) {
    trackedDownloadId = downloadItem.id;
  }
});

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  if (currentState.running && activeDownloadResolution === '1k' && downloadItem.filename) {
    const cleanName = downloadItem.filename.replace(/^1K[\\/]/i, '');
    suggest({ filename: '1K/' + cleanName, conflictAction: 'uniquify' });
    return;
  }
  suggest();
});

chrome.downloads.onChanged.addListener((delta) => {
  // 1. Safe Mode single-download tracking
  if (pendingDownloadResolve && delta.id === trackedDownloadId) {
    if (delta.state && delta.state.current === 'complete') {
      if (pendingUniqueKey) saveDownloadedKey(pendingUniqueKey);
      pendingUniqueKey = null;
      clearPendingDownload({ status: 'complete', id: delta.id });
    } else if (delta.state && delta.state.current === 'interrupted') {
      pendingUniqueKey = null;
      clearPendingDownload({
        status: 'interrupted',
        error: delta.error ? delta.error.current : 'Download interrupted'
      });
    }
  }

  // 2. Timer Mode filename-based tracking
  if (delta.state && delta.state.current === 'complete' && expectedDownloads.size > 0) {
    chrome.downloads.search({ id: delta.id }, (items) => {
      if (items && items[0] && items[0].filename) {
        matchCompletedFilename(items[0].filename);
      }
    });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_STATUS') {
    sendResponse(currentState);
    return false;
  }

  if (message.type === 'START_DOWNLOAD') {
    const { tabId, config } = message;
    activeDownloadResolution = '2k';
    currentHistoryLimit = config.historyLimit || 60;
    expectedDownloads.clear();
    completedHistoryNames = [];
    currentState = {
      running: true,
      downloaded: 0,
      target: config.targetImages,
      skipped: 0,
      missingCount: 0,
      missingTitles: [],
      statusText: 'Checking download history...',
      activeTabId: tabId
    };

    const loadStorage = chrome.storage.local.get(['downloadedKeys']).then((res) => {
      savedUniqueKeys = new Set(res.downloadedKeys || []);
    }).catch(() => {});

    const loadHistory = config.skipExisting
      ? new Promise((resolve) => {
          chrome.downloads.search(
            { state: 'complete', exists: true, orderBy: ['-startTime'], limit: currentHistoryLimit },
            (items) => {
              completedHistoryNames = (items || [])
                .map((i) => normalizeText((i.filename || '').split(/[\\/]/).pop()))
                .filter(Boolean);
              resolve();
            }
          );
        })
      : Promise.resolve();

    Promise.all([loadStorage, loadHistory]).then(() =>
      chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js']
      })
    ).then(() => {
      chrome.tabs.sendMessage(tabId, { type: 'RUN_FLOW_2K', config });
      sendResponse({ ok: true });
    }).catch((err) => {
      currentState.running = false;
      currentState.statusText = 'Error: ' + err.message;
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }

  if (message.type === 'IS_ALREADY_DOWNLOADED') {
    const normTitle = normalizeText(message.title);
    const prefix = normTitle.slice(0, 18);

    const check = () => {
      // 1st check: must exist in Chrome's active (non-deleted) download history by title
      if (prefix.length < 6) {
        sendResponse({ downloaded: false });
        return;
      }
      const idx = completedHistoryNames.findIndex((name) => name.includes(prefix));
      if (idx === -1) {
        sendResponse({ downloaded: false });
        return;
      }

      // 2nd check: require img.src (savedUniqueKeys) match as well
      if (message.uniqueKey && savedUniqueKeys.has(message.uniqueKey)) {
        completedHistoryNames.splice(idx, 1);
        sendResponse({ downloaded: true });
      } else {
        sendResponse({ downloaded: false });
      }
    };

    if (completedHistoryNames.length === 0) {
      chrome.downloads.search(
        { state: 'complete', exists: true, orderBy: ['-startTime'], limit: currentHistoryLimit },
        (items) => {
          completedHistoryNames = (items || [])
            .map((i) => normalizeText((i.filename || '').split(/[\\/]/).pop()))
            .filter(Boolean);
          check();
        }
      );
      return true;
    }

    check();
    return false;
  }

  if (message.type === 'STOP_DOWNLOAD') {
    currentState.running = false;
    activeDownloadResolution = '2k';
    currentState.statusText = 'Stopping...';
    clearPendingDownload({ status: 'stopped' });
    if (currentState.activeTabId) {
      chrome.tabs.sendMessage(currentState.activeTabId, { type: 'STOP_FLOW_2K' }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'RETRY_MISSING') {
    const tabId = message.tabId || currentState.activeTabId;
    const resolution = message.resolution || '2k';
    activeDownloadResolution = resolution;
    currentState.running = true;
    currentState.statusText = `Retrying missing images (${resolution.toUpperCase()})...`;
    if (tabId) {
      chrome.tabs.sendMessage(tabId, {
        type: 'RETRY_MISSING_FLOW_2K',
        delayMs: message.delayMs || 8000,
        waitForComplete: Boolean(message.waitForComplete),
        reportWaitSec: message.reportWaitSec ?? 20,
        resolution
      }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'REGISTER_EXPECTED_DOWNLOAD') {
    const { key, title } = message;
    expectedDownloads.set(key, {
      normalizedTitle: normalizeText(title),
      completed: false
    });
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'GET_UNCOMPLETED_DOWNLOADS') {
    const uncompleted = [];
    for (const [key, entry] of expectedDownloads.entries()) {
      if (!entry.completed) {
        uncompleted.push(key);
      }
    }
    sendResponse({ uncompleted });
    return false;
  }

  if (message.type === 'WAIT_FOR_DOWNLOAD') {
    const timeoutMs = message.timeoutMs || 60000;
    clearPendingDownload({ status: 'cancelled' });
    pendingUniqueKey = message.uniqueKey || null;

    new Promise((resolve) => {
      pendingDownloadResolve = resolve;
      pendingDownloadTimeout = setTimeout(() => {
        clearPendingDownload({ status: 'timeout' });
      }, timeoutMs);
    }).then((result) => {
      sendResponse(result);
    });
    return true;
  }

  if (message.type === 'UPDATE_STATUS') {
    currentState = { ...currentState, ...message.payload };
    if (message.payload && message.payload.running === false) {
      activeDownloadResolution = '2k';
    }
    return false;
  }

  return false;
});
