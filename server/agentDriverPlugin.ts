import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import type { Plugin, ViteDevServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  AgentDriverClientMessage,
  AgentDriverServerMessage,
  AgentPerformRequest,
  AgentSpeakRequest,
} from '../src/types/agentDriver.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

export function isAgentDriverWsPath(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const pathname = new URL(rawUrl, 'http://localhost').pathname;
    return pathname === '/ws/agent-driver';
  } catch {
    return false;
  }
}

/**
 * Resolve export output paths strictly inside `<projectRoot>/exports/`.
 * Rejects path traversal (`..`) and absolute paths outside `exports/`.
 */
export function resolveSafeExportPath(projectRoot: string, rawPath?: string): string {
  const exportsRoot = path.resolve(projectRoot, 'exports');
  const fallbackName = `clip_${Date.now()}.webm`;
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) {
    return path.join(exportsRoot, fallbackName);
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
  const stripped = normalized.startsWith('exports/')
    ? normalized.slice('exports/'.length)
    : normalized;
  const candidate = path.resolve(exportsRoot, stripped || fallbackName);
  const rel = path.relative(exportsRoot, candidate);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe export path outside exports/: "${rawPath}"`);
  }
  return candidate;
}

const ALLOWED_AUDIO_EXTS = new Map<string, string>([
  ['.wav', 'audio/wav'],
  ['.mp3', 'audio/mpeg'],
  ['.ogg', 'audio/ogg'],
]);

/**
 * Resolve audio playback paths strictly inside `<projectRoot>/exports/audio/`.
 * Rejects path traversal (`..`), absolute paths, and non-audio extensions.
 */
export function resolveSafeAudioPath(projectRoot: string, rawRelPath: string): string {
  const audioRoot = path.resolve(projectRoot, 'exports', 'audio');
  const trimmed = typeof rawRelPath === 'string' ? rawRelPath.trim() : '';
  if (!trimmed) {
    throw new Error('Empty audio path');
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe audio path outside exports/audio/: "${rawRelPath}"`);
  }
  const stripped = normalized.startsWith('exports/audio/')
    ? normalized.slice('exports/audio/'.length)
    : normalized;
  const candidate = path.resolve(audioRoot, stripped);
  const rel = path.relative(audioRoot, candidate);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe audio path outside exports/audio/: "${rawRelPath}"`);
  }
  const ext = path.extname(candidate).toLowerCase();
  if (!ALLOWED_AUDIO_EXTS.has(ext)) {
    throw new Error(`Unsupported audio extension "${ext}"`);
  }
  return candidate;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Payload too large (max ${maxBytes} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const buf = await readRawBody(req, 1024 * 1024);
  if (buf.length === 0) return {} as T;
  return JSON.parse(buf.toString('utf8')) as T;
}

export function agentDriverPlugin(): Plugin {
  return {
    name: 'agent-driver-bridge',
    apply: 'serve',
    configureServer(server: ViteDevServer) {
      const wss = new WebSocketServer({ noServer: true });
      const clients = new Map<string, WebSocket>();
      let seq = 0;
      let activeRequestId: string | null = null;
      let lastEvent: string | null = null;

      const broadcast = (msg: AgentDriverServerMessage): number => {
        const raw = JSON.stringify(msg);
        let count = 0;
        for (const ws of clients.values()) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(raw);
            count++;
          }
        }
        return count;
      };

      wss.on('connection', (ws: WebSocket) => {
        const clientId = `agent-client-${++seq}`;
        clients.set(clientId, ws);
        ws.send(JSON.stringify({ type: 'connected', clientId } satisfies AgentDriverServerMessage));

        ws.on('message', (data) => {
          try {
            const parsed = JSON.parse(String(data)) as AgentDriverClientMessage;
            if (parsed.type === 'clip:started') {
              activeRequestId = parsed.requestId;
              lastEvent = `started:${parsed.requestId}`;
            } else if (parsed.type === 'clip:finished') {
              if (activeRequestId === parsed.requestId) activeRequestId = null;
              lastEvent = `finished:${parsed.requestId}${parsed.exportedPath ? ` -> ${parsed.exportedPath}` : ''}`;
            } else if (parsed.type === 'clip:error') {
              if (activeRequestId === parsed.requestId) activeRequestId = null;
              lastEvent = `error:${parsed.requestId}:${parsed.error}`;
            }
          } catch {
            // Ignore malformed client messages
          }
        });

        ws.on('close', () => {
          clients.delete(clientId);
        });
      });

      const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (!isAgentDriverWsPath(req.url)) return;
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      };

      server.httpServer?.on('upgrade', onUpgrade);

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url || '';
        const url = new URL(rawUrl, 'http://localhost');

        if (url.pathname === '/api/agent/status' && req.method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            connectedClients: clients.size,
            activeRequestId,
            lastEvent,
          });
          return;
        }

        if (url.pathname.startsWith('/api/agent/audio/') && req.method === 'GET') {
          try {
            const relAudio = decodeURIComponent(url.pathname.slice('/api/agent/audio/'.length));
            const absAudio = resolveSafeAudioPath(PROJECT_ROOT, relAudio);
            if (!existsSync(absAudio)) {
              sendJson(res, 404, { ok: false, error: `Audio file not found: ${relAudio}` });
              return;
            }
            const ext = path.extname(absAudio).toLowerCase();
            res.statusCode = 200;
            res.setHeader('Content-Type', ALLOWED_AUDIO_EXTS.get(ext) || 'application/octet-stream');
            res.setHeader('Cache-Control', 'no-store');
            res.end(readFileSync(absAudio));
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : 'Invalid audio path',
            });
          }
          return;
        }

        if (url.pathname === '/api/agent/speak' && req.method === 'POST') {
          try {
            const body = await readJsonBody<AgentSpeakRequest>(req);
            if (!body.text || typeof body.text !== 'string' || !body.text.trim()) {
              sendJson(res, 400, { ok: false, error: 'Missing required "text" field' });
              return;
            }
            const ttsBaseUrl = (process.env.AGENT_TTS_URL || 'http://127.0.0.1:8788').replace(/\/+$/, '');
            const requestId =
              typeof body.requestId === 'string' && body.requestId.trim().length > 0
                ? body.requestId.trim()
                : `speak_${Date.now()}`;

            let ttsRes: {
              ok?: boolean;
              relative_audio_path?: string;
              duration_sec?: number;
              viseme_text?: string;
              tts_text?: string;
              route?: string;
              elapsed_sec?: number;
            };
            try {
              const resp = await fetch(`${ttsBaseUrl}/tts/speak`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  text: body.text,
                  seed_mood: body.seed_mood ?? 'neutral',
                  instruct: body.instruct ?? '',
                  mode: body.mode ?? 'auto',
                  speed: body.speed ?? 1.0,
                  output_name: requestId,
                }),
              });
              if (!resp.ok) {
                const detail = await resp.text();
                sendJson(res, 502, { ok: false, error: `TTS server error (${resp.status}): ${detail}` });
                return;
              }
              ttsRes = (await resp.json()) as typeof ttsRes;
            } catch (err) {
              sendJson(res, 502, {
                ok: false,
                error: `Local TTS server unreachable at ${ttsBaseUrl} (configure AGENT_TTS_URL if running externally). (${err instanceof Error ? err.message : String(err)})`,
              });
              return;
            }

            const performPayload: AgentPerformRequest & { requestId: string } = {
              requestId,
              expression: body.live2d_expression || body.expression,
              speech: {
                text: ttsRes.viseme_text || body.text,
                audioUrl: `/api/agent/audio/${ttsRes.relative_audio_path}`,
                durationSec: ttsRes.duration_sec,
              },
              keyframes: body.keyframes,
              record: body.record,
            };
            activeRequestId = requestId;
            lastEvent = `queued:${requestId}`;
            const deliveredTo = broadcast({ type: 'perform', payload: performPayload });
            sendJson(res, 200, { ok: true, requestId, deliveredTo, tts: ttsRes });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : 'Invalid JSON payload',
            });
          }
          return;
        }

        if (url.pathname === '/api/agent/perform' && req.method === 'POST') {
          try {
            const body = await readJsonBody<AgentPerformRequest>(req);
            const requestId =
              typeof body.requestId === 'string' && body.requestId.trim().length > 0
                ? body.requestId.trim()
                : `clip_${Date.now()}`;
            const payload = { ...body, requestId };
            activeRequestId = requestId;
            lastEvent = `queued:${requestId}`;
            const deliveredTo = broadcast({ type: 'perform', payload });
            sendJson(res, 200, { ok: true, requestId, deliveredTo });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : 'Invalid JSON payload',
            });
          }
          return;
        }

        if (url.pathname === '/api/agent/stop' && req.method === 'POST') {
          const deliveredTo = broadcast({ type: 'stop' });
          activeRequestId = null;
          lastEvent = 'stopped';
          sendJson(res, 200, { ok: true, deliveredTo });
          return;
        }

        if (url.pathname === '/api/agent/upload-export' && req.method === 'POST') {
          try {
            const rawOut = url.searchParams.get('outputPath') || undefined;
            const requestId = url.searchParams.get('requestId') || 'clip';
            const absPath = resolveSafeExportPath(PROJECT_ROOT, rawOut || `${requestId}.webm`);
            const buf = await readRawBody(req, 128 * 1024 * 1024);
            mkdirSync(path.dirname(absPath), { recursive: true });
            writeFileSync(absPath, buf);
            const relPath = path.relative(PROJECT_ROOT, absPath).replace(/\\/g, '/');
            lastEvent = `exported:${relPath}`;
            sendJson(res, 200, { ok: true, savedPath: relPath, bytes: buf.length });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : 'Export upload failed',
            });
          }
          return;
        }

        next();
      });

      server.httpServer?.once('close', () => {
        server.httpServer?.off('upgrade', onUpgrade);
        for (const ws of clients.values()) {
          ws.close();
        }
        clients.clear();
        wss.close();
      });
    },
  };
}
