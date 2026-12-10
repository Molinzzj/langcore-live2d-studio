import type { ParamId, ParamValues } from '../types/live2d';
import type { AgentEaseName, AgentKeyframe } from '../types/agentDriver';

export function applyEase(name: AgentEaseName | undefined, rawT: number): number {
  const t = Math.min(1, Math.max(0, rawT));
  switch (name) {
    case 'easeInSine':
      return 1 - Math.cos((t * Math.PI) / 2);
    case 'easeOutSine':
      return Math.sin((t * Math.PI) / 2);
    case 'easeInOutSine':
      return -(Math.cos(Math.PI * t) - 1) / 2;
    case 'easeOutCubic':
      return 1 - Math.pow(1 - t, 3);
    case 'easeInOutCubic':
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    case 'linear':
    default:
      return t;
  }
}

/**
 * Deterministically evaluate sorted keyframes at `elapsedSec`.
 * Each parameter channel is interpolated independently between its surrounding keyframes.
 */
export function evaluateAgentKeyframes(
  sortedKeyframes: readonly AgentKeyframe[],
  elapsedSec: number,
): Partial<ParamValues> {
  if (sortedKeyframes.length === 0) return {};

  const out: Partial<ParamValues> = {};
  const paramKeys = new Set<ParamId>();
  for (const kf of sortedKeyframes) {
    for (const k of Object.keys(kf.params) as ParamId[]) {
      paramKeys.add(k);
    }
  }

  for (const key of paramKeys) {
    let prevKf: AgentKeyframe | null = null;
    let nextKf: AgentKeyframe | null = null;
    for (const kf of sortedKeyframes) {
      if (kf.params[key] === undefined) continue;
      if (kf.t <= elapsedSec) {
        prevKf = kf;
      } else {
        nextKf = kf;
        break;
      }
    }

    if (prevKf && nextKf) {
      const span = Math.max(1e-4, nextKf.t - prevKf.t);
      const u = applyEase(nextKf.ease, (elapsedSec - prevKf.t) / span);
      const v0 = prevKf.params[key] as number;
      const v1 = nextKf.params[key] as number;
      out[key] = v0 + (v1 - v0) * u;
    } else if (prevKf) {
      out[key] = prevKf.params[key];
    } else if (nextKf) {
      out[key] = nextKf.params[key];
    }
  }

  return out;
}
