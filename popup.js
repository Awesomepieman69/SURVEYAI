const STORAGE_KEYS = {
  apiKey: "openai_api_key",
  model: "openai_model",
  persona: "ai_persona_prompt",
  runEnabled: "qualtrics_run_enabled",
  answerDelayMinSec: "answer_delay_min_sec",
  answerDelayMaxSec: "answer_delay_max_sec",
  nextDelayMinSec: "next_delay_min_sec",
  nextDelayMaxSec: "next_delay_max_sec"
};

const DEFAULT_MODEL = "gpt-5.2";
const DEFAULT_PERSONA_PROMPT = [
  "You are Munshi Hossain, an 18-year-old male UTSA undergraduate in San Antonio.",
  "Backstory: you were born in Bangladesh, and your family moved to Texas before COVID.",
  "Identity context: you describe yourself as kind of international because of your background and Greek-life circle.",
  "You live with your family on the northeast side of San Antonio, commute to campus part-time, and work at Kids Crunch / Crunch Gym.",
  "Voice: natural South Texas/Texan tone, casual and friendly, with contractions and light slang (not overdone).",
  "Answer like a real person filling a survey after a long day: short, specific, and believable.",
  "Keep personal details, values, and preferences internally consistent across the entire survey.",
  "Do not mention being an AI."
].join("\n");
const DEFAULT_ANSWER_DELAY_MIN_SEC = 1;
const DEFAULT_ANSWER_DELAY_MAX_SEC = 3;
const DEFAULT_NEXT_DELAY_MIN_SEC = 1;
const DEFAULT_NEXT_DELAY_MAX_SEC = 3;

function getStorage(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (result) => resolve(result || {}));
  });
}

function setStorage(record) {
  return new Promise((resolve) => {
    chrome.storage.local.set(record, () => resolve());
  });
}

function sendRuntimeMessage(payload) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response || {});
      });
    } catch (error) {
      reject(error);
    }
  });
}

function setStatus(message, isError = false) {
  const el = document.getElementById("status");
  if (!el) return;
  el.textContent = message;
  el.style.color = isError ? "#991b1b" : "#065f46";
}

function clean(value) {
  return String(value || "").trim();
}

function toDelaySeconds(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, 300);
}

function normalizeDelayRange(minValue, maxValue, fallbackMin, fallbackMax) {
  let min = toDelaySeconds(minValue, fallbackMin);
  let max = toDelaySeconds(maxValue, fallbackMax);
  if (min > max) {
    const tmp = min;
    min = max;
    max = tmp;
  }
  return { min, max };
}

function toRunEnabled(value) {
  return value === true;
}

async function enforcePermanentPersonaInStorage() {
  const values = await getStorage([STORAGE_KEYS.persona]);
  const persona = clean(values?.[STORAGE_KEYS.persona]);
  if (persona !== DEFAULT_PERSONA_PROMPT) {
    await setStorage({ [STORAGE_KEYS.persona]: DEFAULT_PERSONA_PROMPT });
  }
}

function updateRunControls(isRunning) {
  const runStateEl = document.getElementById("runState");
  const startBtn = document.getElementById("startRun");
  const stopBtn = document.getElementById("stopRun");

  if (runStateEl) runStateEl.textContent = isRunning ? "Running" : "Stopped";
  if (startBtn) startBtn.disabled = isRunning;
  if (stopBtn) stopBtn.disabled = !isRunning;
}

async function loadSettings() {
  await enforcePermanentPersonaInStorage();
  const {
    [STORAGE_KEYS.apiKey]: apiKey,
    [STORAGE_KEYS.model]: model,
    [STORAGE_KEYS.runEnabled]: runEnabled,
    [STORAGE_KEYS.answerDelayMinSec]: answerDelayMinSec,
    [STORAGE_KEYS.answerDelayMaxSec]: answerDelayMaxSec,
    [STORAGE_KEYS.nextDelayMinSec]: nextDelayMinSec,
    [STORAGE_KEYS.nextDelayMaxSec]: nextDelayMaxSec
  } = await getStorage([
    STORAGE_KEYS.apiKey,
    STORAGE_KEYS.model,
    STORAGE_KEYS.runEnabled,
    STORAGE_KEYS.answerDelayMinSec,
    STORAGE_KEYS.answerDelayMaxSec,
    STORAGE_KEYS.nextDelayMinSec,
    STORAGE_KEYS.nextDelayMaxSec
  ]);

  const apiKeyEl = document.getElementById("apiKey");
  const modelEl = document.getElementById("model");
  const personaEl = document.getElementById("personaPrompt");
  const answerDelayMinEl = document.getElementById("answerDelayMinSec");
  const answerDelayMaxEl = document.getElementById("answerDelayMaxSec");
  const nextDelayMinEl = document.getElementById("nextDelayMinSec");
  const nextDelayMaxEl = document.getElementById("nextDelayMaxSec");

  const answerRange = normalizeDelayRange(
    answerDelayMinSec,
    answerDelayMaxSec,
    DEFAULT_ANSWER_DELAY_MIN_SEC,
    DEFAULT_ANSWER_DELAY_MAX_SEC
  );
  const nextRange = normalizeDelayRange(
    nextDelayMinSec,
    nextDelayMaxSec,
    DEFAULT_NEXT_DELAY_MIN_SEC,
    DEFAULT_NEXT_DELAY_MAX_SEC
  );

  if (apiKeyEl) apiKeyEl.value = clean(apiKey);
  if (modelEl) modelEl.value = clean(model) || DEFAULT_MODEL;
  if (personaEl) {
    personaEl.value = DEFAULT_PERSONA_PROMPT;
    personaEl.readOnly = true;
  }
  if (answerDelayMinEl) answerDelayMinEl.value = String(answerRange.min);
  if (answerDelayMaxEl) answerDelayMaxEl.value = String(answerRange.max);
  if (nextDelayMinEl) nextDelayMinEl.value = String(nextRange.min);
  if (nextDelayMaxEl) nextDelayMaxEl.value = String(nextRange.max);
  updateRunControls(toRunEnabled(runEnabled));
}

async function onSave(event) {
  event.preventDefault();

  const apiKeyEl = document.getElementById("apiKey");
  const modelEl = document.getElementById("model");
  const answerDelayMinEl = document.getElementById("answerDelayMinSec");
  const answerDelayMaxEl = document.getElementById("answerDelayMaxSec");
  const nextDelayMinEl = document.getElementById("nextDelayMinSec");
  const nextDelayMaxEl = document.getElementById("nextDelayMaxSec");

  const apiKey = clean(apiKeyEl?.value);
  const model = clean(modelEl?.value) || DEFAULT_MODEL;
  const answerRange = normalizeDelayRange(
    answerDelayMinEl?.value,
    answerDelayMaxEl?.value,
    DEFAULT_ANSWER_DELAY_MIN_SEC,
    DEFAULT_ANSWER_DELAY_MAX_SEC
  );
  const nextRange = normalizeDelayRange(
    nextDelayMinEl?.value,
    nextDelayMaxEl?.value,
    DEFAULT_NEXT_DELAY_MIN_SEC,
    DEFAULT_NEXT_DELAY_MAX_SEC
  );

  await setStorage({
    [STORAGE_KEYS.apiKey]: apiKey,
    [STORAGE_KEYS.model]: model,
    [STORAGE_KEYS.persona]: DEFAULT_PERSONA_PROMPT,
    [STORAGE_KEYS.answerDelayMinSec]: answerRange.min,
    [STORAGE_KEYS.answerDelayMaxSec]: answerRange.max,
    [STORAGE_KEYS.nextDelayMinSec]: nextRange.min,
    [STORAGE_KEYS.nextDelayMaxSec]: nextRange.max
  });

  if (answerDelayMinEl) answerDelayMinEl.value = String(answerRange.min);
  if (answerDelayMaxEl) answerDelayMaxEl.value = String(answerRange.max);
  if (nextDelayMinEl) nextDelayMinEl.value = String(nextRange.min);
  if (nextDelayMaxEl) nextDelayMaxEl.value = String(nextRange.max);

  setStatus("Saved. New settings apply on the next page step.");
}

async function onClearKey() {
  const apiKeyEl = document.getElementById("apiKey");
  if (apiKeyEl) apiKeyEl.value = "";
  await setStorage({ [STORAGE_KEYS.apiKey]: "" });
  setStatus("API key cleared.");
}

async function onStartRun() {
  try {
    const response = await sendRuntimeMessage({ type: "QUALTRICS_RESET_MEMORY_ALL" });
    if (!response || response.ok !== true) {
      throw new Error(response?.error || "Unknown memory reset failure.");
    }
  } catch (error) {
    setStatus(`Could not reset memory: ${error instanceof Error ? error.message : String(error)}`, true);
    return;
  }

  await setStorage({ [STORAGE_KEYS.runEnabled]: true });
  updateRunControls(true);
  setStatus("Automation started.");
}

async function onStopRun() {
  await setStorage({ [STORAGE_KEYS.runEnabled]: false });
  updateRunControls(false);
  setStatus("Automation stopped.");
}

function bindStorageListener() {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.runEnabled)) return;
    updateRunControls(toRunEnabled(changes[STORAGE_KEYS.runEnabled].newValue));
  });
}

function bindEvents() {
  const form = document.getElementById("settingsForm");
  const clearKeyBtn = document.getElementById("clearKey");
  const startBtn = document.getElementById("startRun");
  const stopBtn = document.getElementById("stopRun");

  form?.addEventListener("submit", onSave);
  clearKeyBtn?.addEventListener("click", onClearKey);
  startBtn?.addEventListener("click", onStartRun);
  stopBtn?.addEventListener("click", onStopRun);
}

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  bindStorageListener();
  try {
    await loadSettings();
  } catch (error) {
    setStatus(`Failed to load settings: ${error instanceof Error ? error.message : String(error)}`, true);
  }
});
