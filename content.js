(() => {
  const GLOBAL_KEY = "__qualtrics_ai_autofill_running__";
  if (window[GLOBAL_KEY]) return;
  window[GLOBAL_KEY] = true;

  const BASE_CONFIG = {
    maxWaitForPageChangeMs: 15000,
    pollIntervalMs: 250
  };

  const DEFAULT_OPENAI_MODEL = "gpt-5.2";
  const OPENAI_KEY_STORAGE_KEY = "openai_api_key";
  const OPENAI_MODEL_STORAGE_KEY = "openai_model";
  const PERSONA_PROMPT_STORAGE_KEY = "ai_persona_prompt";
  const RUN_ENABLED_STORAGE_KEY = "qualtrics_run_enabled";
  const ANSWER_DELAY_MIN_SEC_STORAGE_KEY = "answer_delay_min_sec";
  const ANSWER_DELAY_MAX_SEC_STORAGE_KEY = "answer_delay_max_sec";
  const NEXT_DELAY_MIN_SEC_STORAGE_KEY = "next_delay_min_sec";
  const NEXT_DELAY_MAX_SEC_STORAGE_KEY = "next_delay_max_sec";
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
  let cachedApiKey = "";
  let automationEnabled = false;
  let loopRunning = false;
  let stopRequested = false;

  const sleepRaw = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const normalize = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const cleanText = (s) => (s || "").replace(/\s+/g, " ").trim();

  function toRunEnabled(value) {
    return value === true;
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

  function isStopped() {
    return stopRequested || !automationEnabled;
  }

  function throwIfStopped() {
    if (isStopped()) {
      throw new Error("Automation stopped by user.");
    }
  }

  function isStopError(error) {
    return error instanceof Error && /stopped by user/i.test(error.message);
  }

  async function sleepWithStop(ms) {
    const endAt = Date.now() + Math.max(0, ms);
    while (Date.now() < endAt) {
      throwIfStopped();
      const remaining = endAt - Date.now();
      await sleepRaw(Math.min(250, Math.max(1, remaining)));
    }
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getText(el) {
    if (!el) return "";
    return cleanText(el.innerText || el.textContent || "");
  }

  function getElementsByAriaLabelledBy(rawIds) {
    const ids = cleanText(rawIds).split(" ").filter(Boolean);
    const results = [];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) results.push(el);
    }
    return results;
  }

  function getQuestionContainerForRadio(radio) {
    if (!radio) return null;

    const direct = radio.closest(
      ".choices[role='radiogroup'], .choices, .mc-content, .question-content, fieldset, .QuestionOuter, .Question, .question, div[id^='QID'], div[id*='QID']"
    );
    if (direct) return direct;

    return radio.closest("form, section, main, #page") || null;
  }

  function isCandidateTextField(field) {
    if (!field) return false;
    const tag = field.tagName?.toLowerCase();
    if (tag === "textarea") return true;
    if (tag !== "input") return false;

    const type = normalize(field.getAttribute("type") || "text");
    if (!type || type === "text") return true;
    const allowed = new Set(["email", "tel", "number", "search", "url", "date", "datetime-local"]);
    return allowed.has(type);
  }

  function isEffectivelyVisibleTextField(field) {
    if (!isCandidateTextField(field)) return false;
    if (field.disabled || field.readOnly) return false;
    if (isVisible(field)) return true;

    const label = field.id
      ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)
      : null;
    if (label && isVisible(label)) return true;

    const wrapper = field.closest(".choice-label, .choice, .question-content, .mc-content, td, li, div");
    return !!(wrapper && isVisible(wrapper));
  }

  function getQuestionContainerForTextField(field) {
    if (!field) return null;
    const direct = field.closest(
      ".question-content, .mc-content, .QuestionOuter, .Question, .question, div[id^='QID'], div[id*='QID'], fieldset"
    );
    if (direct) return direct;
    return field.closest("form, section, main, #page") || null;
  }

  function getQuestionContainers() {
    const byId = Array.from(document.querySelectorAll("div[id^='QID'], div[id*='QID']"));
    const byClass = Array.from(
      document.querySelectorAll(
        ".QuestionOuter, .Question, .question, [data-question-id], [data-testid='question'], .question-content, .mc-content, .choices[role='radiogroup']"
      )
    );
    const radios = Array.from(document.querySelectorAll("input[type='radio']"));
    const fromRadios = radios
      .filter((radio) => isEffectivelyVisibleRadio(radio))
      .map((radio) => getQuestionContainerForRadio(radio))
      .filter(Boolean);
    const textFields = Array.from(document.querySelectorAll("textarea, input"));
    const fromTextFields = textFields
      .filter((field) => isEffectivelyVisibleTextField(field))
      .map((field) => getQuestionContainerForTextField(field))
      .filter(Boolean);

    const all = byId.concat(byClass, fromRadios, fromTextFields);
    const unique = [];
    const seen = new Set();
    for (const el of all) {
      if (!seen.has(el)) {
        seen.add(el);
        unique.push(el);
      }
    }
    return unique.filter((el) => {
      if (isVisible(el)) return true;
      const radios = Array.from(el.querySelectorAll("input[type='radio']"));
      const texts = Array.from(el.querySelectorAll("textarea, input"));
      return (
        radios.some((radio) => isEffectivelyVisibleRadio(radio)) ||
        texts.some((field) => isEffectivelyVisibleTextField(field))
      );
    });
  }

  function isEffectivelyVisibleRadio(radio) {
    if (!radio || radio.disabled) return false;
    const hiddenCell = radio.closest("td[aria-hidden='true'], th[aria-hidden='true']");
    if (hiddenCell) return false;

    if (isVisible(radio)) return true;

    if (radio.id) {
      const labels = Array.from(document.querySelectorAll(`label[for="${CSS.escape(radio.id)}"]`));
      if (labels.some((label) => isVisible(label))) return true;
    }

    const container = radio.closest("td, li, .ChoiceRow, .Selection, .LabelWrapper, .choice-label, .choice");
    return !!(container && isVisible(container));
  }

  function getQuestionPrompt(questionEl) {
    const labelledBy = questionEl.getAttribute("aria-labelledby") || "";
    if (labelledBy) {
      const ariaText = getElementsByAriaLabelledBy(labelledBy).map((el) => getText(el)).find(Boolean);
      if (ariaText) return ariaText;
    }

    const candidates = [
      questionEl.querySelector("caption.QuestionText"),
      questionEl.querySelector(".QuestionText"),
      questionEl.querySelector("legend"),
      questionEl.querySelector(".QuestionTextContainer"),
      questionEl.querySelector(".QuestionBody"),
      questionEl.querySelector("#canvas-heading"),
      questionEl.querySelector(".canvas-heading"),
      questionEl.querySelector("[data-testid='question-text']"),
      questionEl.querySelector("h1, h2")
    ];
    for (const c of candidates) {
      const text = getText(c);
      if (text) return text;
    }

    const firstNamedRadio = questionEl.querySelector("input[type='radio'][name]");
    const name = cleanText(firstNamedRadio?.name || "");
    if (name) {
      const byNameCandidates = [
        document.getElementById(`question-display-${name}`),
        document.getElementById(`question-display-wrapper-${name}`),
        document.querySelector(`#question-display-${CSS.escape(name)}`),
        document.querySelector(`#question-display-wrapper-${CSS.escape(name)}`)
      ];
      for (const el of byNameCandidates) {
        const text = getText(el);
        if (text) return text;
      }
    }

    const siblingDisplay = questionEl
      .closest(".question-content")
      ?.parentElement?.querySelector(".question-display");
    const siblingText = getText(siblingDisplay);
    if (siblingText) return siblingText;

    return "";
  }

  function getRowPromptFromRadio(radio) {
    const row = radio.closest("tr");
    if (!row) return "";
    const rowCandidates = [
      row.querySelector("th[scope='row']"),
      row.querySelector("th"),
      row.querySelector(".LabelWrapper"),
      row.querySelector(".ChoiceText")
    ];
    for (const c of rowCandidates) {
      const text = getText(c);
      if (text) return text;
    }
    return "";
  }

  function getOptionLabelFromAriaChain(el) {
    const labelledBy = el?.getAttribute?.("aria-labelledby") || "";
    if (!labelledBy) return "";

    const parts = getElementsByAriaLabelledBy(labelledBy).map((node) => getText(node)).filter(Boolean);
    return cleanText(parts.join(" "));
  }

  function getOptionLabel(radio, optionIndex) {
    const radioAriaLabel = cleanText(radio.getAttribute("aria-label") || "");
    if (radioAriaLabel) return radioAriaLabel;

    const fromRadioLabelledBy = getOptionLabelFromAriaChain(radio);
    if (fromRadioLabelledBy) return fromRadioLabelledBy;

    if (radio.id) {
      const labels = Array.from(document.querySelectorAll(`label[for="${CSS.escape(radio.id)}"]`));
      const visibleLabel = labels.find((label) => isVisible(label) && normalize(label.getAttribute("aria-hidden")) !== "true");
      const hiddenLabel = labels.find((label) => normalize(label.getAttribute("aria-hidden")) !== "true");
      const candidateLabel = visibleLabel || hiddenLabel || labels[0];

      const labelText = getText(candidateLabel);
      if (labelText) return labelText;

      const fromLabelledBy = getOptionLabelFromAriaChain(candidateLabel);
      if (fromLabelledBy) return fromLabelledBy;
    }

    const td = radio.closest("td");
    if (td) {
      const dataLabel = cleanText(td.getAttribute("data-label") || "");
      if (dataLabel) return dataLabel;

      const table = td.closest("table");
      if (table && typeof td.cellIndex === "number" && td.cellIndex >= 0) {
        const header = table.querySelector(`thead tr th:nth-child(${td.cellIndex + 1})`);
        const headerText = getText(header);
        if (headerText) return headerText;
      }
    }

    return `Option ${optionIndex + 1}`;
  }

  function getOptionId(radio, groupKey, optionIndex) {
    const parts = [radio.id, radio.value, `${optionIndex}`].filter(Boolean);
    return parts.length ? `${groupKey}::${parts.join("::")}` : `${groupKey}::${optionIndex}`;
  }

  function groupRadiosByName(questionEl, questionKey) {
    const radios = Array.from(questionEl.querySelectorAll("input[type='radio']"));
    const groups = new Map();
    let unnamedCounter = 0;

    for (const radio of radios) {
      if (!isEffectivelyVisibleRadio(radio)) continue;
      let rawGroupKey = cleanText(radio.name || "");
      if (!rawGroupKey) {
        const row = radio.closest("tr");
        rawGroupKey =
          row?.id ||
          row?.getAttribute("data-rowid") ||
          `unnamed_group_${unnamedCounter++}`;
      }

      const groupKey = `${questionKey}::${rawGroupKey}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(radio);
    }

    return groups;
  }

  function getTextFieldLabel(field, index) {
    const ariaLabel = cleanText(field.getAttribute("aria-label") || "");
    if (ariaLabel) return ariaLabel;

    const fromAriaChain = getOptionLabelFromAriaChain(field);
    if (fromAriaChain) return fromAriaChain;

    if (field.id) {
      const label = document.querySelector(`label[for="${CSS.escape(field.id)}"]`);
      const labelText = getText(label);
      if (labelText) return labelText;
    }

    const closestLabel = field.closest("label");
    const closestLabelText = getText(closestLabel);
    if (closestLabelText) return closestLabelText;

    const placeholder = cleanText(field.getAttribute("placeholder") || "");
    if (placeholder) return placeholder;

    return `Text field ${index + 1}`;
  }

  function buildUnansweredTextFields(questionEl, questionKey, questionPrompt) {
    const fields = Array.from(questionEl.querySelectorAll("textarea, input"))
      .filter((field) => isEffectivelyVisibleTextField(field));
    const out = [];

    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i];
      if (field.closest("#navigation, #primary-navigation, #Buttons, footer")) continue;
      const inQuestionScope = !!field.closest(
        ".question-content, .mc-content, .QuestionOuter, .Question, .question, .choices, .choice"
      );
      const idAndName = `${field.id || ""} ${field.name || ""}`;
      if (!inQuestionScope && !/qid/i.test(idAndName)) continue;

      if (cleanText(field.value || "")) continue;

      const fieldIdentity =
        cleanText(field.id || "") ||
        cleanText(field.name || "") ||
        `text_${i}`;
      const fieldKey = `${questionKey}::${fieldIdentity}::${i}`;
      const label = getTextFieldLabel(field, i);
      const prompt = cleanText([questionPrompt, label].filter(Boolean).join(" | "));
      const type = normalize(field.getAttribute("type") || (field.tagName?.toLowerCase() === "textarea" ? "textarea" : "text"));
      const required = field.required || normalize(field.getAttribute("aria-required") || "") === "true";
      const maxLengthValue = Number(field.getAttribute("maxlength"));
      const maxLength = Number.isFinite(maxLengthValue) && maxLengthValue > 0 ? maxLengthValue : null;

      out.push({
        fieldKey,
        prompt: prompt || "Provide a concise text response.",
        label,
        inputType: type || "text",
        multiline: field.tagName?.toLowerCase() === "textarea",
        placeholder: cleanText(field.getAttribute("placeholder") || ""),
        required,
        maxLength,
        field
      });
    }

    return out;
  }

  function buildUnansweredQuestions() {
    const questionEls = getQuestionContainers();
    const choiceGroups = [];
    const textFields = [];

    for (let qIndex = 0; qIndex < questionEls.length; qIndex += 1) {
      const questionEl = questionEls[qIndex];
      const firstNamedRadio = questionEl.querySelector("input[type='radio'][name]");
      const ariaLabelledBy = cleanText(questionEl.getAttribute("aria-labelledby") || "").replace(/\s+/g, "_");
      const questionKey =
        questionEl.id ||
        questionEl.getAttribute("data-questionid") ||
        cleanText(firstNamedRadio?.name || "") ||
        ariaLabelledBy ||
        `question_${qIndex}`;

      const questionPrompt = getQuestionPrompt(questionEl);
      const grouped = groupRadiosByName(questionEl, questionKey);

      for (const [groupKey, radios] of grouped.entries()) {
        if (!radios.length) continue;
        if (radios.some((r) => r.checked)) continue;

        const rowPrompt = getRowPromptFromRadio(radios[0]);
        const prompt = cleanText([questionPrompt, rowPrompt].filter(Boolean).join(" | "));

        const usedIds = new Set();
        const options = radios.map((radio, optionIndex) => {
          let optionId = getOptionId(radio, groupKey, optionIndex);
          while (usedIds.has(optionId)) {
            optionId = `${optionId}::dup`;
          }
          usedIds.add(optionId);
          return {
            optionId,
            label: getOptionLabel(radio, optionIndex),
            radio
          };
        });

        choiceGroups.push({
          groupKey,
          prompt: prompt || "Select one option.",
          options
        });
      }

      const unansweredText = buildUnansweredTextFields(questionEl, questionKey, questionPrompt);
      for (const textField of unansweredText) {
        textFields.push(textField);
      }
    }

    return { choiceGroups, textFields };
  }

  function clickRadio(radio) {
    const candidates = [];
    const id = radio.id;
    if (id) {
      const labels = Array.from(document.querySelectorAll(`label[for="${CSS.escape(id)}"]`));
      const preferredLabel = labels.find((label) => isVisible(label)) || labels[0] || null;
      if (preferredLabel) candidates.push(preferredLabel);

      const ariaTargets = getElementsByAriaLabelledBy(
        radio.getAttribute("aria-labelledby") ||
          preferredLabel?.getAttribute("aria-labelledby") ||
          ""
      );
      for (const el of ariaTargets) {
        if (el) candidates.push(el);
      }
    }

    const closestLabel = radio.closest("label");
    if (closestLabel) candidates.push(closestLabel);

    const nearestInteractive = radio.closest(
      ".choice-label, .choice, .choice-content, .display-with-image, .radio-button, td, li"
    );
    if (nearestInteractive) candidates.push(nearestInteractive);

    const uniqueCandidates = [];
    const seen = new Set();
    for (const el of candidates) {
      if (el && !seen.has(el)) {
        seen.add(el);
        uniqueCandidates.push(el);
      }
    }

    for (const el of uniqueCandidates) {
      try {
        el.click();
      } catch {}
      if (radio.checked) return;
    }

    try {
      radio.click();
    } catch {}
    if (radio.checked) return;

    // Fallback for highly customized inputs: force state and dispatch events.
    radio.checked = true;
    radio.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    radio.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    radio.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  }

  function storageGet(key) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([key], (res) => {
          if (chrome.runtime?.lastError) {
            resolve("");
            return;
          }
          const value = res?.[key];
          resolve(typeof value === "string" ? value.trim() : "");
        });
      } catch {
        resolve("");
      }
    });
  }

  function storageGetMany(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => {
          if (chrome.runtime?.lastError) {
            resolve({});
            return;
          }
          resolve(res || {});
        });
      } catch {
        resolve({});
      }
    });
  }

  function storageSet(record) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(record, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function getOrPromptApiKey() {
    if (cachedApiKey) return cachedApiKey;

    const stored = await storageGet(OPENAI_KEY_STORAGE_KEY);
    if (stored) {
      cachedApiKey = stored;
      return stored;
    }

    const entered = window.prompt(
      "Enter your OpenAI API key (saved locally in this browser profile):",
      ""
    );
    const key = cleanText(entered || "");
    if (!key) return "";

    cachedApiKey = key;
    await storageSet({ [OPENAI_KEY_STORAGE_KEY]: key });
    return key;
  }

  async function getModelAndPersonaSettings() {
    const values = await storageGetMany([OPENAI_MODEL_STORAGE_KEY]);
    const model = cleanText(values?.[OPENAI_MODEL_STORAGE_KEY] || "") || DEFAULT_OPENAI_MODEL;
    const personaPrompt = DEFAULT_PERSONA_PROMPT;
    return { model, personaPrompt };
  }

  async function enforcePermanentPersonaInStorage() {
    const values = await storageGetMany([PERSONA_PROMPT_STORAGE_KEY]);
    const storedPersona = cleanText(values?.[PERSONA_PROMPT_STORAGE_KEY] || "");
    if (storedPersona !== DEFAULT_PERSONA_PROMPT) {
      await storageSet({ [PERSONA_PROMPT_STORAGE_KEY]: DEFAULT_PERSONA_PROMPT });
    }
  }

  async function getDelaySettings() {
    const values = await storageGetMany([
      ANSWER_DELAY_MIN_SEC_STORAGE_KEY,
      ANSWER_DELAY_MAX_SEC_STORAGE_KEY,
      NEXT_DELAY_MIN_SEC_STORAGE_KEY,
      NEXT_DELAY_MAX_SEC_STORAGE_KEY
    ]);

    const answerRange = normalizeDelayRange(
      values?.[ANSWER_DELAY_MIN_SEC_STORAGE_KEY],
      values?.[ANSWER_DELAY_MAX_SEC_STORAGE_KEY],
      DEFAULT_ANSWER_DELAY_MIN_SEC,
      DEFAULT_ANSWER_DELAY_MAX_SEC
    );
    const nextRange = normalizeDelayRange(
      values?.[NEXT_DELAY_MIN_SEC_STORAGE_KEY],
      values?.[NEXT_DELAY_MAX_SEC_STORAGE_KEY],
      DEFAULT_NEXT_DELAY_MIN_SEC,
      DEFAULT_NEXT_DELAY_MAX_SEC
    );

    return {
      minQuestionDelayMs: Math.round(answerRange.min * 1000),
      maxQuestionDelayMs: Math.round(answerRange.max * 1000),
      minPageDelayMs: Math.round(nextRange.min * 1000),
      maxPageDelayMs: Math.round(nextRange.max * 1000)
    };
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

  async function recordMemoryEntries(entries) {
    if (!Array.isArray(entries) || !entries.length) return;
    try {
      await sendRuntimeMessage({
        type: "QUALTRICS_RECORD_MEMORY",
        entries
      });
    } catch (error) {
      console.warn("[Qualtrics AutoFill] Could not record memory entries.", error);
    }
  }

  async function clearTabMemory() {
    try {
      await sendRuntimeMessage({ type: "QUALTRICS_RESET_MEMORY_TAB" });
    } catch (error) {
      console.warn("[Qualtrics AutoFill] Could not clear tab memory.", error);
    }
  }

  async function getAIDecisions(apiKey, model, personaPrompt, choiceGroups, textFields) {
    const choiceQuestions = choiceGroups.map((group) => ({
      groupKey: group.groupKey,
      prompt: group.prompt,
      options: group.options.map((o) => ({
        optionId: o.optionId,
        label: o.label
      }))
    }));
    const textEntryFields = textFields.map((field) => ({
      fieldKey: field.fieldKey,
      prompt: field.prompt,
      inputType: field.inputType,
      multiline: field.multiline,
      required: field.required,
      maxLength: field.maxLength,
      placeholder: field.placeholder
    }));

    const response = await sendRuntimeMessage({
      type: "QUALTRICS_PICK_ANSWERS",
      apiKey,
      model,
      personaPrompt,
      choiceQuestions,
      textFields: textEntryFields
    });

    if (!response || response.ok !== true) {
      throw new Error(response?.error || "Failed to get AI decisions.");
    }

    return {
      choiceAnswersByGroup: response.choiceAnswersByGroup || {},
      textAnswersByField: response.textAnswersByField || {}
    };
  }

  function fallbackTextAnswer(field) {
    const inputType = normalize(field.inputType || "text");
    if (inputType === "email") return "utsa.student@example.com";
    if (inputType === "tel") return "2105550134";
    if (inputType === "number") return String(randInt(1, 10));
    if (inputType === "date") return new Date().toISOString().slice(0, 10);
    if (inputType === "datetime-local") return new Date().toISOString().slice(0, 16);
    if (inputType === "url") return "https://example.com";
    if (field.multiline) return "I can do this activity pretty well.";
    return "Pretty well.";
  }

  function normalizeTextAnswerValue(rawValue, field) {
    let value = cleanText(String(rawValue || ""));
    if (!value) {
      value = fallbackTextAnswer(field);
    }

    if (!field.multiline) {
      value = value.replace(/\s*\n+\s*/g, " ").trim();
    }

    if (Number.isFinite(field.maxLength) && field.maxLength > 0) {
      value = value.slice(0, field.maxLength);
    }

    return value;
  }

  function fillTextField(fieldEl, rawValue, fieldConfig) {
    if (!fieldEl) return false;
    const value = normalizeTextAnswerValue(rawValue, fieldConfig);
    if (!value) return false;

    try {
      fieldEl.focus?.();
    } catch {}

    try {
      fieldEl.value = value;
    } catch {
      return false;
    }

    fieldEl.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    fieldEl.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    fieldEl.dispatchEvent(new Event("blur", { bubbles: true, cancelable: true }));

    return true;
  }

  async function fillVisibleQuestionsWithAI(delaySettings) {
    throwIfStopped();
    const { choiceGroups, textFields } = buildUnansweredQuestions();
    if (!choiceGroups.length && !textFields.length) return 0;

    const apiKey = await getOrPromptApiKey();
    if (!apiKey) {
      throw new Error("OpenAI API key is required to run AI auto-fill.");
    }

    const { model, personaPrompt } = await getModelAndPersonaSettings();

    let choiceAnswersByGroup = {};
    let textAnswersByField = {};
    try {
      const aiDecision = await getAIDecisions(
        apiKey,
        model,
        personaPrompt,
        choiceGroups,
        textFields
      );
      choiceAnswersByGroup = aiDecision.choiceAnswersByGroup;
      textAnswersByField = aiDecision.textAnswersByField;
    } catch (error) {
      console.warn("[Qualtrics AutoFill] AI request failed, using random fallback.", error);
    }

    let changedCount = 0;
    const memoryEntries = [];
    try {
      for (const group of choiceGroups) {
        throwIfStopped();
        const aiOptionId = choiceAnswersByGroup[group.groupKey];
        let chosen = group.options.find((opt) => opt.optionId === aiOptionId);
        if (!chosen) {
          chosen = group.options[randInt(0, group.options.length - 1)];
        }

        clickRadio(chosen.radio);
        changedCount += 1;
        memoryEntries.push({
          groupKey: group.groupKey,
          prompt: group.prompt,
          selectedLabel: chosen.label
        });
        await sleepWithStop(randInt(delaySettings.minQuestionDelayMs, delaySettings.maxQuestionDelayMs));
      }

      for (const field of textFields) {
        throwIfStopped();
        const aiValue = textAnswersByField[field.fieldKey];
        const applied = fillTextField(field.field, aiValue, field);
        if (!applied) continue;

        const finalValue = cleanText(field.field.value || "");
        if (!finalValue) continue;

        changedCount += 1;
        memoryEntries.push({
          groupKey: field.fieldKey,
          prompt: field.prompt,
          selectedLabel: finalValue
        });
        await sleepWithStop(randInt(delaySettings.minQuestionDelayMs, delaySettings.maxQuestionDelayMs));
      }
    } finally {
      await recordMemoryEntries(memoryEntries);
    }

    return changedCount;
  }

  function isButtonEnabled(buttonEl) {
    if (!buttonEl) return false;
    if (typeof buttonEl.disabled === "boolean" && buttonEl.disabled) return false;
    const ariaDisabled = normalize(buttonEl.getAttribute?.("aria-disabled") || "");
    if (ariaDisabled === "true") return false;
    if (buttonEl.classList?.contains("disabled") || buttonEl.classList?.contains("Disabled")) {
      return false;
    }
    const runtimeDisabled = normalize(buttonEl.getAttribute?.("data-runtime-disabled") || "");
    if (runtimeDisabled === "true" || runtimeDisabled === "1" || runtimeDisabled === "disabled") {
      return false;
    }
    const style = window.getComputedStyle(buttonEl);
    if (style.pointerEvents === "none") return false;
    return true;
  }

  function getButtonMeaningText(buttonEl) {
    return normalize(
      [
        buttonEl?.textContent || "",
        buttonEl?.value || "",
        buttonEl?.getAttribute?.("aria-label") || "",
        buttonEl?.getAttribute?.("title") || "",
        buttonEl?.id || "",
        buttonEl?.name || "",
        buttonEl?.className || ""
      ].join(" ")
    );
  }

  function isNextLikeButton(buttonEl) {
    const text = getButtonMeaningText(buttonEl);
    return text.includes("next") || text.includes("continue") || text.includes("proceed");
  }

  function getNextButton() {
    const preferredSelectors = [
      "#next-button",
      "#primary-navigation #next-button",
      "button#next-button",
      "button.navigation-button[aria-label*='next' i]",
      "button[aria-label*='next page' i]",
      "#Buttons #NextButton",
      "input#NextButton",
      "input[name='NextButton']",
      "input.NextButton",
      "#Buttons input[type='button']",
      "#Buttons button[type='button']"
    ];

    for (const selector of preferredSelectors) {
      const candidates = Array.from(document.querySelectorAll(selector));
      const match = candidates.find(
        (btn) => isVisible(btn) && isButtonEnabled(btn) && (isNextLikeButton(btn) || selector.includes("NextButton") || selector.includes("next-button"))
      );
      if (match) return match;
    }

    const fallbackCandidates = Array.from(
      document.querySelectorAll(
        "#primary-navigation button, #navigation button, button[type='button'], button[type='submit'], input[type='submit'], input[type='button']"
      )
    );
    const nextLike = fallbackCandidates.find(
      (btn) => isVisible(btn) && isButtonEnabled(btn) && isNextLikeButton(btn)
    );
    if (nextLike) return nextLike;

    const fallback = fallbackCandidates.find((btn) => isVisible(btn) && isButtonEnabled(btn));
    return fallback || null;
  }

  function isFinalSubmitButton(buttonEl) {
    if (!buttonEl) return false;
    const text = getButtonMeaningText(buttonEl);
    return (
      text.includes("submit") ||
      text.includes("finish") ||
      text.includes("done") ||
      text.includes("complete")
    );
  }

  function activateNextButton(buttonEl) {
    if (!buttonEl) return false;

    const targets = [buttonEl];
    const interactiveParent = buttonEl.closest(
      "label, .navigation-button, #primary-navigation, #Buttons, [role='button']"
    );
    if (interactiveParent && interactiveParent !== buttonEl) {
      targets.push(interactiveParent);
    }

    for (const target of targets) {
      try {
        target.focus?.();
      } catch {}

      try {
        target.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 })
        );
      } catch {}
      try {
        target.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, button: 0 })
        );
      } catch {}
      try {
        target.dispatchEvent(
          new PointerEvent("pointerup", { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 0 })
        );
      } catch {}
      try {
        target.dispatchEvent(
          new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true, button: 0 })
        );
      } catch {}
      try {
        target.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0 })
        );
      } catch {}
      try {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
        );
      } catch {}
      try {
        target.dispatchEvent(
          new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
        );
      } catch {}
      try {
        target.click?.();
      } catch {}
    }

    try {
      buttonEl.form?.requestSubmit?.();
    } catch {}

    return true;
  }

  function pageSignature() {
    const qids = getQuestionContainers()
      .map((el) => el.id || el.getAttribute("data-questionid") || "")
      .filter(Boolean)
      .join("|");
    const progress = normalize(document.querySelector(".ProgressBar")?.textContent || "");
    const next = getNextButton();
    const nextText = normalize(next?.textContent || next?.value || "");
    return `${location.href}::${qids}::${progress}::${nextText}`;
  }

  async function waitForPageChange(previousSignature) {
    const started = Date.now();
    while (Date.now() - started < BASE_CONFIG.maxWaitForPageChangeMs) {
      await sleepWithStop(BASE_CONFIG.pollIntervalMs);
      const currentSignature = pageSignature();
      if (currentSignature !== previousSignature) return true;
    }
    return false;
  }

  async function runSurveyLoop() {
    while (true) {
      throwIfStopped();
      const delaySettings = await getDelaySettings();
      try {
        await fillVisibleQuestionsWithAI(delaySettings);
      } catch (error) {
        if (isStopError(error)) {
          throw error;
        }
        console.error("[Qualtrics AutoFill] Stopping:", error);
        return;
      }

      await sleepWithStop(randInt(delaySettings.minPageDelayMs, delaySettings.maxPageDelayMs));

      const nextButton = getNextButton();
      if (!nextButton) {
        console.log("[Qualtrics AutoFill] No Next button found. Stopping.");
        return;
      }

      if (isFinalSubmitButton(nextButton)) {
        console.log("[Qualtrics AutoFill] Submit/final page reached. Stopping without submitting.");
        await clearTabMemory();
        return;
      }

      const before = pageSignature();
      activateNextButton(nextButton);

      const changed = await waitForPageChange(before);
      if (!changed) {
        console.log("[Qualtrics AutoFill] Page did not change in time. Stopping.");
        return;
      }

      await sleepWithStop(randInt(delaySettings.minPageDelayMs, delaySettings.maxPageDelayMs));
    }
  }

  async function initializeRunState() {
    const values = await storageGetMany([RUN_ENABLED_STORAGE_KEY]);
    automationEnabled = toRunEnabled(values?.[RUN_ENABLED_STORAGE_KEY]);
  }

  function bindRunControlListener() {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (!Object.prototype.hasOwnProperty.call(changes, RUN_ENABLED_STORAGE_KEY)) return;

      const enabled = toRunEnabled(changes[RUN_ENABLED_STORAGE_KEY].newValue);
      automationEnabled = enabled;
      if (!enabled) {
        stopRequested = true;
        return;
      }

      stopRequested = false;
      maybeStartLoop();
    });
  }

  async function maybeStartLoop() {
    if (loopRunning || !automationEnabled) return;
    stopRequested = false;
    loopRunning = true;
    try {
      await runSurveyLoop();
    } catch (error) {
      if (!isStopError(error)) {
        console.error("[Qualtrics AutoFill] Fatal error:", error);
      } else {
        console.log("[Qualtrics AutoFill] Automation stopped.");
      }
    } finally {
      loopRunning = false;
    }
  }

  async function bootstrap() {
    const isLikelyQualtrics =
      !!document.querySelector(
        "#SurveyEngineBody, #NextButton, #next-button, div[id^='QID'], input[name='NextButton'], input[id^='mc-choice-input-'], button.navigation-button"
      ) ||
      /qualtrics/i.test(location.hostname);
    if (!isLikelyQualtrics) return;

    bindRunControlListener();
    await enforcePermanentPersonaInStorage();
    await initializeRunState();

    if (automationEnabled) {
      maybeStartLoop();
    } else {
      console.log("[Qualtrics AutoFill] Waiting for Start.");
    }
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    bootstrap().catch((err) => {
      console.error("[Qualtrics AutoFill] Bootstrap error:", err);
    });
  } else {
    window.addEventListener("DOMContentLoaded", () => {
      bootstrap().catch((err) => {
        console.error("[Qualtrics AutoFill] Bootstrap error:", err);
      });
    }, { once: true });
  }
})();
