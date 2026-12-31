const SETTINGS_KEY = 'flow2k_settings';
const SESSION_KEY = 'flow2k_session';

const DEFAULT_SETTINGS = {
  autoDetect: true,
  targetImages: 50,
  delaySec: 8,
  historyLimit: 60,
  reportWaitSec: 20,
  waitForComplete: true,
  skipExisting: true
};

const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const scanBtn = document.getElementById('scanBtn');
const retryBtn = document.getElementById('retryBtn');
const retry1KBtn = document.getElementById('retry1KBtn');
const retryActionsEl = document.getElementById('retryActions');
const autoDetectInput = document.getElementById('autoDetect');
const targetFieldEl = document.getElementById('targetField');
const targetInput = document.getElementById('targetImages');
const delayFieldEl = document.getElementById('delayField');
const delayInput = document.getElementById('delaySec');
const historyLimitInput = document.getElementById('historyLimit');
const reportWaitFieldEl = document.getElementById('reportWaitField');
const reportWaitInput = document.getElementById('reportWaitSec');
const waitForCompleteInput = document.getElementById('waitForComplete');
const skipExistingInput = document.getElementById('skipExisting');

const downloadedEl = document.getElementById('downloadedCount');
const targetEl = document.getElementById('targetCount');
const skippedEl = document.getElementById('skippedCount');
const missingEl = document.getElementById('missingCount');
const statusTextEl = document.getElementById('statusText');
const missingListEl = document.getElementById('missingList');

let settingsLoaded = false;

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampFloat(raw, fallback, min, max) {
  const n = parseFloat(raw);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n * 2) / 2));
}

function syncTargetFieldState() {
  const isAuto = autoDetectInput.checked;
  targetInput.disabled = isAuto;
  if (targetFieldEl) {
    targetFieldEl.classList.toggle('disabled', isAuto);
  }
}

function syncSafeModeFields() {
  const isSafe = waitForCompleteInput.checked;
  delayInput.disabled = isSafe;
  reportWaitInput.disabled = isSafe;
  if (delayFieldEl) {
    delayFieldEl.classList.toggle('disabled', isSafe);
  }
  if (reportWaitFieldEl) {
    reportWaitFieldEl.classList.toggle('disabled', isSafe);
  }
}

function readSettingsFromForm() {
  const delaySec = clampFloat(delayInput.value, DEFAULT_SETTINGS.delaySec, 0, 60);
  return {
    autoDetect: autoDetectInput.checked,
    targetImages: clampInt(targetInput.value, DEFAULT_SETTINGS.targetImages, 1, 500),
    delaySec,
    delayMs: Math.round(delaySec * 1000),
    historyLimit: clampInt(historyLimitInput.value, DEFAULT_SETTINGS.historyLimit, 10, 1000),
    reportWaitSec: clampInt(reportWaitInput.value, DEFAULT_SETTINGS.reportWaitSec, 0, 120),
    waitForComplete: waitForCompleteInput.checked,
    skipExisting: skipExistingInput.checked
  };
}

function applySettingsToForm(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // Backwards-compatible migration from old delayMs-only settings
  if (settings && settings.delaySec == null && typeof settings.delayMs === 'number') {
    merged.delaySec = clampFloat(settings.delayMs / 1000, DEFAULT_SETTINGS.delaySec, 0, 60);
  }
  autoDetectInput.checked = Boolean(merged.autoDetect);
  targetInput.value = merged.targetImages;
  delayInput.value = merged.delaySec;
  historyLimitInput.value = merged.historyLimit;
  reportWaitInput.value = merged.reportWaitSec;
  waitForCompleteInput.checked = Boolean(merged.waitForComplete);
  skipExistingInput.checked = merged.skipExisting !== false;
  syncTargetFieldState();
  syncSafeModeFields();
}

function saveSettings() {
  const settings = readSettingsFromForm();
  chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
  return settings;
}

function renderState(state) {
  if (!state) return;
  const isRunning = Boolean(state.running);
  startBtn.disabled = isRunning;
  scanBtn.disabled = isRunning;
  stopBtn.disabled = !isRunning;

  downloadedEl.textContent = state.downloaded ?? 0;
  if (state.autoDetect) {
    const detected = state.target || 0;
    targetEl.textContent = detected > 0 ? `${detected}` : 'Auto';
    if (detected > 0) {
      targetInput.value = detected;
    }
  } else {
    targetEl.textContent = state.target ?? readSettingsFromForm().targetImages;
  }
  skippedEl.textContent = state.skipped ?? 0;

  const missingCount = state.missingCount ?? 0;
  missingEl.textContent = missingCount;

  let status = state.statusText || 'Idle';
  if (!isRunning && (state.unmatchedCompleted || 0) > 0 && !status.toLowerCase().includes('unmatched')) {
    status += ` (Unmatched completed: ${state.unmatchedCompleted})`;
  }
  statusTextEl.textContent = status;

  if (!isRunning && missingCount > 0) {
    retryActionsEl.style.display = 'flex';
    retryBtn.textContent = `Retry 2K (${missingCount})`;
    retry1KBtn.textContent = `1K Retry (${missingCount})`;
    const titles = Array.isArray(state.missingTitles) ? state.missingTitles : [];
    if (titles.length > 0) {
      missingListEl.style.display = 'block';
      missingListEl.textContent = 'Missing: ' + titles.join(', ');
    } else {
      missingListEl.style.display = 'none';
    }
  } else {
    retryActionsEl.style.display = 'none';
    missingListEl.style.display = 'none';
  }
}

function pollStatus() {
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (state) => {
    if (!chrome.runtime.lastError && state) {
      renderState(state);
    }
  });
}

async function initPopup() {
  // Hydrate settings and last known session directly from storage immediately (prevents flash of defaults)
  try {
    const res = await chrome.storage.local.get([SETTINGS_KEY, SESSION_KEY]);
    applySettingsToForm(res[SETTINGS_KEY]);
    settingsLoaded = true;
    const savedState = res[SESSION_KEY]?.currentState;
    if (savedState) {
      renderState(savedState);
    } else {
      const s = readSettingsFromForm();
      targetEl.textContent = s.autoDetect ? 'Auto' : s.targetImages;
    }
  } catch {
    settingsLoaded = true;
  }

  pollStatus();
  setInterval(pollStatus, 700);
}

[targetInput, delayInput, historyLimitInput, reportWaitInput].forEach((input) => {
  input.addEventListener('input', () => {
    if (!settingsLoaded) return;
    saveSettings();
  });
  input.addEventListener('change', () => {
    if (!settingsLoaded) return;
    const s = saveSettings();
    applySettingsToForm(s);
    // Only mirror input value into target display while idle
    chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (state) => {
      if (!chrome.runtime.lastError && state && !state.running) {
        targetEl.textContent = s.autoDetect ? 'Auto' : s.targetImages;
      }
    });
  });
});

autoDetectInput.addEventListener('change', () => {
  if (!settingsLoaded) return;
  syncTargetFieldState();
  const s = saveSettings();
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (state) => {
    if (!chrome.runtime.lastError && state && !state.running) {
      targetEl.textContent = s.autoDetect ? 'Auto' : s.targetImages;
    }
  });
});

[waitForCompleteInput, skipExistingInput].forEach((checkbox) => {
  checkbox.addEventListener('change', () => {
    if (!settingsLoaded) return;
    if (checkbox === waitForCompleteInput) {
      syncSafeModeFields();
    }
    saveSettings();
  });
});

startBtn.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  const config = saveSettings();
  applySettingsToForm(config);

  chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', tabId: tab.id, config }, (res) => {
    if (chrome.runtime.lastError) {
      statusTextEl.textContent = 'Error: ' + chrome.runtime.lastError.message;
      return;
    }
    if (res && !res.ok) {
      statusTextEl.textContent = 'Error: ' + res.error;
    } else {
      pollStatus();
    }
  });
});

scanBtn.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  // Turn on Auto detect automatically when user clicks Scan
  autoDetectInput.checked = true;
  syncTargetFieldState();
  const settings = saveSettings();

  chrome.runtime.sendMessage({
    type: 'SCAN_GALLERY',
    tabId: tab.id,
    historyLimit: settings.historyLimit
  }, (res) => {
    if (chrome.runtime.lastError) {
      statusTextEl.textContent = 'Error: ' + chrome.runtime.lastError.message;
      return;
    }
    if (res && !res.ok) {
      statusTextEl.textContent = 'Error: ' + res.error;
    } else {
      pollStatus();
    }
  });
});

stopBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'STOP_DOWNLOAD' }, () => {
    pollStatus();
  });
});

async function triggerRetry(resolution) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const settings = saveSettings();
  applySettingsToForm(settings);

  chrome.runtime.sendMessage({
    type: 'RETRY_MISSING',
    tabId: tab ? tab.id : null,
    delayMs: settings.delayMs,
    waitForComplete: settings.waitForComplete,
    reportWaitSec: settings.reportWaitSec,
    resolution
  }, (res) => {
    if (chrome.runtime.lastError) {
      statusTextEl.textContent = 'Error: ' + chrome.runtime.lastError.message;
      return;
    }
    if (res && !res.ok) {
      statusTextEl.textContent = 'Error: ' + res.error;
    } else {
      pollStatus();
    }
  });
}

retryBtn.addEventListener('click', () => triggerRetry('2k'));
retry1KBtn.addEventListener('click', () => triggerRetry('1k'));

initPopup();
