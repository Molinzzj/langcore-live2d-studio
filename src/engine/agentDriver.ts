import type { ParamValues, RenderOptions } from '../types/live2d';
import type {
  AgentDriverClientMessage,
  AgentDriverServerMessage,
  AgentKeyframe,
  AgentPerformRequest,
} from '../types/agentDriver';
import { evaluateAgentKeyframes } from './agentTimeline';
import { buildVisemeTimeline, findSegmentAt, type Viseme, type VisemeTimeline } from './viseme';

export { applyEase, evaluateAgentKeyframes } from './agentTimeline';

const VISEME_SHAPES: Record<Viseme, { open: number; form: number; funnel: number; pucker: number }> = {
  REST: { open: 0, form: 0.2, funnel: 0, pucker: 0 },
  A: { open: 0.92, form: 0.45, funnel: 0.12, pucker: 0 },
  I: { open: 0.32, form: 0.96, funnel: 0, pucker: 0 },
  U: { open: 0.38, form: -0.4, funnel: 0.5, pucker: 0.9 },
  E: { open: 0.58, form: 0.65, funnel: 0.05, pucker: 0 },
  O: { open: 0.78, form: -0.32, funnel: 0.92, pucker: 0.48 },
};

export interface AgentDriverCallbacks {
  role: 'studio' | 'pet';
  onSelectExpression?: (expressionId: string) => void;
  getCanvas?: () => HTMLCanvasElement | null;
  getBackgroundStyle?: () => RenderOptions['backgroundStyle'];
  setBackgroundStyle?: (style: RenderOptions['backgroundStyle']) => void;
}

interface ActiveClip {
  requestId: string;
  keyframes: AgentKeyframe[];
  timeline: VisemeTimeline | null;
  durationSec: number;
  elapsedSec: number;
  audioEl: HTMLAudioElement | null;
  audioCtx: AudioContext | null;
  analyser: AnalyserNode | null;
  freqBuf: Uint8Array<ArrayBuffer> | null;
  recorder: MediaRecorder | null;
  recordedChunks: Blob[];
  prevBackground: RenderOptions['backgroundStyle'] | null;
  outputPath?: string;
}

export class AgentDriverEngine {
  private callbacks: AgentDriverCallbacks;
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private disposed = false;
  private activeClip: ActiveClip | null = null;
  private smoothMouth = { open: 0, form: 0.2, funnel: 0, pucker: 0 };

  constructor(callbacks: AgentDriverCallbacks) {
    this.callbacks = callbacks;
  }

  public connect(): void {
    if (this.disposed || typeof window === 'undefined') return;
    const isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
    if (!isDev) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws/agent-driver`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.sendClientMsg({ type: 'hello', role: this.callbacks.role });
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as AgentDriverServerMessage;
        if (msg.type === 'perform') {
          void this.perform(msg.payload);
        } else if (msg.type === 'stop') {
          this.stop();
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws === ws) this.ws = null;
      if (!this.disposed) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 2000);
      }
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  private sendClientMsg(msg: AgentDriverClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  public async perform(req: AgentPerformRequest): Promise<void> {
    this.stop();

    const requestId = req.requestId || `clip_${Date.now()}`;
    if (req.expression) {
      this.callbacks.onSelectExpression?.(req.expression);
    }

    const keyframes = [...(req.keyframes ?? [])].sort((a, b) => a.t - b.t);
    const lastKfTime = keyframes.length > 0 ? keyframes[keyframes.length - 1].t : 0;

    let timeline: VisemeTimeline | null = null;
    if (req.speech?.text && req.speech.text.trim().length > 0) {
      timeline = await buildVisemeTimeline(req.speech.text, req.speech.rate ?? 1);
      if (timeline && req.speech.durationSec && req.speech.durationSec > 0 && timeline.totalMs > 0) {
        const targetMs = req.speech.durationSec * 1000;
        const scale = targetMs / timeline.totalMs;
        timeline = {
          totalMs: targetMs,
          segments: timeline.segments.map((seg) => ({
            ...seg,
            startMs: seg.startMs * scale,
            durMs: seg.durMs * scale,
          })),
        };
      }
    }
    const speechSec = timeline ? timeline.totalMs / 1000 : 0;
    const durationSec = Math.max(0.5, lastKfTime, speechSec, req.speech?.durationSec ?? 0);

    let audioEl: HTMLAudioElement | null = null;
    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let freqBuf: Uint8Array<ArrayBuffer> | null = null;

    if (req.speech?.audioUrl) {
      try {
        audioEl = new Audio(req.speech.audioUrl);
        audioEl.crossOrigin = 'anonymous';
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        audioCtx = new Ctx();
        const source = audioCtx.createMediaElementSource(audioEl);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        source.connect(analyser);
        analyser.connect(audioCtx.destination);
        await audioEl.play();
      } catch {
        // Fallback cleanly to text viseme timeline if audio fails to load/autoplay
      }
    }

    let recorder: MediaRecorder | null = null;
    const recordedChunks: Blob[] = [];
    let prevBackground: RenderOptions['backgroundStyle'] | null = null;

    if (req.record?.enabled) {
      const canvas = this.callbacks.getCanvas?.();
      if (canvas && typeof canvas.captureStream === 'function' && typeof MediaRecorder !== 'undefined') {
        if (req.record.transparent !== false && this.callbacks.getBackgroundStyle && this.callbacks.setBackgroundStyle) {
          prevBackground = this.callbacks.getBackgroundStyle();
          this.callbacks.setBackgroundStyle('transparent');
        }
        const fps = Math.min(60, Math.max(15, req.record.fps ?? 60));
        const stream = canvas.captureStream(fps);
        const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
          ? 'video/webm;codecs=vp9'
          : 'video/webm';
        recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 12_000_000 });
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) recordedChunks.push(e.data);
        };
        recorder.start(100);
      }
    }

    this.activeClip = {
      requestId,
      keyframes,
      timeline,
      durationSec,
      elapsedSec: 0,
      audioEl,
      audioCtx,
      analyser,
      freqBuf,
      recorder,
      recordedChunks,
      prevBackground,
      outputPath: req.record?.outputPath,
    };

    this.sendClientMsg({ type: 'clip:started', requestId });
  }

  public sample(dt: number, working: ParamValues): boolean {
    const clip = this.activeClip;
    if (!clip) return false;

    clip.elapsedSec += dt;
    const kfParams = evaluateAgentKeyframes(clip.keyframes, clip.elapsedSec);
    Object.assign(working, kfParams);

    // Viseme & Audio RMS lip-sync
    let targetOpen = 0;
    let targetForm = 0.2;
    let targetFunnel = 0;
    let targetPucker = 0;
    let hasLip = false;

    if (clip.timeline && clip.elapsedSec * 1000 <= clip.timeline.totalMs) {
      const seg = findSegmentAt(clip.timeline, clip.elapsedSec * 1000);
      if (seg) {
        const shape = VISEME_SHAPES[seg.viseme];
        targetOpen = shape.open;
        targetForm = shape.form;
        targetFunnel = shape.funnel;
        targetPucker = shape.pucker;
        hasLip = true;
      }
    }

    if (clip.analyser && clip.freqBuf && clip.audioEl && !clip.audioEl.paused && !clip.audioEl.ended) {
      clip.analyser.getByteFrequencyData(clip.freqBuf);
      let sum = 0;
      const bins = Math.min(24, clip.freqBuf.length);
      for (let i = 0; i < bins; i++) sum += clip.freqBuf[i];
      const rms = Math.min(1, (sum / bins / 128) * 1.35);
      targetOpen = hasLip ? Math.max(rms, targetOpen * 0.65) : rms;
      hasLip = true;
    }

    if (hasLip) {
      const alpha = 1 - Math.exp(-22 * dt);
      this.smoothMouth.open += (targetOpen - this.smoothMouth.open) * alpha;
      this.smoothMouth.form += (targetForm - this.smoothMouth.form) * alpha;
      this.smoothMouth.funnel += (targetFunnel - this.smoothMouth.funnel) * alpha;
      this.smoothMouth.pucker += (targetPucker - this.smoothMouth.pucker) * alpha;
      working.ParamMouthOpenY = this.smoothMouth.open;
      working.ParamMouthForm = this.smoothMouth.form;
      working.ParamMouthFunnel = this.smoothMouth.funnel;
      working.ParamMouthPucker = this.smoothMouth.pucker;
    }

    const audioStillPlaying =
      clip.audioEl !== null && !clip.audioEl.paused && !clip.audioEl.ended;
    if (clip.elapsedSec >= clip.durationSec && !audioStillPlaying) {
      this.finishActiveClip();
    }

    return true;
  }

  private finishActiveClip(): void {
    const clip = this.activeClip;
    if (!clip) return;
    this.activeClip = null;

    if (clip.prevBackground && this.callbacks.setBackgroundStyle) {
      this.callbacks.setBackgroundStyle(clip.prevBackground);
    }

    if (clip.audioEl) {
      clip.audioEl.pause();
      clip.audioEl.src = '';
    }
    if (clip.audioCtx) {
      void clip.audioCtx.close().catch(() => {});
    }

    if (clip.recorder && clip.recorder.state !== 'inactive') {
      const rec = clip.recorder;
      rec.onstop = async () => {
        try {
          const blob = new Blob(clip.recordedChunks, { type: rec.mimeType || 'video/webm' });
          const qs = new URLSearchParams({ requestId: clip.requestId });
          if (clip.outputPath) qs.set('outputPath', clip.outputPath);
          const res = await fetch(`/api/agent/upload-export?${qs.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: blob,
          });
          const data = (await res.json()) as { ok?: boolean; savedPath?: string; error?: string };
          if (res.ok && data.ok) {
            this.sendClientMsg({
              type: 'clip:finished',
              requestId: clip.requestId,
              exportedPath: data.savedPath,
            });
          } else {
            this.sendClientMsg({
              type: 'clip:error',
              requestId: clip.requestId,
              error: data.error || `HTTP ${res.status}`,
            });
          }
        } catch (err) {
          this.sendClientMsg({
            type: 'clip:error',
            requestId: clip.requestId,
            error: err instanceof Error ? err.message : 'Upload failed',
          });
        }
      };
      rec.stop();
    } else {
      this.sendClientMsg({ type: 'clip:finished', requestId: clip.requestId });
    }
  }

  public stop(): void {
    if (!this.activeClip) return;
    this.finishActiveClip();
  }

  public dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
