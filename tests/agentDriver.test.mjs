import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { applyEase, evaluateAgentKeyframes } from '../src/engine/agentTimeline.ts';
import { isAgentDriverWsPath, resolveSafeAudioPath, resolveSafeExportPath } from '../server/agentDriverPlugin.ts';

test('isAgentDriverWsPath matches /ws/agent-driver exclusively', () => {
  assert.equal(isAgentDriverWsPath('/ws/agent-driver'), true);
  assert.equal(isAgentDriverWsPath('/ws/agent-driver?role=studio'), true);
  assert.equal(isAgentDriverWsPath('/pet-ws'), false);
  assert.equal(isAgentDriverWsPath('/'), false);
  assert.equal(isAgentDriverWsPath(undefined), false);
});

test('resolveSafeExportPath restricts writes strictly inside exports/', () => {
  const root = process.cwd();
  const ok1 = resolveSafeExportPath(root, 'exports/clip_001.webm');
  assert.equal(ok1, path.join(root, 'exports', 'clip_001.webm'));

  const ok2 = resolveSafeExportPath(root, 'clip_002.webm');
  assert.equal(ok2, path.join(root, 'exports', 'clip_002.webm'));

  assert.throws(() => resolveSafeExportPath(root, '../secret.txt'), /Unsafe export path/);
  assert.throws(() => resolveSafeExportPath(root, 'exports/../../outside.webm'), /Unsafe export path/);
});

test('resolveSafeAudioPath restricts reads strictly inside exports/audio/ for audio files', () => {
  const root = process.cwd();
  const ok1 = resolveSafeAudioPath(root, 'live/clip_01.wav');
  assert.equal(ok1, path.join(root, 'exports', 'audio', 'live', 'clip_01.wav'));

  const ok2 = resolveSafeAudioPath(root, 'exports/audio/job1/seg_01.mp3');
  assert.equal(ok2, path.join(root, 'exports', 'audio', 'job1', 'seg_01.mp3'));

  assert.throws(() => resolveSafeAudioPath(root, '../secret.wav'), /Unsafe audio path/);
  assert.throws(() => resolveSafeAudioPath(root, 'live/note.txt'), /Unsupported audio extension/);
  assert.throws(() => resolveSafeAudioPath(root, path.resolve(root, '..', 'outside.wav')), /Unsafe audio path/);
});

test('applyEase and evaluateAgentKeyframes interpolate channels smoothly', () => {
  assert.equal(applyEase('linear', 0.5), 0.5);
  assert.ok(applyEase('easeOutCubic', 0.5) > 0.5);

  const kfs = [
    { t: 0, params: { ParamAngleZ: -10, ParamEyeBallX: 0 } },
    { t: 2, params: { ParamAngleZ: 10, ParamEyeBallX: 0.8 }, ease: 'linear' },
  ];

  const atStart = evaluateAgentKeyframes(kfs, 0);
  assert.equal(atStart.ParamAngleZ, -10);
  assert.equal(atStart.ParamEyeBallX, 0);

  const atMid = evaluateAgentKeyframes(kfs, 1);
  assert.equal(atMid.ParamAngleZ, 0);
  assert.equal(atMid.ParamEyeBallX, 0.4);

  const atEnd = evaluateAgentKeyframes(kfs, 3);
  assert.equal(atEnd.ParamAngleZ, 10);
  assert.equal(atEnd.ParamEyeBallX, 0.8);
});
