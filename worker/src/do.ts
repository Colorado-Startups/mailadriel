// SPDX-License-Identifier: Apache-2.0
// AssistwenSpire SQLite Durable Object with FTS5, OAuth 2.1 tokens, and WebSocket Hibernation API ($0 no-card tier).

import { durableSql, type DurableStorage, type Sql, type SqlValue } from '../../src/store/sql.ts';
import { migrateSql } from '../../src/store/schema-statements.ts';
import {
  decideApproval,
  enqueueApproval,
  getPersonaProfile,
  listEligibleHandRows,
  listVipContacts,
  threadKeyFor,
  upsertCalendarEvent,
  upsertContact,
  upsertPersonaProfile,
  upsertScrollManifest,
} from '../../src/store/messages.ts';
import { handleMcpRequest } from './mcp.ts';
import { suggestThreeSlots } from '../../src/calendar/chrono.ts';
import { assertAllowedOrigin, refreshAccessToken } from '../../src/providers/pkce.ts';
import {
  GOOGLE_ALLOWED_HOSTS,
  fetchGoogleProfile,
  getGmailMessage,
  listGmailHistory,
  listGmailRecentMessages,
  listGoogleCalendarEvents,
  listGoogleContacts,
} from '../../src/providers/google.ts';
import {
  MS_ALLOWED_HOSTS,
  fetchGraphCalendarView,
  fetchGraphInboxDelta,
} from '../../src/providers/microsoft.ts';
import { addressOf, domainOf, orgDomain } from '../../src/classify/headers.ts';
import { classifySender } from '../../src/classify/sender.ts';
import { MAX_ACTIVE_JOKERS, MIRROR_CHARMS, computeDeckPurity } from '../../src/game/assistwen-model.ts';
import {
  registerDcrClient,
  verifyPkceCodeExchange,
  type AuthCodeRecord,
  type RegisteredClient,
} from './auth.ts';

const MAX_DCR_CLIENTS = 32;
const MAX_BODY_CHARS = 16_384;
const COMPACT_AGE_DAYS = 90;
const EDGE_SYNC_MAX_MESSAGES = 20;
const GITHUB_VAULT_ALLOWED_HOSTS = ['raw.githubusercontent.com', 'api.github.com'] as const;
const VALID_JOKER_IDS = new Set<string>(MIRROR_CHARMS.map((c) => c.id));
const ALLOWED_DECISION_STATES = new Set(['sealed', 'recalled', 'released', 'cancelled']);
const ALLOWED_OAUTH_SCOPES = new Set(['assistwen:read', 'assistwen:propose']);
const DEFAULT_OAUTH_SCOPE = 'assistwen:read assistwen:propose';

function parseValidatedScope(rawScope: string | undefined): string | null {
  if (rawScope === undefined || rawScope.trim() === '') return DEFAULT_OAUTH_SCOPE;
  const parts = rawScope.trim().split(/\s+/);
  const seen = new Set<string>();
  for (const part of parts) {
    if (!ALLOWED_OAUTH_SCOPES.has(part)) return null;
    seen.add(part);
  }
  return Array.from(seen).join(' ');
}

function parseScopeSet(header: string | null): Set<string> {
  if (header === null || header.trim() === '') {
    return new Set(ALLOWED_OAUTH_SCOPES);
  }
  return new Set(header.trim().split(/\s+/).filter(Boolean));
}

function isOwnerRequest(request: Request): boolean {
  return request.headers.get('x-assistwen-owner') === '1';
}

export interface DurableContextLike {
  readonly storage: DurableStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> | T;
  acceptWebSocket?(ws: unknown): void;
  setWebSocketAutoResponse?(pair: unknown): void;
  getWebSockets?(): unknown[];
}

export interface WebSocketPairFactory {
  create(): [unknown, unknown];
  createUpgradeResponse?(client: unknown): Response;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' },
  });
}

function normalizeUtcIso(raw: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new Error('Invalid timestamp');
  return d.toISOString();
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderAuthorizeHtml(params: {
  readonly clientName: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: string;
  readonly state: string;
  readonly scope: string;
}): Response {
  const redirectOrigin = new URL(params.redirectUri).origin;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize Assistwen MCP Client</title>
</head>
<body>
  <main>
    <h1>Authorize Assistwen MCP Access</h1>
    <p>Client: <strong>${escapeHtml(params.clientName)}</strong></p>
    <p>Redirect URI: <code>${escapeHtml(params.redirectUri)}</code></p>
    <p>Requested Scope: <code>${escapeHtml(params.scope)}</code></p>
    <form method="POST" action="/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}">
      <input type="hidden" name="state" value="${escapeHtml(params.state)}">
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}">
      <label for="owner_token">Owner Token</label>
      <input id="owner_token" type="password" name="owner_token" required autocomplete="off">
      <button type="submit">Authorize</button>
    </form>
  </main>
</body>
</html>
`;
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    },
  });
}

export interface WorkerEnvSecrets {
  readonly GOOGLE_CLIENT_SECRET?: string;
  readonly GOOGLE_REFRESH_TOKEN?: string;
  readonly MICROSOFT_CLIENT_SECRET?: string;
  readonly MICROSOFT_REFRESH_TOKEN?: string;
  readonly GITHUB_VAULT_TOKEN?: string;
  readonly fetchFn?: typeof fetch;
}

interface ProviderSyncConfig {
  provider?: 'google' | 'microsoft';
  accountId?: string;
  address?: string;
  clientId?: string;
  tokenUrl?: string;
  historyId?: string;
  deltaLink?: string;
  pendingMessageIds?: string[];
  maxMessages?: number;
}

interface GitHubVaultConfig {
  repo?: string;
  branch?: string;
  styleUrl?: string;
  initiativesUrl?: string;
}

const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SECRET_CONFIG_KEYS = new Set([
  'clientSecret',
  'refreshToken',
  'githubToken',
  'token',
  'accessToken',
]);

function validateGitHubRepo(repo: string): string {
  const clean = repo.trim();
  if (!GITHUB_REPO_RE.test(clean) || clean.includes('..')) {
    throw new Error('Invalid GitHub repo format');
  }
  return clean;
}

function validateGitHubBranch(branch: string): string {
  const clean = branch.trim();
  if (
    !clean ||
    !GITHUB_BRANCH_RE.test(clean) ||
    clean.includes('..') ||
    clean.startsWith('/') ||
    clean.endsWith('/') ||
    clean.includes('//')
  ) {
    throw new Error('Invalid GitHub branch format');
  }
  return clean;
}

function parseStrictIsoDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(trimmed)) {
    return null;
  }
  return trimmed;
}

export class AssistwenSpire {
  readonly sql: Sql;
  private readonly ctx: DurableContextLike;
  private readonly env: WorkerEnvSecrets;
  private readonly wsFactory?: WebSocketPairFactory;
  private readonly fetchFn: typeof fetch;
  private accessTokenCache: { provider: string; token: string; expiresAtMs: number } | null = null;

  constructor(
    ctx: DurableContextLike,
    env: unknown = {},
    wsFactory?: WebSocketPairFactory,
    fetchFn?: typeof fetch,
  ) {
    this.ctx = ctx;
    this.env = env && typeof env === 'object' ? (env as WorkerEnvSecrets) : {};
    this.wsFactory = wsFactory;
    this.fetchFn = fetchFn ?? this.env.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.sql = durableSql(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      migrateSql(this.sql);
      this.sql.run(
        `INSERT INTO game_profile (id, clarity_xp, rank_key, streak_days, accuracy_shield, charms_json, culls_count, updated_at)
         VALUES (1, 0, 'dawnlight', 1, 1, '["dawn_shield"]', 0, ?)
         ON CONFLICT (id) DO NOTHING`,
        new Date().toISOString(),
      );
    });
    if (
      typeof ctx.setWebSocketAutoResponse === 'function' &&
      typeof (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] === 'function'
    ) {
      const PairCtor = (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] as new (
        req: string,
        res: string,
      ) => unknown;
      ctx.setWebSocketAutoResponse(new PairCtor('ping', 'pong'));
    }
  }

  /** Stores a dynamically registered OAuth 2.1 client capped at MAX_DCR_CLIENTS (FIFO eviction via rowid). */
  saveDcrClient(client: RegisteredClient): void {
    this.sql.transaction(() => {
      const existing = this.sql.all<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'oauth_client:%' ORDER BY rowid ASC");
      while (existing.length >= MAX_DCR_CLIENTS) {
        const oldest = existing.shift();
        if (oldest) this.sql.run('DELETE FROM meta WHERE key = ?', oldest.key);
      }
      this.sql.run(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        `oauth_client:${client.clientId}`,
        JSON.stringify(client),
      );
    });
  }

  getDcrClient(clientId: string): RegisteredClient | null {
    const row = this.sql.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', `oauth_client:${clientId}`)[0];
    return row ? (JSON.parse(row.value) as RegisteredClient) : null;
  }

  issueAuthCode(rec: AuthCodeRecord): void {
    this.sql.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      `oauth_code:${rec.code}`,
      JSON.stringify(rec),
    );
  }

  consumeAuthCode(code: string): AuthCodeRecord | null {
    const key = `oauth_code:${code}`;
    return this.sql.transaction(() => {
      const row = this.sql.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0];
      if (!row) return null;
      this.sql.run('DELETE FROM meta WHERE key = ?', key);
      return JSON.parse(row.value) as AuthCodeRecord;
    });
  }

  issueAccessToken(scope: string, ttlSec = 3600): string {
    const rand = new Uint8Array(24);
    crypto.getRandomValues(rand);
    const token = 'ast_' + Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
    this.sql.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      `oauth_token:${token}`,
      JSON.stringify({ scope, expiresAtMs: Date.now() + ttlSec * 1000 }),
    );
    return token;
  }

  verifyAccessToken(token: string): { readonly valid: true; readonly scope: string } | { readonly valid: false } {
    const key = `oauth_token:${token}`;
    const row = this.sql.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0];
    if (!row) return { valid: false };
    const parsed = JSON.parse(row.value) as { scope?: string; expiresAtMs?: number };
    if (!parsed.expiresAtMs || Date.now() > parsed.expiresAtMs) {
      this.sql.run('DELETE FROM meta WHERE key = ?', key);
      return { valid: false };
    }
    return { valid: true, scope: parsed.scope?.trim() || 'assistwen:read' };
  }

  private readMetaJson<T>(key: string): T | null {
    const row = this.sql.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0];
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  private writeMetaJson(key: string, value: unknown): void {
    this.sql.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      JSON.stringify(value),
    );
  }

  private compactOldMessages(nowMs = Date.now()): void {
    const cutoffIso = new Date(nowMs - COMPACT_AGE_DAYS * 86_400_000).toISOString();
    this.sql.run(
      'UPDATE messages SET body_text = substr(body_text, 1, 500) WHERE date < ? AND length(body_text) > 500',
      cutoffIso,
    );
  }

  private archiveRowsWhere(whereSql: string, ...params: SqlValue[]): void {
    this.sql.run(
      `UPDATE messages SET folder = 'Archive'
       WHERE ${whereSql}
         AND folder NOT IN ('Archive', 'Records')
         AND folder NOT LIKE 'Archive#%'
         AND NOT EXISTS (
           SELECT 1 FROM messages existing
           WHERE existing.account_id = messages.account_id
             AND existing.message_id = messages.message_id
             AND existing.folder = 'Archive'
         )
         AND id = (
           SELECT MIN(pick.id) FROM messages pick
           WHERE pick.account_id = messages.account_id
             AND pick.message_id = messages.message_id
             AND pick.folder NOT IN ('Archive', 'Records')
             AND pick.folder NOT LIKE 'Archive#%'
         )`,
      ...params,
    );
    this.sql.run(
      `UPDATE messages SET folder = 'Archive#' || id
       WHERE ${whereSql}
         AND folder NOT IN ('Archive', 'Records')
         AND folder NOT LIKE 'Archive#%'`,
      ...params,
    );
  }

  private syncMessagesBatch(accountId: string, rawMessages: unknown): { readonly count: number; readonly candidateIds: string[] } {
    if (!Array.isArray(rawMessages)) return { count: 0, candidateIds: [] };
    let count = 0;
    const candidateIds: string[] = [];
    for (const raw of rawMessages) {
      if (!raw || typeof raw !== 'object') continue;
      const m = raw as Record<string, unknown>;
      const messageId = String(m['messageId'] ?? '');
      if (!messageId) continue;
      const subject = String(m['subject'] ?? '');
      const threadKey = threadKeyFor(
        typeof m['threadKey'] === 'string' && m['threadKey'].trim() ? m['threadKey'] : subject,
      );
      const rawBody = typeof m['bodyText'] === 'string' ? m['bodyText'] : null;
      const bodyText = rawBody !== null && rawBody.length > MAX_BODY_CHARS
        ? rawBody.slice(0, MAX_BODY_CHARS)
        : rawBody;
      const folder = String(m['folder'] ?? 'INBOX');
      const isFromOwner = m['isFromOwner'] ? 1 : 0;
      this.sql.run(
        `INSERT INTO messages (
          account_id, message_id, thread_key, from_addr, to_addrs, subject, date, folder,
          is_from_owner, body_text, attachment_names, sender_class
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, message_id, folder) DO UPDATE SET
          sender_class = COALESCE(excluded.sender_class, messages.sender_class),
          body_text = COALESCE(excluded.body_text, messages.body_text)`,
        accountId,
        messageId,
        threadKey,
        String(m['fromAddr'] ?? ''),
        JSON.stringify(Array.isArray(m['toAddrs']) ? m['toAddrs'] : []),
        subject,
        typeof m['date'] === 'string' ? normalizeUtcIso(m['date']) : new Date().toISOString(),
        folder,
        isFromOwner,
        bodyText,
        JSON.stringify(Array.isArray(m['attachmentNames']) ? m['attachmentNames'] : []),
        typeof m['senderClass'] === 'string' ? m['senderClass'] : null,
      );
      if (
        isFromOwner === 0 &&
        folder !== 'Archive' &&
        folder !== 'Records' &&
        !folder.startsWith('Archive#') &&
        !messageId.startsWith('<uid-')
      ) {
        candidateIds.push(messageId);
      }
      count += 1;
    }
    return { count, candidateIds };
  }

  private reconcileLegacyPrimaryAndSample(
    accountId: string,
    address: string,
    provider: string,
    candidateIds: readonly string[],
    rawRemovedIds: unknown,
    reconcileLegacy: boolean,
  ): void {
    if (accountId === 'primary' || accountId.startsWith('sample-')) return;
    const survivingEligible = candidateIds.filter((id) =>
      this.sql.all<{ id: number }>(
        `SELECT id FROM messages
         WHERE account_id = ? AND message_id = ?
           AND is_from_owner = 0
           AND folder NOT IN ('Archive', 'Records')
           AND folder NOT LIKE 'Archive#%'
         LIMIT 1`,
        accountId,
        id,
      ).length > 0,
    );
    if (survivingEligible.length > 0) {
      this.archiveRowsWhere("account_id LIKE 'sample-%'");
    }
    if (!reconcileLegacy) return;
    const removedToReconcile = Array.isArray(rawRemovedIds)
      ? rawRemovedIds
          .filter((r): r is string => typeof r === 'string' && Boolean(r.trim()) && !r.trim().startsWith('<uid-'))
          .map((r) => r.trim())
      : [];
    const idsToArchive = [...survivingEligible, ...removedToReconcile];
    if (idsToArchive.length === 0) return;
    const primaryMatches = this.sql.all<{ id: string }>(
      `SELECT id FROM accounts
       WHERE id = 'primary' AND kind = ? AND (lower(address) = 'owner@example.com' OR lower(address) = lower(?))
       LIMIT 1`,
      provider,
      address,
    );
    if (primaryMatches.length === 0) return;
    for (const id of idsToArchive) {
      this.archiveRowsWhere('account_id = ? AND message_id = ?', 'primary', id);
    }
  }

  private syncRemovedMessages(accountId: string, removedIds: unknown): void {
    if (!Array.isArray(removedIds)) return;
    for (const rawId of removedIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      this.archiveRowsWhere('account_id = ? AND message_id = ?', accountId, rawId.trim());
    }
  }

  private syncEventsBatch(
    accountId: string,
    rawEvents: unknown,
    calWin: unknown,
    defaultProvider: string,
  ): number {
    let count = 0;
    const seenEventUids = new Set<string>();
    if (Array.isArray(rawEvents)) {
      for (const raw of rawEvents) {
        if (!raw || typeof raw !== 'object') continue;
        const ev = raw as Record<string, unknown>;
        if (!ev['eventUid'] || !ev['startAt'] || !ev['endAt']) continue;
        const eventUid = String(ev['eventUid']);
        seenEventUids.add(eventUid);
        upsertCalendarEvent(this.sql, {
          accountId,
          provider: (ev['provider'] as 'google' | 'microsoft' | 'icloud') ?? 'google',
          eventUid,
          title: String(ev['title'] ?? 'Busy'),
          startAt: normalizeUtcIso(String(ev['startAt'])),
          endAt: normalizeUtcIso(String(ev['endAt'])),
          tz: typeof ev['tz'] === 'string' ? ev['tz'] : 'UTC',
          ...(typeof ev['busyStatus'] === 'string' ? { busyStatus: ev['busyStatus'] } : {}),
        });
        count += 1;
      }
    }
    if (calWin && typeof calWin === 'object' && !Array.isArray(calWin)) {
      this.cancelMissingWindowEvents(accountId, calWin as Record<string, unknown>, defaultProvider, seenEventUids);
    }
    return count;
  }

  private cancelMissingWindowEvents(
    accountId: string,
    w: Record<string, unknown>,
    defaultProvider: string,
    seenEventUids: ReadonlySet<string>,
  ): void {
    if (typeof w['startAt'] !== 'string' || typeof w['endAt'] !== 'string') return;
    const winProvider = typeof w['provider'] === 'string' ? w['provider'] : defaultProvider;
    const existing = this.sql.all<{ event_uid: string }>(
      `SELECT event_uid FROM calendar_events
       WHERE account_id = ? AND provider = ? AND end_at > ? AND start_at < ? AND busy_status != 'cancelled'`,
      accountId,
      winProvider,
      normalizeUtcIso(w['startAt']),
      normalizeUtcIso(w['endAt']),
    );
    const nowStamp = new Date().toISOString();
    for (const row of existing) {
      if (!seenEventUids.has(row.event_uid)) {
        this.sql.run(
          `UPDATE calendar_events SET busy_status = 'cancelled', updated_at = ?
           WHERE account_id = ? AND provider = ? AND event_uid = ?`,
          nowStamp,
          accountId,
          winProvider,
          row.event_uid,
        );
      }
    }
  }

  private syncScrollsBatch(accountId: string, rawScrolls: unknown): number {
    if (!Array.isArray(rawScrolls)) return 0;
    let count = 0;
    for (const raw of rawScrolls) {
      if (!raw || typeof raw !== 'object') continue;
      const sc = raw as Record<string, unknown>;
      if (!sc['fileId'] || !sc['name']) continue;
      upsertScrollManifest(this.sql, {
        accountId,
        provider: (sc['provider'] as 'google' | 'onedrive' | 'icloud' | 'local') ?? 'google',
        fileId: String(sc['fileId']),
        name: String(sc['name']),
        mimeType: String(sc['mimeType'] ?? 'application/octet-stream'),
        sizeBytes: typeof sc['sizeBytes'] === 'number' ? sc['sizeBytes'] : 0,
        modifiedAt: typeof sc['modifiedAt'] === 'string' ? normalizeUtcIso(sc['modifiedAt']) : new Date().toISOString(),
        sharedExternal: Boolean(sc['sharedExternal']),
      });
      count += 1;
    }
    return count;
  }

  private syncContactsBatch(defaultProvider: string, rawContacts: unknown): number {
    if (!Array.isArray(rawContacts)) return 0;
    let count = 0;
    for (const raw of rawContacts) {
      if (!raw || typeof raw !== 'object') continue;
      const c = raw as Record<string, unknown>;
      const email = typeof c['email'] === 'string' ? c['email'].trim().toLowerCase() : '';
      if (!email || !email.includes('@')) continue;
      const explicitDomain = typeof c['orgDomain'] === 'string' ? c['orgDomain'].trim().toLowerCase() : '';
      upsertContact(this.sql, {
        email,
        name: typeof c['name'] === 'string' ? c['name'] : null,
        orgDomain: explicitDomain || orgDomain(domainOf(email)),
        vipTier: typeof c['vipTier'] === 'number' ? c['vipTier'] : 1,
        ...(typeof c['responseSlaHours'] === 'number' ? { responseSlaHours: c['responseSlaHours'] } : {}),
        ...(typeof c['threadCount'] === 'number' ? { threadCount: c['threadCount'] } : {}),
        ...(typeof c['lastContactAt'] === 'string' ? { lastContactAt: c['lastContactAt'] } : {}),
        provider: typeof c['provider'] === 'string' ? c['provider'] : defaultProvider,
        ...(typeof c['notes'] === 'string' ? { notes: c['notes'] } : {}),
      });
      count += 1;
    }
    return count;
  }

  private applySyncBatch(payload: Record<string, unknown>): {
    readonly syncedMessages: number;
    readonly syncedEvents: number;
    readonly syncedScrolls: number;
    readonly syncedContacts: number;
  } {
    const accountId = typeof payload['accountId'] === 'string' && payload['accountId'] ? payload['accountId'] : 'primary';
    const address = typeof payload['address'] === 'string' ? payload['address'] : 'owner@example.com';
    const provider = typeof payload['provider'] === 'string' ? payload['provider'] : 'google';

    let syncedMessages = 0;
    let syncedEvents = 0;
    let syncedScrolls = 0;
    let syncedContacts = 0;

    this.sql.transaction(() => {
      this.sql.run(
        `INSERT INTO accounts (id, address, kind, last_sync_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET address = excluded.address, last_sync_at = excluded.last_sync_at`,
        accountId,
        address,
        provider,
        new Date().toISOString(),
      );
      const msgBatch = this.syncMessagesBatch(accountId, payload['messages']);
      syncedMessages = msgBatch.count;
      this.syncRemovedMessages(accountId, payload['removedMessageIds']);
      this.reconcileLegacyPrimaryAndSample(
        accountId,
        address,
        provider,
        msgBatch.candidateIds,
        payload['removedMessageIds'],
        payload['reconcileLegacy'] === true,
      );
      syncedEvents = this.syncEventsBatch(accountId, payload['events'], payload['calendarSyncWindow'], provider);
      syncedScrolls = this.syncScrollsBatch(accountId, payload['scrolls']);
      syncedContacts = this.syncContactsBatch(provider, payload['contacts']);
      this.compactOldMessages();
    });

    return { syncedMessages, syncedEvents, syncedScrolls, syncedContacts };
  }

  private async fetchVaultFile(url: string, token?: string): Promise<{ readonly status: number; readonly text: string | null }> {
    assertAllowedOrigin(url, GITHUB_VAULT_ALLOWED_HOSTS);
    const headers: Record<string, string> = { 'user-agent': 'assistwen-spire' };
    if (token?.trim()) {
      headers['authorization'] = `Bearer ${token.trim()}`;
    }
    const res = await this.fetchFn(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return { status: 404, text: null };
    if (!res.ok) throw new Error(`GitHub Vault fetch failed (HTTP ${res.status})`);
    return { status: res.status, text: await res.text() };
  }

  private async syncGitHubVaultPersona(): Promise<boolean> {
    const cfg = this.readMetaJson<GitHubVaultConfig>('github_vault_config');
    if (!cfg) return false;
    const branch = cfg.branch?.trim() ? validateGitHubBranch(cfg.branch) : 'main';
    const cleanRepo = cfg.repo?.trim() ? validateGitHubRepo(cfg.repo) : '';
    const encodedBranch = branch.split('/').map((part) => encodeURIComponent(part)).join('/');
    const styleUrl = cfg.styleUrl?.trim()
      || (cleanRepo ? `https://raw.githubusercontent.com/${cleanRepo}/${encodedBranch}/STYLE.md` : '');
    const fallbackStyleUrl = !cfg.styleUrl?.trim() && cleanRepo
      ? `https://raw.githubusercontent.com/${cleanRepo}/${encodedBranch}/style.md`
      : '';
    const initiativesUrl = cfg.initiativesUrl?.trim()
      || (cleanRepo ? `https://raw.githubusercontent.com/${cleanRepo}/${encodedBranch}/initiatives.md` : '');

    if (!styleUrl && !initiativesUrl) return false;

    const vaultToken = this.env.GITHUB_VAULT_TOKEN?.trim() || undefined;
    let styleMd: string | undefined;
    let initiativesMd: string | undefined;

    if (styleUrl) {
      const first = await this.fetchVaultFile(styleUrl, vaultToken);
      if (first.text !== null) {
        styleMd = first.text;
      } else if (fallbackStyleUrl) {
        const second = await this.fetchVaultFile(fallbackStyleUrl, vaultToken);
        if (second.text !== null) styleMd = second.text;
      }
    }
    if (initiativesUrl) {
      const initRes = await this.fetchVaultFile(initiativesUrl, vaultToken);
      if (initRes.text !== null) initiativesMd = initRes.text;
    }

    if (styleMd === undefined && initiativesMd === undefined) return false;
    upsertPersonaProfile(this.sql, {
      ...(styleMd !== undefined ? { styleMd } : {}),
      ...(initiativesMd !== undefined ? { initiativesMd } : {}),
    });
    return true;
  }

  private async resolveEdgeBearer(cfg: ProviderSyncConfig, provider: 'google' | 'microsoft'): Promise<string> {
    const cachedValid =
      this.accessTokenCache !== null &&
      this.accessTokenCache.provider === provider &&
      Date.now() < this.accessTokenCache.expiresAtMs - 60_000;
    if (cachedValid) return this.accessTokenCache!.token;

    const refreshToken = (
      provider === 'microsoft' ? this.env.MICROSOFT_REFRESH_TOKEN : this.env.GOOGLE_REFRESH_TOKEN
    )?.trim() ?? '';
    if (!refreshToken || !cfg.clientId?.trim()) return '';

    const clientSecret = (
      provider === 'microsoft' ? this.env.MICROSOFT_CLIENT_SECRET : this.env.GOOGLE_CLIENT_SECRET
    )?.trim() || undefined;
    const refreshed = await refreshAccessToken(this.fetchFn, {
      tokenUrl:
        cfg.tokenUrl?.trim() ||
        (provider === 'microsoft'
          ? 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
          : 'https://oauth2.googleapis.com/token'),
      allowedHosts: provider === 'microsoft' ? MS_ALLOWED_HOSTS : GOOGLE_ALLOWED_HOSTS,
      clientId: cfg.clientId.trim(),
      ...(clientSecret ? { clientSecret } : {}),
      refreshToken,
    });
    this.accessTokenCache = {
      provider,
      token: refreshed.accessToken,
      expiresAtMs: Date.now() + refreshed.expiresIn * 1000,
    };
    return refreshed.accessToken;
  }

  private async runMicrosoftEdgeSync(
    cfg: ProviderSyncConfig,
    bearer: string,
    accountId: string,
    address: string,
    maxMessages: number,
    nowIso: string,
    weekAheadIso: string,
    personaSynced: boolean,
  ): Promise<Record<string, unknown>> {
    const delta = await fetchGraphInboxDelta(this.fetchFn, bearer, cfg.deltaLink, maxMessages);
    const removedMessageIds = delta.messages.filter((m) => m.removed && m.id).map((m) => m.id);
    const messages = delta.messages
      .filter((m) => !m.removed)
      .map((m) => ({
        messageId: m.id,
        threadKey: m.conversationId || m.subject,
        fromAddr: m.fromAddr,
        toAddrs: m.toAddrs,
        subject: m.subject,
        date: m.receivedDateTime,
        folder: 'INBOX',
        isFromOwner: address ? m.fromAddr.toLowerCase() === address : false,
        bodyText: m.bodyPreview,
      }));
    let events: Array<Record<string, unknown>> = [];
    let calendarSynced = false;
    try {
      const cal = await fetchGraphCalendarView(this.fetchFn, bearer, nowIso, weekAheadIso);
      calendarSynced = cal.length <= 20;
      events = cal.slice(0, 20).map((ev) => ({
        eventUid: ev.uid,
        provider: 'microsoft',
        title: ev.subject,
        startAt: ev.startAt,
        endAt: ev.endAt,
        tz: ev.tz,
        busyStatus: ev.busyStatus,
      }));
    } catch (err) {
      if (!/HTTP (403|404)/.test((err as Error).message)) throw err;
    }
    const batch = this.applySyncBatch({
      accountId,
      address,
      provider: 'microsoft',
      reconcileLegacy: true,
      messages,
      removedMessageIds,
      events,
      ...(calendarSynced ? { calendarSyncWindow: { provider: 'microsoft', startAt: nowIso, endAt: weekAheadIso } } : {}),
    });
    if (delta.deltaLink) {
      cfg.deltaLink = delta.deltaLink;
      this.writeMetaJson('provider_sync_config', cfg);
    }
    return { ok: true, provider: 'microsoft', ...batch, ...(personaSynced ? { personaSynced: true } : {}) };
  }

  private async fetchGmailMessagesByIds(
    bearer: string,
    ids: readonly string[],
  ): Promise<Awaited<ReturnType<typeof listGmailRecentMessages>>> {
    const out: Awaited<ReturnType<typeof listGmailRecentMessages>> = [];
    for (const id of ids) {
      try {
        out.push(await getGmailMessage(this.fetchFn, bearer, id));
      } catch (err) {
        if (!/HTTP 404/.test((err as Error).message)) throw err;
      }
    }
    return out;
  }

  private async fetchGoogleFallbackMessages(
    cfg: ProviderSyncConfig,
    bearer: string,
    maxMessages: number,
    initialAddress: string,
  ): Promise<{
    rawMessages: Awaited<ReturnType<typeof listGmailRecentMessages>>;
    address: string;
    nextHistoryId: string | undefined;
  }> {
    const rawMessages = await listGmailRecentMessages(this.fetchFn, bearer, maxMessages);
    let address = initialAddress;
    let nextHistoryId: string | undefined;
    try {
      const profile = await fetchGoogleProfile(this.fetchFn, bearer);
      if (!cfg.address && profile.emailAddress) address = profile.emailAddress;
      if (profile.historyId) nextHistoryId = profile.historyId;
    } catch (err) {
      if (!/HTTP (403|404)/.test((err as Error).message)) throw err;
    }
    return { rawMessages, address, nextHistoryId };
  }

  private async fetchGmailBatchWithCursor(
    cfg: ProviderSyncConfig,
    bearer: string,
    maxMessages: number,
    initialAddress: string,
  ): Promise<{
    rawMessages: Awaited<ReturnType<typeof listGmailRecentMessages>>;
    address: string;
    nextHistoryId: string | undefined;
    nextPendingIds: string[];
  }> {
    const queuedIds = Array.isArray(cfg.pendingMessageIds)
      ? cfg.pendingMessageIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
      : [];
    const currentHistoryId = cfg.historyId?.trim() || undefined;

    if (queuedIds.length > 0) {
      const rawMessages = await this.fetchGmailMessagesByIds(bearer, queuedIds.slice(0, maxMessages));
      return { rawMessages, address: initialAddress, nextHistoryId: currentHistoryId, nextPendingIds: queuedIds.slice(maxMessages) };
    }
    if (currentHistoryId) {
      try {
        const hist = await listGmailHistory(this.fetchFn, bearer, currentHistoryId);
        const rawMessages = await this.fetchGmailMessagesByIds(bearer, hist.messageIds.slice(0, maxMessages));
        return {
          rawMessages,
          address: initialAddress,
          nextHistoryId: hist.nextHistoryId,
          nextPendingIds: hist.messageIds.slice(maxMessages),
        };
      } catch (err) {
        if (!/HTTP 404/.test((err as Error).message)) throw err;
      }
    }
    const fallback = await this.fetchGoogleFallbackMessages(cfg, bearer, maxMessages, initialAddress);
    return { ...fallback, nextPendingIds: [] };
  }

  private mapGoogleRawMessages(
    rawMessages: Awaited<ReturnType<typeof listGmailRecentMessages>>,
    address: string,
    maxMessages: number,
  ): Array<Record<string, unknown>> {
    const ownerAddrs = address ? [address] : [];
    return rawMessages.slice(0, maxMessages).map((m) => {
      const cleanFrom = addressOf(m.fromAddr);
      const headers: Record<string, string> = {
        to: m.toAddrs.join(', '),
        ...(m.listUnsubscribe ? { 'list-unsubscribe': m.listUnsubscribe } : {}),
        ...(m.listUnsubscribePost ? { 'list-unsubscribe-post': m.listUnsubscribePost } : {}),
        ...(m.listId ? { 'list-id': m.listId } : {}),
      };
      return {
        messageId: m.id,
        threadKey: m.subject || m.threadId,
        fromAddr: cleanFrom || m.fromAddr,
        toAddrs: m.toAddrs,
        subject: m.subject,
        date: m.date,
        folder: 'INBOX',
        isFromOwner: ownerAddrs.includes(cleanFrom),
        bodyText: m.bodyText,
        attachmentNames: m.attachmentNames,
        senderClass: classifySender({ headers, subject: m.subject, fromAddr: cleanFrom, ownAddresses: ownerAddrs }),
      };
    });
  }

  private async fetchGoogleAuxData(
    bearer: string,
    nowIso: string,
    weekAheadIso: string,
  ): Promise<{ events: Array<Record<string, unknown>>; calendarSynced: boolean; contacts: Array<Record<string, unknown>> }> {
    let events: Array<Record<string, unknown>> = [];
    let calendarSynced = false;
    try {
      const calEvents = await listGoogleCalendarEvents(this.fetchFn, bearer, nowIso, weekAheadIso, { maxResults: 20 });
      calendarSynced = calEvents.length < 20;
      events = calEvents.map((ev) => ({
        eventUid: ev.eventUid, provider: 'google', title: ev.title, startAt: ev.startAt, endAt: ev.endAt, tz: ev.tz, busyStatus: ev.busyStatus,
      }));
    } catch (err) {
      if (!/HTTP (403|404)/.test((err as Error).message)) throw err;
    }

    let contacts: Array<Record<string, unknown>> = [];
    try {
      const googleContacts = await listGoogleContacts(this.fetchFn, bearer, 20);
      contacts = googleContacts.map((c) => ({
        email: c.email, name: c.name, orgDomain: c.orgDomain, vipTier: c.vipTier, provider: 'google', ...(c.notes ? { notes: c.notes } : {}),
      }));
    } catch (err) {
      if (!/HTTP (403|404)/.test((err as Error).message)) throw err;
    }
    return { events, calendarSynced, contacts };
  }

  private async runGoogleEdgeSync(
    cfg: ProviderSyncConfig,
    bearer: string,
    accountId: string,
    initialAddress: string,
    maxMessages: number,
    nowIso: string,
    weekAheadIso: string,
    personaSynced: boolean,
  ): Promise<Record<string, unknown>> {
    const fetched = await this.fetchGmailBatchWithCursor(cfg, bearer, maxMessages, initialAddress);
    const messages = this.mapGoogleRawMessages(fetched.rawMessages, fetched.address, maxMessages);
    const { events, calendarSynced, contacts } = await this.fetchGoogleAuxData(bearer, nowIso, weekAheadIso);

    const batch = this.applySyncBatch({
      accountId,
      address: fetched.address,
      provider: 'google',
      reconcileLegacy: true,
      messages,
      events,
      contacts,
      ...(calendarSynced ? { calendarSyncWindow: { provider: 'google', startAt: nowIso, endAt: weekAheadIso } } : {}),
    });

    const updatedCfg: ProviderSyncConfig = { ...cfg, address: fetched.address };
    if (fetched.nextHistoryId) updatedCfg.historyId = fetched.nextHistoryId;
    else delete updatedCfg.historyId;
    if (fetched.nextPendingIds.length > 0) updatedCfg.pendingMessageIds = fetched.nextPendingIds;
    else delete updatedCfg.pendingMessageIds;
    this.writeMetaJson('provider_sync_config', updatedCfg);

    return { ok: true, provider: 'google', ...batch, ...(personaSynced ? { personaSynced: true } : {}) };
  }

  private async runEdgeSync(): Promise<Record<string, unknown>> {
    this.compactOldMessages();
    const personaSynced = await this.syncGitHubVaultPersona();
    const cfg = this.readMetaJson<ProviderSyncConfig>('provider_sync_config');
    if (!cfg) {
      return { ok: true, syncedMessages: 0, skipped: 'no-provider-token', ...(personaSynced ? { personaSynced: true } : {}) };
    }
    const provider = cfg.provider === 'microsoft' ? 'microsoft' : 'google';
    const bearer = await this.resolveEdgeBearer(cfg, provider);
    if (!bearer) {
      return { ok: true, syncedMessages: 0, skipped: 'no-provider-token', ...(personaSynced ? { personaSynced: true } : {}) };
    }
    const maxMessages = Math.min(EDGE_SYNC_MAX_MESSAGES, Math.max(1, Math.trunc(cfg.maxMessages ?? EDGE_SYNC_MAX_MESSAGES)));
    const accountId = cfg.accountId?.trim() || 'primary';
    const address = cfg.address?.trim().toLowerCase() || 'owner@example.com';
    const nowIso = new Date().toISOString();
    const weekAheadIso = new Date(Date.now() + 7 * 86_400_000).toISOString();

    if (provider === 'microsoft') {
      return this.runMicrosoftEdgeSync(cfg, bearer, accountId, address, maxMessages, nowIso, weekAheadIso, personaSynced);
    }
    return this.runGoogleEdgeSync(cfg, bearer, accountId, address, maxMessages, nowIso, weekAheadIso, personaSynced);
  }

  private handleWebSocketUpgrade(u: URL): Response {
    if (u.pathname !== '/link' && u.pathname !== '/link/ws') {
      return json({ error: 'WebSocket upgrades allowed only on authenticated /link' }, 403);
    }
    if (this.wsFactory && typeof this.ctx.acceptWebSocket === 'function') {
      const [client, server] = this.wsFactory.create();
      this.ctx.acceptWebSocket(server);
      if (this.wsFactory.createUpgradeResponse) {
        return this.wsFactory.createUpgradeResponse(client);
      }
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }
    if (typeof (globalThis as Record<string, unknown>)['WebSocketPair'] === 'function') {
      const PairCtor = (globalThis as Record<string, unknown>)['WebSocketPair'] as new () => [unknown, unknown];
      const pair = new PairCtor();
      this.ctx.acceptWebSocket?.(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    return json({ error: 'WebSocketPair unavailable in test runtime' }, 501);
  }

  private async readJsonObject(
    request: Request,
    invalidShapeError: string,
    includeOk = false,
  ): Promise<{ readonly data: Record<string, unknown> } | { readonly error: Response }> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return { error: json(includeOk ? { ok: false, error: 'invalid_json' } : { error: 'invalid_json' }, 400) };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { error: json(includeOk ? { ok: false, error: invalidShapeError } : { error: invalidShapeError }, 400) };
    }
    return { data: body as Record<string, unknown> };
  }

  private async parseFormOrJsonFields(request: Request): Promise<{
    readonly fields: Record<string, string | undefined>;
    readonly isJsonBody: boolean;
  } | null> {
    const ct = (request.headers.get('content-type') ?? '').toLowerCase();
    const raw = await request.text();
    const isJsonBody =
      ct.includes('application/json') ||
      (!ct.includes('application/x-www-form-urlencoded') && raw.trimStart().startsWith('{'));
    try {
      if (isJsonBody) {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        const out = Object.create(null) as Record<string, string | undefined>;
        for (const [k, v] of Object.entries(obj)) {
          out[k] = typeof v === 'string' ? v : undefined;
        }
        return { fields: out, isJsonBody: true };
      }
      const params = new URLSearchParams(raw);
      const out = Object.create(null) as Record<string, string | undefined>;
      for (const [k, v] of params.entries()) {
        if (!Object.hasOwn(out, k)) out[k] = v;
      }
      return { fields: out, isJsonBody: false };
    } catch {
      return null;
    }
  }

  private async handleRegisterRoute(request: Request): Promise<Response> {
    try {
      const client = registerDcrClient(await request.json());
      this.saveDcrClient(client);
      return json({
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: 'none',
      }, 201);
    } catch {
      return json({ error: 'invalid_client_metadata', error_description: 'Invalid OAuth client registration metadata' }, 400);
    }
  }

  private handleOAuthGetAuthorize(u: URL): Response {
    const clientId = u.searchParams.get('client_id') ?? '';
    const redirectUri = u.searchParams.get('redirect_uri') ?? '';
    const codeChallenge = u.searchParams.get('code_challenge') ?? '';
    const codeChallengeMethod = u.searchParams.get('code_challenge_method') ?? 'S256';
    const responseType = u.searchParams.get('response_type');
    const state = u.searchParams.get('state') ?? '';
    const rawScope = u.searchParams.get('scope') ?? undefined;

    const registered = clientId ? this.getDcrClient(clientId) : null;
    if (
      !registered ||
      !redirectUri ||
      !registered.redirectUris.includes(redirectUri) ||
      !codeChallenge ||
      codeChallengeMethod !== 'S256' ||
      (responseType !== null && responseType !== 'code')
    ) {
      return json({ error: 'invalid_request' }, 400);
    }
    const scope = parseValidatedScope(rawScope);
    if (!scope) return json({ error: 'invalid_scope' }, 400);

    return renderAuthorizeHtml({
      clientName: registered.clientName,
      clientId: registered.clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      state,
      scope,
    });
  }

  private async handleOAuthPostAuthorize(request: Request): Promise<Response> {
    const parsed = await this.parseFormOrJsonFields(request);
    if (!parsed) return json({ error: 'invalid_request' }, 400);
    const { fields, isJsonBody } = parsed;
    const clientId = fields['client_id'] ?? fields['clientId'];
    const redirectUri = fields['redirect_uri'] ?? fields['redirectUri'];
    const codeChallenge = fields['code_challenge'] ?? fields['codeChallenge'];
    const codeChallengeMethod = fields['code_challenge_method'] ?? fields['codeChallengeMethod'];
    const state = fields['state'];
    const scope = fields['scope'];

    const registered = clientId ? this.getDcrClient(clientId) : null;
    if (
      !registered ||
      !redirectUri ||
      !registered.redirectUris.includes(redirectUri) ||
      !codeChallenge ||
      (codeChallengeMethod && codeChallengeMethod !== 'S256')
    ) {
      return json({ error: 'invalid_request' }, 400);
    }
    const validatedScope = parseValidatedScope(scope);
    if (!validatedScope) return json({ error: 'invalid_scope' }, 400);

    const rand = new Uint8Array(18);
    crypto.getRandomValues(rand);
    const code = 'asto_' + Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
    this.issueAuthCode({
      code,
      clientId: registered.clientId,
      redirectUri,
      codeChallenge,
      scope: validatedScope,
      expiresAtMs: Date.now() + 300_000,
    });
    const redirect = new URL(redirectUri);
    redirect.searchParams.set('code', code);
    if (state) redirect.searchParams.set('state', state);

    const accept = (request.headers.get('accept') ?? '').toLowerCase();
    if (isJsonBody && accept.includes('application/json')) {
      return json({ ok: true, code, redirectUrl: redirect.toString() }, 200);
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: redirect.toString(),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  private async handleOAuthToken(request: Request): Promise<Response> {
    const parsed = await this.parseFormOrJsonFields(request);
    if (!parsed) return json({ error: 'invalid_request' }, 400);
    const { grant_type: grantType, code, client_id: clientId, redirect_uri: redirectUri, code_verifier: codeVerifier } = parsed.fields;
    if (grantType !== 'authorization_code' || !code || !clientId || !redirectUri || !codeVerifier) {
      return json({ error: 'invalid_request' }, 400);
    }
    const record = this.consumeAuthCode(code);
    if (!record) return json({ error: 'invalid_grant' }, 400);
    const valid = await verifyPkceCodeExchange(record, { clientId, redirectUri, codeVerifier });
    if (!valid) return json({ error: 'invalid_grant' }, 400);
    const accessToken = this.issueAccessToken(record.scope);
    return json({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: record.scope });
  }

  private configureProviderSync(b: Record<string, unknown>): { configured: boolean; error?: Response } {
    const keys = ['provider', 'clientId', 'accountId', 'address', 'tokenUrl', 'maxMessages'];
    if (!keys.some((k) => b[k] !== undefined)) return { configured: false };
    const prev = this.readMetaJson<ProviderSyncConfig>('provider_sync_config');
    const rawProvider = b['provider'] ?? prev?.provider ?? 'google';
    if (rawProvider !== 'google' && rawProvider !== 'microsoft') {
      return { configured: false, error: json({ ok: false, error: 'invalid_provider' }, 400) };
    }
    const trimStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const accountId = trimStr(b['accountId']) ?? prev?.accountId ?? 'primary';
    const address = trimStr(b['address'])?.toLowerCase() ?? prev?.address;
    const clientId = trimStr(b['clientId']) ?? prev?.clientId;
    const tokenUrl = trimStr(b['tokenUrl']) ?? prev?.tokenUrl;
    if (tokenUrl) {
      try {
        assertAllowedOrigin(tokenUrl, rawProvider === 'microsoft' ? MS_ALLOWED_HOSTS : GOOGLE_ALLOWED_HOSTS);
      } catch {
        return { configured: false, error: json({ ok: false, error: 'invalid_token_url' }, 400) };
      }
    }
    let maxMessages = prev?.maxMessages;
    if (b['maxMessages'] !== undefined) {
      if (typeof b['maxMessages'] !== 'number' || !Number.isFinite(b['maxMessages'])) {
        return { configured: false, error: json({ ok: false, error: 'invalid_max_messages' }, 400) };
      }
      maxMessages = Math.min(EDGE_SYNC_MAX_MESSAGES, Math.max(1, Math.trunc(b['maxMessages'])));
    }
    const sameTarget = prev && prev.provider === rawProvider && prev.accountId === accountId && !b['resetCursors'];
    const nextCfg: ProviderSyncConfig = {
      provider: rawProvider,
      accountId,
      ...(address ? { address } : {}),
      ...(clientId ? { clientId } : {}),
      ...(tokenUrl ? { tokenUrl } : {}),
      ...(maxMessages !== undefined ? { maxMessages } : {}),
      ...(sameTarget && prev?.historyId ? { historyId: prev.historyId } : {}),
      ...(sameTarget && prev?.deltaLink ? { deltaLink: prev.deltaLink } : {}),
      ...(sameTarget && prev?.pendingMessageIds ? { pendingMessageIds: prev.pendingMessageIds } : {}),
    };
    this.writeMetaJson('provider_sync_config', nextCfg);
    return { configured: true };
  }

  private configureGitHubVault(vSource: Record<string, unknown>): { configured: boolean; error?: Response } {
    const keys = ['repo', 'branch', 'styleUrl', 'initiativesUrl'];
    if (!keys.some((k) => vSource[k] !== undefined)) return { configured: false };
    const nextVault: GitHubVaultConfig = {};
    const applyValidated = (field: 'repo' | 'branch' | 'styleUrl' | 'initiativesUrl', errCode: string, fn: (s: string) => string): Response | null => {
      const val = vSource[field];
      if (val === undefined) return null;
      if (typeof val !== 'string') return json({ ok: false, error: errCode }, 400);
      try {
        nextVault[field] = fn(val);
        return null;
      } catch {
        return json({ ok: false, error: errCode }, 400);
      }
    };
    const err =
      applyValidated('repo', 'invalid_repo', validateGitHubRepo) ??
      applyValidated('branch', 'invalid_branch', validateGitHubBranch) ??
      applyValidated('styleUrl', 'invalid_vault_url', (s) => {
        const clean = s.trim();
        assertAllowedOrigin(clean, GITHUB_VAULT_ALLOWED_HOSTS);
        return clean;
      }) ??
      applyValidated('initiativesUrl', 'invalid_vault_url', (s) => {
        const clean = s.trim();
        assertAllowedOrigin(clean, GITHUB_VAULT_ALLOWED_HOSTS);
        return clean;
      });
    if (err) return { configured: false, error: err };
    this.writeMetaJson('github_vault_config', nextVault);
    return { configured: true };
  }

  private async handleLinkConfigure(request: Request): Promise<Response> {
    const parsed = await this.readJsonObject(request, 'invalid_config', true);
    if ('error' in parsed) return parsed.error;
    const b = parsed.data;
    const nestedVault = b['githubVault'] && typeof b['githubVault'] === 'object' && !Array.isArray(b['githubVault'])
      ? (b['githubVault'] as Record<string, unknown>)
      : undefined;
    for (const obj of nestedVault ? [b, nestedVault] : [b]) {
      for (const k of Object.keys(obj)) {
        if (SECRET_CONFIG_KEYS.has(k)) {
          return json({ ok: false, error: `Secret field ${k} must be stored in Worker Env bindings, not SQLite meta` }, 400);
        }
      }
    }
    const providerRes = this.configureProviderSync(b);
    if (providerRes.error) return providerRes.error;
    const vaultRes = this.configureGitHubVault(nestedVault ?? b);
    if (vaultRes.error) return vaultRes.error;
    return json({ ok: true, providerConfigured: providerRes.configured, vaultConfigured: vaultRes.configured });
  }

  private async handleLinkRoute(u: URL, request: Request): Promise<Response | null> {
    if (request.method !== 'POST') return null;
    if (u.pathname === '/link/configure') return this.handleLinkConfigure(request);
    if (u.pathname === '/link/sync') {
      const payload = (await request.json()) as Record<string, unknown>;
      return json({ ok: true, ...this.applySyncBatch(payload) });
    }
    if (u.pathname === '/link/publish') {
      const item = (await request.json()) as {
        id: string;
        kind: 'reply' | 'calendar' | 'unsubscribe' | 'scroll';
        title: string;
        payloadText: string;
        digestSha256: string;
      };
      enqueueApproval(this.sql, item);
      return json({ ok: true, id: item.id, state: 'pending' });
    }
    if (u.pathname === '/link/decide') {
      const body = (await request.json()) as { id?: string; digestSha256?: string; state?: string };
      if (
        typeof body.id !== 'string' ||
        typeof body.digestSha256 !== 'string' ||
        typeof body.state !== 'string' ||
        !ALLOWED_DECISION_STATES.has(body.state)
      ) {
        return json({ ok: false, error: 'Invalid decision payload or state' }, 400);
      }
      const typedState = body.state as 'sealed' | 'recalled' | 'released' | 'cancelled';
      const ok = decideApproval(this.sql, body.id, body.digestSha256, typedState);
      return json({ ok, id: body.id, state: typedState }, ok ? 200 : 409);
    }
    return null;
  }

  private handleApiGetRoute(u: URL): Response | null {
    if (u.pathname === '/api/spire') {
      const prof = this.sql.all('SELECT clarity_xp, rank_key, streak_days, accuracy_shield, culls_count FROM game_profile WHERE id = 1')[0];
      return json(prof ?? {});
    }
    if (u.pathname === '/api/hand') {
      return json({ hand: listEligibleHandRows(this.sql, { limit: 5 }) });
    }
    if (u.pathname === '/api/calendar') {
      const events = this.sql.all<{
        event_uid: string; title: string; start_at: string; end_at: string; busy_status: string;
      }>('SELECT event_uid, title, start_at, end_at, busy_status FROM calendar_events ORDER BY start_at ASC LIMIT 24');
      const startMs = Date.now();
      const busy = events.map((e) => ({ startAt: e.start_at, endAt: e.end_at, busyStatus: e.busy_status }));
      const slots = suggestThreeSlots(busy, new Date(startMs).toISOString(), new Date(startMs + 48 * 3_600_000).toISOString(), 30);
      return json({ events, slots });
    }
    if (u.pathname === '/api/scrolls') {
      return json({ scrolls: this.sql.all('SELECT file_id, provider, name, shared_external, modified_at FROM scroll_manifests ORDER BY modified_at DESC LIMIT 20') });
    }
    if (u.pathname === '/api/approvals') {
      return json({ queue: this.sql.all('SELECT id, kind, title, digest_sha256, state, created_at FROM approval_queue ORDER BY created_at DESC LIMIT 20') });
    }
    if (u.pathname === '/api/contacts') {
      const minVipRaw = u.searchParams.get('minVip');
      const limitRaw = u.searchParams.get('limit');
      const minVip = minVipRaw !== null && Number.isFinite(Number(minVipRaw)) ? Math.max(0, Math.trunc(Number(minVipRaw))) : 0;
      const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Math.min(100, Math.max(1, Math.trunc(Number(limitRaw)))) : 50;
      return json({ contacts: listVipContacts(this.sql, minVip, limit) });
    }
    if (u.pathname === '/api/persona') {
      const persona = getPersonaProfile(this.sql) ?? {
        id: 1 as const, initiativesMd: '', styleMd: '', standingReplies: {},
        styleAttunementPct: 80, activeJokers: ['dawn_shield'], restDays: [], updatedAt: new Date(0).toISOString(),
      };
      return json({ persona });
    }
    if (u.pathname === '/api/deck-purity') {
      const row = this.sql.all<{
        total_count: number; human_count: number | null; newsletter_count: number | null; automated_count: number | null;
      }>(
        `SELECT COUNT(*) AS total_count,
           SUM(CASE WHEN sender_class = 'personal' THEN 1 ELSE 0 END) AS human_count,
           SUM(CASE WHEN sender_class IN ('marketing', 'list') THEN 1 ELSE 0 END) AS newsletter_count,
           SUM(CASE WHEN sender_class IN ('transactional', 'notification', 'security') THEN 1 ELSE 0 END) AS automated_count
         FROM messages`,
      )[0];
      const totalCount = row?.total_count ?? 0;
      const humanCount = row?.human_count ?? 0;
      const newsletterCount = row?.newsletter_count ?? 0;
      const automatedCount = row?.automated_count ?? 0;
      return json({ deckPurityPct: computeDeckPurity(humanCount, totalCount), humanCount, newsletterCount, automatedCount, totalCount });
    }
    return null;
  }

  private parseActiveJokersList(rawList: unknown): string[] | null {
    if (!Array.isArray(rawList)) return null;
    const jokers: string[] = [];
    for (const item of rawList) {
      if (typeof item !== 'string' || !VALID_JOKER_IDS.has(item)) return null;
      if (!jokers.includes(item)) jokers.push(item);
      if (jokers.length >= MAX_ACTIVE_JOKERS) break;
    }
    return jokers;
  }

  private async handleApiPostContacts(request: Request): Promise<Response> {
    const parsed = await this.readJsonObject(request, 'invalid_contact');
    if ('error' in parsed) return parsed.error;
    const b = parsed.data;
    const rawAddr = typeof b['addr'] === 'string' ? b['addr'] : typeof b['email'] === 'string' ? b['email'] : '';
    const email = rawAddr.trim().toLowerCase();
    const at = email.lastIndexOf('@');
    if (at < 1 || at === email.length - 1) return json({ error: 'invalid_contact' }, 400);
    const vipRaw = b['vipTier'];
    if (vipRaw !== undefined && (typeof vipRaw !== 'number' || !Number.isFinite(vipRaw) || vipRaw < 0 || vipRaw > 3)) {
      return json({ error: 'invalid_contact' }, 400);
    }
    const existing = this.sql.all<{
      name: string | null; org_domain: string; vip_tier: number; response_sla_hours: number;
      thread_count: number; last_contact_at: string | null; provider: string; notes: string | null;
    }>('SELECT name, org_domain, vip_tier, response_sla_hours, thread_count, last_contact_at, provider, notes FROM contacts WHERE email = ?', email)[0];
    const vipTier = vipRaw !== undefined ? Math.trunc(vipRaw) : (existing?.vip_tier ?? 0);
    const orgDomain = typeof b['orgDomain'] === 'string' && b['orgDomain'].trim()
      ? b['orgDomain'].trim().toLowerCase()
      : (existing?.org_domain ?? email.slice(at + 1));
    const name = typeof b['name'] === 'string' ? b['name'].trim() || null : (existing?.name ?? null);
    const responseSlaHours = typeof b['responseSlaHours'] === 'number' && Number.isFinite(b['responseSlaHours']) && b['responseSlaHours'] > 0
      ? Math.trunc(b['responseSlaHours'])
      : (existing?.response_sla_hours ?? 24);
    const notes = typeof b['notes'] === 'string' ? b['notes'] : (existing?.notes ?? null);
    upsertContact(this.sql, {
      email, name, orgDomain, vipTier, responseSlaHours,
      threadCount: existing?.thread_count ?? 0, lastContactAt: existing?.last_contact_at ?? null,
      provider: existing?.provider ?? 'google', notes,
    });
    return json({ ok: true, email, vipTier });
  }

  private async handleApiPostPersona(request: Request): Promise<Response> {
    const parsed = await this.readJsonObject(request, 'invalid_persona');
    if ('error' in parsed) return parsed.error;
    const b = parsed.data;
    const input: {
      initiativesMd?: string; styleMd?: string; standingReplies?: Record<string, string>;
      styleAttunementPct?: number; activeJokers?: string[]; restDays?: string[];
    } = {};
    if (b['initiativesMd'] !== undefined) {
      if (typeof b['initiativesMd'] !== 'string') return json({ error: 'invalid_persona' }, 400);
      input.initiativesMd = b['initiativesMd'];
    }
    if (b['styleMd'] !== undefined) {
      if (typeof b['styleMd'] !== 'string') return json({ error: 'invalid_persona' }, 400);
      input.styleMd = b['styleMd'];
    }
    if (b['styleAttunementPct'] !== undefined) {
      if (typeof b['styleAttunementPct'] !== 'number' || !Number.isFinite(b['styleAttunementPct'])) {
        return json({ error: 'invalid_persona' }, 400);
      }
      input.styleAttunementPct = b['styleAttunementPct'];
    }
    if (b['standingReplies'] !== undefined) {
      if (!b['standingReplies'] || typeof b['standingReplies'] !== 'object' || Array.isArray(b['standingReplies'])) {
        return json({ error: 'invalid_persona' }, 400);
      }
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(b['standingReplies'] as Record<string, unknown>)) {
        if (typeof v !== 'string') return json({ error: 'invalid_persona' }, 400);
        cleaned[k] = v;
      }
      input.standingReplies = cleaned;
    }
    if (b['activeJokers'] !== undefined) {
      const jokers = this.parseActiveJokersList(b['activeJokers']);
      if (!jokers) return json({ error: 'invalid_jokers' }, 400);
      input.activeJokers = jokers;
    }
    if (b['restDays'] !== undefined) {
      if (!Array.isArray(b['restDays'])) return json({ error: 'invalid_rest_days' }, 400);
      const days: string[] = [];
      for (const d of b['restDays']) {
        const clean = typeof d === 'string' ? parseStrictIsoDate(d) : null;
        if (!clean) return json({ error: 'invalid_rest_days' }, 400);
        if (!days.includes(clean)) days.push(clean);
      }
      input.restDays = days.sort();
    }
    upsertPersonaProfile(this.sql, input);
    return json({ ok: true, persona: getPersonaProfile(this.sql) });
  }

  private async handleApiPostJokers(request: Request): Promise<Response> {
    const parsed = await this.readJsonObject(request, 'invalid_jokers');
    if ('error' in parsed) return parsed.error;
    const activeJokers = this.parseActiveJokersList(parsed.data['jokers'] ?? parsed.data['activeJokers']);
    if (!activeJokers) return json({ error: 'invalid_jokers' }, 400);
    upsertPersonaProfile(this.sql, { activeJokers });
    this.writeMetaJson('active_jokers', activeJokers);
    return json({ ok: true, activeJokers });
  }

  private async handleApiPostRestDay(request: Request): Promise<Response> {
    let body: unknown = {};
    const rawText = await request.text();
    if (rawText.trim()) {
      try {
        body = JSON.parse(rawText);
      } catch {
        return json({ error: 'invalid_json' }, 400);
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ error: 'invalid_rest_day' }, 400);
    }
    const b = body as Record<string, unknown>;
    const rawDate = typeof b['date'] === 'string' ? b['date'] : typeof b['isoDate'] === 'string' ? b['isoDate'] : new Date().toISOString().slice(0, 10);
    const day = parseStrictIsoDate(rawDate);
    if (!day) return json({ error: 'invalid_rest_day' }, 400);
    const action = b['action'];
    const current = getPersonaProfile(this.sql)?.restDays ?? [];
    const exists = current.includes(day);
    const restDays = action === 'add'
      ? (exists ? [...current] : [...current, day].sort())
      : action === 'remove'
        ? current.filter((d) => d !== day)
        : (exists ? current.filter((d) => d !== day) : [...current, day].sort());
    upsertPersonaProfile(this.sql, { restDays });
    this.writeMetaJson('rest_days', restDays);
    return json({ ok: true, date: day, restDays });
  }

  private async handleApiPostTriage(request: Request): Promise<Response> {
    const parsed = await this.readJsonObject(request, 'invalid_proposal');
    if ('error' in parsed) return parsed.error;
    const b = parsed.data;
    const allowedKinds = new Set(['reply', 'calendar', 'unsubscribe', 'scroll']);
    if (
      typeof b['kind'] !== 'string' ||
      !allowedKinds.has(b['kind']) ||
      typeof b['title'] !== 'string' ||
      !b['title'].trim() ||
      typeof b['payloadText'] !== 'string' ||
      !b['payloadText'].trim()
    ) {
      return json({ error: 'invalid_proposal' }, 400);
    }
    const id = `hud_${crypto.randomUUID()}`;
    const payloadText = b['payloadText'];
    const title = b['title'].trim().slice(0, 180);
    const kind = b['kind'] as 'reply' | 'calendar' | 'unsubscribe' | 'scroll';
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payloadText));
    const digestSha256 = Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
    enqueueApproval(this.sql, { id, kind, title, payloadText, digestSha256 });
    return json({ ok: true, id, state: 'pending', digestSha256 });
  }

  private async handleApiPostRoute(u: URL, request: Request): Promise<Response | null> {
    if (u.pathname === '/api/triage') return this.handleApiPostTriage(request);
    if (
      u.pathname === '/api/contacts' ||
      u.pathname === '/api/persona' ||
      u.pathname === '/api/sync-now' ||
      u.pathname === '/api/jokers' ||
      u.pathname === '/api/rest-day'
    ) {
      if (!isOwnerRequest(request)) return json({ error: 'owner_token_required' }, 403);
      if (u.pathname === '/api/contacts') return this.handleApiPostContacts(request);
      if (u.pathname === '/api/persona') return this.handleApiPostPersona(request);
      if (u.pathname === '/api/sync-now') return json(await this.runEdgeSync());
      if (u.pathname === '/api/jokers') return this.handleApiPostJokers(request);
      return this.handleApiPostRestDay(request);
    }
    return null;
  }

  async fetch(request: Request): Promise<Response> {
    const u = new URL(request.url);
    if ((request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket') {
      return this.handleWebSocketUpgrade(u);
    }
    if (u.pathname === '/health') {
      return json({ ok: true, durableObject: 'AssistwenSpire', edge: 'cloudflare-free-workers' });
    }
    if (u.pathname === '/mcp') {
      return handleMcpRequest(this.sql, request, parseScopeSet(request.headers.get('x-assistwen-scope')));
    }
    if (u.pathname === '/register' && request.method === 'POST') return this.handleRegisterRoute(request);
    if (u.pathname === '/oauth/authorize' && request.method === 'GET') return this.handleOAuthGetAuthorize(u);
    if (u.pathname === '/oauth/authorize' && request.method === 'POST') return this.handleOAuthPostAuthorize(request);
    if (u.pathname === '/oauth/token' && request.method === 'POST') return this.handleOAuthToken(request);
    if (u.pathname === '/internal/oauth/verify' && request.method === 'POST') {
      const { token } = (await request.json()) as { token?: string };
      if (typeof token !== 'string') return json({ valid: false });
      const result = this.verifyAccessToken(token);
      return json(result.valid ? { valid: true, scope: result.scope } : { valid: false });
    }
    if (u.pathname === '/internal/cron-sync' && request.method === 'POST') return json(await this.runEdgeSync());

    const linkRes = await this.handleLinkRoute(u, request);
    if (linkRes) return linkRes;

    if (u.pathname.startsWith('/api/')) {
      const scopes = parseScopeSet(request.headers.get('x-assistwen-scope'));
      if (request.method === 'GET' && !scopes.has('assistwen:read')) return json({ error: 'insufficient_scope' }, 403);
      if (request.method === 'POST' && !scopes.has('assistwen:propose')) return json({ error: 'insufficient_scope' }, 403);
      const apiRes = request.method === 'GET'
        ? this.handleApiGetRoute(u)
        : request.method === 'POST'
          ? await this.handleApiPostRoute(u, request)
          : null;
      if (apiRes) return apiRes;
    }

    return json({ error: 'Not found' }, 404);
  }
}
