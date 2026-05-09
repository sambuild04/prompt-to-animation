/* Motion Forge Studio — generate AI agent avatars.
 *
 * Flow per generation:
 *   1. POST /api/avatar/anchor       → 1 source character (gpt-image-2)
 *   2. POST /api/avatar/expression × N → static facial poses (gpt-image-2 edits)
 *   3. POST /api/avatar/gesture × M  → smooth motion clips (Sora 2 MP4)
 *   4. Browser: extract frames from each MP4, BiRefNet bg removal, edge-flood
 *      cleanup → transparent PNG sequences.
 *   5. Live preview uses the local MotionForgeAvatar runtime.
 *   6. Export packages everything into a self-contained ZIP that drops into
 *      Samuel / any web app.
 */

import { removeBackground, preload as preloadBgModel } from "https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm";
import JSZip from "https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm";

import { MotionForgeAvatar } from "../runtime/motion-forge-avatar.js";

const STYLE_PRESETS = [
  { id: "procreate", label: "Procreate" },
  { id: "anime", label: "Anime" },
  { id: "pixel", label: "Pixel art" },
  { id: "watercolor", label: "Watercolor" },
  { id: "flat", label: "Flat vector" },
  { id: "claymation", label: "Claymation" },
];

const BG_REMOVAL_CONFIG = {
  model: "small",
  output: { format: "image/png", quality: 0.92 },
  progress: () => {},
};

const COST_PER_EXPRESSION = 0.05;
const COST_PER_GESTURE = 0.40;
const COST_ANCHOR = 0.05;

const GESTURE_FRAME_FPS = 10;          // sample 10 frames per second of Sora 2 output
const GESTURE_FRAME_SIZE = 512;        // square crop of each gesture frame

const $ = (sel) => document.querySelector(sel);

const els = {
  description: $("#description"),
  styleChips: $("#style-chips"),
  expressionChecklist: $("#expression-checklist"),
  gestureChecklist: $("#gesture-checklist"),
  imageDropzone: $("#image-dropzone"),
  imageUpload: $("#image-upload"),
  imagePreview: $("#image-preview"),
  uploadedImagePreview: $("#uploaded-image-preview"),
  uploadedImageName: $("#uploaded-image-name"),
  clearImage: $("#clear-image"),
  generate: $("#generate"),
  generateLabel: $("#generate-label"),
  costEstimate: $("#cost-estimate"),
  aiStatus: $("#ai-status"),
  sceneName: $("#scene-name"),
  sceneSubtitle: $("#scene-subtitle"),
  avatarStage: $("#avatar-stage"),
  generationOverlay: $("#generation-overlay"),
  generationTitle: $("#generation-title"),
  generationMessage: $("#generation-message"),
  generationStep: $("#generation-step"),
  progressFill: $("#progress-fill"),
  interactionHint: $("#interaction-hint"),
  anchorTile: $("#anchor-tile"),
  expressionGrid: $("#expression-grid"),
  gestureGrid: $("#gesture-grid"),
  exportZip: $("#export-zip"),
  exportSnippet: $("#export-snippet"),
  snippetModal: $("#snippet-modal"),
  snippetModalClose: $("#snippet-modal-close"),
  reactSnippet: $("#react-snippet"),
  vanillaSnippet: $("#vanilla-snippet"),
  realtimeSnippet: $("#realtime-snippet"),
};

const state = {
  style: "procreate",
  referenceImage: null,
  selectedExpressions: [],
  selectedGestures: [],
  catalog: { expressions: {}, gestures: {} },
  defaultExpressions: [],
  defaultGestures: [],

  anchor: null,                // { dataUrl, image }
  expressions: new Map(),       // name → { dataUrl, image, label, use, pending }
  gestures: new Map(),          // name → { dataUrl, frames[], frameDurations[], label, use, pending }

  avatar: null,
  bgRemovalReady: false,
  bgRemovalLoading: false,
  generating: false,

  /** The "mood" the avatar persists in between reactions. Set when a user
   *  picks an expression from the library, or after a transient reaction
   *  finishes. Reactions play on top of this and then return here. */
  persistentExpression: "neutral",

  /** Cursor through the reaction cycle so each click feels different. */
  reactionIndex: 0,
  reactionInFlight: false,
  reactionTimers: [],
  speakingLoopId: 0,
};

/** A deliberate, varied rotation of reactions — Rive marketplace tiles never
 *  play the same animation twice in a row. We pick the next ready entry. */
const REACTION_CYCLE = [
  { kind: "speak-burst", durationMs: 1400 },
  { kind: "gesture", name: "bounce" },
  { kind: "expression-flash", name: "surprised", durationMs: 700 },
  { kind: "gesture", name: "wave" },
  { kind: "expression-flash", name: "thinking", durationMs: 1100 },
  { kind: "gesture", name: "nod" },
  { kind: "expression-flash", name: "happy", durationMs: 900 },
  { kind: "gesture", name: "headshake" },
  { kind: "expression-flash", name: "confused", durationMs: 800 },
];

bootstrap();

async function bootstrap() {
  els.avatarStage.classList.add("is-empty");
  renderStyleChips();
  await loadCatalog();
  renderChecklists();
  renderEmptyLibrary();
  updateCostEstimate();
  wireUiHandlers();
  warmUpBackgroundRemoval();
}

function renderEmptyLibrary() {
  els.anchorTile.innerHTML =
    '<div class="library-tile is-empty" data-empty-label="Anchor"></div>';
  renderExpressionGrid();
  renderGestureGrid();
}

/* ----------------------------------------------------------------- */
/*  Catalog from /api/health                                         */
/* ----------------------------------------------------------------- */

async function loadCatalog() {
  try {
    const response = await fetch("/api/health");
    const data = await response.json();
    state.catalog = {
      expressions: data.expressionCatalog || {},
      gestures: data.gestureCatalog || {},
    };
    state.defaultExpressions = data.defaultExpressions || [];
    state.defaultGestures = data.defaultGestures || [];
    state.selectedExpressions = [...state.defaultExpressions];
    state.selectedGestures = [...state.defaultGestures];

    if (data.hasApiKey) setAiStatus("ready", `${data.imageModel} + ${data.videoModel}`);
    else setAiStatus("error", "OPENAI_API_KEY not set");
  } catch (error) {
    console.error("Could not load catalog", error);
    setAiStatus("error", "Server unreachable");
  }
}

function renderStyleChips() {
  els.styleChips.innerHTML = STYLE_PRESETS.map(
    (preset) =>
      `<button type="button" class="style-chip${preset.id === state.style ? " is-active" : ""}" data-style="${preset.id}" role="radio" aria-checked="${preset.id === state.style}">${preset.label}</button>`,
  ).join("");
}

function renderChecklists() {
  els.expressionChecklist.innerHTML = Object.entries(state.catalog.expressions)
    .map(([name, meta]) => checklistItemHtml("expression", name, meta))
    .join("");
  els.gestureChecklist.innerHTML = Object.entries(state.catalog.gestures)
    .map(([name, meta]) => checklistItemHtml("gesture", name, meta))
    .join("");
}

function checklistItemHtml(kind, name, meta) {
  const checked = (kind === "expression" ? state.selectedExpressions : state.selectedGestures).includes(name);
  return `
    <label class="checklist-item${checked ? " is-checked" : ""}" data-kind="${kind}" data-name="${escapeHtml(name)}">
      <input type="checkbox" ${checked ? "checked" : ""} />
      <div class="checklist-text">
        <span class="checklist-name">${escapeHtml(meta.label || name)}</span>
        <span class="checklist-use">${escapeHtml(meta.use || "")}</span>
      </div>
    </label>
  `;
}

/* ----------------------------------------------------------------- */
/*  UI wiring                                                        */
/* ----------------------------------------------------------------- */

function wireUiHandlers() {
  els.styleChips.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-style]");
    if (!chip) return;
    state.style = chip.dataset.style;
    document.querySelectorAll(".style-chip").forEach((c) =>
      c.classList.toggle("is-active", c.dataset.style === state.style),
    );
  });

  [els.expressionChecklist, els.gestureChecklist].forEach((root) => {
    root.addEventListener("change", (event) => {
      const item = event.target.closest(".checklist-item");
      if (!item) return;
      const { kind, name } = item.dataset;
      const checkbox = item.querySelector("input");
      const list = kind === "expression" ? state.selectedExpressions : state.selectedGestures;
      const idx = list.indexOf(name);
      if (checkbox.checked && idx < 0) list.push(name);
      if (!checkbox.checked && idx >= 0) list.splice(idx, 1);
      item.classList.toggle("is-checked", checkbox.checked);
      updateCostEstimate();
      if (!state.avatar) {
        renderExpressionGrid();
        renderGestureGrid();
      }
    });
  });

  els.imageUpload.addEventListener("change", async () => {
    const [file] = els.imageUpload.files;
    await applyUploadedFile(file);
    els.imageUpload.value = "";
  });

  if (els.imageDropzone) {
    ["dragenter", "dragover"].forEach((ev) => {
      els.imageDropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        els.imageDropzone.classList.add("is-dragover");
      });
    });
    ["dragleave", "dragend", "drop"].forEach((ev) => {
      els.imageDropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        els.imageDropzone.classList.remove("is-dragover");
      });
    });
    els.imageDropzone.addEventListener("drop", async (event) => {
      const file = event.dataTransfer?.files?.[0];
      await applyUploadedFile(file);
    });
  }

  els.clearImage.addEventListener("click", () => {
    state.referenceImage = null;
    els.uploadedImagePreview.removeAttribute("src");
    els.uploadedImageName.textContent = "";
    els.imagePreview.hidden = true;
    if (els.imageDropzone) els.imageDropzone.hidden = false;
  });

  els.generate.addEventListener("click", () => generate());

  els.exportZip.addEventListener("click", exportBundle);
  els.exportSnippet.addEventListener("click", openSnippetModal);
  els.snippetModalClose.addEventListener("click", closeSnippetModal);
  els.snippetModal.addEventListener("click", (event) => {
    if (event.target === els.snippetModal) closeSnippetModal();
  });
  document.querySelectorAll("[data-copy]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.copy);
      if (!target) return;
      navigator.clipboard.writeText(target.textContent).then(() => {
        const orig = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => (btn.textContent = orig), 1200);
      });
    }),
  );
}

async function applyUploadedFile(file) {
  if (!file) return;
  if (!/^image\//.test(file.type)) {
    setAiStatus("error", "Reference must be an image.");
    return;
  }
  if (file.size > 6 * 1024 * 1024) {
    setAiStatus("error", "Reference must be 6 MB or smaller.");
    return;
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.readAsDataURL(file);
  });
  state.referenceImage = { name: file.name, type: file.type, dataUrl };
  els.uploadedImagePreview.src = dataUrl;
  els.uploadedImageName.textContent = file.name;
  els.imagePreview.hidden = false;
  if (els.imageDropzone) els.imageDropzone.hidden = true;
  setAiStatus("ready", "Reference attached.");
}

function updateCostEstimate() {
  const total =
    COST_ANCHOR +
    state.selectedExpressions.length * COST_PER_EXPRESSION +
    state.selectedGestures.length * COST_PER_GESTURE;
  els.costEstimate.textContent = `$${total.toFixed(2)}`;
}

function setAiStatus(stateName, message) {
  if (!els.aiStatus) return;
  els.aiStatus.dataset.state = stateName;
  const label = els.aiStatus.querySelector("span:not(.status-dot)");
  if (label) label.textContent = message;
}

function showOverlay(stateName, title, message, step, totalSteps) {
  els.generationOverlay.hidden = false;
  els.generationOverlay.dataset.state = stateName;
  els.generationTitle.textContent = title;
  els.generationMessage.textContent = message;
  if (typeof step === "number" && typeof totalSteps === "number") {
    els.generationStep.hidden = false;
    els.generationStep.textContent = `step ${step} of ${totalSteps}`;
    const pct = totalSteps > 0 ? Math.min(100, Math.round((step / totalSteps) * 100)) : 0;
    els.progressFill.style.width = `${pct}%`;
  } else {
    els.generationStep.hidden = true;
    els.progressFill.style.width = stateName === "ready" ? "100%" : "0%";
  }
}

function hideOverlay() {
  els.generationOverlay.hidden = true;
}

async function warmUpBackgroundRemoval() {
  if (state.bgRemovalLoading || state.bgRemovalReady) return;
  state.bgRemovalLoading = true;
  try {
    await preloadBgModel(BG_REMOVAL_CONFIG);
    state.bgRemovalReady = true;
  } catch (error) {
    console.warn("Background removal preload failed", error);
  } finally {
    state.bgRemovalLoading = false;
  }
}

/* ----------------------------------------------------------------- */
/*  Generation orchestration                                         */
/* ----------------------------------------------------------------- */

async function generate() {
  if (state.generating) return;
  const description = els.description.value.trim();
  if (!description) {
    setAiStatus("error", "Describe your character first.");
    return;
  }
  if (state.selectedExpressions.length === 0) {
    setAiStatus("error", "Select at least one expression.");
    return;
  }

  state.generating = true;
  els.generate.disabled = true;
  els.exportZip.disabled = true;
  els.exportSnippet.disabled = true;

  state.expressions = new Map();
  state.gestures = new Map();
  state.anchor = null;

  const totalSteps = 1 + state.selectedExpressions.length + state.selectedGestures.length * 2;
  let step = 0;

  try {
    /* Step 1: anchor */
    step += 1;
    showOverlay("busy", "Generating anchor character", "Calling gpt-image-2 for the source portrait…", step, totalSteps);
    setAiStatus("busy", "Generating anchor (gpt-image-2)");
    const anchorResp = await fetchJson("/api/avatar/anchor", {
      description,
      style: state.style,
      referenceImage: state.referenceImage || undefined,
    });
    showOverlay("busy", "Cleaning anchor", "Removing white background locally…", step, totalSteps);
    const cleaned = await removeBackgroundFromDataUrl(anchorResp.anchor.dataUrl);
    state.anchor = {
      dataUrl: anchorResp.anchor.dataUrl,            // white-bg copy — used as reference for /v1/images/edits and Sora 2 input_reference
      transparentDataUrl: cleaned.dataUrl,            // shown in UI and exported in the bundle
      image: cleaned.image,
    };
    renderAnchorTile();
    els.sceneName.textContent = sceneNameForDescription(description);
    els.sceneSubtitle.textContent = `${state.style} style · anchor ready`;

    /* Step 2..N+1: expressions (sequential to keep request rate sane) */
    for (const name of state.selectedExpressions) {
      step += 1;
      const meta = state.catalog.expressions[name] || { label: titleCase(name), use: "" };
      showOverlay(
        "busy",
        `Expression: ${meta.label || name}`,
        `Generating "${name}" with gpt-image-2…`,
        step,
        totalSteps,
      );
      await generateExpression(name);
    }

    /* Step N+2..end: gestures (slow, sequential) */
    for (const name of state.selectedGestures) {
      step += 1;
      const meta = state.catalog.gestures[name] || { label: titleCase(name), use: "" };
      showOverlay(
        "busy",
        `Gesture: ${meta.label || name}`,
        `Sora 2 is rendering "${name}" — this takes about a minute…`,
        step,
        totalSteps,
      );
      await generateGesture(name);
      step += 1;
      showOverlay(
        "busy",
        `Processing ${meta.label || name} frames`,
        "Extracting frames + removing backgrounds…",
        step,
        totalSteps,
      );
      await processGestureFrames(name);
    }

    /* Mount the live avatar preview */
    await mountAvatar();

    showOverlay("ready", "Avatar ready", "Use the simulator to test expressions and gestures.", totalSteps, totalSteps);
    setAiStatus("ready", "Avatar ready");
    setTimeout(hideOverlay, 1200);

    els.exportZip.disabled = false;
    els.exportSnippet.disabled = false;

    els.sceneSubtitle.textContent = `${state.expressions.size} expressions · ${state.gestures.size} gestures · ${state.style} style`;
  } catch (error) {
    console.error(error);
    setAiStatus("error", error.message || "Generation failed");
    showOverlay("error", "Generation failed", error.message || "Unknown error");
    setTimeout(hideOverlay, 5000);
  } finally {
    state.generating = false;
    els.generate.disabled = false;
  }
}

async function generateExpression(name) {
  const meta = state.catalog.expressions[name] || { label: titleCase(name), use: "" };
  if (!state.anchor) throw new Error("No anchor image generated.");
  state.expressions.set(name, { ...meta, pending: true });
  renderExpressionGrid();

  const resp = await fetchJson("/api/avatar/expression", {
    anchor: { name: "anchor.png", dataUrl: state.anchor.dataUrl },
    name,
    style: state.style,
    description: els.description.value.trim(),
  });

  const cleaned = await removeBackgroundFromDataUrl(resp.expression.dataUrl);
  state.expressions.set(name, {
    label: resp.expression.label || meta.label || name,
    use: resp.expression.use || meta.use || "",
    dataUrl: resp.expression.dataUrl,                  // white-bg, used as reference for derived edits
    transparentDataUrl: cleaned.dataUrl,                // shown in UI and exported in the bundle
    image: cleaned.image,
    pending: false,
  });
  renderExpressionGrid();
  refreshAvatarData();
}

async function generateGesture(name) {
  const meta = state.catalog.gestures[name] || { label: titleCase(name), use: "" };
  if (!state.anchor) throw new Error("No anchor image generated.");
  state.gestures.set(name, { ...meta, pending: true });
  renderGestureGrid();

  const resp = await fetchJson("/api/avatar/gesture", {
    anchor: { name: "anchor.png", dataUrl: state.anchor.dataUrl },
    name,
    description: els.description.value.trim(),
  });

  state.gestures.set(name, {
    label: resp.gesture.label || meta.label || name,
    use: resp.gesture.use || meta.use || "",
    dataUrl: resp.gesture.dataUrl,
    pending: true,
    frames: [],
    frameDurations: [],
  });
  renderGestureGrid();
}

async function processGestureFrames(name) {
  const gesture = state.gestures.get(name);
  if (!gesture || !gesture.dataUrl) return;
  const frameSnapshots = await extractVideoFrames(gesture.dataUrl, GESTURE_FRAME_FPS);
  const transparent = [];
  for (let i = 0; i < frameSnapshots.length; i += 1) {
    showOverlay(
      "busy",
      `Processing ${gesture.label || name} frames`,
      `Frame ${i + 1} of ${frameSnapshots.length} — removing background locally…`,
    );
    try {
      const cleaned = await removeFrameBackground(frameSnapshots[i]);
      const square = squareCrop(cleaned, GESTURE_FRAME_SIZE);
      transparent.push(square);
    } catch (err) {
      console.warn(`bg removal failed on frame ${i} of ${name}`, err);
      transparent.push(squareCrop(frameSnapshots[i], GESTURE_FRAME_SIZE));
    }
  }
  state.gestures.set(name, {
    ...gesture,
    frames: transparent,
    frameDurations: transparent.map(() => 1),
    pending: false,
  });
  renderGestureGrid();
  refreshAvatarData();
}

function refreshAvatarData() {
  if (!state.avatar) return;
  if (!state.anchor || state.expressions.size === 0) return;
  state.avatar.loadFromData(buildInMemoryData());
}

async function mountAvatar() {
  if (state.avatar) {
    state.avatar.destroy();
    state.avatar = null;
  }
  els.avatarStage.classList.remove("is-empty");
  els.avatarStage.innerHTML = "";

  const avatar = new MotionForgeAvatar({
    crossFadeMs: 280,
    blinkExpression: state.expressions.has("eyes-closed") ? "eyes-closed" : null,
    speakingExpression: state.expressions.has("speaking") ? "speaking" : null,
    defaultExpression: state.expressions.has("neutral") ? "neutral" : state.selectedExpressions[0],
    autoBlink: state.expressions.has("eyes-closed"),
    aspect: "square",
  });
  avatar.loadFromData(buildInMemoryData());
  avatar.mount(els.avatarStage);
  wireAvatarInteractions(avatar);
  state.avatar = avatar;
  state.reactionIndex = 0;
  state.persistentExpression = state.expressions.has("neutral")
    ? "neutral"
    : state.selectedExpressions[0];
  renderExpressionGrid();
}

/**
 * Canvas is the only interaction surface (Rive marketplace pattern).
 *   - hover: subtle acknowledgement (CSS scale punch); does NOT override mood
 *   - click: cycles through a varied list of reactions, then returns to mood
 *   - leave: nothing — mood persists
 */
function wireAvatarInteractions(avatar) {
  avatar.on("hover", () => {
    els.avatarStage.classList.add("is-hovered");
  });

  avatar.on("leave", () => {
    els.avatarStage.classList.remove("is-hovered");
  });

  avatar.on("click", () => performNextReaction());
}

async function performNextReaction() {
  if (!state.avatar) return;

  // Always do the tactile squash, even if a reaction is mid-flight, so rapid
  // taps still feel responsive. Force a reflow so the keyframe re-triggers.
  els.avatarStage.classList.remove("is-squash");
  void els.avatarStage.offsetWidth;
  els.avatarStage.classList.add("is-squash");

  if (state.reactionInFlight) return;

  const reaction = pickNextReaction();
  if (!reaction) return;

  state.reactionInFlight = true;
  try {
    await runReaction(reaction);
  } finally {
    state.reactionInFlight = false;
    returnToMood();
  }
}

function pickNextReaction() {
  for (let i = 0; i < REACTION_CYCLE.length; i += 1) {
    const idx = (state.reactionIndex + i) % REACTION_CYCLE.length;
    const reaction = REACTION_CYCLE[idx];
    if (isReactionReady(reaction)) {
      state.reactionIndex = (idx + 1) % REACTION_CYCLE.length;
      return reaction;
    }
  }
  return null;
}

function isReactionReady(reaction) {
  if (reaction.kind === "speak-burst") {
    return state.expressions.has("speaking") && state.expressions.get("speaking").image;
  }
  if (reaction.kind === "expression-flash") {
    const e = state.expressions.get(reaction.name);
    return Boolean(e && e.image);
  }
  if (reaction.kind === "gesture") {
    const g = state.gestures.get(reaction.name);
    return Boolean(g && !g.pending && g.frames && g.frames.length > 0);
  }
  return false;
}

async function runReaction(reaction) {
  if (reaction.kind === "speak-burst") {
    await speakBurst(reaction.durationMs);
    return;
  }
  if (reaction.kind === "gesture") {
    await state.avatar.gesture(reaction.name);
    return;
  }
  if (reaction.kind === "expression-flash") {
    state.avatar.express(reaction.name);
    await sleep(reaction.durationMs);
  }
}

/** Drive lipsync amplitude as a layered sine envelope so the mouth opens
 *  and closes in a natural talking rhythm — not a flat pulse. */
function speakBurst(durationMs) {
  // Pause the persistent mood loop if it was running, so this burst takes over.
  pauseSpeakingMood();
  return new Promise((resolve) => {
    const start = performance.now();
    const tick = () => {
      const t = (performance.now() - start) / durationMs;
      if (t >= 1) {
        state.avatar.setLipsyncAmplitude(0);
        resolve();
        return;
      }
      const fast = Math.sin(t * Math.PI * 9);
      const slow = Math.sin(t * Math.PI * 3);
      const envelope = Math.sin(t * Math.PI);
      const amp = Math.max(0, envelope * (0.55 + 0.35 * fast + 0.18 * slow) / 1.4);
      state.avatar.setLipsyncAmplitude(amp);
      requestAnimationFrame(tick);
    };
    tick();
  });
}

/** When a user picks an expression from the library, that becomes the
 *  persistent mood. Reactions play on top and then return here. The
 *  special-case `speaking` mood drives a continuous gentle lipsync wave so
 *  the avatar visibly *talks* instead of freezing on the open-mouth pose. */
function setPersistentMood(name) {
  if (!state.avatar) return;
  if (!state.expressions.has(name)) return;
  state.persistentExpression = name;
  pauseSpeakingMood();
  if (name === "speaking") {
    const baseline = state.expressions.has("neutral") ? "neutral" : state.persistentExpression;
    state.avatar.express(baseline);
    startSpeakingMoodLoop();
  } else {
    state.avatar.setLipsyncAmplitude(0);
    state.avatar.express(name);
  }
}

function returnToMood() {
  if (!state.avatar) return;
  if (state.persistentExpression === "speaking") {
    const baseline = state.expressions.has("neutral") ? "neutral" : "speaking";
    state.avatar.express(baseline);
    startSpeakingMoodLoop();
  } else {
    state.avatar.setLipsyncAmplitude(0);
    state.avatar.express(state.persistentExpression);
  }
}

function startSpeakingMoodLoop() {
  pauseSpeakingMood();
  if (!state.expressions.has("speaking")) return;
  const start = performance.now();
  const tick = () => {
    if (state.persistentExpression !== "speaking") return;
    if (state.reactionInFlight) {
      // The reaction's own amplitude takes over while it's running.
      state.speakingLoopId = requestAnimationFrame(tick);
      return;
    }
    const t = (performance.now() - start) / 1000;
    // Two stacked sines = uneven, natural-feeling mouth movement.
    const a = 0.45 + 0.32 * Math.sin(t * Math.PI * 3.7);
    const b = 0.5 + 0.5 * Math.sin(t * Math.PI * 1.6);
    state.avatar.setLipsyncAmplitude(Math.max(0, a * b));
    state.speakingLoopId = requestAnimationFrame(tick);
  };
  state.speakingLoopId = requestAnimationFrame(tick);
}

function pauseSpeakingMood() {
  if (state.speakingLoopId) cancelAnimationFrame(state.speakingLoopId);
  state.speakingLoopId = 0;
}

function buildInMemoryData() {
  const expressions = {};
  state.expressions.forEach((value, name) => {
    if (value.image) {
      expressions[name] = { label: value.label, use: value.use, image: value.image };
    }
  });
  const gestures = {};
  state.gestures.forEach((value, name) => {
    if (value.frames && value.frames.length > 0) {
      gestures[name] = {
        label: value.label,
        use: value.use,
        fps: GESTURE_FRAME_FPS,
        frames: value.frames,
        frameDurations: value.frameDurations,
      };
    }
  });
  const defaults = { expression: state.expressions.has("neutral") ? "neutral" : state.selectedExpressions[0] };
  return { expressions, gestures, defaults };
}

/* ----------------------------------------------------------------- */
/*  Asset library tiles                                              */
/* ----------------------------------------------------------------- */

function renderAnchorTile() {
  els.anchorTile.innerHTML = "";
  if (!state.anchor) return;
  const tile = document.createElement("div");
  tile.className = "library-tile";
  const img = document.createElement("img");
  img.src = state.anchor.transparentDataUrl || state.anchor.dataUrl;
  img.alt = "Anchor character";
  tile.appendChild(img);
  const label = document.createElement("span");
  label.className = "library-tile-label";
  label.textContent = "Anchor";
  tile.appendChild(label);
  els.anchorTile.appendChild(tile);
}

function renderExpressionGrid() {
  els.expressionGrid.innerHTML = "";
  state.selectedExpressions.forEach((name) => {
    const data = state.expressions.get(name);
    const meta = state.catalog.expressions[name] || { label: titleCase(name) };
    const tile = document.createElement("div");
    tile.className = "library-tile";
    if (data?.pending) tile.classList.add("is-pending");
    if (!data) {
      tile.classList.add("is-empty");
      tile.dataset.emptyLabel = meta.label || name;
    } else if (data.image) {
      const img = document.createElement("img");
      img.src = data.transparentDataUrl || data.dataUrl;
      img.alt = data.label || name;
      tile.appendChild(img);
    }
    const label = document.createElement("span");
    label.className = "library-tile-label";
    label.textContent = meta.label || name;
    tile.appendChild(label);

    if (data && !data.pending) {
      const regen = document.createElement("button");
      regen.type = "button";
      regen.className = "library-tile-regen";
      regen.title = "Regenerate";
      regen.textContent = "↻";
      regen.addEventListener("click", async (event) => {
        event.stopPropagation();
        await regenerate("expression", name);
      });
      tile.appendChild(regen);
      tile.addEventListener("click", () => setPersistentMood(name));
      if (state.persistentExpression === name) tile.classList.add("is-active");
    }
    els.expressionGrid.appendChild(tile);
  });
}

function renderGestureGrid() {
  els.gestureGrid.innerHTML = "";
  state.selectedGestures.forEach((name) => {
    const data = state.gestures.get(name);
    const meta = state.catalog.gestures[name] || { label: titleCase(name) };
    const tile = document.createElement("div");
    tile.className = "library-tile";
    if (data?.pending) tile.classList.add("is-pending");
    if (!data) {
      tile.classList.add("is-empty");
      tile.dataset.emptyLabel = meta.label || name;
    } else if (data.frames?.length > 0) {
      const canvas = document.createElement("canvas");
      const first = data.frames[0];
      canvas.width = first.width;
      canvas.height = first.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(first, 0, 0);
      tile.appendChild(canvas);
    } else if (data.dataUrl) {
      const video = document.createElement("video");
      video.src = data.dataUrl;
      video.muted = true;
      video.autoplay = true;
      video.loop = true;
      video.style.objectFit = "cover";
      tile.appendChild(video);
    }
    const label = document.createElement("span");
    label.className = "library-tile-label";
    label.textContent = meta.label || name;
    tile.appendChild(label);

    if (data && !data.pending && data.frames?.length > 0) {
      const regen = document.createElement("button");
      regen.type = "button";
      regen.className = "library-tile-regen";
      regen.title = "Regenerate";
      regen.textContent = "↻";
      regen.addEventListener("click", async (event) => {
        event.stopPropagation();
        await regenerate("gesture", name);
      });
      tile.appendChild(regen);
      tile.addEventListener("click", () => state.avatar?.gesture(name));
    }
    els.gestureGrid.appendChild(tile);
  });
}

async function regenerate(kind, name) {
  if (state.generating) return;
  if (!state.anchor) return;
  state.generating = true;
  try {
    if (kind === "expression") {
      await generateExpression(name);
    } else {
      await generateGesture(name);
      await processGestureFrames(name);
    }
    refreshAvatarData();
  } catch (error) {
    console.error(error);
    setAiStatus("error", `Regenerate ${name}: ${error.message}`);
  } finally {
    state.generating = false;
  }
}

/* ----------------------------------------------------------------- */
/*  Video frame extraction + bg removal                              */
/* ----------------------------------------------------------------- */

async function extractVideoFrames(mp4DataUrl, fps) {
  const blob = dataUrlToBlob(mp4DataUrl);
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.crossOrigin = "anonymous";
  video.src = url;

  await new Promise((resolve, reject) => {
    let resolved = false;
    video.onloadeddata = () => {
      if (resolved) return;
      resolved = true;
      resolve();
    };
    video.onerror = () => reject(new Error("Could not decode gesture MP4."));
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve();
      }
    }, 4000);
  });

  const duration = isFinite(video.duration) && video.duration > 0 ? video.duration : 4;
  const totalFrames = Math.max(2, Math.round(duration * fps));
  const interval = duration / totalFrames;

  const frames = [];
  for (let i = 0; i < totalFrames; i += 1) {
    const t = Math.min(duration - 0.001, i * interval);
    await seekVideo(video, t);
    const frame = document.createElement("canvas");
    frame.width = video.videoWidth || 1280;
    frame.height = video.videoHeight || 720;
    frame.getContext("2d").drawImage(video, 0, 0, frame.width, frame.height);
    frames.push(frame);
  }
  URL.revokeObjectURL(url);
  return frames;
}

function seekVideo(video, time) {
  return new Promise((resolve) => {
    let resolved = false;
    const onSeeked = () => {
      if (resolved) return;
      resolved = true;
      video.removeEventListener("seeked", onSeeked);
      resolve();
    };
    video.addEventListener("seeked", onSeeked);
    video.currentTime = time;
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        video.removeEventListener("seeked", onSeeked);
        resolve();
      }
    }, 1500);
  });
}

async function removeFrameBackground(canvas) {
  if (!state.bgRemovalReady) await warmUpBackgroundRemoval();
  const blob = await canvasToBlob(canvas, "image/png");
  const result = await removeBackground(blob, BG_REMOVAL_CONFIG);
  const img = await loadImageFromBlob(result);
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  out.getContext("2d").drawImage(img, 0, 0, out.width, out.height);
  cleanupTransparentBackground(out);
  return out;
}

/** Run BiRefNet + edge-flood cleanup on a white-bg PNG dataUrl from
 *  gpt-image-2 and return both a transparent dataUrl and a decoded image
 *  ready to drop into the runtime compositor. */
async function removeBackgroundFromDataUrl(whiteBgDataUrl) {
  const sourceImage = await loadImageFromDataUrl(whiteBgDataUrl);
  const sourceCanvas = document.createElement("canvas");
  sourceCanvas.width = sourceImage.naturalWidth || sourceImage.width;
  sourceCanvas.height = sourceImage.naturalHeight || sourceImage.height;
  sourceCanvas.getContext("2d").drawImage(sourceImage, 0, 0);
  const transparentCanvas = await removeFrameBackground(sourceCanvas);
  const blob = await canvasToBlob(transparentCanvas, "image/png");
  const dataUrl = await blobToDataUrl(blob);
  const image = await loadImageFromDataUrl(dataUrl);
  return { dataUrl, image, canvas: transparentCanvas };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not encode blob."));
    reader.readAsDataURL(blob);
  });
}

/** Center-square crop the source canvas, then resize to `size×size`. */
function squareCrop(source, size) {
  const w = source.width;
  const h = source.height;
  const side = Math.min(w, h);
  const sx = Math.floor((w - side) / 2);
  const sy = Math.floor((h - side) / 2);
  const out = document.createElement("canvas");
  out.width = size;
  out.height = size;
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, sx, sy, side, side, 0, 0, size, size);
  return out;
}

/** Edge-flood transparency cleanup — kills residual light/near-white pixels
 *  reachable from the canvas border. Same algorithm as before but lifted to
 *  the avatar pipeline. */
function cleanupTransparentBackground(canvas) {
  const W = canvas.width;
  const H = canvas.height;
  if (W === 0 || H === 0) return;
  const ctx = canvas.getContext("2d");
  let imageData;
  try {
    imageData = ctx.getImageData(0, 0, W, H);
  } catch (error) {
    return;
  }
  const data = imageData.data;
  const total = W * H;
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  let stackTop = 0;
  const LIGHT_MIN = 228;
  const SAT_MAX = 28;

  function eligible(pi) {
    const idx = pi << 2;
    const a = data[idx + 3];
    if (a === 0) return true;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;
    const max = r > g ? (r > b ? r : b) : g > b ? g : b;
    return min >= LIGHT_MIN && max - min <= SAT_MAX;
  }

  function trySeed(pi) {
    if (visited[pi]) return;
    if (!eligible(pi)) return;
    visited[pi] = 1;
    stack[stackTop++] = pi;
  }

  for (let x = 0; x < W; x += 1) {
    trySeed(x);
    trySeed((H - 1) * W + x);
  }
  for (let y = 0; y < H; y += 1) {
    trySeed(y * W);
    trySeed(y * W + (W - 1));
  }

  while (stackTop > 0) {
    const pi = stack[--stackTop];
    const idx = pi << 2;
    data[idx + 3] = 0;
    const x = pi % W;
    const y = (pi - x) / W;
    if (x > 0) trySeed(pi - 1);
    if (x < W - 1) trySeed(pi + 1);
    if (y > 0) trySeed(pi - W);
    if (y < H - 1) trySeed(pi + W);
  }

  ctx.putImageData(imageData, 0, 0);
}

/* ----------------------------------------------------------------- */
/*  Bundle export                                                    */
/* ----------------------------------------------------------------- */

async function exportBundle() {
  if (!state.anchor || state.expressions.size === 0) return;
  showOverlay("busy", "Building bundle", "Encoding PNGs and zipping the runtime…");

  try {
    const zip = new JSZip();
    const slug = slugify(els.description.value.trim()) || "avatar";
    const root = zip.folder(slug);

    // Anchor (transparent PNG)
    root.file("anchor.png", await blobFromDataUrl(state.anchor.transparentDataUrl || state.anchor.dataUrl));

    // Expressions (transparent PNGs)
    const expressionsFolder = root.folder("expressions");
    const manifestExpressions = {};
    for (const [name, value] of state.expressions.entries()) {
      if (!value.dataUrl) continue;
      const exportDataUrl = value.transparentDataUrl || value.dataUrl;
      expressionsFolder.file(`${name}.png`, await blobFromDataUrl(exportDataUrl));
      manifestExpressions[name] = {
        label: value.label || name,
        use: value.use || "",
        src: `expressions/${name}.png`,
      };
    }

    // Gestures
    const gesturesFolder = root.folder("gestures");
    const manifestGestures = {};
    for (const [name, value] of state.gestures.entries()) {
      if (!value.frames || value.frames.length === 0) continue;
      const subFolder = gesturesFolder.folder(name);
      const framePaths = [];
      for (let i = 0; i < value.frames.length; i += 1) {
        const blob = await canvasToBlob(value.frames[i], "image/png");
        const filename = `${String(i + 1).padStart(4, "0")}.png`;
        subFolder.file(filename, blob);
        framePaths.push(`gestures/${name}/${filename}`);
      }
      manifestGestures[name] = {
        label: value.label || name,
        use: value.use || "",
        fps: GESTURE_FRAME_FPS,
        frames: framePaths,
        frameDurations: value.frameDurations,
      };
    }

    // Manifest
    const manifest = {
      version: "1.0",
      name: slug,
      description: els.description.value.trim(),
      style: state.style,
      createdAt: new Date().toISOString(),
      anchor: "anchor.png",
      expressions: manifestExpressions,
      gestures: manifestGestures,
      defaults: {
        expression: state.expressions.has("neutral") ? "neutral" : state.selectedExpressions[0],
        blinkExpression: state.expressions.has("eyes-closed") ? "eyes-closed" : null,
      },
    };
    root.file("manifest.json", JSON.stringify(manifest, null, 2));

    // Runtime files
    const runtimeJs = await fetch("./runtime/motion-forge-avatar.js").then((r) => r.text());
    root.file("motion-forge-avatar.js", runtimeJs);
    const runtimeDts = await fetch("./runtime/motion-forge-avatar.d.ts").then((r) => r.text());
    root.file("motion-forge-avatar.d.ts", runtimeDts);
    const runtimeReact = await fetch("./runtime/MotionForgeAvatar.tsx").then((r) => r.text());
    root.file("MotionForgeAvatar.tsx", runtimeReact);
    const runtimeReadme = await fetch("./runtime/README.md").then((r) => r.text());
    root.file("README.md", runtimeReadme);

    // A starter HTML to verify the bundle plays standalone
    root.file("preview.html", buildPreviewHtml(slug));

    const zipBlob = await zip.generateAsync({ type: "blob" });
    downloadBlob(zipBlob, `${slug}.zip`);
    hideOverlay();
  } catch (error) {
    console.error(error);
    showOverlay("error", "Bundle export failed", error.message || "Unknown error");
    setTimeout(hideOverlay, 4000);
  }
}

function buildPreviewHtml(slug) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(slug)} — Motion Forge avatar preview</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: radial-gradient(900px 600px at 20% 10%, rgba(53,208,255,0.12), transparent 60%),
                radial-gradient(900px 600px at 80% 90%, rgba(255,109,99,0.10), transparent 65%),
                #0a0c12; color: #f3f5f7;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .wrap { display: grid; gap: 18px; padding: 32px; place-items: center; }
  #avatar { width: 320px; height: 320px;
    background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08);
    border-radius: 24px; box-shadow: 0 18px 60px rgba(0,0,0,0.45); }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; max-width: 540px; }
  .pill { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12);
    color: #f3f5f7; padding: 6px 14px; border-radius: 999px; font-size: 13px;
    cursor: pointer; transition: all .2s ease; font-weight: 600; }
  .pill:hover { background: rgba(255,255,255,0.12); }
  small { opacity: 0.6; font-size: 12px; }
</style>
</head>
<body>
  <div class="wrap">
    <h1 style="margin:0;font-size:18px;opacity:.85;">${escapeHtml(slug)}</h1>
    <div id="avatar"></div>
    <div>
      <strong style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;opacity:.7;">Expressions</strong>
      <div class="pills" id="expressions"></div>
    </div>
    <div>
      <strong style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;opacity:.7;">Gestures</strong>
      <div class="pills" id="gestures"></div>
    </div>
    <small>Powered by Motion Forge · drop this folder into your app</small>
  </div>
<script type="module">
  import { MotionForgeAvatar } from './motion-forge-avatar.js';
  const avatar = new MotionForgeAvatar({ src: './', aspect: 'square' });
  await avatar.load();
  avatar.mount(document.getElementById('avatar'));

  const expressionsRoot = document.getElementById('expressions');
  for (const e of avatar.listExpressions()) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = e.label;
    b.addEventListener('click', () => avatar.express(e.name));
    expressionsRoot.appendChild(b);
  }

  const gesturesRoot = document.getElementById('gestures');
  for (const g of avatar.listGestures()) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = g.label;
    b.addEventListener('click', () => avatar.gesture(g.name));
    gesturesRoot.appendChild(b);
  }
</script>
</body>
</html>`;
}

/* ----------------------------------------------------------------- */
/*  Snippet modal                                                    */
/* ----------------------------------------------------------------- */

function openSnippetModal() {
  const slug = slugify(els.description.value.trim()) || "avatar";
  const expressionList = Array.from(state.expressions.keys());
  const gestureList = Array.from(state.gestures.keys()).filter(
    (name) => state.gestures.get(name)?.frames?.length > 0,
  );

  els.reactSnippet.textContent = `import { MotionForgeAvatar } from './${slug}/MotionForgeAvatar';

<MotionForgeAvatar
  src="/avatars/${slug}/"
  expression={agentState}        // ${expressionList.join(" | ") || "neutral"}
  gesture={lastGesture}          // ${gestureList.join(" | ") || "(none)"}
  audioStream={agentAudioStream} // optional — drives lipsync
  onClick={() => agent.greet()}
  onReady={() => setReady(true)}
  style={{ width: 240, height: 240 }}
/>`;

  els.vanillaSnippet.textContent = `<div id="avatar" style="width:240px;height:240px;"></div>
<script type="module">
  import { MotionForgeAvatar } from './${slug}/motion-forge-avatar.js';

  const avatar = new MotionForgeAvatar({ src: './${slug}/', aspect: 'square' });
  await avatar.load();
  avatar.mount(document.getElementById('avatar'));

  avatar.express('${state.expressions.has("neutral") ? "neutral" : expressionList[0] || "neutral"}');
  avatar.on('click', () => avatar.gesture('${gestureList[0] || "wave"}'));
<\/script>`;

  els.realtimeSnippet.textContent = `// Wire the avatar to OpenAI Realtime API events
realtimeAPI.on('user_speaking',   () => avatar.express('listening'));
realtimeAPI.on('thinking',        () => avatar.express('thinking'));
realtimeAPI.on('agent_speaking',  ({ stream }) => {
  avatar.express('speaking');
  avatar.attachAudioStream(stream);
});
realtimeAPI.on('idle',            () => avatar.express('neutral'));
realtimeAPI.on('error',           () => {
  avatar.express('confused');
  avatar.gesture('headshake');
});
realtimeAPI.on('success',         () => {
  avatar.express('happy');
  avatar.gesture('bounce');
});`;

  els.snippetModal.hidden = false;
}

function closeSnippetModal() {
  els.snippetModal.hidden = true;
}

/* ----------------------------------------------------------------- */
/*  Tiny utilities                                                   */
/* ----------------------------------------------------------------- */

async function fetchJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Server returned a non-JSON response (HTTP ${response.status}).`);
  }
  if (!response.ok) throw new Error(data.error || `Server returned ${response.status}`);
  return data;
}

function loadImageFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image."));
    img.crossOrigin = "anonymous";
    img.src = dataUrl;
  });
}

function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not decode image."));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, type = "image/png") {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Canvas could not be encoded."));
    }, type);
  });
}

function dataUrlToBlob(dataUrl) {
  const match = dataUrl.match(/^data:([^;,]+);base64,(.+)$/);
  if (!match) throw new Error("Invalid data URL.");
  const [, mime, base64] = match;
  const binary = atob(base64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) buf[i] = binary.charCodeAt(i);
  return new Blob([buf], { type: mime });
}

async function blobFromDataUrl(dataUrl) {
  return dataUrlToBlob(dataUrl);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function sceneNameForDescription(text) {
  const words = text
    .replace(/[\.\!\?,]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 4)
    .join(" ");
  return words ? words.replace(/\b\w/g, (c) => c.toUpperCase()) : "Motion Forge Avatar";
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

function titleCase(s) {
  return String(s || "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

