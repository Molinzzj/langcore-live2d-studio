import type { ParamValues } from './live2d';

export type AgentEaseName =
  | 'linear'
  | 'easeInSine'
  | 'easeOutSine'
  | 'easeInOutSine'
  | 'easeOutCubic'
  | 'easeInOutCubic';

export interface AgentKeyframe {
  /** Time offset in seconds from clip start (>= 0). */
  t: number;
  /** Target Live2D parameter overrides at this keyframe. */
  params: Partial<ParamValues>;
  /** Easing function used when interpolating INTO this keyframe. */
  ease?: AgentEaseName;
}

export interface AgentSpeechSpec {
  /** Text used for AIUEO viseme lip-sync (Chinese pinyin via pinyin-pro, EN/JA fallback). */
  text?: string;
  /** Optional local/proxied audio URL (.wav/.mp3/.ogg) played via Web Audio AnalyserNode. */
  audioUrl?: string;
  /** Optional speech rate multiplier for text-to-viseme timing (default 1.0). */
  rate?: number;
  /** Optional measured audio duration in seconds to stretch/align viseme timeline. */
  durationSec?: number;
}

export interface AgentRecordSpec {
  enabled: boolean;
  /** Switch canvas background to transparent during recording (default true). */
  transparent?: boolean;
  /** Target captureStream frame rate (default 60). */
  fps?: number;
  /** Relative output path inside exports/ (e.g. "exports/clip_001.webm"). */
  outputPath?: string;
}

export interface AgentPerformRequest {
  requestId?: string;
  /** Expression preset ID (e.g. "default", "happy", "focused", "amused", "sleepy", "shy", "surprised", "smug"). */
  expression?: string;
  speech?: AgentSpeechSpec;
  keyframes?: AgentKeyframe[];
  record?: AgentRecordSpec;
}

export interface AgentSpeakRequest {
  requestId?: string;
  text: string;
  seed_mood?: string;
  instruct?: string;
  mode?: 'auto' | 'zero_shot' | 'cross_lingual' | 'instruct2';
  speed?: number;
  expression?: string;
  live2d_expression?: string;
  keyframes?: AgentKeyframe[];
  record?: AgentRecordSpec;
}

export type AgentDriverServerMessage =
  | { type: 'connected'; clientId: string }
  | { type: 'perform'; payload: AgentPerformRequest & { requestId: string } }
  | { type: 'stop'; requestId?: string };

export type AgentDriverClientMessage =
  | { type: 'hello'; role: 'studio' | 'pet' }
  | { type: 'clip:started'; requestId: string }
  | { type: 'clip:finished'; requestId: string; exportedPath?: string }
  | { type: 'clip:error'; requestId: string; error: string };
