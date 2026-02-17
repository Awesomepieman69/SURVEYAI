const OPENAI_ENDPOINT = "https://api.openai.com/v1/responses";
const DEFAULT_MODEL = "gpt-5.2";
const DEFAULT_REASONING_EFFORT = "medium";
const OPENAI_REQUEST_TIMEOUT_MS = 20000;
const OPENAI_MAX_ATTEMPTS = 3;
const OPENAI_RETRYABLE_STATUS_CODES = new Set([408, 409, 429, 500, 502, 503, 504]);
const MAX_MEMORY_ITEMS_PER_TAB = 300;
const MAX_MEMORY_ITEMS_IN_PROMPT = 120;
const MEMORY_KEY_PREFIX = "tab_answer_memory_";

const tabAnswerMemory = new Map();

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

const BASE_SYSTEM_PROMPT = [
  "You are answering survey questions as a fictional persona.",
  "",
  "Task rules:",
  "- For each single-choice question, pick exactly one option.",
  "- For each text-entry field, provide a concise realistic answer.",
  "- Treat previousAnswers as memory and do not contradict them.",
  "- Respond with JSON only.",
  '- JSON format: {"choiceAnswersByGroup":{"groupKey":"optionId"}, "textAnswersByField":{"fieldKey":"value"}}',
  "- Do not include markdown or extra text."
].join("\n");

const HUMAN_STYLE_PROMPT = [
  "Human-likeness rules:",
  "- For text fields, write like a real person answering quickly and honestly.",
  "- Prefer natural first-person phrasing when relevant.",
  "- Keep most text answers to one sentence unless the prompt asks for more.",
  "- Avoid robotic repetition; vary wording while staying consistent.",
  "- Keep a stable personal profile across pages."
].join("\n");

function buildSystemPrompt() {
  return `${BASE_SYSTEM_PROMPT}\n\n${HUMAN_STYLE_PROMPT}\n\nPersona instructions:\n${DEFAULT_PERSONA_PROMPT}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function estimateMaxOutputTokens(choiceQuestions, textFields) {
  const answerCount = (Array.isArray(choiceQuestions) ? choiceQuestions.length : 0) +
    (Array.isArray(textFields) ? textFields.length : 0);
  return Math.round(clampNumber(220 + answerCount * 28, 400, 2600));
}

function buildAnswerOutputSchema(choiceQuestions, textFields) {
  const choiceProperties = {};
  const choiceRequired = [];
  for (const question of Array.isArray(choiceQuestions) ? choiceQuestions : []) {
    const groupKey = String(question?.groupKey || "").trim();
    if (!groupKey || choiceRequired.includes(groupKey)) continue;
    const optionIds = Array.from(
      new Set(
        (Array.isArray(question?.options) ? question.options : [])
          .map((opt) => String(opt?.optionId || "").trim())
          .filter(Boolean)
      )
    );
    if (!optionIds.length) continue;

    choiceRequired.push(groupKey);
    choiceProperties[groupKey] = { type: "string", enum: optionIds };
  }

  const textProperties = {};
  const textRequired = [];
  for (const field of Array.isArray(textFields) ? textFields : []) {
    const fieldKey = String(field?.fieldKey || "").trim();
    if (!fieldKey || textRequired.includes(fieldKey)) continue;

    const maxLengthRaw = Number(field?.maxLength);
    const maxLength = Number.isFinite(maxLengthRaw) && maxLengthRaw > 0
      ? Math.round(clampNumber(maxLengthRaw, 1, 4000))
      : null;

    const valueSchema = {
      type: "string",
      minLength: field?.required ? 1 : 0
    };
    if (maxLength !== null) {
      valueSchema.maxLength = maxLength;
    }

    textRequired.push(fieldKey);
    textProperties[fieldKey] = valueSchema;
  }

  return {
    type: "object",
    additionalProperties: false,
    required: ["choiceAnswersByGroup", "textAnswersByField"],
    properties: {
      choiceAnswersByGroup: {
        type: "object",
        additionalProperties: false,
        properties: choiceProperties,
        required: choiceRequired
      },
      textAnswersByField: {
        type: "object",
        additionalProperties: false,
        properties: textProperties,
        required: textRequired
      }
    }
  };
}

function extractOutputText(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text.trim();
  }

  const chunks = [];
  const output = Array.isArray(payload.output) ? payload.output : [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if (typeof part?.text === "string") {
        chunks.push(part.text);
      }
    }
  }
  return chunks.join("\n").trim();
}

function extractRefusalText(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.refusal === "string" && payload.refusal.trim()) {
    return payload.refusal.trim();
  }

  const output = Array.isArray(payload.output) ? payload.output : [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if (typeof part?.refusal === "string" && part.refusal.trim()) {
        return part.refusal.trim();
      }
      if (part?.type === "refusal" && typeof part?.text === "string" && part.text.trim()) {
        return part.text.trim();
      }
    }
  }
  return "";
}

function parseAnswerObject(parsed) {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("AI JSON response is invalid.");
  }

  // Current strict shape:
  // {"choiceAnswersByGroup":{"groupKey":"optionId"}, "textAnswersByField":{"fieldKey":"value"}}
  if (
    parsed.choiceAnswersByGroup &&
    typeof parsed.choiceAnswersByGroup === "object" &&
    !Array.isArray(parsed.choiceAnswersByGroup) &&
    parsed.textAnswersByField &&
    typeof parsed.textAnswersByField === "object" &&
    !Array.isArray(parsed.textAnswersByField)
  ) {
    const choiceMap = new Map();
    for (const [groupKeyRaw, optionIdRaw] of Object.entries(parsed.choiceAnswersByGroup)) {
      const groupKey = String(groupKeyRaw || "").trim();
      const optionId = String(optionIdRaw || "").trim();
      if (!groupKey || !optionId) continue;
      choiceMap.set(groupKey, optionId);
    }

    const textMap = new Map();
    for (const [fieldKeyRaw, valueRaw] of Object.entries(parsed.textAnswersByField)) {
      const fieldKey = String(fieldKeyRaw || "").trim();
      const value = String(valueRaw || "").trim();
      if (!fieldKey || !value) continue;
      textMap.set(fieldKey, value);
    }

    return { choiceMap, textMap };
  }

  // Backward compatibility with older shape: {"answers":[{"groupKey","optionId"}]}
  if (Array.isArray(parsed.answers) && !Array.isArray(parsed.choiceAnswers) && !Array.isArray(parsed.textAnswers)) {
    const choiceMap = new Map();
    for (const answer of parsed.answers) {
      const groupKey = String(answer?.groupKey || "").trim();
      const optionId = String(answer?.optionId || "").trim();
      if (!groupKey || !optionId) continue;
      choiceMap.set(groupKey, optionId);
    }
    return { choiceMap, textMap: new Map() };
  }

  if (!Array.isArray(parsed.choiceAnswers) || !Array.isArray(parsed.textAnswers)) {
    throw new Error("AI JSON missing 'choiceAnswers' or 'textAnswers' arrays.");
  }

  const choiceMap = new Map();
  for (const answer of parsed.choiceAnswers) {
    const groupKey = String(answer?.groupKey || "").trim();
    const optionId = String(answer?.optionId || "").trim();
    if (!groupKey || !optionId) continue;
    choiceMap.set(groupKey, optionId);
  }

  const textMap = new Map();
  for (const answer of parsed.textAnswers) {
    const fieldKey = String(answer?.fieldKey || "").trim();
    const value = String(answer?.value || "").trim();
    if (!fieldKey || !value) continue;
    textMap.set(fieldKey, value);
  }

  return { choiceMap, textMap };
}

function parseAnswerJsonText(rawText) {
  if (!rawText) {
    throw new Error("Empty AI response.");
  }

  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
      throw new Error("No JSON object found in AI response.");
    }
    const jsonText = trimmed.slice(firstBrace, lastBrace + 1);
    return JSON.parse(jsonText);
  }
}

function parseAnswerPayload(payload) {
  const incompleteReason = String(payload?.incomplete_details?.reason || "").trim();
  if (String(payload?.status || "").trim() === "incomplete" && incompleteReason) {
    throw new Error(`OpenAI returned incomplete output (${incompleteReason}).`);
  }

  const refusalText = extractRefusalText(payload);
  if (refusalText) {
    throw new Error(`OpenAI refusal: ${refusalText.slice(0, 500)}`);
  }

  if (payload?.output_parsed && typeof payload.output_parsed === "object") {
    return parseAnswerObject(payload.output_parsed);
  }

  const output = Array.isArray(payload?.output) ? payload.output : [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if (part?.parsed && typeof part.parsed === "object") {
        return parseAnswerObject(part.parsed);
      }
    }
  }

  const outputText = extractOutputText(payload);
  const parsed = parseAnswerJsonText(outputText);
  return parseAnswerObject(parsed);
}

function getSenderTabId(sender) {
  const tabId = sender?.tab?.id;
  return Number.isInteger(tabId) ? tabId : null;
}

function getMemoryStorageKey(tabId) {
  return `${MEMORY_KEY_PREFIX}${tabId}`;
}

function storageSessionGet(keys) {
  return new Promise((resolve) => {
    try {
      const api = chrome.storage?.session;
      if (!api) {
        resolve({});
        return;
      }
      api.get(keys, (result) => {
        if (chrome.runtime?.lastError) {
          resolve({});
          return;
        }
        resolve(result || {});
      });
    } catch {
      resolve({});
    }
  });
}

function storageSessionSet(record) {
  return new Promise((resolve) => {
    try {
      const api = chrome.storage?.session;
      if (!api) {
        resolve();
        return;
      }
      api.set(record, () => resolve());
    } catch {
      resolve();
    }
  });
}

function storageSessionRemove(keys) {
  return new Promise((resolve) => {
    try {
      const api = chrome.storage?.session;
      if (!api) {
        resolve();
        return;
      }
      api.remove(keys, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function loadTabMemory(tabId) {
  if (tabId === null) return [];
  const cached = tabAnswerMemory.get(tabId);
  if (cached) return cached;

  const key = getMemoryStorageKey(tabId);
  const store = await storageSessionGet([key]);
  const restored = normalizeMemoryEntries(store?.[key] || []);
  tabAnswerMemory.set(tabId, restored);
  return restored;
}

async function saveTabMemory(tabId, entries) {
  if (tabId === null) return;
  const normalized = normalizeMemoryEntries(entries);
  tabAnswerMemory.set(tabId, normalized);
  const key = getMemoryStorageKey(tabId);
  if (!normalized.length) {
    await storageSessionRemove([key]);
    return;
  }
  await storageSessionSet({ [key]: normalized });
}

async function getTabMemoryForPrompt(tabId) {
  const entries = await loadTabMemory(tabId);
  return entries.slice(-MAX_MEMORY_ITEMS_IN_PROMPT);
}

function normalizeMemoryEntries(rawEntries) {
  const entries = Array.isArray(rawEntries) ? rawEntries : [];
  const out = [];

  for (const entry of entries) {
    const groupKey = String(entry?.groupKey || "").trim();
    const prompt = String(entry?.prompt || "").trim();
    const selectedLabel = String(entry?.selectedLabel || "").trim();
    if (!groupKey || !prompt || !selectedLabel) continue;
    out.push({ groupKey, prompt, selectedLabel });
  }

  return out;
}

async function appendMemoryEntries(tabId, rawEntries) {
  if (tabId === null) return;
  const entries = normalizeMemoryEntries(rawEntries);
  if (!entries.length) return;

  const current = await loadTabMemory(tabId);
  const merged = current.concat(entries).slice(-MAX_MEMORY_ITEMS_PER_TAB);
  await saveTabMemory(tabId, merged);
}

async function clearTabMemory(tabId) {
  if (tabId === null) return;
  tabAnswerMemory.delete(tabId);
  await storageSessionRemove([getMemoryStorageKey(tabId)]);
}

async function clearAllTabMemory() {
  tabAnswerMemory.clear();
  const all = await storageSessionGet(null);
  const keys = Object.keys(all || {}).filter((k) => k.startsWith(MEMORY_KEY_PREFIX));
  if (keys.length) {
    await storageSessionRemove(keys);
  }
}

function isRetryableOpenAIError(error) {
  const status = Number(error?.status);
  if (OPENAI_RETRYABLE_STATUS_CODES.has(status)) {
    return true;
  }
  if (error?.name === "AbortError") {
    return true;
  }
  const message = String(error?.message || "").toLowerCase();
  return (
    message.includes("networkerror") ||
    message.includes("failed to fetch") ||
    message.includes("timeout")
  );
}

function getRetryDelayMs(error, attemptNumber) {
  const retryAfterMs = Number(error?.retryAfterMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.round(clampNumber(retryAfterMs, 250, 10000));
  }
  const exponential = Math.min(5000, 700 * Math.pow(2, Math.max(0, attemptNumber)));
  const jitter = Math.floor(Math.random() * 350);
  return exponential + jitter;
}

async function callOpenAIOnce({ apiKey, model, choiceQuestions, textFields, memoryContext }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OPENAI_REQUEST_TIMEOUT_MS);
  try {
    const answerSchema = buildAnswerOutputSchema(choiceQuestions, textFields);
    const maxOutputTokens = estimateMaxOutputTokens(choiceQuestions, textFields);
    const userPayload = {
      previousAnswers: (memoryContext || []).map((entry, index) => ({
        index: index + 1,
        groupKey: entry.groupKey,
        prompt: entry.prompt,
        selectedLabel: entry.selectedLabel
      })),
      singleChoiceQuestions: choiceQuestions.map((q) => ({
        groupKey: q.groupKey,
        prompt: q.prompt,
        options: q.options
      })),
      textEntryFields: textFields.map((f) => ({
        fieldKey: f.fieldKey,
        prompt: f.prompt,
        inputType: f.inputType,
        multiline: !!f.multiline,
        required: !!f.required,
        maxLength: Number.isFinite(Number(f.maxLength)) ? Number(f.maxLength) : null,
        placeholder: String(f.placeholder || "")
      }))
    };

    const response = await fetch(OPENAI_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: model || DEFAULT_MODEL,
        store: false,
        max_output_tokens: maxOutputTokens,
        reasoning: {
          effort: DEFAULT_REASONING_EFFORT
        },
        text: {
          format: {
            type: "json_schema",
            name: "qualtrics_answer_selection",
            strict: true,
            schema: answerSchema
          }
        },
        input: [
          {
            role: "system",
            content: [
              {
                type: "input_text",
                text: buildSystemPrompt()
              }
            ]
          },
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: JSON.stringify(userPayload)
              }
            ]
          }
        ]
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const bodyText = await response.text();
      const error = new Error(`OpenAI HTTP ${response.status}: ${bodyText.slice(0, 500)}`);
      error.status = response.status;
      const retryAfterRaw = Number(response.headers?.get("retry-after"));
      if (Number.isFinite(retryAfterRaw) && retryAfterRaw > 0) {
        error.retryAfterMs = Math.round(retryAfterRaw * 1000);
      }
      throw error;
    }

    const json = await response.json();
    return parseAnswerPayload(json);
  } finally {
    clearTimeout(timeout);
  }
}

async function callOpenAI(params) {
  let lastError = null;
  for (let attempt = 0; attempt < OPENAI_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await callOpenAIOnce(params);
    } catch (error) {
      lastError = error;
      if (!isRetryableOpenAIError(error) || attempt >= OPENAI_MAX_ATTEMPTS - 1) {
        throw error;
      }
      await sleep(getRetryDelayMs(error, attempt));
    }
  }
  throw lastError || new Error("OpenAI request failed.");
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return;
  }

  if (message.type === "QUALTRICS_RESET_MEMORY_ALL") {
    (async () => {
      try {
        await clearAllTabMemory();
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    })();
    return true;
  }

  if (message.type === "QUALTRICS_RESET_MEMORY_TAB") {
    (async () => {
      const tabId = getSenderTabId(sender);
      await clearTabMemory(tabId);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === "QUALTRICS_RECORD_MEMORY") {
    (async () => {
      const tabId = getSenderTabId(sender);
      await appendMemoryEntries(tabId, message.entries);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type !== "QUALTRICS_PICK_ANSWERS") {
    return;
  }

  (async () => {
    try {
      const tabId = getSenderTabId(sender);
      const apiKey = String(message.apiKey || "").trim();
      const model = String(message.model || DEFAULT_MODEL).trim();
      const choiceQuestions = Array.isArray(message.choiceQuestions) ? message.choiceQuestions : [];
      const textFields = Array.isArray(message.textFields) ? message.textFields : [];
      const memoryContext = await getTabMemoryForPrompt(tabId);

      if (!apiKey) {
        throw new Error("Missing OpenAI API key.");
      }
      if (!choiceQuestions.length && !textFields.length) {
        sendResponse({ ok: true, choiceAnswersByGroup: {}, textAnswersByField: {} });
        return;
      }

      const aiResult = await callOpenAI({
        apiKey,
        model,
        choiceQuestions,
        textFields,
        memoryContext
      });

      const choiceAnswersByGroup = {};
      for (const q of choiceQuestions) {
        const chosenId = aiResult.choiceMap.get(q.groupKey);
        if (!chosenId) continue;
        const validOption = (q.options || []).some((opt) => opt.optionId === chosenId);
        if (validOption) {
          choiceAnswersByGroup[q.groupKey] = chosenId;
        }
      }

      const textAnswersByField = {};
      for (const field of textFields) {
        const value = aiResult.textMap.get(field.fieldKey);
        if (!value) continue;
        textAnswersByField[field.fieldKey] = value;
      }

      sendResponse({ ok: true, choiceAnswersByGroup, textAnswersByField });
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })();

  return true;
});

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabMemory(tabId).catch(() => {});
  });
}
