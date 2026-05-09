/* TypeScript declarations for the Motion Forge Avatar runtime. */

export interface MotionForgeAvatarOptions {
  /** Base URL of the avatar bundle (folder containing manifest.json). */
  src?: string;

  /** Cross-fade duration when changing expressions. Default: 280ms. */
  crossFadeMs?: number;

  /** Min/max ms between ambient blinks. Default: [3000, 7000]. */
  blinkIntervalRange?: [number, number];

  /** Expression name used as the closed-eye keyframe. Default: "eyes-closed". */
  blinkExpression?: string;

  /** Duration of a single blink in ms. Default: 220. */
  blinkDurationMs?: number;

  /** Expression blended in for lipsync amplitude. Default: "speaking". */
  speakingExpression?: string;

  /** Initial expression. Default: "neutral". */
  defaultExpression?: string;

  /** Canvas background color or "transparent". Default: "transparent". */
  background?: string;

  /** Device pixel ratio for canvas backing store. Default: window.devicePixelRatio. */
  pixelRatio?: number;

  /** "square" forces 1:1 canvas regardless of host height. Default: undefined (use host). */
  aspect?: "square" | undefined;

  /** Whether to start the ambient blink loop on mount. Default: true. */
  autoBlink?: boolean;

  /** Whether to set cursor: pointer on the canvas. Default: true. */
  cursor?: boolean;
}

export interface ExpressionInfo {
  name: string;
  label: string;
  use: string;
}

export interface GestureInfo {
  name: string;
  label: string;
  use: string;
}

export interface AvatarManifestExpression {
  label?: string;
  use?: string;
  src: string;
}

export interface AvatarManifestGesture {
  label?: string;
  use?: string;
  fps?: number;
  frames: string[];
  frameDurations?: number[];
}

export interface AvatarManifest {
  version: string;
  name: string;
  description?: string;
  createdAt?: string;
  anchor?: string;
  expressions: Record<string, AvatarManifestExpression>;
  gestures: Record<string, AvatarManifestGesture>;
  defaults?: { expression?: string; blinkExpression?: string };
}

export interface InMemoryAvatarData {
  expressions: Record<string, { label?: string; use?: string; image: CanvasImageSource }>;
  gestures: Record<
    string,
    { label?: string; use?: string; fps?: number; frames: CanvasImageSource[]; frameDurations?: number[] }
  >;
  defaults?: { expression?: string };
}

export class MotionForgeAvatar {
  constructor(options?: MotionForgeAvatarOptions);

  load(): Promise<void>;
  loadFromManifest(manifest: AvatarManifest, baseUrl?: string): Promise<void>;
  loadFromData(data: InMemoryAvatarData): void;

  mount(host: HTMLElement): void;
  unmount(): void;
  destroy(): void;

  express(name: string, options?: { crossFadeMs?: number }): void;
  gesture(name: string): Promise<{ played: boolean; interrupted?: boolean }>;

  setLipsyncAmplitude(value: number): void;
  attachAudioStream(stream: MediaStream): () => void;

  startBlink(): void;
  stopBlink(): void;

  on(event: "click", handler: () => void): () => void;
  on(event: "hover", handler: () => void): () => void;
  on(event: "leave", handler: () => void): () => void;

  listExpressions(): ExpressionInfo[];
  listGestures(): GestureInfo[];
}
