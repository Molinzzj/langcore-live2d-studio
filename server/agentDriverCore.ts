import { createReadStream, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type {
  AgentClientCapabilities,
  AgentClientInfo,
  AgentClientRole,
  AgentDriverClientMessage,
  AgentDriverServerMessage,
  AgentInterruptRequest,
  AgentPerformMode,
  AgentPerformRequest,
  AgentRuntimeEvent,
  AgentSemanticState,
  AgentSpeakRequest,
  AgentStateRequest,
  AgentStatusResponse,
  AgentTarget,
} from '../src/types/agentDriver.ts';

export interface AgentWsLike {
  readyState: number;
  send(data: string): void;
  on(event: 'message', cb: (data: Buffer | string) => void): void;
  on(event: 'close', cb: () => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  close?: () => void;
}

export interface AgentDriverCoreOptions {
  projectRoot: string;
  /** Explicitly opt in to non-loopback LAN clients (`AGENT_DRIVER_ALLOW_LAN=1`). Default false. */
  allowLan?: boolean;
  /** Maximum uploaded `.webm` export size in bytes (default 128 MB). */
  maxExportBytes?: number;
  /** Maximum JSON request body size in bytes (default 16 MB). */
  maxJsonBytes?: number;
}

export interface AgentDriverCore {
  getStatus(): AgentStatusResponse;
  handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  handleWsConnection(ws: AgentWsLike, role: AgentClientRole): string;
  dispose(): Promise<void>;
}

const WS_OPEN = 1;
const DEFAULT_MAX_EXPORT_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_JSON_BYTES = 16 * 1024 * 1024;

export const AGENT_WS_PATH = '/ws/agent-driver';

const ALLOWED_EXPORT_EXTS = new Set(['.webm']);
const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
};

const VALID_SEMANTIC_STATES = new Set<AgentSemanticState>([
  'idle',
  'listening',
  'thinking',
  'speaking',
  'working',
  'error',
]);

const VALID_TARGETS = new Set<AgentTarget>(['primary', 'studio', 'pet', 'all']);

export function isAgentDriverWsPath(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url, 'http://localhost');
    return parsed.pathname === AGENT_WS_PATH;
  } catch {
    return false;
  }
}

export function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  const lower = host.trim().toLowerCase();
  return (
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower === '127.0.0.1' ||
    lower.startsWith('127.0.0.1:') ||
    lower === '[::1]' ||
    lower.startsWith('[::1]:')
  );
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === 'localhost'
  );
}

export function isAllowedOrigin(origin: string | undefined, allowLan = false): boolean {
  // Non-browser clients (curl, Python, MCP server, Node scripts) do not send an Origin header.
  if (!origin) return true;
  if (allowLan) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isAuthorizedLocalRequest(
  req: Pick<IncomingMessage, 'headers' | 'socket'>,
  allowLan = false
): boolean {
  if (allowLan) return true;
  const remoteAddr = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddr)) return false;
  if (!isLocalHostHeader(req.headers.host)) return false;
  const originHeader = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  if (!isAllowedOrigin(originHeader, false)) return false;
  return true;
}

function canonicalizePath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function assertWithinRealRoot(rootDir: string, resolvedTarget: string): void {
  const realRoot = canonicalizePath(rootDir);
  const realTarget = canonicalizePath(resolvedTarget);
  const rel = path.relative(realRoot, realTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Resolved path escapes sandbox directory via symlink');
  }
}

function resolveConfinedPath(
  rootDir: string,
  rawRelPath: string,
  allowedExts: Set<string>,
  label: string
): string {
  const trimmed = rawRelPath.trim();
  if (!trimmed) {
    throw new Error(`${label} path is empty`);
  }
  if (trimmed.includes('\0')) {
    throw new Error(`${label} path contains null byte`);
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    throw new Error(`${label} path must be relative`);
  }

  const normalizedRel = path.normalize(trimmed).replace(/\\/g, '/');
  if (
    normalizedRel === '.' ||
    normalizedRel === '..' ||
    normalizedRel.startsWith('../') ||
    normalizedRel.startsWith('/')
  ) {
    throw new Error(`${label} path must stay inside sandbox directory`);
  }

  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, normalizedRel);
  const relCheck = path.relative(absRoot, absTarget);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`${label} path escapes sandbox directory`);
  }

  const ext = path.extname(absTarget).toLowerCase();
  if (!allowedExts.has(ext)) {
    throw new Error(
      `${label} file extension "${ext || '(none)'}" is not allowed (permitted: ${Array.from(allowedExts).join(', ')})`
    );
  }

  assertWithinRealRoot(absRoot, absTarget);
  return absTarget;
}

export function resolveSafeExportPath(projectRoot: string, rawOutputPath: string): string {
  const exportsRoot = path.resolve(projectRoot, 'exports');
  // Strip an optional leading `exports/` prefix so both `demo.webm` and `exports/demo.webm` work cleanly
  const cleaned = rawOutputPath.trim().replace(/^(\.\/)?exports[\\/]+/, '');
  return resolveConfinedPath(exportsRoot, cleaned, ALLOWED_EXPORT_EXTS, 'Export');
}

export function resolveSafeAudioPath(projectRoot: string, rawRelPath: string): string {
  const audioRoot = path.resolve(projectRoot, 'exports', 'audio');
  return resolveConfinedPath(
    audioRoot,
    rawRelPath,
    new Set(Object.keys(AUDIO_MIME_BY_EXT)),
    'Audio'
  );
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) {
        resolve({ ok: false, status: 413, error: `Payload exceeds limit (${maxBytes} bytes)` });
        return;
      }
      if (!chunks.length) {
        resolve({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolve({ ok: false, status: 400, error: 'Request body must be a JSON object' });
          return;
        }
        resolve({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        resolve({ ok: false, status: 400, error: 'Malformed JSON body' });
      }
    });
    req.on('error', () => {
      resolve({ ok: false, status: 400, error: 'Failed to read request body' });
    });
  });
}

function safeSend(ws: AgentWsLike, msg: AgentDriverServerMessage): boolean {
  if (ws.readyState !== WS_OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

interface ConnectedClient {
  clientId: string;
  role: AgentClientRole;
  ws: AgentWsLike;
  connectedAt: number;
  capabilities: AgentClientCapabilities;
}

function makeDefaultCapabilities(role: AgentClientRole): AgentClientCapabilities {
  return {
    role,
    characterId: '',
    availableCharacters: [],
    expressions: [],
    props: [],
    canRecord: false,
  };
}

function sanitizeCapabilities(
  role: AgentClientRole,
  raw: unknown
): AgentClientCapabilities {
  const base = makeDefaultCapabilities(role);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  const characterId = typeof obj.characterId === 'string' ? obj.characterId : '';
  const availableCharacters = Array.isArray(obj.availableCharacters)
    ? obj.availableCharacters.filter((x): x is string => typeof x === 'string')
    : [];
  const expressions = Array.isArray(obj.expressions)
    ? obj.expressions.filter((x): x is string => typeof x === 'string')
    : [];
  const props = Array.isArray(obj.props)
    ? obj.props
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
        .map((p) => ({
          id: typeof p.id === 'string' ? p.id : '',
          label: typeof p.label === 'string' ? p.label : '',
          labelZh: typeof p.labelZh === 'string' ? p.labelZh : undefined,
          visible: Boolean(p.visible),
        }))
        .filter((p) => p.id.length > 0)
    : [];
  return {
    role,
    characterId,
    availableCharacters,
    expressions,
    props,
    canRecord: Boolean(obj.canRecord),
  };
}

export function createAgentDriverCore(options: AgentDriverCoreOptions): AgentDriverCore {
  const projectRoot = path.resolve(options.projectRoot);
  const allowLan = Boolean(options.allowLan);
  const maxExportBytes = options.maxExportBytes ?? DEFAULT_MAX_EXPORT_BYTES;
  const maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;

  const clients = new Map<string, ConnectedClient>();
  let clientSeq = 0;
  let requestSeq = 0;
  let primaryClientId: string | null = null;

  let currentState: AgentSemanticState = 'idle';
  let cachedStatePatch: AgentStateRequest | null = null;
  let activeRequestId: string | null = null;
  let queueLength = 0;
  let lastEvent: AgentRuntimeEvent | null = null;

  function nextRequestId(prefix: string, explicit?: unknown): string {
    if (typeof explicit === 'string' && explicit.trim().length > 0) {
      return explicit.trim();
    }
    requestSeq += 1;
    return `${prefix}-${Date.now()}-${requestSeq}`;
  }

  function pickPrimaryClientId(): string | null {
    // Prefer Desktop Pet when open (Studio pauses rendering when Pet is active),
    // otherwise pick the most recently connected Studio client.
    let latestPet: ConnectedClient | null = null;
    let latestStudio: ConnectedClient | null = null;
    for (const c of clients.values()) {
      if (c.ws.readyState !== WS_OPEN) continue;
      if (c.role === 'pet') latestPet = c;
      else latestStudio = c;
    }
    return latestPet?.clientId ?? latestStudio?.clientId ?? null;
  }

  function reconcilePrimary(skipNotifyClientId?: string): void {
    const nextPrimary = pickPrimaryClientId();
    if (nextPrimary === primaryClientId) return;
    const prevPrimary = primaryClientId;
    primaryClientId = nextPrimary;
    if (prevPrimary && prevPrimary !== skipNotifyClientId) {
      const prev = clients.get(prevPrimary);
      if (prev) safeSend(prev.ws, { type: 'role:primary', primary: false });
    }
    if (nextPrimary && nextPrimary !== skipNotifyClientId) {
      const next = clients.get(nextPrimary);
      if (next) safeSend(next.ws, { type: 'role:primary', primary: true });
    }
  }

  function resolveTargets(target: AgentTarget): ConnectedClient[] {
    const openClients = Array.from(clients.values()).filter((c) => c.ws.readyState === WS_OPEN);
    if (openClients.length === 0) return [];
    if (target === 'all') return openClients;
    if (target === 'pet') return openClients.filter((c) => c.role === 'pet');
    if (target === 'studio') return openClients.filter((c) => c.role === 'studio');
    // default 'primary'
    reconcilePrimary();
    if (!primaryClientId) return [];
    const primary = clients.get(primaryClientId);
    return primary && primary.ws.readyState === WS_OPEN ? [primary] : [];
  }

  function getStatus(): AgentStatusResponse {
    reconcilePrimary();
    const list: AgentClientInfo[] = [];
    for (const c of clients.values()) {
      if (c.ws.readyState !== WS_OPEN) continue;
      list.push({
        clientId: c.clientId,
        primary: c.clientId === primaryClientId,
        connectedAt: c.connectedAt,
        ...c.capabilities,
      });
    }
    return {
      ok: true,
      connectedClients: list.length,
      primaryClientId,
      clients: list,
      state: currentState,
      activeRequestId,
      queueLength,
      lastEvent,
    };
  }

  function handleWsConnection(ws: AgentWsLike, role: AgentClientRole): string {
    clientSeq += 1;
    const clientId = `${role}-${clientSeq}`;
    const entry: ConnectedClient = {
      clientId,
      role,
      ws,
      connectedAt: Date.now(),
      capabilities: makeDefaultCapabilities(role),
    };
    clients.set(clientId, entry);
    reconcilePrimary(clientId);

    safeSend(ws, {
      type: 'welcome',
      clientId,
      primary: clientId === primaryClientId,
    });

    // If an agent already configured semantic state/props before this tab connected, sync it once
    if (cachedStatePatch) {
      safeSend(ws, {
        type: 'state',
        requestId: cachedStatePatch.requestId ?? nextRequestId('sync'),
        payload: cachedStatePatch,
      });
    }

    ws.on('message', (raw) => {
      let msg: AgentDriverClientMessage;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        msg = JSON.parse(text) as AgentDriverClientMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'hello' || msg.type === 'capabilities') {
        entry.capabilities = sanitizeCapabilities(entry.role, msg.capabilities);
        return;
      }

      if (msg.type === 'event') {
        const evt: AgentRuntimeEvent = {
          clientId,
          role: entry.role,
          event: msg.event,
          requestId: msg.requestId,
          queueLength: typeof msg.queueLength === 'number' ? msg.queueLength : undefined,
          state: msg.state,
          outputPath: msg.outputPath,
          detail: msg.detail,
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
        };
        lastEvent = evt;
        if (typeof msg.queueLength === 'number') {
          queueLength = Math.max(0, msg.queueLength);
        }
        if (msg.state && VALID_SEMANTIC_STATES.has(msg.state)) {
          currentState = msg.state;
        }
        if (msg.event === 'started' && msg.requestId) {
          activeRequestId = msg.requestId;
        } else if (
          (msg.event === 'done' || msg.event === 'interrupted' || msg.event === 'error') &&
          (!msg.requestId || activeRequestId === msg.requestId)
        ) {
          activeRequestId = null;
        }
      }
    });

    const cleanup = () => {
      clients.delete(clientId);
      reconcilePrimary();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    return clientId;
  }

  async function handleExportUpload(
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL
  ): Promise<void> {
    const rawPath = parsedUrl.searchParams.get('path') ?? '';
    let absTarget: string;
    try {
      absTarget = resolveSafeExportPath(projectRoot, rawPath);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid export path',
      });
      return;
    }

    mkdirSync(path.dirname(absTarget), { recursive: true });
    const tmpTarget = `${absTarget}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    let bytesWritten = 0;
    let aborted = false;

    await new Promise<void>((resolve) => {
      const wsStream = createWriteStream(tmpTarget);

      const fail = async (status: number, message: string) => {
        if (aborted) return;
        aborted = true;
        wsStream.destroy();
        try {
          await unlink(tmpTarget);
        } catch {
          // ignore cleanup failure
        }
        sendJson(res, status, { ok: false, error: message });
        resolve();
      };

      req.on('data', (chunk: Buffer | string) => {
        if (aborted) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        bytesWritten += buf.length;
        if (bytesWritten > maxExportBytes) {
          void fail(413, `Export exceeds maximum allowed size (${maxExportBytes} bytes)`);
          return;
        }
        wsStream.write(buf);
      });

      req.on('end', () => {
        if (aborted) return;
        wsStream.end(async () => {
          if (aborted) return;
          try {
            await rename(tmpTarget, absTarget);
            const relOutput = path.relative(projectRoot, absTarget).replace(/\\/g, '/');
            sendJson(res, 200, {
              ok: true,
              outputPath: relOutput,
              bytes: bytesWritten,
            });
          } catch (err) {
            try {
              await unlink(tmpTarget);
            } catch {
              // ignore
            }
            sendJson(res, 500, {
              ok: false,
              error: err instanceof Error ? err.message : 'Failed to finalize export file',
            });
          }
          resolve();
        });
      });

      req.on('error', () => {
        void fail(400, 'Upload stream interrupted');
      });
      wsStream.on('error', (err) => {
        void fail(500, err.message);
      });
    });
  }

  function handleAudioStream(
    req: IncomingMessage,
    res: ServerResponse,
    relAudioPath: string
  ): void {
    let decodedRel: string;
    try {
      decodedRel = decodeURIComponent(relAudioPath);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid URL encoding in audio path' });
      return;
    }

    let absFile: string;
    try {
      absFile = resolveSafeAudioPath(projectRoot, decodedRel);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid audio path',
      });
      return;
    }

    if (!existsSync(absFile)) {
      sendJson(res, 404, { ok: false, error: 'Audio file not found' });
      return;
    }

    const stat = statSync(absFile);
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: 'Audio path is not a file' });
      return;
    }

    const ext = path.extname(absFile).toLowerCase();
    const mime = AUDIO_MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const rangeHeader = req.headers.range;

    res.setHeader('Content-Type', mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');

    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
      const [startStr, endStr] = rangeHeader.replace(/^bytes=/, '').split('-');
      const start = startStr ? Number.parseInt(startStr, 10) : 0;
      const end = endStr ? Number.parseInt(endStr, 10) : stat.size - 1;
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end >= stat.size ||
        start > end
      ) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.end();
        return;
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      createReadStream(absFile, { start, end }).pipe(res);
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Length', String(stat.size));
    createReadStream(absFile).pipe(res);
  }

  /**
   * Resolve the target audience, validate export paths and fan one perform request out
   * to the connected clients. Shared by `POST /api/agent/perform` and `POST /api/agent/speak`.
   */
  function dispatchPerform(payload: AgentPerformRequest, res: ServerResponse): void {
    const target: AgentTarget =
      typeof payload.target === 'string' && VALID_TARGETS.has(payload.target as AgentTarget)
        ? (payload.target as AgentTarget)
        : 'primary';
    const mode: AgentPerformMode = payload.mode === 'interrupt' ? 'interrupt' : 'queue';
    const requestId = nextRequestId('perform', payload.requestId);

    // Fail fast on unsafe export paths before dispatching to clients
    if (payload.record?.outputPath !== undefined) {
      try {
        resolveSafeExportPath(projectRoot, String(payload.record.outputPath));
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid record.outputPath',
        });
        return;
      }
    }

    const targets = resolveTargets(target);
    if (targets.length === 0) {
      sendJson(res, 503, {
        ok: false,
        error: 'NO_CONNECTED_CLIENT',
        requestId,
        deliveredTo: 0,
        connectedClients: getStatus().connectedClients,
      });
      return;
    }

    // Guarantee single audio/recording owner even when targeting `'all'` or multiple clients
    const audioOwnerId =
      targets.find((c) => c.clientId === primaryClientId)?.clientId ?? targets[0].clientId;

    let deliveredTo = 0;
    for (const client of targets) {
      const isOwner = client.clientId === audioOwnerId;
      const ok = safeSend(client.ws, {
        type: 'perform',
        requestId,
        mode,
        payload: { ...payload, requestId, mode, target },
        allowAudio: isOwner,
        allowRecord: isOwner && Boolean(payload.record),
      });
      if (ok) deliveredTo += 1;
    }

    sendJson(res, 200, {
      ok: true,
      requestId,
      mode,
      target,
      deliveredTo,
      audioOwnerClientId: audioOwnerId,
    });
  }

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!req.url) return false;
    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith('/api/agent')) {
      return false;
    }

    if (!isAuthorizedLocalRequest(req, allowLan)) {
      sendJson(res, 403, {
        ok: false,
        error: 'FORBIDDEN_NON_LOCAL: Agent driver bridge only accepts loopback requests by default.',
      });
      return true;
    }

    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && (pathname === '/api/agent/status' || pathname === '/api/agent/capabilities')) {
      sendJson(res, 200, getStatus());
      return true;
    }

    if (method === 'GET' && pathname.startsWith('/api/agent/audio/')) {
      const relPath = pathname.slice('/api/agent/audio/'.length);
      handleAudioStream(req, res, relPath);
      return true;
    }

    if (method === 'POST' && pathname === '/api/agent/upload-export') {
      await handleExportUpload(req, res, parsedUrl);
      return true;
    }

    // Sun Conure local TTS bridge: synthesize with the local CosyVoice server, then perform.
    if (method === 'POST' && pathname === '/api/agent/speak') {
      const bodyResult = await readJsonBody(req, maxJsonBytes);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
        return true;
      }

      const body = bodyResult.data as unknown as AgentSpeakRequest;
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        sendJson(res, 400, { ok: false, error: 'Missing required "text" field' });
        return true;
      }

      const ttsBaseUrl = (process.env.SUNCONURE_TTS_URL || 'http://127.0.0.1:8788').replace(
        /\/+$/,
        ''
      );
      const requestId = nextRequestId('speak', body.requestId);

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
            text,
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
          return true;
        }
        ttsRes = (await resp.json()) as typeof ttsRes;
      } catch (err) {
        sendJson(res, 502, {
          ok: false,
          error: `Local TTS server unreachable at ${ttsBaseUrl}. Start it with .\\voice\\start_server.ps1 (${err instanceof Error ? err.message : String(err)})`,
        });
        return true;
      }

      const relAudio =
        typeof ttsRes.relative_audio_path === 'string' ? ttsRes.relative_audio_path : '';
      if (!relAudio) {
        sendJson(res, 502, { ok: false, error: 'TTS server returned no relative_audio_path' });
        return true;
      }

      dispatchPerform(
        {
          requestId,
          target: body.target,
          mode: 'queue',
          characterId: body.characterId,
          expression: body.live2d_expression ?? body.expression,
          props: body.props,
          speech: {
            text:
              typeof ttsRes.viseme_text === 'string' && ttsRes.viseme_text.length > 0
                ? ttsRes.viseme_text
                : text,
            audioUrl: `/api/agent/audio/${relAudio}`,
            durationSec: typeof ttsRes.duration_sec === 'number' ? ttsRes.duration_sec : undefined,
          },
          keyframes: body.keyframes,
          record: body.record,
        },
        res
      );
      return true;
    }

    if (method === 'POST' && pathname === '/api/agent/perform') {
      const bodyResult = await readJsonBody(req, maxJsonBytes);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
        return true;
      }

      dispatchPerform(bodyResult.data as unknown as AgentPerformRequest, res);
      return true;
    }

    if (method === 'POST' && pathname === '/api/agent/state') {
      const bodyResult = await readJsonBody(req, maxJsonBytes);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
        return true;
      }

      const payload = bodyResult.data as unknown as AgentStateRequest;
      if (payload.state !== undefined && !VALID_SEMANTIC_STATES.has(payload.state)) {
        sendJson(res, 400, {
          ok: false,
          error: `Invalid semantic state "${String(payload.state)}"`,
        });
        return true;
      }

      const target: AgentTarget =
        typeof payload.target === 'string' && VALID_TARGETS.has(payload.target as AgentTarget)
          ? (payload.target as AgentTarget)
          : 'all';
      const requestId = nextRequestId('state', payload.requestId);

      if (payload.state) {
        currentState = payload.state;
      }
      cachedStatePatch = {
        ...cachedStatePatch,
        ...payload,
        props: payload.props
          ? { ...(cachedStatePatch?.props ?? {}), ...payload.props }
          : cachedStatePatch?.props,
        requestId,
      };

      const targets = resolveTargets(target);
      let deliveredTo = 0;
      for (const client of targets) {
        if (
          safeSend(client.ws, {
            type: 'state',
            requestId,
            payload: { ...payload, requestId, target },
          })
        ) {
          deliveredTo += 1;
        }
      }

      sendJson(res, 200, {
        ok: true,
        requestId,
        state: currentState,
        target,
        deliveredTo,
      });
      return true;
    }

    if (
      method === 'POST' &&
      (pathname === '/api/agent/interrupt' || pathname === '/api/agent/stop')
    ) {
      const bodyResult = await readJsonBody(req, maxJsonBytes);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
        return true;
      }

      const payload = bodyResult.data as unknown as AgentInterruptRequest;
      const target: AgentTarget =
        typeof payload.target === 'string' && VALID_TARGETS.has(payload.target as AgentTarget)
          ? (payload.target as AgentTarget)
          : 'all';
      const resetState = Boolean(payload.resetState);
      const requestId = nextRequestId('interrupt', payload.requestId);

      activeRequestId = null;
      queueLength = 0;
      if (resetState) {
        currentState = 'idle';
        cachedStatePatch = null;
      }

      const targets = resolveTargets(target);
      let deliveredTo = 0;
      for (const client of targets) {
        if (
          safeSend(client.ws, {
            type: 'interrupt',
            requestId,
            resetState,
          })
        ) {
          deliveredTo += 1;
        }
      }

      sendJson(res, 200, {
        ok: true,
        requestId,
        target,
        resetState,
        deliveredTo,
      });
      return true;
    }

    sendJson(res, 404, { ok: false, error: `Unknown agent driver endpoint: ${method} ${pathname}` });
    return true;
  }

  async function dispose(): Promise<void> {
    for (const c of clients.values()) {
      try {
        c.ws.close?.();
      } catch {
        // ignore close errors during shutdown
      }
    }
    clients.clear();
    primaryClientId = null;
  }

  return {
    getStatus,
    handleHttpRequest,
    handleWsConnection,
    dispose,
  };
}
