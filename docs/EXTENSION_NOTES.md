# Extension Notes — this branch vs. upstream

This branch (`public-mirror`) is **upstream [`Misakago/langcore-live2d-studio`](https://github.com/Misakago/langcore-live2d-studio) v1.1.0 + a small, generic extension layer**. It is not a fork of the character content.

![Sun Conure avatar running on the upstream WebGL2 engine](./showcase/sunconure.png)

*Render of a character built with the upstream 47-part pipeline: zero-SDK WebGL2, Physics3 pendulums, ARKit 52 face tracking.*

> The character in this screenshot is **showcase only**. Its separated layers, `rig.json`, `pack.json`, the Nano Banana 3 layering recipe and the voice pipeline are deliberately **not** part of this branch — they are reverse-engineerable source and stay private. See [What is intentionally absent](#what-is-intentionally-absent).

---

## What this branch adds

### 1. `POST /api/agent/speak` — local TTS bridge

Upstream's Agent Driver accepts external audio per clip (`speech.audioUrl` / `speech.audioBase64`), but has no route that *talks to a local TTS server* for you. This adds one:

```
POST /api/agent/speak
{ "text": "…", "seed_mood": "neutral", "expression": "happy", "speed": 1.0 }
   │
   ├─► ${SUNCONURE_TTS_URL:-http://127.0.0.1:8788}/tts/speak
   │      ← { relative_audio_path, duration_sec, viseme_text }
   │
   └─► dispatchPerform()  ──► Studio / Desktop Pet
          speech.audioUrl   = /api/agent/audio/<relative_audio_path>
          speech.text       = viseme_text   (drives AIUEO visemes)
          speech.durationSec= duration_sec
```

Any local HTTP TTS service that answers `POST /tts/speak` with those three fields works; the engine is TTS-agnostic. Responses: `400` empty `text` or bad JSON, `502` TTS unreachable / missing `relative_audio_path`, `503 NO_CONNECTED_CLIENT` when nothing is listening.

`mode` on this endpoint is the **TTS synthesis** mode (`auto` / `zero_shot` / `cross_lingual` / `instruct2`) and is unrelated to `AgentPerformMode`.

### 2. `dispatchPerform()` extracted from `POST /api/agent/perform`

Upstream inlined target resolution, audio-owner election, export-path validation and the fan-out loop inside the `/perform` handler. That logic is now a shared `dispatchPerform(payload, res)` so `/speak` reuses it verbatim instead of duplicating it — behavior of `/perform` is unchanged.

### 3. QA hardening (`scripts/visual-qa.mjs`)

Restores the Playwright WebGL visual QA harness and fixes three things that break it on current upstream:

- Seeds the first-visit modal flags (BGM consent, QQ support, studio tour) before app boot — otherwise the new modals intercept every click.
- Stubs `/api/presence`, which only exists on the Cloudflare Worker and 404s under `vite preview`.
- Defaults the screenshot directory to `os.tmpdir()` instead of a machine-specific path.

### 4. Build config

`package.json` regains `qa:visual`, the `playwright-core` devDependency, and an `allowScripts` block for `electron` / `esbuild` / `koffi` so a fresh `npm install` still runs their postinstall steps.

---

## Verify

```bash
npm install
npm run check:packs   # character pack decoupling
npx tsc --noEmit
npm run build
npm run qa:visual     # Playwright: desktop 1440x900 + mobile 390x844
```

Expected on a clean clone: `check:packs` PASS, `tsc` clean, `build` green, `qa:visual` reports `0` page errors / console errors / failed requests.

---

## What is intentionally absent

Everything that would let someone rebuild the character rather than look at it:

| Withheld | Why |
| :--- | :--- |
| `public/characters/*/parts/*.png` | separated RGBA layers — the character itself |
| `public/characters/*/rig.json` | pivots, draw order, physics, masks — the rig spec |
| `src/characters/*/pack.json` | layer/parameter spec that pairs with the rig |
| `scripts/recipes/*.recipe.mjs` | Nano Banana 3 layer-split prompt + layer mapping |
| `voice/` | voice design, persona prompts, line scripts, TTS engine |

`.gitignore` pins all of these paths. Showcase imagery (thumbnails, screenshots, flattened poses) is published on purpose; layered source is not.

---

## License

Upstream code is **AGPL-3.0**; upstream character art and docs images are **CC BY-NC-ND 4.0**; bundled MediaPipe assets are **Apache-2.0**. The extension files listed above follow the repository's AGPL-3.0 terms. The character depicted in the screenshot is an original work, all rights reserved, and is shown for demonstration only.
