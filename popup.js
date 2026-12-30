const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const retryBtn = document.getElementById('retryBtn');
const retry1KBtn = document.getElementById('retry1KBtn');
const retryActionsEl = document.getElementById('retryActions');
const targetInput = document.getElementById('targetImages');
const delayInput = document.getElementById('delayMs');
const historyLimitInput = document.getElementById('historyLimit');
const reportWaitInput = document.getElementById('reportWaitSec');
const waitForCompleteInput = document.getElementById('waitForComplete');
const skipExistingInput = document.getElementById('skipExisting');

const downloadedEl = document.getElementById('downloadedCount');
const targetEl = document.getElementById('targetCount');
const skippedEl = document.getElementById('skippedCount');
const missingEl = document.getElementById('missingCount');
const statusTextEl = document.getElementById('statusText');
const missingListEl = document.getElementById('missingList');

function renderState(state) {
  if (!state) return;
  startBtn.disabled = state.running;
  stopBtn.disabled = !state.running;
  downloadedEl.textContent = state.downloaded ?? 0;
  targetEl.textContent = state.target ?? 50;
  skippedEl.textContent = state.skipped ?? 0;
  const missingCount = state.missingCount ?? 0;
  missingEl.textContent = missingCount;
  statusTextEl.textContent = state.statusText || 'Idle';

  if (!state.running && missingCount > 0) {
    retryActionsEl.style.display = 'flex';
    retryBtn.textContent = `Retry 2K (${missingCount})`;
    retry1KBtn.textContent = `1K Retry (${missingCount})`;
    const titles = state.missingTitles || [];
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

startBtn.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  const config = {
    targetImages: parseInt(targetInput.value, 10) || 50,
    delayMs: parseInt(delayInput.value, 10) || 8000,
    historyLimit: parseInt(historyLimitInput.value, 10) || 60,
    reportWaitSec: Number.isNaN(parseInt(reportWaitInput.value, 10)) ? 20 : parseInt(reportWaitInput.value, 10),
    waitForComplete: waitForCompleteInput.checked,
    skipExisting: skipExistingInput.checked
  };

  chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', tabId: tab.id, config }, (res) => {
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
  if (!tab) return;
  chrome.runtime.sendMessage({
    type: 'RETRY_MISSING',
    tabId: tab.id,
    delayMs: parseInt(delayInput.value, 10) || 8000,
    waitForComplete: waitForCompleteInput.checked,
    reportWaitSec: Number.isNaN(parseInt(reportWaitInput.value, 10)) ? 20 : parseInt(reportWaitInput.value, 10),
    resolution
  }, () => {
    pollStatus();
  });
}

retryBtn.addEventListener('click', () => triggerRetry('2k'));
retry1KBtn.addEventListener('click', () => triggerRetry('1k'));

pollStatus();
setInterval(pollStatus, 800);
