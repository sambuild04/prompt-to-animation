/* Motion Forge Avatar Runtime — drop-in player for AI agent avatars.
 *
 *   import { MotionForgeAvatar } from './motion-forge-avatar.js';
 *
 *   const avatar = new MotionForgeAvatar({ src: './avatars/samuel-fox/' });
 *   await avatar.load();
 *   avatar.mount(document.querySelector('#avatar'));
 *
 *   avatar.express('thinking');           // smooth crossfade to thinking
 *   avatar.gesture('wave');               // play wave gesture, returns Promise
 *   avatar.setLipsyncAmplitude(0.42);     // 0..1, blends toward 'speaking'
 *   avatar.startBlink();                  // ambient blink loop
 *
 *   avatar.on('click',  () => agent.greet());
 *   avatar.on('hover',  () => avatar.express('curious'));
 *
 * Loads from a static folder containing manifest.json and the asset files,
 * OR from in-memory data (used by the Motion Forge studio for live preview).
 */

const DEFAULTS = {
  crossFadeMs: 280,
  blinkIntervalRange: [3000, 7000],
  blinkExpression: "eyes-closed",
  blinkDurationMs: 220,
  speakingExpression: "speaking",
  defaultExpression: "neutral",
  background: "transparent",
  pixelRatio: typeof window !== "undefined" && window.devicePixelRatio ? window.devicePixelRatio : 1,
};

export class MotionForgeAvatar {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.src = options.src || "";
    this.manifest = null;

    this.expressions = new Map();
    this.gestures = new Map();

    this.currentExpression = this.options.defaultExpression;
    this.targetExpression = this.options.defaultExpression;
    this.expressionFadeStart = 0;
    this.expressionFadeMs = 0;

    this.activeGesture = null;
    this.activeGestureStartedAt = 0;
    this.activeGestureResolver = null;

    this.lipsyncAmplitude = 0;
    this.lipsyncTarget = 0;

    this.blinkOn = false;
    this.blinkTimer = 0;
    this.blinkPhase = "idle";
    this.blinkPhaseStart = 0;

    this.canvas = null;
    this.ctx = null;
    this.host = null;
    this.rafId = 0;
    this.size = { width: 0, height: 0 };

    this.eventListeners = { click: [], hover: [], leave: [] };
    this.audioCleanups = [];

    this.loaded = false;
    this.destroyed = false;
  }

  /* ------------------------------------------------------------- */
  /* Loading                                                       */
  /* ------------------------------------------------------------- */

  async load() {
    if (this.loaded) return;
    if (!this.src) throw new Error("MotionForgeAvatar: 'src' is required for load().");
    const base = this.src.endsWith("/") ? this.src : `${this.src}/`;
    const manifestUrl = `${base}manifest.json`;
    const response = await fetch(manifestUrl);
    if (!response.ok) {
      throw new Error(`Could not load manifest from ${manifestUrl} (HTTP ${response.status}).`);
    }
    const manifest = await response.json();
    await this.loadFromManifest(manifest, base);
  }

  async loadFromManifest(manifest, baseUrl = "") {
    this.manifest = manifest;
    const base = baseUrl;

    const expressionLoads = Object.entries(manifest.expressions || {}).map(async ([name, meta]) => {
      const image = await loadImage(joinUrl(base, meta.src));
      this.expressions.set(name, { ...meta, image });
    });

    const gestureLoads = Object.entries(manifest.gestures || {}).map(async ([name, meta]) => {
      const frames = await Promise.all(
        (meta.frames || []).map((src) => loadImage(joinUrl(base, src))),
      );
      const frameDurations = meta.frameDurations || frames.map(() => 1);
      this.gestures.set(name, {
        ...meta,
        frames,
        frameDurations,
        fps: meta.fps || 24,
      });
    });

    await Promise.all([...expressionLoads, ...gestureLoads]);

    if (manifest.defaults?.expression) {
      this.currentExpression = manifest.defaults.expression;
      this.targetExpression = manifest.defaults.expression;
    }
    if (this.expressions.size && !this.expressions.has(this.currentExpression)) {
      const fallback = this.expressions.keys().next().value;
      this.currentExpression = fallback;
      this.targetExpression = fallback;
    }
    this.loaded = true;
  }

  /** Studio-only: load from already-decoded canvas/image arrays in memory. */
  loadFromData({ expressions, gestures, defaults = {} }) {
    this.manifest = { defaults, expressions: {}, gestures: {} };
    Object.entries(expressions || {}).forEach(([name, value]) => {
      this.expressions.set(name, {
        label: value.label || name,
        use: value.use || "",
        image: value.image,
      });
      this.manifest.expressions[name] = { label: value.label || name, use: value.use || "" };
    });
    Object.entries(gestures || {}).forEach(([name, value]) => {
      this.gestures.set(name, {
        label: value.label || name,
        use: value.use || "",
        fps: value.fps || 24,
        frames: value.frames,
        frameDurations: value.frameDurations || value.frames.map(() => 1),
      });
      this.manifest.gestures[name] = { label: value.label || name, use: value.use || "", fps: value.fps || 24 };
    });
    if (defaults.expression && this.expressions.has(defaults.expression)) {
      this.currentExpression = defaults.expression;
      this.targetExpression = defaults.expression;
    } else if (this.expressions.size) {
      const fallback = this.expressions.keys().next().value;
      this.currentExpression = fallback;
      this.targetExpression = fallback;
    }
    this.loaded = true;
  }

  /* ------------------------------------------------------------- */
  /* Mount                                                         */
  /* ------------------------------------------------------------- */

  mount(host) {
    if (this.destroyed) throw new Error("MotionForgeAvatar: destroyed.");
    if (!host) throw new Error("MotionForgeAvatar.mount: host element is required.");
    if (this.host && this.host !== host) this.unmount();

    this.host = host;
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.style.display = "block";
      this.canvas.style.width = "100%";
      this.canvas.style.height = "auto";
      this.canvas.style.userSelect = "none";
      this.canvas.style.touchAction = "manipulation";
      if (this.options.cursor !== false) this.canvas.style.cursor = "pointer";
      this.ctx = this.canvas.getContext("2d");
    }
    host.appendChild(this.canvas);
    this.attachDomEvents();
    this.measure();
    if (this.options.autoBlink !== false) this.startBlink();
    this.loop();
  }

  unmount() {
    if (this.host && this.canvas?.parentNode === this.host) {
      this.host.removeChild(this.canvas);
    }
    this.detachDomEvents();
    this.host = null;
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this.stopBlink();
    this.unmount();
    this.audioCleanups.forEach((fn) => fn());
    this.audioCleanups = [];
  }

  /* ------------------------------------------------------------- */
  /* Public API: expressions, gestures, lipsync, blink             */
  /* ------------------------------------------------------------- */

  express(name, options = {}) {
    if (!this.expressions.has(name)) {
      console.warn(`[motion-forge] unknown expression "${name}"`);
      return;
    }
    if (this.targetExpression === name) return;
    this.currentExpression = this.targetExpression;
    this.targetExpression = name;
    this.expressionFadeStart = performance.now();
    this.expressionFadeMs = options.crossFadeMs ?? this.options.crossFadeMs;
  }

  gesture(name, options = {}) {
    if (this.activeGestureResolver) {
      this.activeGestureResolver({ interrupted: true });
      this.activeGestureResolver = null;
    }
    const meta = this.gestures.get(name);
    if (!meta) {
      console.warn(`[motion-forge] unknown gesture "${name}"`);
      return Promise.resolve({ played: false });
    }
    return new Promise((resolve) => {
      this.activeGesture = { ...meta, name };
      this.activeGestureStartedAt = performance.now();
      this.activeGestureResolver = resolve;
    });
  }

  setLipsyncAmplitude(value) {
    const v = Math.max(0, Math.min(1, Number(value) || 0));
    this.lipsyncTarget = v;
  }

  /** Connect a MediaStream / AudioBuffer source to drive lipsync from
   *  audio amplitude. Returns a stop() function. */
  attachAudioStream(stream) {
    if (typeof window === "undefined") return () => {};
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return () => {};
    const audioCtx = new AudioContextCtor();
    let source;
    try {
      source = audioCtx.createMediaStreamSource(stream);
    } catch (error) {
      console.warn("[motion-forge] could not create media stream source", error);
      return () => {};
    }
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    let active = true;
    const sample = () => {
      if (!active) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) {
        const sample = (data[i] - 128) / 128;
        sum += sample * sample;
      }
      const rms = Math.sqrt(sum / data.length);
      const amp = Math.min(1, rms * 4);
      this.setLipsyncAmplitude(amp);
      requestAnimationFrame(sample);
    };
    sample();

    const stop = () => {
      active = false;
      this.setLipsyncAmplitude(0);
      try {
        source.disconnect();
        analyser.disconnect();
        audioCtx.close();
      } catch {}
    };
    this.audioCleanups.push(stop);
    return stop;
  }

  startBlink() {
    if (this.blinkOn) return;
    this.blinkOn = true;
    this.scheduleNextBlink();
  }

  stopBlink() {
    this.blinkOn = false;
    clearTimeout(this.blinkTimer);
    this.blinkTimer = 0;
    this.blinkPhase = "idle";
  }

  on(event, handler) {
    if (this.eventListeners[event]) this.eventListeners[event].push(handler);
    return () => {
      const list = this.eventListeners[event];
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  /* ------------------------------------------------------------- */
  /* Internal: render loop                                         */
  /* ------------------------------------------------------------- */

  loop() {
    if (this.destroyed) return;
    this.rafId = requestAnimationFrame(() => this.loop());
    this.lipsyncAmplitude += (this.lipsyncTarget - this.lipsyncAmplitude) * 0.4;
    this.render();
  }

  render() {
    if (!this.ctx || !this.canvas) return;
    const expression = this.expressions.get(this.targetExpression);
    if (!expression) return;
    const baseImg = expression.image;
    if (!baseImg) return;

    this.measure();
    const { width, height } = this.size;
    if (width === 0 || height === 0) return;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const ctx = this.ctx;

    if (this.options.background && this.options.background !== "transparent") {
      ctx.fillStyle = this.options.background;
      ctx.fillRect(0, 0, width, height);
    } else {
      ctx.clearRect(0, 0, width, height);
    }

    const gestureFrame = this.computeGestureFrame();
    if (gestureFrame) {
      drawCover(ctx, gestureFrame, width, height);
      return;
    }

    const previous = this.expressions.get(this.currentExpression);
    const fadeProgress = this.computeExpressionFadeProgress();
    if (previous && previous !== expression && fadeProgress < 1) {
      ctx.globalAlpha = 1;
      drawCover(ctx, previous.image, width, height);
      ctx.globalAlpha = easeInOutCubic(fadeProgress);
      drawCover(ctx, baseImg, width, height);
      ctx.globalAlpha = 1;
    } else {
      ctx.globalAlpha = 1;
      drawCover(ctx, baseImg, width, height);
      this.currentExpression = this.targetExpression;
    }

    this.applyBlinkPhase(ctx, width, height);
    this.applyLipsync(ctx, width, height);
  }

  computeExpressionFadeProgress() {
    if (this.expressionFadeMs <= 0) return 1;
    const t = (performance.now() - this.expressionFadeStart) / this.expressionFadeMs;
    return Math.max(0, Math.min(1, t));
  }

  computeGestureFrame() {
    if (!this.activeGesture) return null;
    const elapsedMs = performance.now() - this.activeGestureStartedAt;
    const gesture = this.activeGesture;
    const frames = gesture.frames || [];
    if (frames.length === 0) return null;

    const totalUnits = gesture.frameDurations.reduce((acc, m) => acc + m, 0) || frames.length;
    const baseFrameMs = 1000 / (gesture.fps || 24);
    const totalDurationMs = totalUnits * baseFrameMs;

    if (elapsedMs >= totalDurationMs) {
      const resolver = this.activeGestureResolver;
      this.activeGesture = null;
      this.activeGestureResolver = null;
      if (resolver) resolver({ played: true });
      return null;
    }

    let acc = 0;
    for (let i = 0; i < frames.length; i += 1) {
      const frameMs = baseFrameMs * (gesture.frameDurations[i] ?? 1);
      if (elapsedMs < acc + frameMs) return frames[i];
      acc += frameMs;
    }
    return frames[frames.length - 1];
  }

  applyBlinkPhase(ctx, width, height) {
    if (!this.blinkOn) return;
    if (this.blinkPhase !== "active") return;
    const blinkExpr = this.expressions.get(this.options.blinkExpression);
    if (!blinkExpr || !blinkExpr.image) return;
    const elapsed = performance.now() - this.blinkPhaseStart;
    const duration = this.options.blinkDurationMs;
    if (elapsed >= duration) {
      this.blinkPhase = "idle";
      this.scheduleNextBlink();
      return;
    }
    const t = elapsed / duration;
    const opacity = Math.sin(t * Math.PI);
    ctx.globalAlpha = opacity;
    drawCover(ctx, blinkExpr.image, width, height);
    ctx.globalAlpha = 1;
  }

  applyLipsync(ctx, width, height) {
    if (this.lipsyncAmplitude <= 0.02) return;
    const speakExpr = this.expressions.get(this.options.speakingExpression);
    if (!speakExpr || !speakExpr.image) return;
    if (this.targetExpression === this.options.speakingExpression) return;
    ctx.globalAlpha = Math.min(1, this.lipsyncAmplitude);
    drawCover(ctx, speakExpr.image, width, height);
    ctx.globalAlpha = 1;
  }

  scheduleNextBlink() {
    if (!this.blinkOn) return;
    clearTimeout(this.blinkTimer);
    const [minMs, maxMs] = this.options.blinkIntervalRange;
    const wait = minMs + Math.random() * (maxMs - minMs);
    this.blinkTimer = setTimeout(() => {
      if (!this.blinkOn) return;
      this.blinkPhase = "active";
      this.blinkPhaseStart = performance.now();
    }, wait);
  }

  measure() {
    if (!this.canvas || !this.host) return;
    const rect = this.host.getBoundingClientRect();
    const ratio = this.options.pixelRatio || 1;
    const cssW = Math.max(64, rect.width || 256);
    const cssH = this.options.aspect === "square"
      ? cssW
      : (rect.height && rect.height > 32 ? rect.height : cssW);
    this.size.width = Math.round(cssW * ratio);
    this.size.height = Math.round(cssH * ratio);
    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;
  }

  /* ------------------------------------------------------------- */
  /* DOM events                                                    */
  /* ------------------------------------------------------------- */

  attachDomEvents() {
    if (!this.canvas) return;
    this._onClick = () => this.eventListeners.click.forEach((fn) => fn());
    this._onEnter = () => this.eventListeners.hover.forEach((fn) => fn());
    this._onLeave = () => this.eventListeners.leave.forEach((fn) => fn());
    this.canvas.addEventListener("click", this._onClick);
    this.canvas.addEventListener("mouseenter", this._onEnter);
    this.canvas.addEventListener("mouseleave", this._onLeave);
  }

  detachDomEvents() {
    if (!this.canvas) return;
    if (this._onClick) this.canvas.removeEventListener("click", this._onClick);
    if (this._onEnter) this.canvas.removeEventListener("mouseenter", this._onEnter);
    if (this._onLeave) this.canvas.removeEventListener("mouseleave", this._onLeave);
  }

  /* ------------------------------------------------------------- */
  /* Catalog accessors                                             */
  /* ------------------------------------------------------------- */

  listExpressions() {
    return Array.from(this.expressions.entries()).map(([name, value]) => ({
      name,
      label: value.label,
      use: value.use,
    }));
  }

  listGestures() {
    return Array.from(this.gestures.entries()).map(([name, value]) => ({
      name,
      label: value.label,
      use: value.use,
    }));
  }
}

/* ----------------------------------------------------------------- */
/* Helpers                                                           */
/* ----------------------------------------------------------------- */

function easeInOutCubic(t) {
  if (t < 0.5) return 4 * t * t * t;
  const p = -2 * t + 2;
  return 1 - (p * p * p) / 2;
}

function drawCover(ctx, image, width, height) {
  const iw = image.naturalWidth || image.width;
  const ih = image.naturalHeight || image.height;
  if (!iw || !ih) return;
  const targetRatio = width / height;
  const sourceRatio = iw / ih;
  let drawW = width;
  let drawH = height;
  if (sourceRatio > targetRatio) {
    drawH = height;
    drawW = drawH * sourceRatio;
  } else {
    drawW = width;
    drawH = drawW / sourceRatio;
  }
  const dx = (width - drawW) / 2;
  const dy = (height - drawH) / 2;
  ctx.drawImage(image, dx, dy, drawW, drawH);
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load image: ${url}`));
    img.src = url;
  });
}

function joinUrl(base, child) {
  if (!base) return child;
  if (/^https?:|^data:/.test(child)) return child;
  if (child.startsWith("/")) return child;
  return `${base}${child}`;
}
