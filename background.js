// Background service worker: MV3-persistent, race-free Safe Mode & smart Timer Mode download tracking

const SESSION_KEY = 'flow2k_session';
const RECORDS_KEY = 'downloadedRecords';
const LEGACY_KEYS_KEY = 'downloadedKeys';
const MAX_RECORDS = 2000;
const MAX_COMPLETED_IDS = 500;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'and', 'or', 'by', 'is', 'as', 'from', 'into', 'over', 'under'
]);

const GENERIC_TOKENS = new Set([
  '2k', '1k', '4k', 'hd', 'upscaled', 'jpg', 'jpeg', 'png', 'webp', 'image', 'images', 'flow', 'download', 'animate'
]);

function createDefaultState() {
  return {
    running: false,
    scanning: false,
    retrying: false,
    mode: 'safe',
    autoDetect: true,
    downloaded: 0,
    target: 0,
    skipped: 0,
    triggered: 0,
    unmatchedCompleted: 0,
    missingCount: 0,
    missingTitles: [],
    missingKeys: [],
    statusText: 'Idle',
    activeTabId: null,
    activeResolution: '2k'
  };
}

let currentState = createDefaultState();
let activeDownloadResolution = '2k';
let runStartedAt = 0;

// stableKey -> { key, title, normalizedTitle, titleTokens, cardIds, triggeredAt, completed, downloadId, filename, fileHash, resolution }
let expectedDownloads = new Map();
let completedDownloadIds = new Set();
let unmatchedDownloadIds = new Set();

// Persistent history records: stableKey -> { downloadId, filename, basename, fileHash, title, resolution, savedAt }
let downloadedRecords = {};
let savedUniqueKeys = new Set();

// Active download history snapshot for the current run's skip/scan checks (strictly bounded by History Check Limit)
let completedHistoryItems = [];
let activeHistoryById = new Map();
let currentHistoryLimit = 60;

// Safe Mode pending download state
let pendingDownload = null; // { token, stableKey, uniqueKey, title, cardIds, resolution, startedAt, trackedDownloadId, result }
let pendingWaitResolve = null;
let pendingWaitTimeout = null;
let hydrationPromise = null;
let persistTimer = null;

function normalizeText(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function getBaseName(filepath) {
  return (filepath || '').split(/[\\/]/).pop() || '';
}

function isInOneKFolder(filepath) {
  const normalized = (filepath || '').replace(/\\/g, '/').toLowerCase();
  return /\/1k\/[^/]+$/.test(normalized) || /^1k\/[^/]+$/.test(normalized);
}

function stripFilenameNoise(baseName) {
  let stem = (baseName || '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')      // extension
    .replace(/\s*\(\d+\)\s*$/, '')          // Chrome duplicate suffix (1)
    .replace(/[_-]?(1k|2k|4k|upscaled)$/i, ''); // resolution suffix

  // Extract trailing 8+ char hex hash (e.g., _866c9e5a) if present
  let fileHash = '';
  const hashMatch = stem.match(/(?:^|[_-])([a-f0-9]{8,32})$/i);
  if (hashMatch && /[a-f]/i.test(hashMatch[1]) && /\d/.test(hashMatch[1])) {
    fileHash = hashMatch[1].toLowerCase();
    stem = stem.slice(0, hashMatch.index);
  }

  return { stem, fileHash };
}

function tokenize(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  const tokens = norm
    .split('_')
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t) && !GENERIC_TOKENS.has(t));
  return Array.from(new Set(tokens));
}

function extractFileInfo(filename) {
  const baseName = getBaseName(filename);
  const { stem, fileHash } = stripFilenameNoise(baseName);
  const normStem = normalizeText(stem);
  const normFull = normalizeText(baseName);
  const tokens = tokenize(stem);
  return { baseName, stem, normStem, normFull, fileHash, tokens };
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

function scoreEntryAgainstFile(entry, fileInfo) {
  if (!entry || !fileInfo) return 0;

  // Tier 1: Exact ID / hash match (100% confident)
  const cardIds = Array.isArray(entry.cardIds) ? entry.cardIds : [];
  if (fileInfo.fileHash && cardIds.includes(fileInfo.fileHash)) {
    return 1000;
  }
  for (const id of cardIds) {
    if (id && id.length >= 8 && fileInfo.normFull.includes(id)) {
      return 950;
    }
  }

  // Tier 2: Full normalized title match (high confidence)
  const normTitle = entry.normalizedTitle || '';
  if (normTitle.length >= 10 && fileInfo.normStem.length >= 6) {
    if (fileInfo.normStem.includes(normTitle) || normTitle.includes(fileInfo.normStem)) {
      return 500 + Math.min(normTitle.length, fileInfo.normStem.length);
    }
  }

  // Tier 3: Token similarity (avoids false collisions from identical 18-char prefixes!)
  const titleTokens = Array.isArray(entry.titleTokens) ? entry.titleTokens : tokenize(entry.title);
  const fileTokens = fileInfo.tokens;
  if (titleTokens.length === 0 || fileTokens.length === 0) return 0;

  const fileSet = new Set(fileTokens);
  const matched = titleTokens.filter((t) => fileSet.has(t));
  const matchedCount = matched.length;
  if (matchedCount === 0) return 0;

  if (matchedCount === 1) {
    // Only allow a 1-token match if it is a very specific long word and the file has <= 2 tokens
    if (fileTokens.length > 2 || matched[0].length < 7) return 0;
  }

  const fileCoverage = matchedCount / fileTokens.length;
  const titleCoverage = matchedCount / titleTokens.length;
  if (fileCoverage < 0.5 || titleCoverage < 0.4) return 0;

  return 100 * (0.6 * fileCoverage + 0.4 * titleCoverage) + matchedCount * 5;
}

function getCompletedExpectedCount() {
  let count = 0;
  for (const entry of expectedDownloads.values()) {
    if (entry.completed) count++;
  }
  return count;
}

function addCompletedDownloadId(id) {
  if (id == null) return;
  completedDownloadIds.add(id);
  if (completedDownloadIds.size > MAX_COMPLETED_IDS) {
    const arr = Array.from(completedDownloadIds).slice(-MAX_COMPLETED_IDS);
    completedDownloadIds = new Set(arr);
  }
}

function serializeSession() {
  return {
    currentState,
    activeDownloadResolution,
    runStartedAt,
    currentHistoryLimit,
    expectedDownloads: Array.from(expectedDownloads.entries()),
    completedDownloadIds: Array.from(completedDownloadIds).slice(-MAX_COMPLETED_IDS),
    unmatchedDownloadIds: Array.from(unmatchedDownloadIds).slice(-MAX_COMPLETED_IDS),
    pendingDownload: pendingDownload
      ? {
          token: pendingDownload.token,
          stableKey: pendingDownload.stableKey,
          uniqueKey: pendingDownload.uniqueKey,
          title: pendingDownload.title,
          cardIds: pendingDownload.cardIds,
          resolution: pendingDownload.resolution,
          startedAt: pendingDownload.startedAt,
          trackedDownloadId: pendingDownload.trackedDownloadId,
          result: pendingDownload.result
        }
      : null
  };
}

function persistSessionNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  return chrome.storage.local.set({ [SESSION_KEY]: serializeSession() }).catch(() => {});
}

function schedulePersistSession() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    chrome.storage.local.set({ [SESSION_KEY]: serializeSession() }).catch(() => {});
  }, 150);
}

function pruneRecords() {
  const keys = Object.keys(downloadedRecords);
  if (keys.length <= MAX_RECORDS) return;
  keys
    .sort((a, b) => (downloadedRecords[a]?.savedAt || 0) - (downloadedRecords[b]?.savedAt || 0))
    .slice(0, keys.length - MAX_RECORDS)
    .forEach((k) => delete downloadedRecords[k]);
}

function saveDownloadedRecord({ stableKey, uniqueKey, downloadId, filename, title, resolution }) {
  if (!stableKey) return;
  const info = extractFileInfo(filename);
  const existing = downloadedRecords[stableKey];

  // Do not let a 1K fallback overwrite a verified 2K download record
  if (resolution === '1k' && existing && existing.resolution === '2k') {
    return;
  }

  downloadedRecords[stableKey] = {
    downloadId: downloadId ?? existing?.downloadId ?? null,
    filename: filename || existing?.filename || '',
    basename: info.baseName || existing?.basename || '',
    fileHash: info.fileHash || existing?.fileHash || '',
    title: title || existing?.title || '',
    resolution: resolution || '2k',
    savedAt: Date.now()
  };
  pruneRecords();

  if (resolution !== '1k') {
    savedUniqueKeys.add(stableKey);
    if (uniqueKey) savedUniqueKeys.add(uniqueKey);
    if (savedUniqueKeys.size > MAX_RECORDS) {
      savedUniqueKeys = new Set(Array.from(savedUniqueKeys).slice(-MAX_RECORDS));
    }
  }

  chrome.storage.local.set({
    [RECORDS_KEY]: downloadedRecords,
    [LEGACY_KEYS_KEY]: Array.from(savedUniqueKeys)
  }).catch(() => {});
}

async function ensureHydrated() {
  if (!hydrationPromise) {
    hydrationPromise = chrome.storage.local
      .get([SESSION_KEY, RECORDS_KEY, LEGACY_KEYS_KEY])
      .then((res) => {
        const sess = res[SESSION_KEY];
        if (sess) {
          currentState = { ...createDefaultState(), ...(sess.currentState || {}) };
          activeDownloadResolution = sess.activeDownloadResolution || currentState.activeResolution || '2k';
          runStartedAt = sess.runStartedAt || 0;
          currentHistoryLimit = sess.currentHistoryLimit || 60;
          expectedDownloads = new Map(Array.isArray(sess.expectedDownloads) ? sess.expectedDownloads : []);
          completedDownloadIds = new Set(Array.isArray(sess.completedDownloadIds) ? sess.completedDownloadIds : []);
          unmatchedDownloadIds = new Set(Array.isArray(sess.unmatchedDownloadIds) ? sess.unmatchedDownloadIds : []);
          if (!pendingDownload && sess.pendingDownload) {
            pendingDownload = sess.pendingDownload;
          }
        }
        downloadedRecords = res[RECORDS_KEY] && typeof res[RECORDS_KEY] === 'object' ? res[RECORDS_KEY] : {};
        savedUniqueKeys = new Set(Array.isArray(res[LEGACY_KEYS_KEY]) ? res[LEGACY_KEYS_KEY] : []);
      })
      .catch(() => {});
  }
  await hydrationPromise;
}

function clearPendingWait(result) {
  if (pendingWaitTimeout) {
    clearTimeout(pendingWaitTimeout);
    pendingWaitTimeout = null;
  }
  if (pendingWaitResolve) {
    const resolve = pendingWaitResolve;
    pendingWaitResolve = null;
    resolve(result);
  }
}

function finalizePendingDownload(result) {
  if (!pendingDownload) {
    clearPendingWait(result);
    return;
  }
  pendingDownload.result = result;
  if (pendingWaitResolve) {
    clearPendingWait(result);
    pendingDownload = null;
  }
  persistSessionNow();
}

function searchDownloads(query) {
  return new Promise((resolve) => {
    chrome.downloads.search(query, (items) => {
      if (chrome.runtime.lastError) {
        resolve([]);
      } else {
        resolve(items || []);
      }
    });
  });
}

async function loadActiveHistory(limit) {
  const safeLimit = Math.min(1000, Math.max(10, parseInt(limit, 10) || 60));
  currentHistoryLimit = safeLimit;

  const items = await searchDownloads({
    state: 'complete',
    exists: true,
    orderBy: ['-startTime'],
    limit: safeLimit
  });

  // Exclude 1K fallback downloads so they never cause a 2K download to be skipped
  completedHistoryItems = items
    .filter((i) => i.filename && !isInOneKFolder(i.filename))
    .map((i) => ({
      id: i.id,
      filename: i.filename,
      info: extractFileInfo(i.filename),
      consumed: false
    }));

  activeHistoryById = new Map();
  for (const h of completedHistoryItems) {
    activeHistoryById.set(h.id, h);
  }
}

async function markEntryCompleted(entry, downloadItem, resolution) {
  if (!entry || !downloadItem) return;
  entry.completed = true;
  entry.downloadId = downloadItem.id;
  entry.filename = downloadItem.filename || '';
  entry.fileHash = extractFileInfo(downloadItem.filename).fileHash || '';
  entry.resolution = resolution || activeDownloadResolution || '2k';

  addCompletedDownloadId(downloadItem.id);
  unmatchedDownloadIds.delete(downloadItem.id);
  currentState.unmatchedCompleted = unmatchedDownloadIds.size;

  saveDownloadedRecord({
    stableKey: entry.key,
    uniqueKey: entry.uniqueKey,
    downloadId: downloadItem.id,
    filename: downloadItem.filename,
    title: entry.title,
    resolution: entry.resolution
  });

  currentState.downloaded = getCompletedExpectedCount();

  // If a late download finished after the report was generated, remove it from missing immediately
  if (!currentState.running && Array.isArray(currentState.missingKeys) && currentState.missingKeys.includes(entry.key)) {
    const remainingKeys = [];
    const remainingTitles = [];
    for (const k of currentState.missingKeys) {
      if (k === entry.key) continue;
      remainingKeys.push(k);
      const ent = expectedDownloads.get(k);
      remainingTitles.push(ent?.title || 'Untitled');
    }
    currentState.missingKeys = remainingKeys;
    currentState.missingTitles = remainingTitles;
    currentState.missingCount = remainingKeys.length;
  }

  await persistSessionNow();
}

async function matchCompletedDownload(downloadItem) {
  if (!downloadItem || !downloadItem.filename) return;
  if (completedDownloadIds.has(downloadItem.id)) return;

  // Ignore unrelated downloads created before this run began
  const itemStartMs = downloadItem.startTime ? new Date(downloadItem.startTime).getTime() : 0;
  if (runStartedAt > 0 && itemStartMs > 0 && itemStartMs < runStartedAt - 2000) {
    return;
  }

  // Respect 1K vs 2K folder routing
  const isOneK = isInOneKFolder(downloadItem.filename);
  if (activeDownloadResolution === '2k' && isOneK) return;

  const fileInfo = extractFileInfo(downloadItem.filename);

  let bestKey = null;
  let bestEntry = null;
  let bestScore = 0;

  for (const [key, entry] of expectedDownloads.entries()) {
    if (entry.completed) continue;
    const score = scoreEntryAgainstFile(entry, fileInfo);
    if (score <= 0) continue;

    if (
      score > bestScore ||
      (score === bestScore && bestEntry && (entry.triggeredAt || 0) < (bestEntry.triggeredAt || 0))
    ) {
      bestScore = score;
      bestKey = key;
      bestEntry = entry;
    }
  }

  if (bestEntry) {
    await markEntryCompleted(bestEntry, downloadItem, isOneK ? '1k' : activeDownloadResolution);
  } else if (expectedDownloads.size > 0) {
    // Track genuinely completed files during this run that could not be matched by title/ID
    unmatchedDownloadIds.add(downloadItem.id);
    currentState.unmatchedCompleted = unmatchedDownloadIds.size;
    await persistSessionNow();
  }
}

async function sendTabMessage(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve({ ok: true, res });
      }
    });
  });
}

async function resolveWorkingTabId(preferredTabId, fallbackTabId) {
  const tryIds = [preferredTabId, fallbackTabId].filter((id) => typeof id === 'number');
  for (const id of tryIds) {
    try {
      const tab = await chrome.tabs.get(id);
      if (tab && tab.id) return tab.id;
    } catch {
      // Tab closed or unavailable
    }
  }
  return null;
}

// Track newly created download in Safe Mode
chrome.downloads.onCreated.addListener((downloadItem) => {
  ensureHydrated().then(() => {
    if (!pendingDownload || pendingDownload.trackedDownloadId !== null || pendingDownload.result) {
      return;
    }
    const createdMs = downloadItem.startTime ? new Date(downloadItem.startTime).getTime() : Date.now();
    if (createdMs >= (pendingDownload.startedAt || 0) - 2500) {
      pendingDownload.trackedDownloadId = downloadItem.id;
      persistSessionNow();
    }
  });
});

// Route 1K Retry downloads into 1K/ subfolder
chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  const shouldRoute1K = currentState.running && activeDownloadResolution === '1k';
  if (shouldRoute1K && downloadItem.filename) {
    const cleanName = downloadItem.filename.replace(/^1K[\\/]/i, '');
    suggest({ filename: '1K/' + cleanName, conflictAction: 'uniquify' });
    return;
  }
  suggest();
});

// Track completion/interruption for both Safe Mode and Timer Mode
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !delta.state) return;
  const state = delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  ensureHydrated().then(async () => {
    // 1. Safe Mode exact tracked download ID
    if (pendingDownload && delta.id === pendingDownload.trackedDownloadId) {
      if (state === 'complete') {
        const items = await searchDownloads({ id: delta.id });
        const item = items[0] || { id: delta.id, filename: '' };
        const entry = expectedDownloads.get(pendingDownload.stableKey) || {
          key: pendingDownload.stableKey,
          uniqueKey: pendingDownload.uniqueKey,
          title: pendingDownload.title || 'Untitled',
          normalizedTitle: normalizeText(pendingDownload.title),
          titleTokens: tokenize(pendingDownload.title),
          cardIds: pendingDownload.cardIds || [],
          triggeredAt: pendingDownload.startedAt || Date.now(),
          completed: false
        };
        expectedDownloads.set(pendingDownload.stableKey, entry);
        await markEntryCompleted(entry, item, pendingDownload.resolution || activeDownloadResolution);
        finalizePendingDownload({ status: 'complete', id: delta.id, filename: item.filename || '' });
      } else {
        finalizePendingDownload({
          status: 'interrupted',
          error: delta.error ? delta.error.current : 'Download interrupted'
        });
      }
      return;
    }

    // 2. Timer Mode / Late completion tracking
    if (state === 'complete' && expectedDownloads.size > 0) {
      const items = await searchDownloads({ id: delta.id });
      if (items[0]) {
        await matchCompletedDownload(items[0]);
      }
    }
  });
});

// Hydrate immediately on worker wake-up
ensureHydrated();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'GET_STATUS') {
    ensureHydrated().then(() => {
      sendResponse(currentState);
    });
    return true;
  }

  if (message.type === 'START_DOWNLOAD') {
    ensureHydrated().then(async () => {
      const { tabId, config } = message;
      activeDownloadResolution = '2k';
      currentHistoryLimit = config.historyLimit || 60;
      runStartedAt = Date.now();
      expectedDownloads.clear();
      completedDownloadIds.clear();
      unmatchedDownloadIds.clear();
      completedHistoryItems = [];
      activeHistoryById.clear();
      clearPendingWait({ status: 'cancelled' });
      pendingDownload = null;

      const isAuto = Boolean(config.autoDetect);
      currentState = {
        running: true,
        scanning: false,
        retrying: false,
        mode: config.waitForComplete ? 'safe' : 'timer',
        autoDetect: isAuto,
        downloaded: 0,
        target: isAuto ? 0 : config.targetImages,
        skipped: 0,
        triggered: 0,
        unmatchedCompleted: 0,
        missingCount: 0,
        missingTitles: [],
        missingKeys: [],
        statusText: config.skipExisting ? 'Checking active download history...' : 'Starting...',
        activeTabId: tabId,
        activeResolution: '2k'
      };
      await persistSessionNow();

      try {
        if (config.skipExisting) {
          await loadActiveHistory(currentHistoryLimit);
        }

        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content.js']
        });

        const sendRes = await sendTabMessage(tabId, { type: 'RUN_FLOW_2K', config });
        if (!sendRes.ok) {
          throw new Error('Could not reach page script. Please refresh the Google Flow tab and try again.');
        }

        sendResponse({ ok: true });
      } catch (err) {
        currentState.running = false;
        currentState.statusText = 'Error: ' + err.message;
        await persistSessionNow();
        sendResponse({ ok: false, error: err.message });
      }
    });
    return true;
  }

  if (message.type === 'IS_ALREADY_DOWNLOADED') {
    ensureHydrated().then(async () => {
      const stableKey = buildStableKey(message.stableKey || message.uniqueKey);
      const uniqueKey = message.uniqueKey || stableKey;
      const cardIds = Array.isArray(message.cardIds) ? message.cardIds.map((s) => s.toLowerCase()) : [];
      const title = message.title || '';

      if (completedHistoryItems.length === 0) {
        await loadActiveHistory(currentHistoryLimit);
      }

      // 1st check (100% accurate & strictly bounded to History Check Limit):
      // saved record must still exist within the latest `History Check Limit` active 2K downloads
      const rec = downloadedRecords[stableKey];
      if (rec && rec.resolution === '2k' && rec.downloadId != null) {
        const histHit = activeHistoryById.get(rec.downloadId);
        if (histHit && !histHit.consumed) {
          histHit.consumed = true;
          sendResponse({ downloaded: true, reason: 'record' });
          return;
        }
        // If record is outside current History Check Limit or deleted, do not scan unlimited history
      }

      // 2nd check: exact hash / ID match against active (exists: true) 2K history within History Check Limit
      if (cardIds.length > 0) {
        const idHit = completedHistoryItems.find((h) => {
          if (h.consumed) return false;
          if (h.info.fileHash && cardIds.includes(h.info.fileHash)) return true;
          return cardIds.some((id) => id.length >= 8 && h.info.normFull.includes(id));
        });
        if (idHit) {
          idHit.consumed = true;
          saveDownloadedRecord({
            stableKey,
            uniqueKey,
            downloadId: idHit.id,
            filename: idHit.filename,
            title,
            resolution: '2k'
          });
          sendResponse({ downloaded: true, reason: 'history-id' });
          return;
        }
      }

      // 3rd check (legacy keys): require BOTH saved stableKey/uniqueKey AND strong filename match within History Check Limit
      if (savedUniqueKeys.has(stableKey) || savedUniqueKeys.has(uniqueKey)) {
        const probeEntry = {
          cardIds,
          title,
          normalizedTitle: normalizeText(title),
          titleTokens: tokenize(title)
        };
        let bestHit = null;
        let bestScore = 0;
        for (const h of completedHistoryItems) {
          if (h.consumed) continue;
          const score = scoreEntryAgainstFile(probeEntry, h.info);
          if (score > bestScore) {
            bestScore = score;
            bestHit = h;
          }
        }
        if (bestHit && bestScore >= 60) {
          bestHit.consumed = true;
          saveDownloadedRecord({
            stableKey,
            uniqueKey,
            downloadId: bestHit.id,
            filename: bestHit.filename,
            title,
            resolution: '2k'
          });
          sendResponse({ downloaded: true, reason: 'legacy-history' });
          return;
        }
      }

      sendResponse({ downloaded: false });
    });
    return true;
  }

  if (message.type === 'SCAN_GALLERY') {
    ensureHydrated().then(async () => {
      const { tabId } = message;
      currentHistoryLimit = Math.min(1000, Math.max(10, parseInt(message.historyLimit, 10) || currentHistoryLimit || 60));
      expectedDownloads.clear();
      completedDownloadIds.clear();
      unmatchedDownloadIds.clear();
      completedHistoryItems = [];
      activeHistoryById.clear();

      currentState = {
        ...currentState,
        running: true,
        scanning: true,
        retrying: false,
        autoDetect: true,
        downloaded: 0,
        skipped: 0,
        triggered: 0,
        unmatchedCompleted: 0,
        missingCount: 0,
        missingKeys: [],
        missingTitles: [],
        target: 0,
        statusText: `Checking last ${currentHistoryLimit} downloads...`,
        activeTabId: tabId,
        activeResolution: '2k'
      };
      await persistSessionNow();

      try {
        await loadActiveHistory(currentHistoryLimit);

        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content.js']
        });

        const sendRes = await sendTabMessage(tabId, {
          type: 'SCAN_FLOW_2K',
          historyLimit: currentHistoryLimit
        });
        if (!sendRes.ok) {
          throw new Error('Could not reach page script. Please refresh the Google Flow tab and try again.');
        }

        sendResponse({ ok: true });
      } catch (err) {
        currentState.running = false;
        currentState.scanning = false;
        currentState.statusText = 'Error: ' + err.message;
        await persistSessionNow();
        sendResponse({ ok: false, error: err.message });
      }
    });
    return true;
  }

  if (message.type === 'FINISH_SCAN') {
    ensureHydrated().then(async () => {
      const items = Array.isArray(message.items) ? message.items : [];
      expectedDownloads.clear();
      const now = Date.now();
      items.forEach((it, idx) => {
        const stableKey = buildStableKey(it.stableKey || it.uniqueKey);
        if (!stableKey) return;
        expectedDownloads.set(stableKey, {
          key: stableKey,
          uniqueKey: it.uniqueKey || stableKey,
          title: it.title || 'Untitled',
          normalizedTitle: normalizeText(it.title),
          titleTokens: tokenize(it.title),
          cardIds: Array.isArray(it.cardIds) ? it.cardIds.map((s) => s.toLowerCase()) : [],
          triggeredAt: now + idx,
          completed: Boolean(it.completed),
          downloadId: null,
          filename: '',
          fileHash: '',
          resolution: '2k'
        });
      });
      await persistSessionNow();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'STOP_DOWNLOAD') {
    ensureHydrated().then(async () => {
      currentState.running = false;
      currentState.scanning = false;
      currentState.retrying = false;
      activeDownloadResolution = '2k';
      currentState.activeResolution = '2k';
      currentState.statusText = 'Stopped by user';
      finalizePendingDownload({ status: 'stopped' });

      if (currentState.activeTabId) {
        await sendTabMessage(currentState.activeTabId, { type: 'STOP_FLOW_2K' });
      }
      await persistSessionNow();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'RETRY_MISSING') {
    ensureHydrated().then(async () => {
      const targetTabId = await resolveWorkingTabId(currentState.activeTabId, message.tabId);
      if (!targetTabId) {
        currentState.running = false;
        currentState.retrying = false;
        currentState.statusText = 'Error: Google Flow tab is closed. Please reopen it.';
        await persistSessionNow();
        sendResponse({ ok: false, error: currentState.statusText });
        return;
      }

      const resolution = message.resolution || '2k';
      activeDownloadResolution = resolution;
      currentState.activeTabId = targetTabId;
      currentState.activeResolution = resolution;
      currentState.running = true;
      currentState.retrying = true;
      currentState.mode = message.waitForComplete ? 'safe' : 'timer';
      currentState.statusText = `Retrying missing images (${resolution.toUpperCase()})...`;
      await persistSessionNow();

      const sendRes = await sendTabMessage(targetTabId, {
        type: 'RETRY_MISSING_FLOW_2K',
        delayMs: message.delayMs || 8000,
        waitForComplete: Boolean(message.waitForComplete),
        reportWaitSec: message.reportWaitSec ?? 20,
        resolution,
        missingKeys: currentState.missingKeys || []
      });

      if (!sendRes.ok) {
        currentState.running = false;
        currentState.retrying = false;
        activeDownloadResolution = '2k';
        currentState.activeResolution = '2k';
        currentState.statusText = 'Error: Could not reach Google Flow tab. Refresh tab before retrying.';
        await persistSessionNow();
        sendResponse({ ok: false, error: currentState.statusText });
        return;
      }

      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'REGISTER_EXPECTED_DOWNLOAD') {
    ensureHydrated().then(async () => {
      const stableKey = buildStableKey(message.stableKey || message.key);
      const title = message.title || '';
      const cardIds = Array.isArray(message.cardIds) ? message.cardIds.map((s) => s.toLowerCase()) : [];

      expectedDownloads.set(stableKey, {
        key: stableKey,
        uniqueKey: message.uniqueKey || message.key || stableKey,
        title,
        normalizedTitle: normalizeText(title),
        titleTokens: tokenize(title),
        cardIds,
        triggeredAt: Date.now(),
        completed: false,
        downloadId: null,
        filename: '',
        fileHash: '',
        resolution: message.resolution || activeDownloadResolution || '2k'
      });

      await persistSessionNow();
      sendResponse({ ok: true, stableKey });
    });
    return true;
  }

  if (message.type === 'GET_UNCOMPLETED_DOWNLOADS') {
    ensureHydrated().then(() => {
      const uncompleted = [];
      for (const [key, entry] of expectedDownloads.entries()) {
        if (!entry.completed) {
          uncompleted.push(key);
        }
      }
      sendResponse({ uncompleted, unmatchedCompleted: unmatchedDownloadIds.size });
    });
    return true;
  }

  // Step 1 of race-free Safe Mode: arm tracking BEFORE clicking the 2K/1K button
  if (message.type === 'PREPARE_DOWNLOAD') {
    ensureHydrated().then(async () => {
      clearPendingWait({ status: 'cancelled' });
      const stableKey = buildStableKey(message.stableKey || message.uniqueKey);
      const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const title = message.title || '';
      const cardIds = Array.isArray(message.cardIds) ? message.cardIds.map((s) => s.toLowerCase()) : [];
      const resolution = message.resolution || activeDownloadResolution || '2k';

      // Ensure expectedDownloads entry exists before download begins
      expectedDownloads.set(stableKey, {
        key: stableKey,
        uniqueKey: message.uniqueKey || stableKey,
        title,
        normalizedTitle: normalizeText(title),
        titleTokens: tokenize(title),
        cardIds,
        triggeredAt: Date.now(),
        completed: false,
        downloadId: null,
        filename: '',
        fileHash: '',
        resolution
      });

      pendingDownload = {
        token,
        stableKey,
        uniqueKey: message.uniqueKey || stableKey,
        title,
        cardIds,
        resolution,
        startedAt: Date.now(),
        trackedDownloadId: null,
        result: null
      };

      await persistSessionNow();
      sendResponse({ ok: true, token, stableKey });
    });
    return true;
  }

  // Step 2 of race-free Safe Mode: wait for the armed download to reach complete/interrupted/timeout
  if (message.type === 'WAIT_FOR_DOWNLOAD') {
    ensureHydrated().then(async () => {
      const timeoutMs = message.timeoutMs || 90000;
      if (!pendingDownload || (message.token && pendingDownload.token !== message.token)) {
        sendResponse({ status: 'cancelled' });
        return;
      }

      // Already finished between PREPARE_DOWNLOAD and WAIT_FOR_DOWNLOAD
      if (pendingDownload.result) {
        const res = pendingDownload.result;
        pendingDownload = null;
        await persistSessionNow();
        sendResponse(res);
        return;
      }

      // In case SW restarted while the download was already finishing
      if (pendingDownload.trackedDownloadId != null) {
        const items = await searchDownloads({ id: pendingDownload.trackedDownloadId });
        const item = items[0];
        if (item && item.state === 'complete') {
          const entry = expectedDownloads.get(pendingDownload.stableKey);
          if (entry) {
            await markEntryCompleted(entry, item, pendingDownload.resolution || activeDownloadResolution);
          }
          pendingDownload = null;
          await persistSessionNow();
          sendResponse({ status: 'complete', id: item.id, filename: item.filename || '' });
          return;
        }
        if (item && item.state === 'interrupted') {
          const err = item.error || 'Download interrupted';
          pendingDownload = null;
          await persistSessionNow();
          sendResponse({ status: 'interrupted', error: err });
          return;
        }
      }

      new Promise((resolve) => {
        pendingWaitResolve = resolve;
        pendingWaitTimeout = setTimeout(() => {
          finalizePendingDownload({ status: 'timeout' });
        }, timeoutMs);
      }).then((result) => {
        sendResponse(result);
      });
    });
    return true;
  }

  if (message.type === 'UPDATE_STATUS') {
    ensureHydrated().then(async () => {
      currentState = { ...currentState, ...(message.payload || {}) };
      if (message.payload && message.payload.running === false) {
        currentState.scanning = false;
        currentState.retrying = false;
        activeDownloadResolution = '2k';
        currentState.activeResolution = '2k';
        await persistSessionNow();
      } else {
        schedulePersistSession();
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});
