// SPDX-License-Identifier: Apache-2.0
// Portable SQLite store queries and upserts for messages, calendar, scrolls, contacts, and persona.

import type { DB } from './db.ts';
import type { Sql } from './sql.ts';
import type { SenderClass } from '../classify/types.ts';

export interface MessageRow {
  accountId: string;
  messageId: string;
  threadKey: string;
  inReplyTo?: string;
  referencesList?: string;
  fromAddr: string;
  fromName?: string;
  toAddrs: string[];
  ccAddrs?: string[];
  subject: string;
  date: string;
  folder: string;
  flags?: string[];
  isFromOwner: boolean;
  bodyText?: string;
  attachmentNames?: string[];
  senderClass?: SenderClass;
  origin?: string;
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
  listId?: string;
  authResults?: string;
}

export interface CalendarEventRow {
  accountId: string;
  provider: 'google' | 'microsoft' | 'icloud';
  eventUid: string;
  title: string;
  startAt: string;
  endAt: string;
  tz?: string;
  busyStatus?: string;
  attendees?: string[];
  updatedAt?: string;
}

export interface ScrollManifestRow {
  accountId: string;
  provider: 'google' | 'onedrive' | 'icloud' | 'local';
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAt: string;
  webUrl?: string;
  sharedExternal?: boolean;
}

export interface ApprovalItemRow {
  id: string;
  kind: 'reply' | 'calendar' | 'unsubscribe' | 'scroll';
  title: string;
  payloadText: string;
  digestSha256: string;
  recallUntil?: string | null;
  createdAt?: string;
}

export interface ContactRow {
  email: string;
  name?: string | null;
  orgDomain: string;
  vipTier?: number;
  responseSlaHours?: number;
  threadCount?: number;
  lastContactAt?: string | null;
  provider?: string;
  notes?: string | null;
}

export interface ContactRecord {
  email: string;
  name: string | null;
  orgDomain: string;
  vipTier: number;
  responseSlaHours: number;
  threadCount: number;
  lastContactAt: string | null;
  provider: string;
  notes: string | null;
}

export interface PersonaProfileInput {
  initiativesMd?: string;
  styleMd?: string;
  standingReplies?: Record<string, string>;
  styleAttunementPct?: number;
  activeJokers?: string[];
  restDays?: string[];
  updatedAt?: string;
}

export interface PersonaProfile {
  id: 1;
  initiativesMd: string;
  styleMd: string;
  standingReplies: Record<string, string>;
  styleAttunementPct: number;
  activeJokers: string[];
  restDays: string[];
  updatedAt: string;
}

/** Normalised thread key: subject stripped of reply/forward prefixes. */
export function threadKeyFor(subject: string): string {
  return subject
    .replace(/^(\s*(re|fwd?|aw|sv|vs|antw)\s*(\[\d+\])?\s*:\s*)+/i, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function upsertMessage(db: DB, m: MessageRow): void {
  db.prepare(`
    INSERT INTO messages (
      account_id, message_id, thread_key, in_reply_to, references_list,
      from_addr, from_name, to_addrs, cc_addrs, subject, date, folder, flags,
      is_from_owner, body_text, attachment_names, sender_class, origin,
      list_unsubscribe, list_unsubscribe_post, list_id, auth_results
    ) VALUES (
      @accountId, @messageId, @threadKey, @inReplyTo, @referencesList,
      @fromAddr, @fromName, @toAddrs, @ccAddrs, @subject, @date, @folder, @flags,
      @isFromOwner, @bodyText, @attachmentNames, @senderClass, @origin,
      @listUnsubscribe, @listUnsubscribePost, @listId, @authResults
    )
    ON CONFLICT (account_id, message_id, folder) DO UPDATE SET
      flags = excluded.flags,
      sender_class = excluded.sender_class,
      body_text = COALESCE(excluded.body_text, messages.body_text)
  `).run({
    accountId: m.accountId, messageId: m.messageId, threadKey: m.threadKey,
    inReplyTo: m.inReplyTo ?? null, referencesList: m.referencesList ?? null,
    fromAddr: m.fromAddr, fromName: m.fromName ?? null,
    toAddrs: JSON.stringify(m.toAddrs), ccAddrs: JSON.stringify(m.ccAddrs ?? []),
    subject: m.subject, date: m.date, folder: m.folder,
    flags: JSON.stringify(m.flags ?? []), isFromOwner: m.isFromOwner ? 1 : 0,
    bodyText: m.bodyText ?? null,
    attachmentNames: JSON.stringify(m.attachmentNames ?? []),
    senderClass: m.senderClass ?? null, origin: m.origin ?? null,
    listUnsubscribe: m.listUnsubscribe ?? null,
    listUnsubscribePost: m.listUnsubscribePost ?? null,
    listId: m.listId ?? null, authResults: m.authResults ?? null,
  });
}

/** Everything to or from an address across every indexed account, oldest first. */
export function senderHistory(db: DB, addr: string, limit = 200): unknown[] {
  return db.prepare(`
    SELECT DISTINCT message_id, account_id, from_addr, subject, date, folder,
           is_from_owner, sender_class, substr(body_text, 1, 2000) AS excerpt
    FROM messages
    WHERE lower(from_addr) = lower(?)
       OR lower(to_addrs) LIKE lower(?)
    ORDER BY date ASC
    LIMIT ?
  `).all(addr, `%${addr}%`, limit);
}

/** True when the owner has previously sent mail to this address from any account. */
export function ownerHasRepliedTo(db: DB, addr: string): boolean {
  const row = db.prepare(`
    SELECT 1 FROM messages
    WHERE is_from_owner = 1 AND lower(to_addrs) LIKE lower(?) LIMIT 1
  `).get(`%${addr}%`);
  return row !== undefined;
}

export function search(db: DB, query: string, limit = 50): unknown[] {
  return db.prepare(`
    SELECT m.message_id, m.account_id, m.from_addr, m.subject, m.date, m.folder,
           m.sender_class, snippet(messages_fts, 1, '[', ']', '...', 20) AS snip
    FROM messages_fts f JOIN messages m ON m.id = f.rowid
    WHERE messages_fts MATCH ?
    ORDER BY rank LIMIT ?
  `).all(query, limit);
}

/** Upserts a normalized calendar event into portable `Sql` storage. */
export function upsertCalendarEvent(sql: Sql, ev: CalendarEventRow): void {
  sql.run(
    `INSERT INTO calendar_events (
      account_id, provider, event_uid, title, start_at, end_at, tz, busy_status, attendees_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (account_id, event_uid) DO UPDATE SET
      title = excluded.title,
      start_at = excluded.start_at,
      end_at = excluded.end_at,
      tz = excluded.tz,
      busy_status = excluded.busy_status,
      attendees_json = excluded.attendees_json,
      updated_at = excluded.updated_at`,
    ev.accountId,
    ev.provider,
    ev.eventUid,
    ev.title,
    ev.startAt,
    ev.endAt,
    ev.tz ?? 'UTC',
    ev.busyStatus ?? 'busy',
    JSON.stringify(ev.attendees ?? []),
    ev.updatedAt ?? new Date().toISOString(),
  );
}

/** Returns calendar events overlapping `[startIso, endIso]`, oldest first. */
export function listCalendarWindow(sql: Sql, startIso: string, endIso: string): Record<string, string | number | null>[] {
  return sql.all(
    `SELECT account_id, provider, event_uid, title, start_at, end_at, tz, busy_status, attendees_json
     FROM calendar_events
     WHERE end_at > ? AND start_at < ?
     ORDER BY start_at ASC`,
    startIso,
    endIso,
  );
}

/** Upserts a drive scroll metadata manifest (zero file bytes stored). */
export function upsertScrollManifest(sql: Sql, doc: ScrollManifestRow): void {
  sql.run(
    `INSERT INTO scroll_manifests (
      account_id, provider, file_id, name, mime_type, size_bytes, modified_at, web_url, shared_external
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (account_id, file_id) DO UPDATE SET
      name = excluded.name,
      mime_type = excluded.mime_type,
      size_bytes = excluded.size_bytes,
      modified_at = excluded.modified_at,
      web_url = excluded.web_url,
      shared_external = excluded.shared_external`,
    doc.accountId,
    doc.provider,
    doc.fileId,
    doc.name,
    doc.mimeType,
    doc.sizeBytes,
    doc.modifiedAt,
    doc.webUrl ?? null,
    doc.sharedExternal ? 1 : 0,
  );
}

const ALLOWED_APPROVAL_FROM: Readonly<Record<'sealed' | 'recalled' | 'released' | 'cancelled', readonly string[]>> = {
  sealed: ['pending'],
  recalled: ['sealed'],
  released: ['sealed'],
  cancelled: ['pending', 'sealed'],
};

/** Queues a digest-pinned plain-text approval item in `approval_queue` while still pending. */
export function enqueueApproval(sql: Sql, item: ApprovalItemRow): void {
  const now = item.createdAt ?? new Date().toISOString();
  sql.run(
    `INSERT INTO approval_queue (id, kind, title, payload_text, digest_sha256, state, recall_until, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       kind = excluded.kind,
       title = excluded.title,
       payload_text = excluded.payload_text,
       digest_sha256 = excluded.digest_sha256,
       recall_until = excluded.recall_until
     WHERE approval_queue.state = 'pending'`,
    item.id,
    item.kind,
    item.title,
    item.payloadText,
    item.digestSha256,
    item.recallUntil ?? null,
    now,
  );
}

/** Atomically transitions a queued approval item only from an allowed state when its pinned SHA-256 digest matches. */
export function decideApproval(
  sql: Sql,
  id: string,
  digestSha256: string,
  state: 'sealed' | 'recalled' | 'released' | 'cancelled',
): boolean {
  const allowed = ALLOWED_APPROVAL_FROM[state];
  return sql.transaction(() => {
    const rows = sql.all<{ digest_sha256: string; state: string }>(
      'SELECT digest_sha256, state FROM approval_queue WHERE id = ?',
      id,
    );
    const current = rows[0];
    if (!current || current.digest_sha256 !== digestSha256 || !allowed.includes(current.state)) {
      return false;
    }
    const placeholders = allowed.map(() => '?').join(', ');
    sql.run(
      `UPDATE approval_queue
       SET state = ?, decided_at = ?
       WHERE id = ? AND digest_sha256 = ? AND state IN (${placeholders})`,
      state,
      new Date().toISOString(),
      id,
      digestSha256,
      ...allowed,
    );
    return true;
  });
}

function parseJsonSafe<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Upserts a VIP/relationship contact row into portable `Sql` storage. */
export function upsertContact(sql: Sql, contact: ContactRow): void {
  sql.run(
    `INSERT INTO contacts (
      email, name, org_domain, vip_tier, response_sla_hours, thread_count, last_contact_at, provider, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (email) DO UPDATE SET
      name = COALESCE(excluded.name, contacts.name),
      org_domain = excluded.org_domain,
      vip_tier = excluded.vip_tier,
      response_sla_hours = excluded.response_sla_hours,
      thread_count = excluded.thread_count,
      last_contact_at = COALESCE(excluded.last_contact_at, contacts.last_contact_at),
      provider = excluded.provider,
      notes = COALESCE(excluded.notes, contacts.notes)`,
    contact.email.trim().toLowerCase(),
    contact.name ?? null,
    contact.orgDomain.trim().toLowerCase(),
    contact.vipTier ?? 0,
    contact.responseSlaHours ?? 24,
    contact.threadCount ?? 0,
    contact.lastContactAt ?? null,
    contact.provider ?? 'google',
    contact.notes ?? null,
  );
}

/** Lists VIP contacts at or above `minVipTier`, ordered by tier and thread frequency. */
export function listVipContacts(sql: Sql, minVipTier = 1, limit = 50): ContactRecord[] {
  const rows = sql.all<{
    email: string;
    name: string | null;
    org_domain: string;
    vip_tier: number;
    response_sla_hours: number;
    thread_count: number;
    last_contact_at: string | null;
    provider: string;
    notes: string | null;
  }>(
    `SELECT email, name, org_domain, vip_tier, response_sla_hours, thread_count, last_contact_at, provider, notes
     FROM contacts
     WHERE vip_tier >= ?
     ORDER BY vip_tier DESC, thread_count DESC, email ASC
     LIMIT ?`,
    minVipTier,
    limit,
  );
  return rows.map((r) => ({
    email: r.email,
    name: r.name,
    orgDomain: r.org_domain,
    vipTier: r.vip_tier,
    responseSlaHours: r.response_sla_hours,
    threadCount: r.thread_count,
    lastContactAt: r.last_contact_at,
    provider: r.provider,
    notes: r.notes,
  }));
}

/** Reads the single owner persona profile row (`id = 1`), or returns null when uninitialized. */
export function getPersonaProfile(sql: Sql): PersonaProfile | null {
  const rows = sql.all<{
    id: number;
    initiatives_md: string;
    style_md: string;
    standing_replies_json: string;
    style_attunement_pct: number;
    active_jokers_json: string;
    rest_days_json: string;
    updated_at: string;
  }>(
    `SELECT id, initiatives_md, style_md, standing_replies_json, style_attunement_pct,
            active_jokers_json, rest_days_json, updated_at
     FROM persona_profile
     WHERE id = 1`,
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: 1,
    initiativesMd: row.initiatives_md,
    styleMd: row.style_md,
    standingReplies: parseJsonSafe<Record<string, string>>(row.standing_replies_json, {}),
    styleAttunementPct: row.style_attunement_pct,
    activeJokers: parseJsonSafe<string[]>(row.active_jokers_json, ['dawn_shield']),
    restDays: parseJsonSafe<string[]>(row.rest_days_json, []),
    updatedAt: row.updated_at,
  };
}

/** Upserts the single owner persona profile row (`id = 1`), preserving omitted fields on update. */
export function upsertPersonaProfile(sql: Sql, profile: PersonaProfileInput): void {
  sql.transaction(() => {
    const existing = getPersonaProfile(sql);
    const initiativesMd = profile.initiativesMd ?? existing?.initiativesMd ?? '';
    const styleMd = profile.styleMd ?? existing?.styleMd ?? '';
    const standingReplies = profile.standingReplies ?? existing?.standingReplies ?? {};
    const styleAttunementPct = Math.max(
      0,
      Math.min(100, Math.round(profile.styleAttunementPct ?? existing?.styleAttunementPct ?? 80)),
    );
    const activeJokers = profile.activeJokers ?? existing?.activeJokers ?? ['dawn_shield'];
    const restDays = profile.restDays ?? existing?.restDays ?? [];
    const updatedAt = profile.updatedAt ?? new Date().toISOString();

    sql.run(
      `INSERT INTO persona_profile (
        id, initiatives_md, style_md, standing_replies_json, style_attunement_pct,
        active_jokers_json, rest_days_json, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        initiatives_md = excluded.initiatives_md,
        style_md = excluded.style_md,
        standing_replies_json = excluded.standing_replies_json,
        style_attunement_pct = excluded.style_attunement_pct,
        active_jokers_json = excluded.active_jokers_json,
        rest_days_json = excluded.rest_days_json,
        updated_at = excluded.updated_at`,
      initiativesMd,
      styleMd,
      JSON.stringify(standingReplies),
      styleAttunementPct,
      JSON.stringify(activeJokers),
      JSON.stringify(restDays),
      updatedAt,
    );
  });
}

/** Returns active non-owner inbox cards deduplicated by `message_id`, suppressing `sample-%` while live mail exists. */
export function listEligibleHandRows(
  sql: Sql,
  opts: { limit?: number; includePreview?: boolean; personalFirst?: boolean } = {},
): Record<string, string | number | null>[] {
  const limit = Math.max(1, Math.min(25, Math.trunc(opts.limit ?? 5)));
  const bodyCol = opts.includePreview ? 'substr(m.body_text, 1, 600) AS preview' : 'm.body_text';
  const orderCol = opts.personalFirst
    ? "CASE WHEN m.sender_class = 'personal' THEN 0 ELSE 1 END, m.date DESC"
    : 'm.date DESC';
  return sql.all(
    `SELECT m.id, m.message_id, m.thread_key, m.from_addr, m.subject, m.date, m.sender_class, ${bodyCol}
     FROM messages m
     WHERE m.is_from_owner = 0
       AND m.folder NOT IN ('Archive', 'Records')
       AND m.folder NOT LIKE 'Archive#%'
       AND NOT (
         m.account_id LIKE 'sample-%'
         AND EXISTS (
           SELECT 1 FROM messages live
           WHERE live.account_id NOT LIKE 'sample-%'
             AND live.is_from_owner = 0
             AND live.folder NOT IN ('Archive', 'Records')
             AND live.folder NOT LIKE 'Archive#%'
         )
       )
       AND m.id = (
         SELECT m2.id FROM messages m2
         WHERE m2.message_id = m.message_id
           AND m2.is_from_owner = 0
           AND m2.folder NOT IN ('Archive', 'Records')
           AND m2.folder NOT LIKE 'Archive#%'
           AND (m.message_id NOT LIKE '<uid-%' OR (m2.account_id = m.account_id AND m2.folder = m.folder))
         ORDER BY CASE WHEN m2.account_id LIKE 'sample-%' THEN 1 WHEN m2.account_id = 'primary' THEN 1 ELSE 0 END ASC,
                  m2.date DESC,
                  m2.id DESC
         LIMIT 1
       )
     ORDER BY ${orderCol}
     LIMIT ?`,
    limit,
  );
}

export interface FetchedMessageRow {
  readonly id: number;
  readonly message_id: string;
  readonly account_id: string;
  readonly thread_key: string;
  readonly from_addr: string;
  readonly subject: string;
  readonly date: string;
  readonly folder: string;
  readonly is_from_owner: number;
  readonly body_text: string | null;
}

export interface FetchMessageOptions {
  readonly rowId?: number;
  readonly accountId?: string;
  readonly folder?: string;
}

const FETCH_MESSAGE_COLS =
  'id, message_id, account_id, thread_key, from_addr, subject, date, folder, is_from_owner, body_text';
const ACTIVE_FOLDER_ORDER =
  "CASE WHEN folder NOT IN ('Archive', 'Records') AND folder NOT LIKE 'Archive#%' THEN 0 ELSE 1 END ASC";

/** Returns the exact matched row when qualified by `rowId`/`accountId`, or the highest-priority canonical row for an unqualified `messageId`. */
export function fetchMessageById(
  sql: Sql,
  messageId: string,
  opts?: FetchMessageOptions,
): FetchedMessageRow | undefined {
  if (opts?.rowId !== undefined) {
    return sql.all<FetchedMessageRow>(
      `SELECT ${FETCH_MESSAGE_COLS}
       FROM messages
       WHERE id = ? AND message_id = ?
       LIMIT 1`,
      opts.rowId,
      messageId,
    )[0];
  }
  if (opts?.accountId !== undefined) {
    if (opts.folder !== undefined) {
      const exact = sql.all<FetchedMessageRow>(
        `SELECT ${FETCH_MESSAGE_COLS}
         FROM messages
         WHERE message_id = ? AND account_id = ? AND folder = ?
         LIMIT 1`,
        messageId,
        opts.accountId,
        opts.folder,
      )[0];
      if (exact) return exact;
    }
    return sql.all<FetchedMessageRow>(
      `SELECT ${FETCH_MESSAGE_COLS}
       FROM messages
       WHERE message_id = ? AND account_id = ?
       ORDER BY
         ${ACTIVE_FOLDER_ORDER},
         is_from_owner ASC,
         date DESC,
         length(COALESCE(body_text, '')) DESC,
         id DESC
       LIMIT 1`,
      messageId,
      opts.accountId,
    )[0];
  }
  return sql.all<FetchedMessageRow>(
    `SELECT ${FETCH_MESSAGE_COLS}
     FROM messages
     WHERE message_id = ?
     ORDER BY
       ${ACTIVE_FOLDER_ORDER},
       CASE WHEN account_id LIKE 'sample-%' THEN 2 WHEN account_id = 'primary' THEN 1 ELSE 0 END ASC,
       is_from_owner ASC,
       date DESC,
       length(COALESCE(body_text, '')) DESC,
       id DESC
     LIMIT 1`,
    messageId,
  )[0];
}
