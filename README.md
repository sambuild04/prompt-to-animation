# Prompt to Animation

> **Type a description, get a downloadable interactive character.** A free, open-source alternative to Rive for AI agents, indie games, AI avatars, and onboarding mascots. Powered by GPT-Image-2 + Sora 2. Runs in your browser. No animator, no learning curve, no Rive seat.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 18+](https://img.shields.io/badge/node-%E2%89%A518-brightgreen.svg)](#run-it-locally)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-orange.svg)](#contributing)
[![Star on GitHub](https://img.shields.io/github/stars/sambuild04/prompt-to-animation?style=social)](https://github.com/sambuild04/prompt-to-animation)

```text
"a friendly orange fox in flat-vector style, big eyes, wearing a tiny scarf"
                                  ↓
       transparent PNG character + 9 expressions + 4 smooth gestures
                                  ↓
              10 KB JS runtime · React component · ZIP bundle
                                  ↓
                              <Avatar />  // ready to ship
```

**Five minutes from prompt to a production-ready interactive character.** The whole pipeline — anchor portrait, character-locked expression variants, 4-second motion clips, frame extraction, transparent-background cleanup, ZIP bundling — runs in a single browser tab.

> Star this repo if you've ever paid for a character artist, fought with Rive's state machines, or wished your AI agent had a face.

---

## Why this exists

The animation tooling landscape forces a brutal trade-off:

| Option | Strength | Weakness |
|---|---|---|
| **Rive** | Best interactive quality | Steep learning curve, `$9–120/seat/mo` to export since Oct 2025, requires a designer |
| **Lottie + After Effects** | Wide runtime support | Static, no interaction, AE skills required |
| **Synthesia / HeyGen / D-ID** | Photoreal AI avatars | Video output only, not interactive, `$30–100/mo` |
| **Hire a character artist** | Bespoke quality | `$500–5,000` per character, weeks of revisions |
| **Prompt to Animation** | Interactive, programmable, free studio | AI-generated quality, OpenAI fees ~`$2`/character |

This tool is for the slice of users who want a programmable mascot today, not next week, and who are happy with "good enough" quality at indie-budget cost.

---

## What you get

A downloadable folder you drop into any web project:

```
your-character/
├── manifest.json                      // metadata + asset paths
├── anchor.png                         // base character (transparent)
├── expressions/
│   ├── neutral.png · happy.png · thinking.png · listening.png
│   ├── speaking.png · confused.png · surprised.png · sleepy.png
│   └── eyes-closed.png
├── gestures/
│   ├── nod/         frame_000.png … frame_039.png
│   ├── headshake/   frame_000.png … frame_039.png
│   ├── wave/        frame_000.png … frame_039.png
│   └── bounce/      frame_000.png … frame_039.png
├── motion-forge-avatar.js             // ~10 KB vanilla runtime
├── motion-forge-avatar.d.ts           // TypeScript types
├── MotionForgeAvatar.tsx              // React wrapper
├── preview.html                       // verify the bundle plays standalone
└── README.md                          // integration guide
```

The runtime handles **expression cross-fading**, **gesture overlays**, **lipsync from audio amplitude**, and **ambient blink**. There are no installs in the consuming app.

---

## 30-second quickstart

```bash
git clone https://github.com/sambuild04/prompt-to-animation.git
cd prompt-to-animation
cp .env.example .env.local              # paste your OPENAI_API_KEY
node server.js                          # http://127.0.0.1:4317
```

1. Open the studio in your browser.
2. Describe your character. Optionally drop in a reference image.
3. Click **Generate Avatar** and watch the progress bar.
4. Click **Download bundle**.

That's it. The whole tool is a single Node `http` server (zero dependencies) plus a static frontend.

---

## Drop it into a React app

```tsx
import { MotionForgeAvatar } from './your-character/MotionForgeAvatar';

<MotionForgeAvatar
  src="/your-character/"
  expression={agentState}              // "thinking" | "speaking" | "listening" | "happy" | …
  gesture={lastReaction}               // "nod" | "wave" | "bounce" | null
  audioStream={agentAudioStream}       // optional MediaStream — drives lipsync
  onClick={() => agent.greet()}
  style={{ width: 240, height: 240 }}
/>
```

Wire it to any conversational AI loop. Example for the OpenAI Realtime API:

```ts
realtimeAPI.on('user_speaking',  () => setAgentState('listening'));
realtimeAPI.on('thinking',       () => setAgentState('thinking'));
realtimeAPI.on('agent_speaking', () => setAgentState('speaking'));
realtimeAPI.on('idle',           () => setAgentState('neutral'));
realtimeAPI.on('error',          () => { setAgentState('confused'); setReaction('headshake'); });
realtimeAPI.on('success',        () => { setAgentState('happy');    setReaction('bounce'); });
```

---

## How it works

```
character description + optional reference image
   │
   ├─► gpt-image-2          → anchor portrait (1024×1024, white bg for AI consumption)
   │
   ├─► gpt-image-2 /v1/images/edits  ← anchor as input_reference
   │       → 9 expression variants (character-locked, same lighting, same style)
   │
   ├─► Sora 2 /v1/videos    ← anchor as input_reference
   │       → 4 × 4-second 1280×720 motion MP4s with the camera locked
   │
   ├─► browser frame extraction (10 fps)
   ├─► BiRefNet background removal (WebAssembly, runs locally)
   ├─► edge-flood transparency cleanup (custom)
   │
   └─► ZIP: manifest + transparent PNGs + frame sequences + runtime + React wrapper
```

The single source-of-truth pattern eliminates the *"why does my fox look like 12 different foxes"* problem that plagues naive AI-image animation. Every expression and every gesture is a controlled derivative of one anchor.

---

## Default starter set

| Expressions (static, ~`$0.05` each) | Gestures (motion, ~`$0.40` each) |
|---|---|
| neutral · happy · thinking · listening · speaking · confused · surprised · sleepy · eyes-closed | nod · headshake · wave · bounce |

**Total cost for a full default bundle: ~`$2.10` in OpenAI fees.** Generation takes about **15–25 minutes** end-to-end (Sora 2 jobs are the long pole). Deselect anything you don't need before generating, and click ↻ on any tile to regenerate just that asset later.

---

## Built for these use cases

- **AI agents that need a face.** ChatGPT-style assistants, voice agents, Discord bots, browser extensions.
- **Indie game devs.** Mascot characters for menus, tutorials, dialogue scenes — without paying a character artist.
- **VTubers & streamers.** Programmable 2D avatars driven by your microphone.
- **EdTech & onboarding.** Your own Duolingo-style mascot in days, not quarters.
- **No-code app builders.** Bubble, Webflow, Framer projects that want a brandable character.
- **Prototypes & demos.** Throw a face on your hackathon project in 10 minutes.

---

## Repo layout

```
prompt-to-animation/
├── server.js                           // Node http server, zero deps
│   ├── POST /api/avatar/anchor         // → gpt-image-2 anchor PNG
│   ├── POST /api/avatar/expression     // → gpt-image-2 /v1/images/edits expression PNG
│   └── POST /api/avatar/gesture        // → Sora 2 /v1/videos motion MP4
├── index.html · styles.css             // Studio UI
├── src/app.js                          // Studio brain — orchestration, frame
│                                       // extraction, BiRefNet bg removal,
│                                       // live compositor, ZIP export
├── runtime/                            // What ships in every generated bundle
│   ├── motion-forge-avatar.js          // ~10 KB vanilla JS player
│   ├── motion-forge-avatar.d.ts        // TS types
│   ├── MotionForgeAvatar.tsx           // React component wrapper
│   └── README.md                       // bundle integration guide
└── .env.example                        // OPENAI_API_KEY + model + size config
```

---

## Run it locally

**Prereqs:** Node 18+, an OpenAI API key with access to `gpt-image-2` and `sora-2`.

```bash
cp .env.example .env.local
# edit .env.local and paste your OPENAI_API_KEY
node server.js
# → http://127.0.0.1:4317
```

The server is a single zero-dependency file. The frontend is plain HTML/CSS/JS plus two CDN imports (JSZip and `@imgly/background-removal`). Nothing to `npm install`.

---

## Roadmap

- [ ] Hosted version: bring-your-own-key SaaS at `app.prompt-to-animation.dev`
- [ ] Image-only fallback for users without Sora 2 access (faster, cheaper, less smooth)
- [ ] Expression batching — generate all 9 variants in a single API call when possible
- [ ] Community marketplace for sharing avatar bundles
- [ ] Side-on / 3/4 / front-facing pose variants
- [ ] Direct export to Lottie JSON for environments that already use it
- [ ] Live avatar preview in the studio mirrors the consuming app's `expression`/`gesture` events

Got an idea? [Open an issue](https://github.com/sambuild04/prompt-to-animation/issues/new) or [start a discussion](https://github.com/sambuild04/prompt-to-animation/discussions).

---

## What this is not

- **Not a Rive editor.** You can't reshape the artwork after generation. If a state looks wrong, click ↻ on its tile to regenerate just that one (re-uses the existing anchor, so the character stays consistent).
- **Not skeletal animation.** Each gesture is a frame sequence baked from a Sora 2 video. The trade-off: you can't retarget the motion to a different character — but you also don't have to rig anything.
- **Not free.** OpenAI bills you per `gpt-image-2` generation and per Sora 2 second. Everything else (frame extraction, background removal, the runtime, the ZIP) is local and free.
- **Not a replacement for hand-crafted character art.** AI-generated frames have artifacts. This is "good-enough indie quality," not "Pixar."

---

## Contributing

PRs welcome. The repo is small enough to read end-to-end in an afternoon — start with [`server.js`](./server.js) for the API endpoints, [`src/app.js`](./src/app.js) for the studio orchestration, and [`runtime/motion-forge-avatar.js`](./runtime/motion-forge-avatar.js) for the player.

If you ship something interesting with it — a Discord bot, a VTuber rig, an AI agent UI — please [open a Show & Tell discussion](https://github.com/sambuild04/prompt-to-animation/discussions) and link your project. I'll feature the best ones in this README.

---

## License

[MIT](LICENSE) — do whatever you want with the code, including commercial use. The OpenAI API costs are yours to manage.

---

## Keywords

`prompt-to-animation` · `AI animation generator` · `Rive alternative` · `Lottie alternative` · `AI avatar generator` · `talking avatar` · `AI agent face` · `interactive AI mascot` · `GPT-Image-2 animation` · `Sora 2 animation` · `ChatGPT avatar` · `AI VTuber` · `open source Rive` · `prompt to character` · `text to animation` · `AI mascot generator` · `transparent PNG sequence` · `2D character generator` · `free Rive alternative` · `no-code animation`

