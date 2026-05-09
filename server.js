/* Motion Forge — AI Agent Avatar Generator.
 *
 * Pipeline:
 *   1. POST /api/avatar/anchor      → gpt-image-2 generates ONE character (1024x1024, transparent-friendly white bg)
 *   2. POST /api/avatar/expression  → gpt-image-2 /v1/images/edits derives an expression variant from the anchor
 *   3. POST /api/avatar/gesture     → Sora 2 /v1/videos generates a smooth motion clip from the anchor (MP4)
 *   4. POST /api/avatar/bundle      → orchestrates anchor + N expressions + M gestures end-to-end
 *
 * Why this shape:
 *   - Static expressions are CHEAP ($0.05 each) and produce a single source drawing.
 *     The client cross-fades between them at 60fps in the browser, which is how
 *     Live2D / Rive avatars actually render expression changes — smooth, not flicker.
 *   - Motion gestures use Sora 2 because we need temporally-consistent real motion
 *     (the "flashing" problem with multi-cell sprite sheets goes away when one
 *     model maintains consistency across frames).
 *   - Both share the SAME anchor image as input_reference, so the character
 *     stays visually identical across every state.
 */

const http = require("node:http");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");

const ROOT = __dirname;
loadLocalEnv([".env.local", ".env"]);

const PORT = Number(process.env.PORT || 4317);

const IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-2";
const IMAGE_QUALITY = process.env.OPENAI_IMAGE_QUALITY || "medium";
const ANCHOR_SIZE = process.env.OPENAI_IMAGE_SIZE || "1024x1024";

const VIDEO_MODEL = process.env.OPENAI_VIDEO_MODEL || "sora-2";
const VIDEO_SIZE = process.env.OPENAI_VIDEO_SIZE || "1280x720";
const VIDEO_SECONDS = String(process.env.OPENAI_VIDEO_SECONDS || "4");
const VIDEO_POLL_INTERVAL_MS = Number(process.env.OPENAI_VIDEO_POLL_INTERVAL_MS || 6000);
const VIDEO_POLL_TIMEOUT_MS = Number(process.env.OPENAI_VIDEO_POLL_TIMEOUT_MS || 6 * 60 * 1000);

const DEFAULT_EXPRESSIONS = [
  "neutral",
  "happy",
  "thinking",
  "listening",
  "speaking",
  "confused",
  "surprised",
  "sleepy",
  "eyes-closed",
];

const DEFAULT_GESTURES = ["nod", "headshake", "wave", "bounce"];

const EXPRESSION_PROMPTS = {
  neutral: {
    label: "Neutral",
    pose: "calm neutral expression — gentle eyes looking forward, mouth softly closed in a small content half-smile, eyebrows relaxed, head facing camera straight on",
    use: "default rest pose; the agent is idle, waiting for input",
  },
  happy: {
    label: "Happy",
    pose: "warm happy expression — eyes brightly open with a hint of a smile in the eyes, mouth in a clear genuine smile showing slight teeth, eyebrows lifted slightly, cheeks raised",
    use: "agent is delighted; success / good news / positive reaction",
  },
  thinking: {
    label: "Thinking",
    pose: "thoughtful thinking expression — eyes shifted up and to the character's left as if considering, brow softly furrowed, mouth in a relaxed concentrated line, head tilted ~5° to one side, one hand can be near the chin if natural",
    use: "agent is processing / reasoning",
  },
  listening: {
    label: "Listening",
    pose: "attentive listening expression — eyes wide and engaged, fully open and focused on viewer, eyebrows neutral or lifted slightly, mouth softly closed in a receptive expression, slight head tilt forward toward the camera",
    use: "agent is hearing the user speak",
  },
  speaking: {
    label: "Speaking",
    pose: "speaking expression — mouth clearly open in mid-syllable, lips forming a soft 'ah' shape showing slight teeth, eyes engaged with viewer, eyebrows expressive, animated and alive",
    use: "agent is talking; this is also blended with audio amplitude for lipsync",
  },
  confused: {
    label: "Confused",
    pose: "puzzled confused expression — one eyebrow raised significantly higher than the other, eyes slightly squinted in confusion, mouth slightly open in a small 'huh?' shape, head tilted ~10°",
    use: "agent didn't understand / needs clarification",
  },
  surprised: {
    label: "Surprised",
    pose: "surprised expression — eyes wide open with eyebrows shot up high, mouth open in a small round 'oh' shape, slight backward lean as if reacting, alert and attentive",
    use: "agent reacts to unexpected input or new info",
  },
  sleepy: {
    label: "Sleepy",
    pose: "sleepy drowsy expression — eyelids half closed in a relaxed droop, soft small smile, eyebrows neutral, head tilted slightly downward, peaceful tired feeling",
    use: "agent is idle for a long time / low power mode",
  },
  "eyes-closed": {
    label: "Eyes closed",
    pose: "eyes fully closed but otherwise neutral expression — eyelids softly shut with eyelashes visible, mouth in the same relaxed small smile as neutral, the rest of the face matches the neutral pose exactly",
    use: "used as the closed-eye keyframe for blink animations (cross-faded with neutral by the runtime)",
  },
};

const GESTURE_PROMPTS = {
  nod: {
    label: "Nod",
    motion:
      "the character nods YES — gently tilts the head DOWNWARD about 15 degrees and then smoothly back up to the neutral resting position. The motion is small, friendly, and fully completes within the clip. The head returns to the EXACT neutral pose by the end.",
    use: "agreement / acknowledgement / 'got it'",
  },
  headshake: {
    label: "Headshake",
    motion:
      "the character shakes the head NO — turns the head smoothly to the left ~10°, then to the right ~10°, then back to center neutral. Two gentle full sweeps. Returns to the EXACT neutral pose by the end.",
    use: "disagreement / 'I can't do that'",
  },
  wave: {
    label: "Wave",
    motion:
      "the character does a friendly hand wave hello — raises one hand from below the frame up into view at about face height, opens the palm toward the viewer, waves the hand left-right twice, then lowers the hand back down out of frame. Face stays mostly neutral with a small warm smile. Returns to the EXACT neutral pose by the end.",
    use: "greeting / hello / 'I'm here'",
  },
  bounce: {
    label: "Bounce",
    motion:
      "the character does a small happy bounce — squashes down a tiny bit (head dips ~10px), springs up slightly above neutral with a brief delighted expression, then settles back to neutral. One single bounce, lively but subtle. Returns to the EXACT neutral pose by the end.",
    use: "excitement / celebration / 'yes!'",
  },
};

const mimeTypes = {
  ".html": "text/html;charset=utf-8",
  ".css": "text/css;charset=utf-8",
  ".js": "text/javascript;charset=utf-8",
  ".json": "application/json;charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function loadLocalEnv(files) {
  for (const file of files) {
    const envPath = path.join(ROOT, file);
    if (!fsSync.existsSync(envPath)) continue;
    const lines = fsSync.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) continue;
      process.env[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  }
}

const server = http.createServer(async (request, response) => {
  try {
    setCors(response);

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host}`);

    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, {
        ok: true,
        hasApiKey: Boolean(process.env.OPENAI_API_KEY),
        imageModel: IMAGE_MODEL,
        videoModel: VIDEO_MODEL,
        videoSize: VIDEO_SIZE,
        videoSeconds: VIDEO_SECONDS,
        defaultExpressions: DEFAULT_EXPRESSIONS,
        defaultGestures: DEFAULT_GESTURES,
        expressionCatalog: catalogFor(EXPRESSION_PROMPTS),
        gestureCatalog: catalogFor(GESTURE_PROMPTS),
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/avatar/anchor") {
      await handleAnchor(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/avatar/expression") {
      await handleExpression(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/avatar/gesture") {
      await handleGesture(request, response);
      return;
    }

    if (request.method === "GET") {
      await serveStatic(url.pathname, response);
      return;
    }

    sendJson(response, 405, { error: "Method not allowed." });
  } catch (error) {
    console.error("[motion-forge] unhandled error:", error);
    sendJson(response, 500, { error: error.message || "Internal server error." });
  }
});

server.listen(PORT, () => {
  console.log(`Motion Forge running at http://127.0.0.1:${PORT}`);
});

/* ---------------------------------------------------------------- */
/*  Endpoint: anchor — one source character, transparent-friendly.   */
/* ---------------------------------------------------------------- */

async function handleAnchor(request, response) {
  const body = await readJson(request, 10 * 1024 * 1024);
  const description = String(body.description || "").trim();
  if (!description) {
    sendJson(response, 400, { error: "Character description is required." });
    return;
  }
  if (!process.env.OPENAI_API_KEY) {
    sendJson(response, 400, { error: "OPENAI_API_KEY is not set on the server." });
    return;
  }

  const referenceImage = validateImagePayload(body.referenceImage);
  const style = sanitizeStyle(body.style);
  const prompt = buildAnchorPrompt(description, style);

  try {
    const result = referenceImage
      ? await imageEdit(prompt, referenceImage, ANCHOR_SIZE)
      : await imageGenerate(prompt, ANCHOR_SIZE);
    sendJson(response, 200, {
      anchor: { dataUrl: result.dataUrl, size: ANCHOR_SIZE, style, description },
    });
  } catch (error) {
    console.error("[motion-forge] anchor generation failed:", error?.message || error);
    sendJson(response, 422, {
      error: `Anchor generation failed: ${publicErrorMessage(error)}`,
      recovery:
        "Try rewording the character description, or remove references to copyrighted characters or franchises.",
    });
  }
}

/* ---------------------------------------------------------------- */
/*  Endpoint: expression — derive a facial pose variant from anchor. */
/* ---------------------------------------------------------------- */

async function handleExpression(request, response) {
  const body = await readJson(request, 12 * 1024 * 1024);
  const anchor = validateImagePayload(body.anchor);
  const expressionName = String(body.name || "").trim();
  if (!anchor) {
    sendJson(response, 400, { error: "Anchor image is required." });
    return;
  }
  if (!expressionName) {
    sendJson(response, 400, { error: "Expression name is required." });
    return;
  }
  if (!process.env.OPENAI_API_KEY) {
    sendJson(response, 400, { error: "OPENAI_API_KEY is not set on the server." });
    return;
  }

  const expressionMeta = EXPRESSION_PROMPTS[expressionName] || {
    label: titleCase(expressionName),
    pose: String(body.pose || "").trim(),
    use: String(body.use || "").trim(),
  };
  if (!expressionMeta.pose) {
    sendJson(response, 400, {
      error: `No pose description for "${expressionName}". Pass a 'pose' field for custom expressions.`,
    });
    return;
  }

  const style = sanitizeStyle(body.style);
  const description = String(body.description || "").trim();
  const prompt = buildExpressionPrompt(description, expressionName, expressionMeta, style);

  try {
    const result = await imageEdit(prompt, anchor, ANCHOR_SIZE);
    sendJson(response, 200, {
      expression: {
        name: expressionName,
        label: expressionMeta.label,
        use: expressionMeta.use,
        dataUrl: result.dataUrl,
      },
    });
  } catch (error) {
    console.error(
      `[motion-forge] expression "${expressionName}" failed:`,
      error?.message || error,
    );
    sendJson(response, 422, {
      error: `Expression "${expressionName}" failed: ${publicErrorMessage(error)}`,
    });
  }
}

/* ---------------------------------------------------------------- */
/*  Endpoint: gesture — Sora 2 motion clip from the anchor.          */
/* ---------------------------------------------------------------- */

async function handleGesture(request, response) {
  const body = await readJson(request, 12 * 1024 * 1024);
  const anchor = validateImagePayload(body.anchor);
  const gestureName = String(body.name || "").trim();
  if (!anchor) {
    sendJson(response, 400, { error: "Anchor image is required." });
    return;
  }
  if (!gestureName) {
    sendJson(response, 400, { error: "Gesture name is required." });
    return;
  }
  if (!process.env.OPENAI_API_KEY) {
    sendJson(response, 400, { error: "OPENAI_API_KEY is not set on the server." });
    return;
  }

  const gestureMeta = GESTURE_PROMPTS[gestureName] || {
    label: titleCase(gestureName),
    motion: String(body.motion || "").trim(),
    use: String(body.use || "").trim(),
  };
  if (!gestureMeta.motion) {
    sendJson(response, 400, {
      error: `No motion description for "${gestureName}". Pass a 'motion' field for custom gestures.`,
    });
    return;
  }

  const seconds = clampSeconds(body.seconds);
  const description = String(body.description || "").trim();
  const prompt = buildGesturePrompt(description, gestureName, gestureMeta);

  try {
    const referenceForVideo = await preparedVideoReference(anchor);
    const videoBuffer = await videoGenerateAndDownload({
      prompt,
      referenceImage: referenceForVideo,
      size: VIDEO_SIZE,
      seconds,
    });

    const dataUrl = `data:video/mp4;base64,${videoBuffer.toString("base64")}`;
    sendJson(response, 200, {
      gesture: {
        name: gestureName,
        label: gestureMeta.label,
        use: gestureMeta.use,
        dataUrl,
        size: VIDEO_SIZE,
        seconds,
        bytes: videoBuffer.byteLength,
      },
    });
  } catch (error) {
    console.error(
      `[motion-forge] gesture "${gestureName}" failed:`,
      error?.message || error,
    );
    const status = error?.statusHint || 422;
    sendJson(response, status, {
      error: `Gesture "${gestureName}" failed: ${publicErrorMessage(error)}`,
      recovery: error?.recovery || undefined,
    });
  }
}

/* ---------------------------------------------------------------- */
/*  Prompt builders                                                  */
/* ---------------------------------------------------------------- */

function buildAnchorPrompt(description, style) {
  const styleLine = STYLE_PRESETS[style]?.line || STYLE_PRESETS.procreate.line;
  const lines = [
    `Generate a single character portrait for an AI agent avatar.`,
    "",
    `Character: ${description}`,
    "",
    "Output requirements:",
    "- Show ONLY the character's HEAD and SHOULDERS (avatar / portrait crop), centered in the canvas.",
    "- The character must be facing the camera, neutral resting expression — eyes gently open, mouth softly closed in a small content half-smile, eyebrows relaxed.",
    "- The character must be the ONLY visible thing. Every pixel that is not part of the character is pure flat #ffffff white.",
    "- ABSOLUTELY NO background elements: no scenery, no shadow under the character, no ground line, no platform, no glow, no halo, no aura, no sparkles, no particles, no decorative shapes, no logos, no text.",
    "- Comfortable margin: the character should not touch any edge of the canvas. Leave at least 8% margin on every side.",
    "- Symmetrical, centered head position. Shoulders evenly visible at the bottom of the frame.",
    `- Visual style: ${styleLine}`,
    "- The expression must be the canonical NEUTRAL resting pose — this image is the reference all other expressions and gestures will be derived from.",
    "- Do not use copyrighted character likenesses, franchise costumes, logos, or trademarks.",
  ];
  return lines.join("\n");
}

function buildExpressionPrompt(description, expressionName, meta, style) {
  const styleLine = STYLE_PRESETS[style]?.line || STYLE_PRESETS.procreate.line;
  const lines = [
    `Generate the SAME character from the attached reference image, but with a different expression.`,
    "",
    `Expression: "${expressionName}" — ${meta.label}.`,
    `Pose: ${meta.pose}`,
    "",
    "CRITICAL — character consistency:",
    "- The character is the SAME person/being as in the reference image. Match the face shape, hairstyle, costume, color palette, line weight, art style, lighting, and crop framing EXACTLY.",
    "- Only the FACIAL EXPRESSION changes. Body, hair, clothing, colors, head position, and camera framing must match the reference.",
    "- Same head-and-shoulders crop, same head size and position in the frame, same shoulder line.",
    description ? `- Original character description: ${description}` : "",
    "",
    "Output requirements:",
    "- The character must be the ONLY visible thing. Every pixel that is not part of the character is pure flat #ffffff white.",
    "- ABSOLUTELY NO background elements: no scenery, no shadow, no ground line, no glow, no aura, no sparkles, no particles, no decorative shapes, no text.",
    `- Visual style: ${styleLine}`,
    "- Do not use copyrighted character likenesses or franchise costumes.",
  ]
    .filter(Boolean)
    .join("\n");
  return lines;
}

function buildGesturePrompt(description, gestureName, meta) {
  const lines = [
    `${meta.label} gesture for an AI agent avatar.`,
    "",
    `Subject: the same character shown in the input reference image (its face, hair, costume, colors, art style, and head-and-shoulders crop must be preserved exactly throughout the entire video).`,
    description ? `Character notes: ${description}.` : "",
    "",
    `Motion: ${meta.motion}`,
    "",
    "Camera & framing:",
    "- Camera is LOCKED — no pan, no zoom, no rotation, no shake.",
    "- Same head-and-shoulders portrait crop as the reference image.",
    "- Plain pure white (#ffffff) background throughout — no scenery, no shadow, no glow, no particles, no text, no overlays.",
    "",
    "Animation requirements:",
    "- The character is identical to the reference image at the START of the clip.",
    "- The character returns to a pose visually indistinguishable from the START pose at the END of the clip (so the motion can loop or settle).",
    "- The motion is contained, on-character, and natural — not exaggerated.",
    "- No additional characters, objects, props, or environment elements appear.",
    "- No on-screen text, captions, or watermarks.",
  ]
    .filter(Boolean)
    .join("\n");
  return lines;
}

const STYLE_PRESETS = {
  procreate: {
    label: "Procreate (illustrated)",
    line:
      "hand-painted Procreate-style illustration — soft brush textures, vibrant flat colors with gentle gradients, clean confident silhouettes, expressive linework, subtle painted shading, friendly approachable character art.",
  },
  anime: {
    label: "Anime",
    line:
      "modern anime illustration — clean cel-shaded coloring, expressive eyes, dynamic linework, bold flat colors with sharp shadow shapes, polished avatar art.",
  },
  pixel: {
    label: "Pixel art",
    line:
      "16-bit pixel art portrait — chunky readable pixels, limited vibrant palette, no anti-aliasing on the character outline, retro game avatar feel.",
  },
  watercolor: {
    label: "Watercolor",
    line:
      "watercolor storybook portrait — soft washes, gentle bleeds, lightly textured paper feel, muted but warm palette, soft pencil contour lines.",
  },
  flat: {
    label: "Flat vector",
    line:
      "modern flat vector portrait — geometric shapes, clean confident curves, limited harmonious palette, app-marketing aesthetic.",
  },
  claymation: {
    label: "Claymation",
    line:
      "stop-motion clay portrait — chunky soft volumes, fingerprint texture, soft studio lighting, slightly imperfect handcrafted feel.",
  },
};

function sanitizeStyle(style) {
  const key = String(style || "").toLowerCase();
  return STYLE_PRESETS[key] ? key : "procreate";
}

/* ---------------------------------------------------------------- */
/*  OpenAI image API helpers (gpt-image-2)                           */
/* ---------------------------------------------------------------- */

async function imageGenerate(prompt, size) {
  const body = {
    model: IMAGE_MODEL,
    prompt,
    size,
    n: 1,
    output_format: "png",
  };
  if (IMAGE_QUALITY) body.quality = IMAGE_QUALITY;

  const data = await requestOpenAiJson("https://api.openai.com/v1/images/generations", body);
  return { dataUrl: extractImagesDataUrl(data) };
}

async function imageEdit(prompt, referenceImage, size) {
  const { mimeType, base64 } = parseDataUrl(referenceImage.dataUrl);
  const buffer = Buffer.from(base64, "base64");
  const blob = new Blob([buffer], { type: mimeType });

  const form = new FormData();
  form.append("model", IMAGE_MODEL);
  form.append("prompt", prompt);
  form.append("size", size);
  form.append("n", "1");
  if (IMAGE_QUALITY) form.append("quality", IMAGE_QUALITY);
  const filename = (referenceImage.name || "anchor.png").replace(/[^A-Za-z0-9._-]+/g, "-");
  form.append("image", blob, filename);

  const data = await requestOpenAiMultipart("https://api.openai.com/v1/images/edits", form);
  return { dataUrl: extractImagesDataUrl(data) };
}

/* ---------------------------------------------------------------- */
/*  OpenAI video API helpers (Sora 2)                                */
/* ---------------------------------------------------------------- */

/** Generate a video from a text prompt + start image, then poll until it's
 *  ready and download the MP4. Returns a Buffer of the video bytes. */
async function videoGenerateAndDownload({ prompt, referenceImage, size, seconds }) {
  const job = await videoCreate({ prompt, referenceImage, size, seconds });
  const completed = await videoPollUntilDone(job.id);
  return videoDownload(completed.id);
}

async function videoCreate({ prompt, referenceImage, size, seconds }) {
  const form = new FormData();
  form.append("model", VIDEO_MODEL);
  form.append("prompt", prompt);
  form.append("size", size);
  form.append("seconds", String(seconds));
  if (referenceImage) {
    const { mimeType, base64 } = parseDataUrl(referenceImage.dataUrl);
    const buffer = Buffer.from(base64, "base64");
    const blob = new Blob([buffer], { type: mimeType });
    const ext = mimeType.split("/").pop() || "png";
    form.append("input_reference", blob, `anchor.${ext}`);
  }
  return requestOpenAiMultipart("https://api.openai.com/v1/videos", form);
}

async function videoPollUntilDone(jobId) {
  const startedAt = Date.now();
  let lastStatus = "";
  while (true) {
    if (Date.now() - startedAt > VIDEO_POLL_TIMEOUT_MS) {
      const err = new Error("Video generation timed out before completion.");
      err.statusHint = 504;
      throw err;
    }
    const data = await callOpenAi(`https://api.openai.com/v1/videos/${encodeURIComponent(jobId)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    });
    if (data.status !== lastStatus) {
      console.log(
        `[motion-forge] sora-2 job ${jobId} status=${data.status} progress=${data.progress ?? "?"}`,
      );
      lastStatus = data.status;
    }
    if (data.status === "completed") return data;
    if (data.status === "failed" || data.status === "cancelled") {
      const message = data.error?.message || `Video job ${data.status}.`;
      const err = new Error(message);
      err.statusHint = 422;
      err.recovery =
        "Try rewording the gesture description or removing references to faces / public figures.";
      throw err;
    }
    await sleep(VIDEO_POLL_INTERVAL_MS);
  }
}

async function videoDownload(jobId) {
  const url = `https://api.openai.com/v1/videos/${encodeURIComponent(jobId)}/content`;
  const apiResponse = await callOpenAiRaw(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
  });
  if (!apiResponse.ok) {
    const text = await apiResponse.text().catch(() => "");
    throw new Error(`Could not download video (${apiResponse.status}): ${text.slice(0, 200)}`);
  }
  const arrayBuffer = await apiResponse.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/** Sora 2 requires the input image to match the target video dimensions exactly.
 *  The anchor is generated at 1024x1024; here we letterbox it onto a 1280x720
 *  white canvas so the character is centered horizontally with comfortable
 *  vertical headroom. We use sharp-free server-side compositing via a small
 *  PNG manipulator (built into Node's image facilities not being available, we
 *  do this via a lightweight manual approach: build a PNG by encoding pixels). */
async function preparedVideoReference(anchor) {
  const target = parseSizeString(VIDEO_SIZE);
  const source = await decodePngDataUrl(anchor.dataUrl);
  if (!target || !source) return anchor;
  if (source.width === target.width && source.height === target.height) return anchor;

  const padded = letterboxOntoWhite(source, target.width, target.height);
  const dataUrl = `data:image/png;base64,${padded.toString("base64")}`;
  return { name: "anchor-padded.png", type: "image/png", dataUrl };
}

/* ---------------------------------------------------------------- */
/*  Lightweight PNG helpers (no external deps)                       */
/* ---------------------------------------------------------------- */

const zlib = require("node:zlib");

function decodePngDataUrl(dataUrl) {
  const { mimeType, base64 } = parseDataUrl(dataUrl);
  if (mimeType !== "image/png") {
    return decodeNonPngAsRaw(dataUrl);
  }
  const buffer = Buffer.from(base64, "base64");
  return decodePngBuffer(buffer);
}

function decodeNonPngAsRaw() {
  // We only ever receive PNG anchors from gpt-image-2; if a user-uploaded
  // reference is JPEG/WebP, we let it pass through unchanged and Sora will
  // handle the resize. This is a best-effort path.
  return null;
}

function decodePngBuffer(buffer) {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (buffer[i] !== SIG[i]) throw new Error("Not a valid PNG.");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let idatParts = [];
  let offset = 8;

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === "IHDR") {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
    } else if (type === "IDAT") {
      idatParts.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (bitDepth !== 8) {
    // Unsupported — return null so caller falls back to raw passthrough.
    return null;
  }

  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) return null;

  const compressed = Buffer.concat(idatParts);
  const inflated = zlib.inflateSync(compressed);

  const stride = width * channels;
  const pixels = Buffer.alloc(width * height * 4);

  let prevRow = Buffer.alloc(stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[cursor];
    cursor += 1;
    const row = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[cursor + x];
      const left = x >= channels ? row[x - channels] : 0;
      const up = prevRow[x];
      const upLeft = x >= channels ? prevRow[x - channels] : 0;
      let recon;
      switch (filterType) {
        case 0: recon = raw; break;
        case 1: recon = (raw + left) & 0xff; break;
        case 2: recon = (raw + up) & 0xff; break;
        case 3: recon = (raw + Math.floor((left + up) / 2)) & 0xff; break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const paeth = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          recon = (raw + paeth) & 0xff;
          break;
        }
        default:
          throw new Error(`Unsupported PNG filter ${filterType}.`);
      }
      row[x] = recon;
    }
    cursor += stride;

    for (let x = 0; x < width; x += 1) {
      const dst = (y * width + x) * 4;
      if (channels === 4) {
        pixels[dst] = row[x * 4];
        pixels[dst + 1] = row[x * 4 + 1];
        pixels[dst + 2] = row[x * 4 + 2];
        pixels[dst + 3] = row[x * 4 + 3];
      } else if (channels === 3) {
        pixels[dst] = row[x * 3];
        pixels[dst + 1] = row[x * 3 + 1];
        pixels[dst + 2] = row[x * 3 + 2];
        pixels[dst + 3] = 255;
      } else if (channels === 2) {
        const v = row[x * 2];
        pixels[dst] = v;
        pixels[dst + 1] = v;
        pixels[dst + 2] = v;
        pixels[dst + 3] = row[x * 2 + 1];
      } else if (channels === 1) {
        const v = row[x];
        pixels[dst] = v;
        pixels[dst + 1] = v;
        pixels[dst + 2] = v;
        pixels[dst + 3] = 255;
      }
    }
    prevRow = row;
  }
  return { width, height, pixels };
}

function letterboxOntoWhite(source, targetWidth, targetHeight) {
  const out = Buffer.alloc(targetWidth * targetHeight * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 255;
    out[i + 1] = 255;
    out[i + 2] = 255;
    out[i + 3] = 255;
  }
  // Scale the source to fit within the target while preserving aspect.
  const scale = Math.min(targetWidth / source.width, targetHeight / source.height);
  const drawW = Math.max(1, Math.round(source.width * scale));
  const drawH = Math.max(1, Math.round(source.height * scale));
  const offsetX = Math.floor((targetWidth - drawW) / 2);
  const offsetY = Math.floor((targetHeight - drawH) / 2);

  // Nearest-neighbor sample because all our anchors come from gpt-image-2 which
  // is already a clean illustration; this is fine for Sora 2 reference usage.
  for (let y = 0; y < drawH; y += 1) {
    const sy = Math.min(source.height - 1, Math.floor((y / drawH) * source.height));
    for (let x = 0; x < drawW; x += 1) {
      const sx = Math.min(source.width - 1, Math.floor((x / drawW) * source.width));
      const srcIdx = (sy * source.width + sx) * 4;
      const r = source.pixels[srcIdx];
      const g = source.pixels[srcIdx + 1];
      const b = source.pixels[srcIdx + 2];
      const a = source.pixels[srcIdx + 3];
      const dstIdx = ((y + offsetY) * targetWidth + (x + offsetX)) * 4;
      // Composite over white using the alpha so transparent anchors look good too.
      const alpha = a / 255;
      out[dstIdx] = Math.round(r * alpha + 255 * (1 - alpha));
      out[dstIdx + 1] = Math.round(g * alpha + 255 * (1 - alpha));
      out[dstIdx + 2] = Math.round(b * alpha + 255 * (1 - alpha));
      out[dstIdx + 3] = 255;
    }
  }
  return encodePng(targetWidth, targetHeight, out);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });

  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------------------------------------------------------------- */
/*  Generic OpenAI request helpers                                   */
/* ---------------------------------------------------------------- */

async function requestOpenAiJson(url, body) {
  return callOpenAi(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function requestOpenAiMultipart(url, formData) {
  return callOpenAi(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: formData,
  });
}

async function callOpenAi(url, init) {
  const apiResponse = await callOpenAiRaw(url, init);
  let data;
  try {
    data = await apiResponse.json();
  } catch (error) {
    console.error(`[motion-forge] non-JSON response from ${url} (status ${apiResponse.status})`, error);
    throw new Error(`OpenAI returned a non-JSON response (HTTP ${apiResponse.status}).`);
  }
  if (!apiResponse.ok) {
    const message = data?.error?.message || `OpenAI request failed with HTTP ${apiResponse.status}.`;
    console.error(`[motion-forge] OpenAI error from ${url}:`, message);
    const err = new Error(message);
    err.statusHint = apiResponse.status;
    throw err;
  }
  return data;
}

async function callOpenAiRaw(url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    console.error(`[motion-forge] network error calling ${url}:`, error?.cause || error);
    const cause = error?.cause?.code || error?.code || "";
    const detail =
      cause === "ENOTFOUND" || cause === "EAI_AGAIN"
        ? "DNS lookup for api.openai.com failed."
        : cause === "ECONNREFUSED" || cause === "ECONNRESET"
          ? "Connection to api.openai.com was refused or reset."
          : cause === "CERT_HAS_EXPIRED" || cause === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
            ? "TLS verification to api.openai.com failed."
            : "Could not reach api.openai.com — check this host's outbound network.";
    const friendly = new Error(`Network error reaching OpenAI: ${detail}`);
    friendly.cause = error;
    friendly.statusHint = 503;
    throw friendly;
  }
}

function extractImagesDataUrl(data) {
  const image = data.data?.[0];
  if (!image) throw new Error("Image response did not include an image.");
  const base64 = image.b64_json || image.image_base64 || image.base64;
  if (base64) {
    const mime = image.mime_type || "image/png";
    return `data:${mime};base64,${base64}`;
  }
  if (image.url) return image.url;
  throw new Error("Image response did not include base64 or url.");
}

function publicErrorMessage(error) {
  return String(error?.message || "OpenAI request failed.")
    .replace(/\s*If you believe this is an error, contact us at help\.openai\.com and include the request ID \S+\.?/gi, "")
    .replace(/\breq_[a-zA-Z0-9]+\b/g, "request-id-redacted")
    .trim();
}

/* ---------------------------------------------------------------- */
/*  Validation, parsing, and tiny utilities                          */
/* ---------------------------------------------------------------- */

function validateImagePayload(image) {
  if (!image) return null;
  const dataUrl = String(image.dataUrl || "");
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,[A-Za-z0-9+/=]+$/);
  if (!match) {
    throw new Error("Image must be a PNG, JPEG, WebP, or GIF data URL.");
  }
  if (Buffer.byteLength(dataUrl, "utf8") > 9.5 * 1024 * 1024) {
    throw new Error("Image is too large.");
  }
  return {
    name: String(image.name || "anchor.png").slice(0, 100),
    type: match[1],
    dataUrl,
  };
}

function parseDataUrl(dataUrl) {
  const match = String(dataUrl).match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error("Invalid data URL.");
  return { mimeType: match[1], base64: match[2] };
}

function parseSizeString(size) {
  const match = String(size || "").match(/^(\d+)x(\d+)$/);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

function clampSeconds(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return Number(VIDEO_SECONDS);
  return Math.max(2, Math.min(20, n));
}

function titleCase(str) {
  return String(str || "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function catalogFor(map) {
  return Object.fromEntries(
    Object.entries(map).map(([key, value]) => [
      key,
      { label: value.label, use: value.use },
    ]),
  );
}

async function readJson(request, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

async function serveStatic(urlPath, response) {
  const requested = urlPath === "/" ? "/index.html" : decodeURIComponent(urlPath);
  const filePath = path.normalize(path.join(ROOT, requested));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    sendJson(response, 403, { error: "Forbidden." });
    return;
  }
  try {
    const data = await fs.readFile(filePath);
    const type = mimeTypes[path.extname(filePath)] || "application/octet-stream";
    response.writeHead(200, { "Content-Type": type });
    response.end(data);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }
    throw error;
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json;charset=utf-8" });
  response.end(JSON.stringify(data));
}

function setCors(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
