import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import worker, { AssistwenSpire } from '../src/index.ts';
import { signLinkPayload } from '../src/auth.ts';
import type { DurableContextLike, WebSocketPairFactory } from '../src/do.ts';
import type { DurableStorage } from '../../src/store/sql.ts';
import { computePkceChallenge } from '../../src/providers/pkce.ts';

function createMemoryDurableContext(): DurableContextLike & {
  readonly storage: DurableStorage;
  readonly stats: () => { readonly acceptedWs: number; readonly autoPair: unknown };
} {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  let autoPair: unknown = null;
  let acceptedWs = 0;

  return {
    storage: {
      sql: {
        exec: <T = Record<string, unknown>>(query: string, ...bindings: unknown[]) => ({
          toArray: () => raw.prepare(query).all(...(bindings as SQLInputValue[])) as T[],
        }),
      },
      transactionSync: <T>(fn: () => T): T => {
        raw.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          raw.exec('COMMIT');
          return out;
        } catch (err) {
          raw.exec('ROLLBACK');
          throw err;
        }
      },
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    acceptWebSocket: () => {
      acceptedWs += 1;
    },
    setWebSocketAutoResponse: (pair: unknown) => {
      autoPair = pair;
    },
    stats: () => ({ acceptedWs, autoPair }),
  };
}

function makeEnv(doInstance: AssistwenSpire) {
  return {
    LINK_HMAC_SECRET: 'hmac-test-secret-01',
    MCP_BEARER_TOKEN: 'mcp-bearer-token-01',
    SPIRE_NAME: 'test-spire',
    SPIRE: {
      idFromName: (name: string) => name,
      get: () => doInstance,
    },
  };
}

test('AssistwenSpire rejects WebSocket hijack on /health, enforces signed GET /link WS, and preserves header-only re-sync', async () => {
  const ctx = createMemoryDurableContext();
  const wsFactory: WebSocketPairFactory = {
    create: () => [{}, {}],
    createUpgradeResponse: (client: unknown) => ({ status: 101, webSocket: client }) as unknown as Response,
  };
  const spire = new AssistwenSpire(ctx, {}, wsFactory);
  const env = makeEnv(spire);

  const wsOnHealth = await worker.fetch(
    new Request('https://spire.example.com/health', { headers: { upgrade: 'websocket' } }),
    env,
  );
  assert.equal(wsOnHealth.status, 403);
  assert.equal(ctx.stats().acceptedWs, 0);

  const unsignedLink = await worker.fetch(
    new Request('https://spire.example.com/link', { headers: { upgrade: 'websocket' } }),
    env,
  );
  assert.equal(unsignedLink.status, 401);

  const ts = String(Math.floor(Date.now() / 1000));
  const wsSig = await signLinkPayload(env.LINK_HMAC_SECRET, ts, '');
  const signedWs = await worker.fetch(
    new Request('https://spire.example.com/link', {
      method: 'GET',
      headers: { upgrade: 'websocket', 'x-assistwen-ts': ts, 'x-assistwen-sig': wsSig },
    }),
    env,
  );
  assert.equal(signedWs.status, 101);
  assert.equal(ctx.stats().acceptedWs, 1);

  const fullSync = JSON.stringify({
    accountId: 'gcal',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      {
        messageId: '<m-sync-1@example.org>',
        fromAddr: 'vip@example.org',
        toAddrs: ['owner@example.com'],
        subject: 'Re: Roadmap Proposal',
        date: '2026-12-10T18:00:00Z',
        folder: 'INBOX',
        bodyText: 'Quarterly forecast details live here.',
        senderClass: 'notification',
      },
    ],
    events: [
      {
        eventUid: 'ev-tz-1',
        provider: 'google',
        title: 'Denver Morning Block',
        startAt: '2026-12-10T10:00:00-07:00',
        endAt: '2026-12-10T10:30:00-07:00',
      },
    ],
    scrolls: [
      {
        fileId: 'drive-9',
        provider: 'google',
        name: 'Q4-Roadmap-Budget.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 320_000,
        modifiedAt: '2026-12-10T17:00:00Z',
        sharedExternal: false,
      },
    ],
  });
  const sigFull = await signLinkPayload(env.LINK_HMAC_SECRET, ts, fullSync);
  await worker.fetch(
    new Request('https://spire.example.com/link/sync', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': sigFull },
      body: fullSync,
    }),
    env,
  );

  const headerOnlySync = JSON.stringify({
    accountId: 'gcal',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      {
        messageId: '<m-sync-1@example.org>',
        fromAddr: 'vip@example.org',
        toAddrs: ['owner@example.com'],
        subject: 'Re: Roadmap Proposal',
        date: '2026-12-10T18:00:00Z',
        folder: 'INBOX',
      },
    ],
  });
  const sigHeader = await signLinkPayload(env.LINK_HMAC_SECRET, ts, headerOnlySync);
  await worker.fetch(
    new Request('https://spire.example.com/link/sync', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': sigHeader },
      body: headerOnlySync,
    }),
    env,
  );

  const preserved = spire.sql.all<{ body_text: string; sender_class: string; thread_key: string }>(
    "SELECT body_text, sender_class, thread_key FROM messages WHERE message_id = '<m-sync-1@example.org>'",
  )[0]!;
  assert.equal(preserved.body_text, 'Quarterly forecast details live here.');
  assert.equal(preserved.sender_class, 'notification');
  assert.equal(preserved.thread_key, 'roadmap proposal');
});

test('Public OAuth 2.1 DCR -> GET/POST /authorize (HTML/302/JSON) -> /token unlocks /mcp, all 11 tools + annotations work, and /link/decide validates states', async () => {
  const ctx = createMemoryDurableContext();
  const spire = new AssistwenSpire(ctx);
  const env = makeEnv(spire);

  const ts = String(Math.floor(Date.now() / 1000));
  const seedBody = JSON.stringify({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      {
        messageId: '<m-fts-1@example.org>',
        fromAddr: 'finance@example.org',
        toAddrs: ['owner@example.com'],
        subject: 'Re: Q4 Budget Deck',
        date: '2026-12-10T18:00:00Z',
        folder: 'INBOX',
        bodyText: 'Need budget confirmation for Tuesday slot.',
        senderClass: 'personal',
      },
    ],
    events: [
      {
        eventUid: 'ev-tz-conflict',
        provider: 'google',
        title: 'Blocked -07:00 Sync',
        startAt: '2026-12-10T10:00:00-07:00',
        endAt: '2026-12-10T10:30:00-07:00',
      },
    ],
    scrolls: [
      {
        fileId: 'drive-1',
        provider: 'google',
        name: 'Q4-Budget-Summary.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 500_000,
        modifiedAt: '2026-12-10T18:00:00Z',
        sharedExternal: false,
      },
    ],
  });
  await worker.fetch(
    new Request('https://spire.example.com/link/sync', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, seedBody) },
      body: seedBody,
    }),
    env,
  );

  const badReg = await worker.fetch(
    new Request('https://spire.example.com/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['javascript:alert(1)'] }) }),
    env,
  );
  assert.equal(badReg.status, 400);

  const goodReg = await worker.fetch(
    new Request('https://spire.example.com/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:4555/callback'], client_name: 'Antigravity <Test>' }) }),
    env,
  );
  assert.equal(goodReg.status, 201);
  const { client_id: clientId } = (await goodReg.json()) as { client_id: string };
  assert.match(clientId, /^astc_/);

  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = await computePkceChallenge(verifier);

  // GET /authorize rejects unregistered client, wrong redirect_uri, or non-S256 PKCE
  const badGetAuth = await worker.fetch(
    new Request(`https://spire.example.com/authorize?client_id=astc_missing&redirect_uri=${encodeURIComponent('http://127.0.0.1:4555/callback')}&code_challenge=${challenge}&code_challenge_method=S256`),
    env,
  );
  assert.equal(badGetAuth.status, 400);
  const badRedirectAuth = await worker.fetch(
    new Request(`https://spire.example.com/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://evil.example.org/cb')}&code_challenge=${challenge}&code_challenge_method=S256`),
    env,
  );
  assert.equal(badRedirectAuth.status, 400);

  const badScopeGetAuth = await worker.fetch(
    new Request(`https://spire.example.com/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4555/callback')}&code_challenge=${challenge}&code_challenge_method=S256&scope=${encodeURIComponent('assistwen:admin')}`),
    env,
  );
  assert.equal(badScopeGetAuth.status, 400);
  assert.equal(((await badScopeGetAuth.json()) as { error: string }).error, 'invalid_scope');

  // GET /authorize renders strict-CSP HTML consent form with form-action 'self' <redirectOrigin>, escaped client name, and zero inline script
  const getAuth = await worker.fetch(
    new Request(`https://spire.example.com/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4555/callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=st_browser&scope=${encodeURIComponent('assistwen:read')}`),
    env,
  );
  assert.equal(getAuth.status, 200);
  assert.match(getAuth.headers.get('content-type') ?? '', /^text\/html/);
  const csp = getAuth.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /form-action 'self' http:\/\/127\.0\.0\.1:4555(?:;|$)/);
  const html = await getAuth.text();
  assert.match(html, /<form method="POST" action="\/authorize">/);
  assert.match(html, /name="owner_token"/);
  assert.match(html, /Antigravity &lt;Test&gt;/);
  assert.doesNotMatch(html, /<script|\u2014| \u2013 /i);

  const badScopePostAuth = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, redirectUri: 'http://127.0.0.1:4555/callback', codeChallenge: challenge, scope: 'assistwen:read unknown:write' }),
    }),
    env,
  );
  assert.equal(badScopePostAuth.status, 400);
  assert.equal(((await badScopePostAuth.json()) as { error: string }).error, 'invalid_scope');

  // POST /authorize form submit rejects bad owner_token and 302-redirects with code+state on match
  const badFormAuth = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4555/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st_browser',
        owner_token: 'wrong-token',
      }).toString(),
    }),
    env,
  );
  assert.equal(badFormAuth.status, 401);

  const formAuth = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4555/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st_browser',
        scope: 'assistwen:read',
        owner_token: env.MCP_BEARER_TOKEN,
      }).toString(),
    }),
    env,
  );
  assert.equal(formAuth.status, 302);
  const formLoc = new URL(formAuth.headers.get('location') ?? '');
  assert.equal(formLoc.origin + formLoc.pathname, 'http://127.0.0.1:4555/callback');
  assert.equal(formLoc.searchParams.get('state'), 'st_browser');
  const formCode = formLoc.searchParams.get('code') ?? '';
  assert.match(formCode, /^asto_/);

  // POST /authorize JSON without Accept: application/json returns 302; with Accept: application/json returns JSON
  const json302Auth = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, redirectUri: 'http://127.0.0.1:4555/callback', codeChallenge: challenge, state: 'st302' }),
    }),
    env,
  );
  assert.equal(json302Auth.status, 302);
  assert.match(json302Auth.headers.get('location') ?? '', /code=asto_.*&state=st302/);

  const authRes = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ clientId, redirectUri: 'http://127.0.0.1:4555/callback', codeChallenge: challenge, state: 'st1' }),
    }),
    env,
  );
  assert.equal(authRes.status, 200);
  const { code } = (await authRes.json()) as { code: string };
  assert.match(code, /^asto_/);

  // Verify duplicate form params preserve URLSearchParams.get() first-value semantics without prototype pollution
  const dupAuth = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ clientId, redirectUri: 'http://127.0.0.1:4555/callback', codeChallenge: challenge, state: 'st_dup' }),
    }),
    env,
  );
  const { code: dupCode } = (await dupAuth.json()) as { code: string };
  const dupFirstBad = await worker.fetch(
    new Request('https://spire.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=authorization_code&code=${encodeURIComponent(dupCode)}&client_id=${encodeURIComponent(clientId)}&client_id=evil&redirect_uri=${encodeURIComponent('http://127.0.0.1:4555/callback')}&code_verifier=wrong&code_verifier=${encodeURIComponent(verifier)}&__proto__=polluted`,
    }),
    env,
  );
  assert.equal(dupFirstBad.status, 400);
  assert.equal(((await dupFirstBad.json()) as { error: string }).error, 'invalid_grant');

  // Verify browser form code exchanges cleanly at /token (preserving first-value duplicate params) with read-only scope and enforces OAuth scopes
  const formTokenRes = await worker.fetch(
    new Request('https://spire.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `${new URLSearchParams({
        grant_type: 'authorization_code',
        code: formCode,
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4555/callback',
        code_verifier: verifier,
      }).toString()}&client_id=evil_second&code_verifier=wrong_second&__proto__=polluted`,
    }),
    env,
  );
  assert.equal(formTokenRes.status, 200);
  const formTokenPayload = (await formTokenRes.json()) as { access_token: string; scope: string };
  assert.match(formTokenPayload.access_token, /^ast_/);
  assert.equal(formTokenPayload.scope, 'assistwen:read');

  const readOnlySearch = (await (await worker.fetch(
    new Request('https://spire.example.com/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${formTokenPayload.access_token}`,
        'content-type': 'application/json',
        'x-assistwen-scope': 'assistwen:propose',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'tools/call', params: { name: 'search_messages', arguments: { query: 'budget' } } }),
    }),
    env,
  )).json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
  assert.equal(readOnlySearch.error, undefined);
  assert.equal((JSON.parse(readOnlySearch.result!.content[0]!.text) as unknown[]).length, 1);

  const readOnlyAliasSearch = (await (await worker.fetch(
    new Request('https://spire.example.com/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${formTokenPayload.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 202, method: 'tools/call', params: { name: 'search', arguments: { query: 'budget' } } }),
    }),
    env,
  )).json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
  assert.equal(readOnlyAliasSearch.error, undefined);
  assert.equal((JSON.parse(readOnlyAliasSearch.result!.content[0]!.text) as { results: unknown[] }).results.length, 1);

  const readOnlyPropose = (await (await worker.fetch(
    new Request('https://spire.example.com/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${formTokenPayload.access_token}`,
        'content-type': 'application/json',
        'x-assistwen-scope': 'assistwen:propose',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: { name: 'propose_reply', arguments: { toAddr: 'finance@example.org', subject: 'Re: Budget', bodyText: 'Blocked.' } },
      }),
    }),
    env,
  )).json()) as { error?: { code: number; message: string } };
  assert.equal(readOnlyPropose.error?.code, -32003);
  assert.match(readOnlyPropose.error?.message ?? '', /assistwen:propose/);

  const readOnlyTriage = await worker.fetch(
    new Request('https://spire.example.com/api/triage', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${formTokenPayload.access_token}`,
        'content-type': 'application/json',
        'x-assistwen-scope': 'assistwen:propose',
      },
      body: JSON.stringify({ kind: 'reply', title: 'Should Fail', payloadText: 'Blocked.' }),
    }),
    env,
  );
  assert.equal(readOnlyTriage.status, 403);
  assert.equal(((await readOnlyTriage.json()) as { error: string }).error, 'insufficient_scope');

  // Verify assistwen:propose-only token is rejected on read-only MCP tools and GET /api/spire
  const proposeAuth = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        clientId,
        redirectUri: 'http://127.0.0.1:4555/callback',
        codeChallenge: challenge,
        state: 'st_propose_only',
        scope: 'assistwen:propose',
      }),
    }),
    env,
  );
  assert.equal(proposeAuth.status, 200);
  const { code: proposeCode } = (await proposeAuth.json()) as { code: string };
  const proposeTokenRes = await worker.fetch(
    new Request('https://spire.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: proposeCode,
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4555/callback',
        code_verifier: verifier,
      }).toString(),
    }),
    env,
  );
  assert.equal(proposeTokenRes.status, 200);
  const proposeTokenPayload = (await proposeTokenRes.json()) as { access_token: string; scope: string };
  assert.equal(proposeTokenPayload.scope, 'assistwen:propose');

  for (const readTool of ['search_messages', 'search']) {
    const blockedRead = (await (await worker.fetch(
      new Request('https://spire.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${proposeTokenPayload.access_token}`,
          'content-type': 'application/json',
          'x-assistwen-scope': 'assistwen:read',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 204, method: 'tools/call', params: { name: readTool, arguments: { query: 'budget' } } }),
      }),
      env,
    )).json()) as { error?: { code: number; message: string } };
    assert.equal(blockedRead.error?.code, -32003);
    assert.match(blockedRead.error?.message ?? '', /assistwen:read/);
  }

  const blockedSpireApi = await worker.fetch(
    new Request('https://spire.example.com/api/spire', {
      headers: {
        authorization: `Bearer ${proposeTokenPayload.access_token}`,
        'x-assistwen-scope': 'assistwen:read',
      },
    }),
    env,
  );
  assert.equal(blockedSpireApi.status, 403);
  assert.equal(((await blockedSpireApi.json()) as { error: string }).error, 'insufficient_scope');

  const tokenRes = await worker.fetch(
    new Request('https://spire.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4555/callback',
        code_verifier: verifier,
      }).toString(),
    }),
    env,
  );
  assert.equal(tokenRes.status, 200);
  const { access_token: oauthToken } = (await tokenRes.json()) as { access_token: string };
  assert.match(oauthToken, /^ast_/);

  const malformedToken = await worker.fetch(
    new Request('https://spire.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    }),
    env,
  );
  assert.equal(malformedToken.status, 400);

  const callMcp = (payload: unknown) =>
    worker.fetch(
      new Request('https://spire.example.com/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${oauthToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env,
    );

  const listRes = (await (await callMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()) as {
    result: {
      tools: Array<{
        name: string;
        annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
      }>;
    };
  };
  assert.equal(listRes.result.tools.length, 11);
  for (const tool of listRes.result.tools) {
    assert.ok(tool.annotations, `${tool.name} should include MCP annotations`);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.openWorldHint, false);
    if (tool.name.startsWith('propose_')) {
      assert.equal(tool.annotations.readOnlyHint, false);
    } else {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.idempotentHint, true);
    }
  }

  // OpenAI-compatible search + fetch aliases work over read-only FTS5
  const searchRes = (await (await callMcp({
    jsonrpc: '2.0',
    id: 101,
    method: 'tools/call',
    params: { name: 'search', arguments: { query: 'budget' } },
  })).json()) as { result: { content: Array<{ text: string }> } };
  const searchData = JSON.parse(searchRes.result.content[0]!.text) as {
    results: Array<{ id: string; messageId: string; title: string; url: string }>;
  };
  assert.equal(searchData.results.length, 1);
  assert.equal(searchData.results[0]!.id, searchData.results[0]!.url);
  assert.ok(searchData.results[0]!.id.startsWith('assistwen://message/%3Cm-fts-1%40example.org%3E?row='));
  assert.equal(searchData.results[0]!.messageId, '<m-fts-1@example.org>');
  assert.equal(searchData.results[0]!.title, 'Re: Q4 Budget Deck');

  const fetchRes = (await (await callMcp({
    jsonrpc: '2.0',
    id: 102,
    method: 'tools/call',
    params: { name: 'fetch', arguments: { id: searchData.results[0]!.id } },
  })).json()) as { result: { content: Array<{ text: string }> } };
  const fetchData = JSON.parse(fetchRes.result.content[0]!.text) as {
    id: string;
    text: string;
    metadata: { messageId: string };
  };
  assert.equal(fetchData.id, searchData.results[0]!.id);
  assert.equal(fetchData.metadata.messageId, '<m-fts-1@example.org>');
  assert.match(fetchData.text, /Need budget confirmation/);

  const calOnlyConflict = (await (
    await callMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'propose_calendar_slots',
        arguments: {
          subject: 'Sync',
          fromAddr: 'finance@example.org',
          ownerAddr: 'owner@example.com',
          windowStart: '2026-12-10T17:00:00Z',
          windowEnd: '2026-12-10T17:30:00Z',
        },
      },
    })
  ).json()) as { result: { content: Array<{ text: string }> } };
  const calData = JSON.parse(calOnlyConflict.result.content[0]!.text) as { slots: unknown[] };
  assert.equal(calData.slots.length, 0);

  const batchRes = await callMcp([
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } },
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'spire_status', arguments: {} } },
    { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'suggest_scrolls', arguments: { subject: 'Budget', recipientAddrs: ['ext@vendor.example.org'], ownerOrgDomain: 'example.com' } } },
    { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'propose_reply', arguments: { id: 'wax-1', toAddr: 'finance@example.org', subject: 'Re: Budget', bodyText: 'Confirmed.' } } },
  ]);
  assert.equal(batchRes.status, 200);
  const batchJson = (await batchRes.json()) as Array<{ result: { content: Array<{ text: string }> } }>;
  assert.equal(batchJson.length, 3);
  const scrollResult = JSON.parse(batchJson[1]!.result.content[0]!.text) as Array<{ leakCheck: { isExternalLeak: boolean } }>;
  assert.equal(scrollResult[0]!.leakCheck.isExternalLeak, true);
  const replyResult = JSON.parse(batchJson[2]!.result.content[0]!.text) as { digestSha256: string };

  const spireApi = await worker.fetch(new Request('https://spire.example.com/api/spire', { headers: { authorization: `Bearer ${oauthToken}` } }), env);
  assert.equal(spireApi.status, 200);
  const handApi = await worker.fetch(new Request('https://spire.example.com/api/hand', { headers: { authorization: `Bearer ${oauthToken}` } }), env);
  assert.equal(((await handApi.json()) as { hand: unknown[] }).hand.length, 1);

  const badStateBody = JSON.stringify({ id: 'wax-1', digestSha256: replyResult.digestSha256, state: 'invalid_state' });
  const badDecide = await worker.fetch(
    new Request('https://spire.example.com/link/decide', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, badStateBody) },
      body: badStateBody,
    }),
    env,
  );
  assert.equal(badDecide.status, 400);

  const sealBody = JSON.stringify({ id: 'wax-1', digestSha256: replyResult.digestSha256, state: 'sealed' });
  const goodDecide = await worker.fetch(
    new Request('https://spire.example.com/link/decide', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, sealBody) },
      body: sealBody,
    }),
    env,
  );
  assert.equal(goodDecide.status, 200);

  const calApi = await worker.fetch(new Request('https://spire.example.com/api/calendar', { headers: { authorization: `Bearer ${oauthToken}` } }), env);
  assert.equal(calApi.status, 200);
  const calJson = (await calApi.json()) as { events: unknown[]; slots: unknown[] };
  assert.equal(calJson.events.length, 1);
  assert.equal(calJson.slots.length, 3);

  const scrApi = await worker.fetch(new Request('https://spire.example.com/api/scrolls', { headers: { authorization: `Bearer ${oauthToken}` } }), env);
  assert.equal(scrApi.status, 200);
  assert.equal(((await scrApi.json()) as { scrolls: Array<{ name: string }> }).scrolls[0]!.name, 'Q4-Budget-Summary.pdf');

  for (const badBody of ['null', '[]', JSON.stringify({ kind: 'reply', title: '   ', payloadText: 'x' })]) {
    const badTriage = await worker.fetch(
      new Request('https://spire.example.com/api/triage', {
        method: 'POST',
        headers: { authorization: `Bearer ${oauthToken}`, 'content-type': 'application/json' },
        body: badBody,
      }),
      env,
    );
    assert.equal(badTriage.status, 400);
  }

  const goodTriage = await worker.fetch(
    new Request('https://spire.example.com/api/triage', {
      method: 'POST',
      headers: { authorization: `Bearer ${oauthToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'scroll', title: 'Attach Budget', payloadText: 'Scroll Q4-Budget-Summary.pdf' }),
    }),
    env,
  );
  assert.equal(goodTriage.status, 200);

  const appApi = await worker.fetch(new Request('https://spire.example.com/api/approvals', { headers: { authorization: `Bearer ${oauthToken}` } }), env);
  assert.equal(appApi.status, 200);
  assert.ok(((await appApi.json()) as { queue: unknown[] }).queue.length >= 2);
});

async function issueScopedToken(
  env: ReturnType<typeof makeEnv>,
  scope: string,
): Promise<string> {
  const reg = await worker.fetch(
    new Request('https://spire.example.com/register', {
      method: 'POST',
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:4556/cb'], client_name: 'S7 Scope Client' }),
    }),
    env,
  );
  const { client_id: clientId } = (await reg.json()) as { client_id: string };
  const verifier = 's7_verifier_abcdefghijklmnopqrstuvwxyz_0123456789';
  const challenge = await computePkceChallenge(verifier);
  const authRes = await worker.fetch(
    new Request('https://spire.example.com/authorize', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        clientId,
        redirectUri: 'http://127.0.0.1:4556/cb',
        codeChallenge: challenge,
        scope,
      }),
    }),
    env,
  );
  const { code } = (await authRes.json()) as { code: string };
  const tokRes = await worker.fetch(
    new Request('https://spire.example.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4556/cb',
        code_verifier: verifier,
      }).toString(),
    }),
    env,
  );
  const { access_token } = (await tokRes.json()) as { access_token: string };
  return access_token;
}

test('Edge DO enforces 16 KB truncation, 90-day body compaction, cron-sync, sync-now, contacts, persona, deck-purity, jokers, rest-day, and scopes', async () => {
  const ctx = createMemoryDurableContext();
  const calls: string[] = [];
  const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
  const mockFetch = (async (input: string | URL | Request) => {
    const u = String(input);
    calls.push(u);
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'refreshed-g-tok', expires_in: 3600 }));
    }
    if (u.endsWith('/users/me/profile')) {
      return new Response(JSON.stringify({ emailAddress: 'owner@example.com', historyId: '5001' }));
    }
    if (u.includes('/users/me/messages?')) {
      return new Response(JSON.stringify({ messages: [{ id: 'edge-m1' }, { id: 'edge-m2' }] }));
    }
    if (u.endsWith('/users/me/messages/edge-m1?format=full')) {
      return new Response(
        JSON.stringify({
          id: 'edge-m1',
          threadId: 'th-edge-1',
          snippet: 'Personal note',
          payload: {
            headers: [
              { name: 'From', value: 'vip@partner.example.org' },
              { name: 'To', value: 'owner@example.com' },
              { name: 'Subject', value: 'Q1 Launch' },
              { name: 'Date', value: '2026-12-11T12:00:00Z' },
            ],
            body: { data: b64u('A'.repeat(20_000)) },
            mimeType: 'text/plain',
          },
        }),
      );
    }
    if (u.endsWith('/users/me/messages/edge-m2?format=full')) {
      return new Response(
        JSON.stringify({
          id: 'edge-m2',
          threadId: 'th-edge-2',
          snippet: 'Newsletter',
          payload: {
            headers: [
              { name: 'From', value: 'digest@news.example.org' },
              { name: 'To', value: 'owner@example.com' },
              { name: 'Subject', value: 'Weekly Roundup' },
              { name: 'Date', value: '2026-12-11T08:00:00Z' },
              { name: 'List-Unsubscribe', value: '<https://news.example.org/unsub>' },
            ],
          },
        }),
      );
    }
    if (u.includes('/calendar/v3/calendars/primary/events?')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'edge-ev-1',
              summary: 'Founder Sync',
              start: { dateTime: '2026-12-12T17:00:00Z', timeZone: 'UTC' },
              end: { dateTime: '2026-12-12T17:30:00Z', timeZone: 'UTC' },
            },
          ],
        }),
      );
    }
    const parsed = new URL(u);
    if (parsed.hostname === 'people.googleapis.com' && parsed.pathname === '/v1/people/me/connections') {
      return new Response(
        JSON.stringify({
          connections: [
            {
              names: [{ displayName: 'Partner Lead' }],
              emailAddresses: [{ value: 'vip@partner.example.org', metadata: { primary: true } }],
              organizations: [{ domain: 'partner.example.org' }],
              memberships: [{ contactGroupMembership: { contactGroupId: 'starred' } }],
            },
          ],
        }),
      );
    }
    if (u.endsWith('/STYLE.md')) {
      return new Response('Concise, warm, and direct.');
    }
    if (u.endsWith('/initiatives.md')) {
      return new Response('- Ship S7 edge sync');
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const envSecrets = {
    GOOGLE_CLIENT_SECRET: 'g-sec-binding-1',
    GOOGLE_REFRESH_TOKEN: 'g-ref-binding-1',
    GITHUB_VAULT_TOKEN: 'gh-vault-binding-1',
  };
  const spire = new AssistwenSpire(ctx, envSecrets, undefined, mockFetch);
  const env = makeEnv(spire);

  // 0. External /internal/* requests are blocked with HTTP 403
  const extCron = await worker.fetch(
    new Request('https://spire.example.com/internal/cron-sync', { method: 'POST' }),
    env,
  );
  assert.equal(extCron.status, 403);
  const extVerify = await worker.fetch(
    new Request('https://spire.example.com/internal/oauth/verify', { method: 'POST', body: '{}' }),
    env,
  );
  assert.equal(extVerify.status, 403);

  // 1. Scheduled cron-sync without provider token skips gracefully without failing
  await worker.scheduled({}, env);
  const skipRes = await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }));
  assert.equal(skipRes.status, 200);
  assert.deepEqual(await skipRes.json(), { ok: true, syncedMessages: 0, skipped: 'no-provider-token' });

  // 2. Seed an old (>90 days) message with 1200 chars and a recent >16 KB message via /link/sync
  const ts = String(Math.floor(Date.now() / 1000));
  const oldDate = new Date(Date.now() - 120 * 86_400_000).toISOString();
  const recentDate = new Date().toISOString();
  const compactBatch = JSON.stringify({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      {
        messageId: '<old-msg@example.org>',
        fromAddr: 'vip@partner.example.org',
        toAddrs: ['owner@example.com'],
        subject: 'Old Thread',
        date: oldDate,
        folder: 'INBOX',
        bodyText: 'O'.repeat(1200),
        senderClass: 'personal',
      },
      {
        messageId: '<huge-recent@example.org>',
        fromAddr: 'vip@partner.example.org',
        toAddrs: ['owner@example.com'],
        subject: 'Huge Recent',
        date: recentDate,
        folder: 'INBOX',
        bodyText: 'R'.repeat(20_000),
        senderClass: 'personal',
      },
    ],
  });
  const syncRes = await worker.fetch(
    new Request('https://spire.example.com/link/sync', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, compactBatch) },
      body: compactBatch,
    }),
    env,
  );
  assert.equal(syncRes.status, 200);

  const oldRow = spire.sql.all<{ len: number }>(
    "SELECT length(body_text) AS len FROM messages WHERE message_id = '<old-msg@example.org>'",
  )[0]!;
  assert.equal(oldRow.len, 500);
  const recentRow = spire.sql.all<{ len: number }>(
    "SELECT length(body_text) AS len FROM messages WHERE message_id = '<huge-recent@example.org>'",
  )[0]!;
  assert.equal(recentRow.len, 16_384);

  // 3. Configure non-secret provider + GitHub Vault config via HMAC-protected /link/configure
  const rejectedSecretCfg = JSON.stringify({ provider: 'google', clientId: 'g-client-1', refreshToken: 'leak' });
  const badSecretRes = await worker.fetch(
    new Request('https://spire.example.com/link/configure', {
      method: 'POST',
      headers: {
        'x-assistwen-ts': ts,
        'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, rejectedSecretCfg),
      },
      body: rejectedSecretCfg,
    }),
    env,
  );
  assert.equal(badSecretRes.status, 400);

  const badVaultCfg = JSON.stringify({ repo: '../etc/passwd', branch: 'main/../../x' });
  const badVaultRes = await worker.fetch(
    new Request('https://spire.example.com/link/configure', {
      method: 'POST',
      headers: {
        'x-assistwen-ts': ts,
        'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, badVaultCfg),
      },
      body: badVaultCfg,
    }),
    env,
  );
  assert.equal(badVaultRes.status, 400);

  const validCfgBody = JSON.stringify({
    provider: 'google',
    accountId: 'g-edge',
    address: 'owner@example.com',
    clientId: 'g-client-1',
    repo: 'owner-org/assistwen-vault',
    branch: 'main',
  });
  const cfgRes = await worker.fetch(
    new Request('https://spire.example.com/link/configure', {
      method: 'POST',
      headers: {
        'x-assistwen-ts': ts,
        'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, validCfgBody),
      },
      body: validCfgBody,
    }),
    env,
  );
  assert.equal(cfgRes.status, 200);
  assert.deepEqual(await cfgRes.json(), { ok: true, providerConfigured: true, vaultConfigured: true });

  const metaDump = JSON.stringify(spire.sql.all('SELECT key, value FROM meta'));
  assert.doesNotMatch(metaDump, /g-sec-binding-1|g-ref-binding-1|gh-vault-binding-1|refreshed-g-tok/);

  const readToken = await issueScopedToken(env, 'assistwen:read');
  const proposeToken = await issueScopedToken(env, 'assistwen:propose');
  const fullToken = await issueScopedToken(env, 'assistwen:read assistwen:propose');

  // Scope checks: read-only blocked from POST /api/*, propose-only blocked from GET /api/*
  assert.equal(
    (await worker.fetch(new Request('https://spire.example.com/api/sync-now', { method: 'POST', headers: { authorization: `Bearer ${readToken}` } }), env)).status,
    403,
  );
  assert.equal(
    (await worker.fetch(new Request('https://spire.example.com/api/contacts', { headers: { authorization: `Bearer ${proposeToken}` } }), env)).status,
    403,
  );
  assert.equal(
    (await worker.fetch(new Request('https://spire.example.com/api/persona', { headers: { authorization: `Bearer ${proposeToken}` } }), env)).status,
    403,
  );
  assert.equal(
    (await worker.fetch(new Request('https://spire.example.com/api/deck-purity', { headers: { authorization: `Bearer ${proposeToken}` } }), env)).status,
    403,
  );
  assert.equal(
    (await worker.fetch(new Request('https://spire.example.com/api/jokers', { method: 'POST', headers: { authorization: `Bearer ${readToken}` }, body: JSON.stringify({ jokers: ['dawn_shield'] }) }), env)).status,
    403,
  );

  // Owner-only guard: OAuth tokens (even with full read+propose scope and spoofed x-assistwen-owner header)
  // are rejected with 403 owner_token_required on all 5 owner-configuration/sync write routes, while POST /api/triage works.
  const ownerOnlyRoutes: Array<{ path: string; body: unknown }> = [
    { path: '/api/persona', body: { styleAttunementPct: 99 } },
    { path: '/api/contacts', body: { addr: 'vip@partner.example.org', vipTier: 3 } },
    { path: '/api/jokers', body: { jokers: ['dawn_shield'] } },
    { path: '/api/rest-day', body: { date: '2026-12-13' } },
    { path: '/api/sync-now', body: {} },
  ];
  for (const route of ownerOnlyRoutes) {
    const oauthRes = await worker.fetch(
      new Request(`https://spire.example.com${route.path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fullToken}`,
          'content-type': 'application/json',
          'x-assistwen-owner': '1',
        },
        body: JSON.stringify(route.body),
      }),
      env,
    );
    assert.equal(oauthRes.status, 403, `Expected 403 for OAuth token on ${route.path}`);
    assert.deepEqual(await oauthRes.json(), { error: 'owner_token_required' });

    const directMissingHeader = await spire.fetch(
      new Request(`https://spire.example.com${route.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(route.body),
      }),
    );
    assert.equal(directMissingHeader.status, 403, `Expected 403 for direct DO call without owner header on ${route.path}`);
    assert.deepEqual(await directMissingHeader.json(), { error: 'owner_token_required' });

    const directZeroHeader = await spire.fetch(
      new Request(`https://spire.example.com${route.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-assistwen-owner': '0' },
        body: JSON.stringify(route.body),
      }),
    );
    assert.equal(directZeroHeader.status, 403, `Expected 403 for direct DO call with x-assistwen-owner: 0 on ${route.path}`);
    assert.deepEqual(await directZeroHeader.json(), { error: 'owner_token_required' });
  }

  const oauthTriage = await worker.fetch(
    new Request('https://spire.example.com/api/triage', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullToken}`,
        'content-type': 'application/json',
        'x-assistwen-owner': '1',
      },
      body: JSON.stringify({ kind: 'reply', title: 'Propose Reply', payloadText: 'Draft text for owner review.' }),
    }),
    env,
  );
  assert.equal(oauthTriage.status, 200);
  assert.equal(((await oauthTriage.json()) as { state: string }).state, 'pending');

  // Trigger owner-authenticated POST /api/sync-now
  const syncNowRes = await worker.fetch(
    new Request('https://spire.example.com/api/sync-now', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}` },
    }),
    env,
  );
  assert.equal(syncNowRes.status, 200);
  const syncNowJson = (await syncNowRes.json()) as {
    ok: boolean;
    syncedMessages: number;
    syncedEvents: number;
    syncedContacts: number;
    personaSynced: boolean;
  };
  assert.equal(syncNowJson.ok, true);
  assert.equal(syncNowJson.syncedMessages, 2);
  assert.equal(syncNowJson.syncedEvents, 1);
  assert.equal(syncNowJson.syncedContacts, 1);
  assert.equal(syncNowJson.personaSynced, true);
  assert.ok(calls.some((u) => u === 'https://oauth2.googleapis.com/token'));
  const postSyncMetaDump = JSON.stringify(spire.sql.all('SELECT key, value FROM meta'));
  assert.doesNotMatch(postSyncMetaDump, /g-sec-binding-1|g-ref-binding-1|gh-vault-binding-1|refreshed-g-tok/);

  const edgeTruncated = spire.sql.all<{ len: number }>(
    "SELECT length(body_text) AS len FROM messages WHERE message_id = 'edge-m1'",
  )[0]!;
  assert.equal(edgeTruncated.len, 16_384);

  // GET /api/contacts & owner-only POST /api/contacts
  const contactsRes = await worker.fetch(
    new Request('https://spire.example.com/api/contacts', { headers: { authorization: `Bearer ${readToken}` } }),
    env,
  );
  assert.equal(contactsRes.status, 200);
  const contactsJson = (await contactsRes.json()) as { contacts: Array<{ email: string; vipTier: number; name: string | null }> };
  assert.equal(contactsJson.contacts[0]?.email, 'vip@partner.example.org');
  assert.equal(contactsJson.contacts[0]?.vipTier, 2);

  assert.equal(
    (
      await worker.fetch(
        new Request('https://spire.example.com/api/contacts', {
          method: 'POST',
          headers: { authorization: `Bearer ${readToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ addr: 'vip@partner.example.org', vipTier: 0 }),
        }),
        env,
      )
    ).status,
    403,
  );

  const contactPostBad = await worker.fetch(
    new Request('https://spire.example.com/api/contacts', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ addr: 'not-an-email', vipTier: 1 }),
    }),
    env,
  );
  assert.equal(contactPostBad.status, 400);

  const contactPostOk = await worker.fetch(
    new Request('https://spire.example.com/api/contacts', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ addr: 'vip@partner.example.org', vipTier: 3 }),
    }),
    env,
  );
  assert.equal(contactPostOk.status, 200);
  const contactPostJson = (await contactPostOk.json()) as { ok: boolean; email: string; vipTier: number };
  assert.equal(contactPostJson.ok, true);
  assert.equal(contactPostJson.email, 'vip@partner.example.org');
  assert.equal(contactPostJson.vipTier, 3);

  const contactsAfter = (await (
    await worker.fetch(
      new Request('https://spire.example.com/api/contacts', { headers: { authorization: `Bearer ${readToken}` } }),
      env,
    )
  ).json()) as { contacts: Array<{ email: string; vipTier: number; name: string | null }> };
  assert.equal(contactsAfter.contacts[0]?.vipTier, 3);
  assert.equal(contactsAfter.contacts[0]?.name, contactsJson.contacts[0]?.name);

  // GET /api/persona & owner-only POST /api/persona
  const personaGet = await worker.fetch(
    new Request('https://spire.example.com/api/persona', { headers: { authorization: `Bearer ${readToken}` } }),
    env,
  );
  assert.equal(personaGet.status, 200);
  const personaData = (await personaGet.json()) as { persona: { styleMd: string; initiativesMd: string } };
  assert.equal(personaData.persona.styleMd, 'Concise, warm, and direct.');
  assert.equal(personaData.persona.initiativesMd, '- Ship S7 edge sync');

  const personaPost = await worker.fetch(
    new Request('https://spire.example.com/api/persona', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ styleAttunementPct: 94, standingReplies: { ack: 'Got it, thanks.' } }),
    }),
    env,
  );
  assert.equal(personaPost.status, 200);
  const updatedPersona = (await personaPost.json()) as { persona: { styleAttunementPct: number; styleMd: string } };
  assert.equal(updatedPersona.persona.styleAttunementPct, 94);
  assert.equal(updatedPersona.persona.styleMd, 'Concise, warm, and direct.');

  // GET /api/deck-purity: 3 personal (<old-msg>, <huge-recent>, edge-m1) + 1 marketing (edge-m2) = 75%
  const purityRes = await worker.fetch(
    new Request('https://spire.example.com/api/deck-purity', { headers: { authorization: `Bearer ${readToken}` } }),
    env,
  );
  assert.equal(purityRes.status, 200);
  const purityJson = (await purityRes.json()) as { deckPurityPct: number; humanCount: number; newsletterCount: number; totalCount: number };
  assert.equal(purityJson.humanCount, 3);
  assert.equal(purityJson.newsletterCount, 1);
  assert.equal(purityJson.totalCount, 4);
  assert.equal(purityJson.deckPurityPct, 75);

  // Owner-only POST /api/jokers + POST /api/rest-day
  const badJoker = await worker.fetch(
    new Request('https://spire.example.com/api/jokers', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jokers: ['not_a_joker'] }),
    }),
    env,
  );
  assert.equal(badJoker.status, 400);

  const goodJoker = await worker.fetch(
    new Request('https://spire.example.com/api/jokers', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jokers: ['dawn_shield', 'vip_beacon', 'voice_mirror', 'scroll_binder'] }),
    }),
    env,
  );
  assert.equal(goodJoker.status, 200);
  assert.deepEqual(((await goodJoker.json()) as { activeJokers: string[] }).activeJokers, ['dawn_shield', 'vip_beacon', 'voice_mirror']);

  const restAdd = await worker.fetch(
    new Request('https://spire.example.com/api/rest-day', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-13' }),
    }),
    env,
  );
  assert.equal(restAdd.status, 200);
  assert.deepEqual(((await restAdd.json()) as { restDays: string[] }).restDays, ['2026-12-13']);

  const restToggleOff = await worker.fetch(
    new Request('https://spire.example.com/api/rest-day', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-13' }),
    }),
    env,
  );
  assert.equal(restToggleOff.status, 200);
  assert.deepEqual(((await restToggleOff.json()) as { restDays: string[] }).restDays, []);

  for (const badDate of ['2026-12-13xyz', '2026-99-99', '2026-02-30']) {
    const badRest = await worker.fetch(
      new Request('https://spire.example.com/api/rest-day', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ date: badDate }),
      }),
      env,
    );
    assert.equal(badRest.status, 400, `Expected 400 for invalid rest day ${badDate}`);
  }
});

test('Edge DO drains Gmail overflow queue, recovers from expired historyId 404, cancels missing calendar events, and archives @removed Microsoft items', async () => {
  const ctx = createMemoryDurableContext();
  const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
  let phase: 'overflow' | 'expired404' | 'cancelled' | 'truncated20' = 'overflow';

  const googleFetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'g-tok-1', expires_in: 3600 }));
    }
    if (u.includes('/users/me/history?')) {
      if (phase === 'expired404') {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          historyId: '6002',
          history: [
            { messagesAdded: [{ message: { id: 'q-m1' } }, { message: { id: 'q-m2' } }, { message: { id: 'q-m3' } }] },
          ],
        }),
      );
    }
    if (u.includes('/users/me/messages?')) {
      return new Response(JSON.stringify({ messages: [{ id: 'backfill-1' }] }));
    }
    if (u.endsWith('/users/me/profile')) {
      return new Response(JSON.stringify({ emailAddress: 'owner@example.com', historyId: '7001' }));
    }
    if (u.includes('/users/me/messages/')) {
      const id = u.split('/messages/')[1]!.split('?')[0]!;
      return new Response(
        JSON.stringify({
          id,
          threadId: `th-${id}`,
          snippet: `Body for ${id}`,
          payload: {
            headers: [
              { name: 'From', value: 'alice@example.org' },
              { name: 'To', value: 'owner@example.com' },
              { name: 'Subject', value: `Subject ${id}` },
              { name: 'Date', value: '2026-12-12T10:00:00Z' },
            ],
            body: { data: b64u(`Plain text for ${id}`) },
            mimeType: 'text/plain',
          },
        }),
      );
    }
    const parsed = new URL(u);
    if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/calendar/v3/calendars/primary/events') {
      if (phase === 'cancelled') {
        return new Response(JSON.stringify({ items: [] }));
      }
      const tomorrowStart = new Date(Date.now() + 24 * 3_600_000).toISOString();
      const tomorrowEnd = new Date(Date.now() + 25 * 3_600_000).toISOString();
      if (phase === 'truncated20') {
        const twentyItems = Array.from({ length: 20 }, (_, i) => ({
          id: `ev-top-${i + 1}`,
          summary: `Meeting ${i + 1}`,
          start: { dateTime: tomorrowStart, timeZone: 'UTC' },
          end: { dateTime: tomorrowEnd, timeZone: 'UTC' },
        }));
        return new Response(JSON.stringify({ items: twentyItems }));
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'ev-cancel-me',
              summary: 'Soon Cancelled Meeting',
              start: { dateTime: tomorrowStart, timeZone: 'UTC' },
              end: { dateTime: tomorrowEnd, timeZone: 'UTC' },
            },
          ],
        }),
      );
    }
    if (parsed.hostname === 'people.googleapis.com') {
      return new Response(JSON.stringify({ connections: [] }));
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const spire = new AssistwenSpire(
    ctx,
    { GOOGLE_REFRESH_TOKEN: 'g-ref-1', GOOGLE_CLIENT_SECRET: 'g-sec-1' },
    undefined,
    googleFetch,
  );
  const env = makeEnv(spire);
  spire.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'provider_sync_config',
    JSON.stringify({
      provider: 'google',
      accountId: 'g-queue',
      address: 'owner@example.com',
      clientId: 'cid-1',
      historyId: '6000',
      maxMessages: 2,
    }),
  );

  // Tick 1: history returns 3 IDs, maxMessages=2 -> syncs 2, queues q-m3 in pendingMessageIds
  const tick1 = await (await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }))).json() as {
    syncedMessages: number;
    syncedEvents: number;
  };
  assert.equal(tick1.syncedMessages, 2);
  assert.equal(tick1.syncedEvents, 1);
  const cfgAfter1 = JSON.parse(
    spire.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'provider_sync_config'")[0]!.value,
  ) as { historyId: string; pendingMessageIds?: string[] };
  assert.equal(cfgAfter1.historyId, '6002');
  assert.deepEqual(cfgAfter1.pendingMessageIds, ['q-m3']);

  // Tick 2: drains queued q-m3 and clears pendingMessageIds
  const tick2 = await (await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }))).json() as {
    syncedMessages: number;
  };
  assert.equal(tick2.syncedMessages, 1);
  const cfgAfter2 = JSON.parse(
    spire.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'provider_sync_config'")[0]!.value,
  ) as { pendingMessageIds?: string[] };
  assert.equal(cfgAfter2.pendingMessageIds, undefined);

  // Tick 3: expired historyId 404 -> backfills + resets historyId from profile + cancels missing event
  phase = 'expired404';
  const tick3 = await (await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }))).json() as {
    syncedMessages: number;
  };
  assert.equal(tick3.syncedMessages, 1);
  const cfgAfter3 = JSON.parse(
    spire.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'provider_sync_config'")[0]!.value,
  ) as { historyId?: string };
  assert.equal(cfgAfter3.historyId, '7001');

  phase = 'cancelled';
  await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }));
  const cancelledRow = spire.sql.all<{ busy_status: string }>(
    "SELECT busy_status FROM calendar_events WHERE event_uid = 'ev-cancel-me'",
  )[0]!;
  assert.equal(cancelledRow.busy_status, 'cancelled');

  // 20-event (possibly truncated) Google Calendar response must NOT cancel existing stored event #21
  const keepStart = new Date(Date.now() + 36 * 3_600_000).toISOString();
  const keepEnd = new Date(Date.now() + 37 * 3_600_000).toISOString();
  spire.sql.run(
    `INSERT INTO calendar_events (account_id, provider, event_uid, title, start_at, end_at, tz, busy_status, attendees_json, updated_at)
     VALUES (?, 'google', 'ev-keep-21', 'Stored Event 21', ?, ?, 'UTC', 'busy', '[]', ?)`,
    'g-queue',
    keepStart,
    keepEnd,
    new Date().toISOString(),
  );
  phase = 'truncated20';
  await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }));
  const keptRow = spire.sql.all<{ busy_status: string }>(
    "SELECT busy_status FROM calendar_events WHERE event_uid = 'ev-keep-21'",
  )[0]!;
  assert.equal(keptRow.busy_status, 'busy');

  // Microsoft @removed archives message without overwriting body_text and respects maxpagesize without dropping page items
  const msCtx = createMemoryDurableContext();
  const preferHeaders: string[] = [];
  const msFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(input));
    if (parsed.hostname === 'login.microsoftonline.com' && parsed.pathname.endsWith('/oauth2/v2.0/token')) {
      return new Response(JSON.stringify({ access_token: 'ms-tok-1', expires_in: 3600 }));
    }
    if (parsed.hostname === 'graph.microsoft.com' && parsed.pathname.endsWith('/messages/delta')) {
      const headers = new Headers(init?.headers);
      const pref = headers.get('Prefer');
      if (pref) preferHeaders.push(pref);
      return new Response(
        JSON.stringify({
          value: [
            { id: 'ms-del-1', '@removed': { reason: 'deleted' } },
            { id: 'ms-keep-1', conversationId: 'cv1', from: { emailAddress: { address: 'a@example.org' } }, subject: 'Keep 1', bodyPreview: 'B1' },
            { id: 'ms-keep-2', conversationId: 'cv2', from: { emailAddress: { address: 'b@example.org' } }, subject: 'Keep 2', bodyPreview: 'B2' },
            { id: 'ms-keep-3', conversationId: 'cv3', from: { emailAddress: { address: 'c@example.org' } }, subject: 'Keep 3', bodyPreview: 'B3' },
          ],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=done',
        }),
      );
    }
    if (parsed.hostname === 'graph.microsoft.com' && parsed.pathname.endsWith('/calendarView')) {
      return new Response(JSON.stringify({ value: [] }));
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const msSpire = new AssistwenSpire(
    msCtx,
    { MICROSOFT_REFRESH_TOKEN: 'ms-ref-1', MICROSOFT_CLIENT_SECRET: 'ms-sec-1' },
    undefined,
    msFetch,
  );
  const msEnv = makeEnv(msSpire);
  const ts = String(Math.floor(Date.now() / 1000));
  const seedMs = JSON.stringify({
    accountId: 'ms-1',
    address: 'owner@example.com',
    provider: 'microsoft',
    messages: [
      {
        messageId: 'ms-del-1',
        fromAddr: 'peer@example.org',
        toAddrs: ['owner@example.com'],
        subject: 'Keep body intact',
        date: '2026-12-12T10:00:00Z',
        folder: 'INBOX',
        bodyText: 'Important preserved text',
      },
    ],
  });
  await worker.fetch(
    new Request('https://spire.example.com/link/sync', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': await signLinkPayload(msEnv.LINK_HMAC_SECRET, ts, seedMs) },
      body: seedMs,
    }),
    msEnv,
  );
  msSpire.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'provider_sync_config',
    JSON.stringify({ provider: 'microsoft', accountId: 'ms-1', address: 'owner@example.com', clientId: 'ms-cid', maxMessages: 2 }),
  );
  const msSyncRes = (await (await msSpire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }))).json()) as {
    syncedMessages: number;
  };
  assert.equal(preferHeaders[0], 'odata.maxpagesize=2');
  assert.equal(msSyncRes.syncedMessages, 3);
  const archivedRow = msSpire.sql.all<{ folder: string; body_text: string }>(
    "SELECT folder, body_text FROM messages WHERE message_id = 'ms-del-1'",
  )[0]!;
  assert.equal(archivedRow.folder, 'Archive');
  assert.equal(archivedRow.body_text, 'Important preserved text');
  void env;
});

test('AssistwenSpire archives sample rows idempotently across multiple cycles and reconciles legacy primary duplicates without losing unrelated rows', async () => {
  const ctx = createMemoryDurableContext();
  const spire = new AssistwenSpire(ctx, {});
  const env = makeEnv(spire);
  const ts = String(Math.floor(Date.now() / 1000));

  const postSync = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const sig = await signLinkPayload(env.LINK_HMAC_SECRET, ts, body);
    const res = await worker.fetch(
      new Request('https://spire.example.com/link/sync', {
        method: 'POST',
        headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': sig },
        body,
      }),
      env,
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { ok: boolean; syncedMessages: number };
  };

  // Seed legacy 'primary' batch with one overlapping Gmail message and one unrelated message.
  await postSync({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      { messageId: '<overlap@example.com>', fromAddr: 'a@example.org', subject: 'Overlap', date: '2026-12-10T10:00:00Z', folder: 'INBOX' },
      { messageId: '<unrelated@example.com>', fromAddr: 'b@example.org', subject: 'Unrelated Legacy', date: '2026-12-10T09:00:00Z', folder: 'INBOX' },
    ],
  });

  // Cycle 1: upload sample batch with current timestamp, then sync older live mail under google:<addr>.
  await postSync({
    accountId: 'sample-demo',
    address: 'demo@example.com',
    provider: 'google',
    messages: [{ messageId: '<sample-1@example.com>', fromAddr: 'demo@example.org', subject: 'Sample 1', folder: 'INBOX' }],
  });
  await postSync({
    accountId: 'google:owner@example.com',
    address: 'owner@example.com',
    provider: 'google',
    reconcileLegacy: true,
    messages: [
      { messageId: '<overlap@example.com>', fromAddr: 'a@example.org', subject: 'Overlap', date: '2026-12-10T10:00:00Z', folder: 'INBOX' },
    ],
  });

  // Distinct secondary mailbox archiving a shared message must NOT hide active primary inbox mail.
  await postSync({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      { messageId: '<shared-sec@example.com>', fromAddr: 's@example.org', subject: 'Shared Primary Active', date: '2026-12-10T11:00:00Z', folder: 'INBOX' },
    ],
  });
  await postSync({
    accountId: 'google:secondary@example.com',
    address: 'secondary@example.com',
    provider: 'google',
    messages: [
      { messageId: '<shared-sec@example.com>', fromAddr: 's@example.org', subject: 'Shared Secondary Archived', date: '2026-12-10T11:05:00Z', folder: 'Archive' },
    ],
  });

  // Synthetic per-folder fallback IDs (<uid-N@acct>) in different folders must never collapse.
  await postSync({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      { messageId: '<uid-42@primary>', fromAddr: 'u1@example.org', subject: 'Inbox UID 42', date: '2026-12-10T12:00:00Z', folder: 'INBOX' },
      { messageId: '<uid-42@primary>', fromAddr: 'u2@example.org', subject: 'Work UID 42', date: '2026-12-10T11:55:00Z', folder: 'Work' },
    ],
  });

  // Cycle 2: re-upload sample batch and clean up again (must not fail on unique Archive index).
  await postSync({
    accountId: 'sample-demo',
    address: 'demo@example.com',
    provider: 'google',
    messages: [{ messageId: '<sample-1@example.com>', fromAddr: 'demo@example.org', subject: 'Sample 1', folder: 'INBOX' }],
  });
  await postSync({
    accountId: 'sample-demo',
    address: 'demo@example.com',
    provider: 'google',
    messages: [],
    removedMessageIds: ['<sample-1@example.com>'],
  });

  // Multi-folder archival on the same (account_id, message_id) must move one to 'Archive' and the rest to 'Archive#<id>'.
  await postSync({
    accountId: 'google:multi@example.com',
    address: 'multi@example.com',
    provider: 'google',
    messages: [
      { messageId: '<dual-folder@example.com>', fromAddr: 'c@example.org', subject: 'Dual', date: '2026-12-09T10:00:00Z', folder: 'INBOX' },
      { messageId: '<dual-folder@example.com>', fromAddr: 'c@example.org', subject: 'Dual', date: '2026-12-09T10:00:00Z', folder: 'Sent' },
    ],
  });
  await postSync({
    accountId: 'google:multi@example.com',
    address: 'multi@example.com',
    provider: 'google',
    messages: [],
    removedMessageIds: ['<dual-folder@example.com>'],
  });

  // Cycle 3: active (un-archived) sample-% rows stay suppressed behind live mail on both /api/hand and MCP list_hand.
  await postSync({
    accountId: 'sample-demo',
    address: 'demo@example.com',
    provider: 'google',
    messages: [{ messageId: '<sample-1@example.com>', fromAddr: 'demo@example.org', subject: 'Sample 1', folder: 'INBOX' }],
  });

  const handRes = await worker.fetch(
    new Request('https://spire.example.com/api/hand', {
      headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}` },
    }),
    env,
  );
  assert.equal(handRes.status, 200);
  const { hand } = (await handRes.json()) as { hand: Array<{ message_id: string }> };
  assert.deepEqual(
    hand.map((h) => h.message_id),
    ['<uid-42@primary>', '<uid-42@primary>', '<shared-sec@example.com>', '<overlap@example.com>', '<unrelated@example.com>'],
  );

  const mcpRes = await worker.fetch(
    new Request('https://spire.example.com/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_hand', arguments: { limit: 5 } },
      }),
    }),
    env,
  );
  assert.equal(mcpRes.status, 200);
  const mcpData = (await mcpRes.json()) as { result?: { content?: Array<{ text?: string }> } };
  const mcpHand = JSON.parse(mcpData.result?.content?.[0]?.text ?? '[]') as Array<{ message_id: string }>;
  assert.deepEqual(
    mcpHand.map((h) => h.message_id),
    ['<uid-42@primary>', '<uid-42@primary>', '<shared-sec@example.com>', '<overlap@example.com>', '<unrelated@example.com>'],
  );
});

test('Microsoft cron sync reconciles migrated primary copy so subsequent inbox removals do not resurface legacy mail', async () => {
  const ctx = createMemoryDurableContext();
  let removedStep = false;
  const msFetch = (async (input: string | URL | Request) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (u.hostname === 'login.microsoftonline.com') {
      return new Response(JSON.stringify({ access_token: 'ms-acc-mig', refresh_token: 'ms-ref-mig' }));
    }
    if (u.hostname === 'graph.microsoft.com' && u.pathname.endsWith('/delta')) {
      return new Response(
        JSON.stringify({
          value: removedStep
            ? [{ id: 'ms-mig-1', '@removed': { reason: 'deleted' } }]
            : [
                {
                  id: 'ms-mig-1',
                  conversationId: 'cv-mig-1',
                  from: { emailAddress: { address: 'peer@example.org' } },
                  subject: 'Migrated Message',
                  bodyPreview: 'Body',
                },
              ],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=step2',
        }),
      );
    }
    if (u.hostname === 'graph.microsoft.com' && u.pathname.endsWith('/calendarView')) {
      return new Response(JSON.stringify({ value: [] }));
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const spire = new AssistwenSpire(ctx, { MICROSOFT_REFRESH_TOKEN: 'ms-ref-mig' }, undefined, msFetch);
  const env = makeEnv(spire);
  const ts = String(Math.floor(Date.now() / 1000));
  const legacyPayload = JSON.stringify({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'microsoft',
    messages: [
      { messageId: 'ms-mig-1', fromAddr: 'peer@example.org', subject: 'Migrated Message', date: '2026-12-10T10:00:00Z', folder: 'INBOX' },
    ],
  });
  await worker.fetch(
    new Request('https://spire.example.com/link/sync', {
      method: 'POST',
      headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': await signLinkPayload(env.LINK_HMAC_SECRET, ts, legacyPayload) },
      body: legacyPayload,
    }),
    env,
  );

  spire.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'provider_sync_config',
    JSON.stringify({ provider: 'microsoft', accountId: 'ms-1', address: 'owner@example.com', clientId: 'ms-cid', maxMessages: 5 }),
  );
  // Step 1: cron sync under new accountId ms-1 while ms-mig-1 is active -> reconciles legacy 'primary' copy.
  await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }));
  // Step 2: Microsoft inbox delta removes ms-mig-1 -> neither ms-1 nor 'primary' resurfaces in hand.
  removedStep = true;
  await spire.fetch(new Request('https://spire.internal/internal/cron-sync', { method: 'POST' }));

  const handRes = await worker.fetch(
    new Request('https://spire.example.com/api/hand', { headers: { authorization: `Bearer ${env.MCP_BEARER_TOKEN}` } }),
    env,
  );
  assert.equal(handRes.status, 200);
  const { hand } = (await handRes.json()) as { hand: Array<{ message_id: string }> };
  assert.deepEqual(hand, []);
});

test('MCP fetch prefers active canonical rows over archived legacy primary copies and still falls back when archived', async () => {
  const ctx = createMemoryDurableContext();
  const spire = new AssistwenSpire(ctx, {});
  const env = makeEnv(spire);
  const postSync = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signLinkPayload(env.LINK_HMAC_SECRET, ts, body);
    const res = await worker.fetch(
      new Request('https://spire.example.com/link/sync', {
        method: 'POST',
        headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': sig, 'content-type': 'application/json' },
        body,
      }),
      env,
    );
    assert.equal(res.status, 200);
  };
  const callMcp = async (name: string, args: Record<string, unknown>) => {
    const res = await worker.fetch(
      new Request('https://spire.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      env,
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as { result?: { content?: Array<{ text?: string }> } };
    return JSON.parse(data.result?.content?.[0]?.text ?? 'null');
  };

  await postSync({
    accountId: 'primary',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      {
        messageId: '<reconcile-fetch@example.com>',
        fromAddr: 'vip@example.org',
        subject: 'Fetch Preference',
        date: '2026-12-11T12:00:00Z',
        folder: 'INBOX',
        bodyText: 'Old legacy body',
      },
    ],
  });

  await postSync({
    accountId: 'google:owner@example.com',
    address: 'owner@example.com',
    provider: 'google',
    reconcileLegacy: true,
    messages: [
      {
        messageId: '<reconcile-fetch@example.com>',
        fromAddr: 'vip@example.org',
        subject: 'Fetch Preference',
        date: '2026-12-10T09:00:00Z',
        folder: 'INBOX',
        bodyText: 'Fresh canonical body',
      },
    ],
  });

  const hand = (await callMcp('list_hand', { limit: 5 })) as Array<{ message_id: string }>;
  assert.deepEqual(
    hand.map((h) => h.message_id),
    ['<reconcile-fetch@example.com>'],
  );

  const fetchedActive = (await callMcp('fetch', {
    id: 'assistwen://message/%3Creconcile-fetch%40example.com%3E',
  })) as {
    text: string;
    metadata: { accountId: string; folder: string; date: string };
  };
  assert.equal(fetchedActive.text, 'Fresh canonical body');
  assert.equal(fetchedActive.metadata.accountId, 'google:owner@example.com');
  assert.equal(fetchedActive.metadata.folder, 'INBOX');
  assert.equal(fetchedActive.metadata.date, '2026-12-10T09:00:00.000Z');

  await postSync({
    accountId: 'google:owner@example.com',
    address: 'owner@example.com',
    provider: 'google',
    messages: [],
    removedMessageIds: ['<reconcile-fetch@example.com>'],
  });

  const fetchedArchived = (await callMcp('fetch', {
    id: '<reconcile-fetch@example.com>',
  })) as {
    text: string;
    metadata: { accountId: string; folder: string };
  };
  assert.equal(fetchedArchived.text, 'Fresh canonical body');
  assert.equal(fetchedArchived.metadata.accountId, 'google:owner@example.com');
  assert.equal(fetchedArchived.metadata.folder, 'Archive');
});

test('MCP search returns row-qualified ids so fetch preserves searched body when IMAP and Gmail copies share messageId and date', async () => {
  const ctx = createMemoryDurableContext();
  const spire = new AssistwenSpire(ctx, {});
  const env = makeEnv(spire);
  const postSync = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signLinkPayload(env.LINK_HMAC_SECRET, ts, body);
    const res = await worker.fetch(
      new Request('https://spire.example.com/link/sync', {
        method: 'POST',
        headers: { 'x-assistwen-ts': ts, 'x-assistwen-sig': sig, 'content-type': 'application/json' },
        body,
      }),
      env,
    );
    assert.equal(res.status, 200);
  };
  const callMcpRaw = async (name: string, args: Record<string, unknown>) => {
    const res = await worker.fetch(
      new Request('https://spire.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      env,
    );
    assert.equal(res.status, 200);
    return (await res.json()) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean };
      error?: { message?: string };
    };
  };

  await postSync({
    accountId: 'imap:owner@example.com',
    address: 'owner@example.com',
    provider: 'imap',
    messages: [
      {
        messageId: '<inv-nimbus@example.com>',
        fromAddr: 'billing@example.org',
        subject: 'Invoice #9910',
        date: '2026-12-10T10:00:00Z',
        folder: 'INBOX',
        bodyText: 'Invoice #9910 total 420 USD with reference Nimbus at the bottom of the full body.',
      },
    ],
  });

  await postSync({
    accountId: 'google:owner@example.com',
    address: 'owner@example.com',
    provider: 'google',
    messages: [
      {
        messageId: '<inv-nimbus@example.com>',
        fromAddr: 'billing@example.org',
        subject: 'Invoice #9910',
        date: '2026-12-10T10:00:00Z',
        folder: 'INBOX',
        bodyText: 'Invoice #9910 snippet SnippetTagOnly',
      },
    ],
  });

  const nimbusSearch = JSON.parse((await callMcpRaw('search', { query: 'Nimbus' })).result!.content![0]!.text!) as {
    results: Array<{ id: string; accountId: string }>;
  };
  assert.equal(nimbusSearch.results.length, 1);
  assert.equal(nimbusSearch.results[0]!.accountId, 'imap:owner@example.com');

  const nimbusFetch = JSON.parse((await callMcpRaw('fetch', { id: nimbusSearch.results[0]!.id })).result!.content![0]!.text!) as {
    text: string;
    metadata: { accountId: string };
  };
  assert.match(nimbusFetch.text, /Nimbus/);
  assert.equal(nimbusFetch.metadata.accountId, 'imap:owner@example.com');

  const snippetSearch = JSON.parse((await callMcpRaw('search', { query: 'SnippetTagOnly' })).result!.content![0]!.text!) as {
    results: Array<{ id: string; accountId: string }>;
  };
  assert.equal(snippetSearch.results.length, 1);
  assert.equal(snippetSearch.results[0]!.accountId, 'google:owner@example.com');

  const snippetFetch = JSON.parse((await callMcpRaw('fetch', { id: snippetSearch.results[0]!.id })).result!.content![0]!.text!) as {
    text: string;
    metadata: { accountId: string };
  };
  assert.match(snippetFetch.text, /SnippetTagOnly/);
  assert.equal(snippetFetch.metadata.accountId, 'google:owner@example.com');

  const unqualifiedFetch = JSON.parse((await callMcpRaw('fetch', { id: '<inv-nimbus@example.com>' })).result!.content![0]!.text!) as {
    text: string;
    metadata: { accountId: string };
  };
  assert.match(unqualifiedFetch.text, /Nimbus/);
  assert.equal(unqualifiedFetch.metadata.accountId, 'imap:owner@example.com');

  const bogusRowRes = await callMcpRaw('fetch', {
    id: 'assistwen://message/%3Cinv-nimbus%40example.com%3E?row=999999',
  });
  assert.equal(bogusRowRes.result?.isError, true);
  assert.match(
    bogusRowRes.result?.content?.[0]?.text ?? '',
    /Invalid tool arguments or store state/,
  );
});
