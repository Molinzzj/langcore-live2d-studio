# Agent Driver Guide (`langcore-live2d-studio`)

> Local HTTP + WebSocket API for driving the 2.5D Live2D avatar autonomously (Action Timeline DSL, expressions, pinyin/audio lip-sync, and 60fps transparent `.webm` export).

---

## 1. Endpoints (Vite Dev Server: `npm run dev`)

| Method / Proto | Path | Purpose |
| :--- | :--- | :--- |
| `WS` | `/ws/agent-driver` | Real-time bidirectional channel between `server/agentDriverPlugin.ts` and Studio / Desktop Pet clients |
| `GET` | `/api/agent/status` | Returns `{ ok, connectedClients, activeRequestId, lastEvent }` |
| `POST` | `/api/agent/perform` | Broadcasts an Action Timeline DSL payload to all connected Studio / Pet clients |
| `POST` | `/api/agent/stop` | Immediately stops the active clip and flushes any pending recording |
| `POST` | `/api/agent/upload-export` | Internal upload endpoint used by the browser to save `.webm` recordings safely under `exports/` |

---

## 2. Action Timeline DSL Schema

```json
{
  "requestId": "clip_001",
  "expression": "happy",
  "speech": {
    "text": "你好，我是你的桌面 Live2D AI 伙伴。",
    "audioUrl": "/audio/tts_001.wav",
    "rate": 1.0
  },
  "keyframes": [
    { "t": 0.0, "params": { "ParamAngleZ": -8, "ParamEyeBallX": 0.3 }, "ease": "easeOutCubic" },
    { "t": 1.2, "params": { "ParamAngleZ": 10, "ParamBodyAngleZ": 4, "ParamArmR": 0.6 }, "ease": "easeInOutSine" },
    { "t": 2.8, "params": { "ParamAngleZ": 0, "ParamBodyAngleZ": 0, "ParamArmR": 0 }, "ease": "easeOutCubic" }
  ],
  "record": {
    "enabled": true,
    "transparent": true,
    "fps": 60,
    "outputPath": "exports/clip_001.webm"
  }
}
```

### Supported `ease` Curves
- `linear` (default), `easeInSine`, `easeOutSine`, `easeInOutSine`, `easeOutCubic`, `easeInOutCubic`

---

## 3. Available Expression IDs

- `default`, `happy`, `focused`, `amused`, `sleepy`, `shy`, `surprised`, `smug`

---

## 4. Controllable `ParamId` Reference

| Group | `ParamId` | Range | Notes |
| :--- | :--- | :--- | :--- |
| Head | `ParamAngleX`, `ParamAngleY`, `ParamAngleZ` | `-30 .. 30` | Yaw, pitch, roll (°) |
| Eyes | `ParamEyeLOpen`, `ParamEyeROpen` | `0 .. 1.25` | Eyelid openness (`1` = normal) |
| Eyes | `ParamEyeLSmile`, `ParamEyeRSmile` | `0 .. 1` | Lower-lid smile curve |
| Eyes | `ParamEyeBallX`, `ParamEyeBallY` | `-1 .. 1` | Gaze direction |
| Eyes | `ParamEyeStarry` | `0 .. 1` | Starry eye overlay + ahoge perk |
| Brows | `ParamBrowLY`, `ParamBrowRY`, `ParamBrowLAngle`, `ParamBrowRAngle`, `ParamBrowLForm`, `ParamBrowRForm` | `-1 .. 1` | 透眉 over bangs |
| Mouth | `ParamMouthOpenY` | `0 .. 1` | Overridden automatically when `speech` is active |
| Mouth | `ParamMouthForm`, `ParamMouthX` | `-1 .. 1` | Smile/frown & smirk offset |
| Mouth | `ParamMouthFunnel`, `ParamMouthPucker`, `ParamCheekPuff`, `ParamCheek` | `0 .. 1` | O/U vowels, cheek puff & blush |
| Body | `ParamBodyAngleX` (`-15..15`), `ParamBodyAngleY` (`-10..10`), `ParamBodyAngleZ` (`-12..12`) | ° | Unified `Body → Neck → Head` FK |
| Arms | `ParamArmL`, `ParamArmR` | `-1 .. 1` | Independent shoulder-pivoted arms |

---

## 5. Quick Test Commands

### PowerShell (`Invoke-RestMethod`)
```powershell
$body = @{
  requestId = "demo_001"
  expression = "smug"
  speech = @{ text = "Hello! Ready to perform autonomously." }
  keyframes = @(
    @{ t = 0.0; params = @{ ParamAngleZ = -8; ParamEyeBallX = 0.3 }; ease = "easeOutCubic" },
    @{ t = 1.2; params = @{ ParamAngleZ = 10; ParamBodyAngleZ = 4; ParamArmR = 0.6 }; ease = "easeInOutSine" },
    @{ t = 2.6; params = @{ ParamAngleZ = 0; ParamBodyAngleZ = 0; ParamArmR = 0 }; ease = "easeOutCubic" }
  )
} | ConvertTo-Json -Depth 5

Invoke-RestMethod -Uri "http://localhost:5173/api/agent/perform" -Method Post -ContentType "application/json" -Body $body
```

### `curl` (POSIX / Git Bash)
```bash
curl -s -X POST http://localhost:5173/api/agent/perform \
  -H "Content-Type: application/json" \
  -d '{"requestId":"demo_001","expression":"surprised","speech":{"text":"灵感来啦！"},"keyframes":[{"t":0,"params":{"ParamAngleY":8}},{"t":1.5,"params":{"ParamAngleY":0}}]}'
```

---

## 6. Transparent Video Post-Processing (`FFmpeg 9.1`)
If your NLE (Jianying / Premiere / DaVinci) prefers ProRes 4444 `.mov` with alpha over VP9 `.webm`:
```powershell
ffmpeg -c:v libvpx-vp9 -i exports/clip_001.webm -c:v prores_ks -profile:v 4444 -pix_fmt yuva444p10le exports/clip_001_alpha.mov
```
