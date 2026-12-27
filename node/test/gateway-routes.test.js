import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { attachWebSocketProxy, proxyModelsRequest } from '../src/proxy.js';
import { Store } from '../src/store.js';
import { CodexHostHealth } from '../src/codex-host-health.js';
import { MODEL_LISTING_TTL_MS, modelCatalogForStore } from '../src/codex-model-catalog.js';

const API_KEY = 'client-key';

function jwt(payload) {
  return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
}

function codex({ email = 'routes@example.com', accountId = 'acct-routes', refreshToken = null } = {}) {
  return {
    type: 'codex',
    authJson: JSON.stringify({ tokens: {
      access_token: jwt({ email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
      id_token: jwt({ email }),
      ...(refreshToken ? { refresh_token: refreshToken } : {})
    }})
  };
}

function configuredStore(dir, { compass = false } = {}) {
  const store = new Store(dir);
  const codexUpstream = store.create(codex());
  store.setCap(codexUpstream.id, { capDollars: 100 });
  let compassUpstream;
  if (compass) {
    compassUpstream = store.create({ type: 'compass', projectId: 'project-routes', projectKey: 'compass-secret' });
    store.setCap(compassUpstream.id, { capDollars: 100 });
  }
  return { store, codexUpstream, compassUpstream };
}

async function start(store, fetchImpl, apiKey = API_KEY) {
  const server = createServer(createApp({ store, fetchImpl, apiKey }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function gatewayFetch(base, path, options = {}) {
  return fetch(base + path, {
    ...options,
    headers: { authorization: `Bearer ${API_KEY}`, ...(options.headers || {}) }
  });
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test('caches live Codex models across listing routes while preserving the static fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-models-'));
  const { store, compassUpstream } = configuredStore(dir, { compass: true });
  let calls = 0;
  const { server, base } = await start(store, async (url, options) => {
    calls += 1;
    assert.equal(new URL(url).pathname, '/backend-api/codex/models');
    assert.match(new URL(url).searchParams.get('client_version'), /^\d+\.\d+\.\d+$/);
    assert.match(options.headers.authorization, /^Bearer header\./);
    assert.equal(options.headers['chatgpt-account-id'], 'acct-routes');
    return new Response(JSON.stringify({
      models: [
        { slug: 'gpt-new-live', input_modalities: ['text'], token: 'must-not-leak' },
        { slug: 'deepseek-v4.1-flash', context_window: 1_024 },
        { slug: 'gpt-6-sol', context_window: calls === 1 ? 500_000 : 272_000, max_output_tokens: 64_000 }
      ]
    }), { status: 200 });
  });
  try {
    const response = await gatewayFetch(base, '/v1/models');
    assert.equal(response.status, 200);
    const listed = (await response.json()).data;
    assert.deepEqual(listed.map((model) => model.id), [
      'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra-law', 'gpt-6-rosalind', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra',
      'claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'glm-5.3-flash', 'kimi-k3',
      'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214',
      'gpt-new-live'
    ]);
    for (const id of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
      assert.equal(listed.find((model) => model.id === id).context_window, 1_050_000);
      assert.equal(listed.find((model) => model.id === id).max_output_tokens, 128_000);
    }
    assert.equal(listed.find((model) => model.id === 'gpt-6-sol').context_window, 500_000);
    assert.equal(listed.find((model) => model.id === 'gpt-6-sol').max_output_tokens, 64_000);
    for (const id of ['claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5', 'claude-sonnet-5', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'glm-5.3-flash', 'kimi-k3']) {
      assert.equal(listed.find((model) => model.id === id).context_window, 1_000_000);
    }
    for (const id of ['claude-opus-5-5', 'claude-fable-5-1', 'claude-opus-5', 'claude-sonnet-5', 'glm-5.3-flash']) {
      assert.equal(listed.find((model) => model.id === id).max_output_tokens, 128_000);
    }
    assert.equal(listed.find((model) => model.id === 'kimi-k3').max_output_tokens, undefined);
    assert.equal(listed.find(({ id }) => id === 'deepseek-v4.1-flash').context_window, 1_048_576);
    const backend = await gatewayFetch(base, '/backend-api/codex/models');
    assert.match(backend.headers.get('etag'), /^W\/"cp-models-v1-[a-f0-9]{64}"$/);
    const backendBody = await backend.json();
    assert.equal(backendBody.models.find(({ id }) => id === 'gpt-new-live').token, undefined);
    assert.ok(backendBody.models.every(({ id }) => !id.startsWith('deepseek-')));
    assert.equal(backendBody.models.find(({ id }) => id === 'gpt-6-sol').context_window, 500_000);
    const alias = await gatewayFetch(base, '/backend-api/codex/v1/models');
    assert.equal((await alias.json()).models.find(({ id }) => id === 'gpt-6-sol').context_window, 500_000);
    store.update(compassUpstream.id, { routing: { models: ['deepseek-v4.1-flash-1017'] } });
    const restricted = await gatewayFetch(base, '/v1/models');
    const deepSeekIds = ({ data }) => data.map(({ id }) => id).filter((id) => id.startsWith('deepseek-'));
    assert.deepEqual(deepSeekIds(await restricted.json()), ['deepseek-v4.1-flash-1017']);
    const scoped = modelCatalogForStore(store).scopedAccountCatalog(compassUpstream.id);
    assert.deepEqual(deepSeekIds({ data: scoped.publicModels }), ['deepseek-v4.1-flash-1017']);
    assert.equal(calls, 1);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('routes DeepSeek inference across all three public HTTP endpoints through Compass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-deepseek-'));
  const { store, codexUpstream, compassUpstream } = configuredStore(dir, { compass: true });
  const calls = [];
  const { server, base } = await start(store, async (url, options) => {
    const target = new URL(url);
    const payload = JSON.parse(options.body);
    calls.push(target.pathname);
    assert.equal(target.host, 'compass.llm.shopee.io');
    assert.equal(options.headers.authorization, 'Bearer compass-secret');
    return Response.json({ model: payload.model, price_cost: 0.01 });
  });
  try {
    for (const [path, model, body] of [
      ['/responses', 'deepseek-v4.1-flash', { input: 'hello' }],
      ['/chat/completions', 'deepseek-v4.1-flash-1017', { messages: [{ role: 'user', content: 'hello' }] }],
      ['/messages', 'deepseek-v4.1-flash-1214', { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] }]
    ]) {
      const response = await gatewayFetch(base, `/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ ...body, model })
      });
      assert.equal(response.status, 200, path);
      assert.equal((await response.json()).model, model);
    }
    assert.deepEqual(calls, ['/compass-api/v1/responses', '/compass-api/v1/chat/completions', '/compass-api/v1/messages']);
    assert.equal(store.get(compassUpstream.id).spending.spentCostMicros, 30_000);
    assert.equal(store.get(codexUpstream.id).spending.spentCostMicros, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model listings retain discovered context on refresh failure before using static fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-model-fallback-'));
  const { store } = configuredStore(dir);
  let calls = 0;
  const { server, base } = await start(store, async () => {
    calls += 1;
    if (calls > 1) return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ models: [{ slug: 'gpt-6-sol', context_window: 272_000 }] }));
  });
  try {
    const live = await gatewayFetch(base, '/v1/models');
    assert.equal((await live.json()).data.find(({ id }) => id === 'gpt-6-sol').context_window, 272_000);
    modelCatalogForStore(store).entries.values().next().value.lastSuccessAt -= MODEL_LISTING_TTL_MS + 1;
    const cached = await gatewayFetch(base, '/v1/models');
    assert.equal((await cached.json()).data.find(({ id }) => id === 'gpt-6-sol').context_window, 272_000);
    assert.equal(calls, 2);
    const backoff = await gatewayFetch(base, '/v1/models');
    assert.equal((await backoff.json()).data.find(({ id }) => id === 'gpt-6-sol').context_window, 272_000);
    assert.equal(calls, 2);
    modelCatalogForStore(store).invalidate();
    const fallback = await gatewayFetch(base, '/v1/models');
    assert.equal((await fallback.json()).data.find(({ id }) => id === 'gpt-6-sol').context_window, 1_050_000);
    assert.equal(calls, 3);
  } finally {
    await close(server);
    store.sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('share and personal-share model listings cache only authorized accounts', async () => {
  for (const kind of ['share_session', 'personal_share']) {
    const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-share-model-refresh-'));
    const { store, codexUpstream } = configuredStore(dir);
    const other = store.create(codex({ email: 'other-model@example.com', accountId: 'acct-other' }));
    store.setCap(other.id, { capDollars: 100 });
    let calls = 0;
    const fetchImpl = async (_url, options) => {
      calls += 1;
      assert.equal(options.headers['chatgpt-account-id'], 'acct-routes');
      return new Response(JSON.stringify({ models: [
        { slug: 'gpt-6-sol', context_window: calls === 1 ? 400_000 : 272_000 }
      ] }));
    };
    const server = createServer((req, res) => {
      req.proxyAuth = {
        kind,
        scopeId: 'default',
        upstreamId: codexUpstream.id,
        personalShareSessions: [{ upstreamId: codexUpstream.id }]
      };
      void proxyModelsRequest({ req, res, path: '/v1/models', store, fetchImpl });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const expected of [400_000, 400_000]) {
        const response = await gatewayFetch(base, '/v1/models');
        assert.equal(response.status, 200);
        const models = (await response.json()).data;
        assert.equal(models.find(({ id }) => id === 'gpt-6-sol').context_window, expected);
        assert.equal(models.some(({ id }) => id.startsWith('claude-')), false);
      }
      assert.equal(calls, 1);
      assert.equal(modelCatalogForStore(store).entries.has(other.id), false);
    } finally {
      await close(server);
      store.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('routes a discovered model only to accounts known to support it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-model-routing-'));
  const store = new Store(dir);
  const first = store.create(codex({ email: 'first-model@example.com', accountId: 'acct-model-a' }));
  const second = store.create(codex({ email: 'second-model@example.com', accountId: 'acct-model-b' }));
  store.setCap(first.id, { capDollars: 100 });
  store.setCap(second.id, { capDollars: 100 });
  const dispatchedAccounts = [];
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    const accountId = options.headers['chatgpt-account-id'];
    if (path === '/backend-api/codex/models') {
      const models = accountId === 'acct-model-a' ? [{ slug: 'gpt-6.1-sol' }] : [{ slug: 'gpt-account-b' }];
      return new Response(JSON.stringify({ models }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.equal(path, '/backend-api/codex/responses');
    dispatchedAccounts.push(accountId);
    return new Response('data: {"type":"response.completed","response":{"id":"resp-model-a","status":"completed","output":[]}}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    assert.equal((await gatewayFetch(base, '/v1/models')).status, 200);
    const response = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'hello' })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(dispatchedAccounts, ['acct-model-a']);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects a model excluded by every live Codex catalog before dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-model-unavailable-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const { server, base } = await start(store, async (url) => {
    calls.push(new URL(url).pathname);
    assert.equal(new URL(url).pathname, '/backend-api/codex/models');
    return new Response(JSON.stringify({ models: [{ slug: 'gpt-6-sol' }] }), { status: 200 });
  });
  try {
    assert.equal((await gatewayFetch(base, '/v1/models')).status, 200);
    const response = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'hello' })
    });
    assert.equal(response.status, 403);
    assert.deepEqual((await response.json()).error, {
      type: 'permission_error', code: 'model_not_available',
      message: 'Model is not available on any eligible upstream', param: 'model'
    });
    assert.deepEqual(calls, ['/backend-api/codex/models']);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not fall through to Compass when live Codex catalogs exclude a Codex model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-model-compass-fallback-'));
  const { store } = configuredStore(dir, { compass: true });
  const calls = [];
  const { server, base } = await start(store, async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/backend-api/codex/models') {
      return new Response(JSON.stringify({ models: [{ slug: 'gpt-6-sol' }] }), { status: 200 });
    }
    assert.equal(path, '/compass-api/v1/responses');
    return new Response(JSON.stringify({ id: 'compass-response', output: [] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  });
  try {
    assert.equal((await gatewayFetch(base, '/v1/models')).status, 200);
    for (const sessionId of ['', 'ais-switch-session']) {
      for (const path of ['/v1/responses', '/v1/chat/completions']) {
        const response = await gatewayFetch(base, path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(sessionId ? { 'x-codex-session-id': sessionId } : {}) },
          body: JSON.stringify(path === '/v1/responses'
            ? { model: 'gpt-6.1-sol', input: 'hello', stream: true }
            : { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'hello' }] })
        });
        assert.equal(response.status, 403, `${path} with session ${sessionId}`);
        assert.equal((await response.json()).error.code, 'model_not_available');
      }
    }
    assert.deepEqual(calls, ['/backend-api/codex/models']);

    const explicit = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-upstream-type': 'compass' },
      body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'hello' })
    });
    assert.equal(explicit.status, 200);
    assert.deepEqual(calls, ['/backend-api/codex/models', '/compass-api/v1/responses']);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reports unavailable model when other Codex accounts are blocked for separate reasons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-model-mixed-'));
  const store = new Store(dir);
  const first = store.create(codex({ email: 'first-mixed@example.com', accountId: 'first-mixed' }));
  store.setCap(first.id, { capDollars: 100 });
  store.create(codex({ email: 'second-mixed@example.com', accountId: 'second-mixed' }));
  const { server, base } = await start(store, async (url) => {
    assert.equal(new URL(url).pathname, '/backend-api/codex/models');
    return new Response(JSON.stringify({ models: [{ slug: 'gpt-6-sol' }] }), { status: 200 });
  });
  try {
    assert.equal((await gatewayFetch(base, '/v1/models')).status, 200);
    const response = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'hello' })
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'model_not_available');
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('returns authenticated OpenAI-shaped errors for explicit unsupported routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-unsupported-routes-'));
  const { store } = configuredStore(dir);
  const { server, base } = await start(store, async () => { throw new Error('must not dispatch'); });
  try {
    const routes = [
      ['POST', '/v1/images/variations'],
      ['POST', '/v1/embeddings'],
      ['POST', '/v1/batches'],
      ['POST', '/v1/moderations'],
      ['POST', '/v1/fine_tuning/jobs'],
      ['GET', '/v1/responses/resp_fixture'],
      ['POST', '/v1/responses/resp_fixture/cancel'],
      ['DELETE', '/v1/responses/resp_fixture']
    ];
    for (const [method, path] of routes) {
      const response = await gatewayFetch(base, path, { method });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.deepEqual(await response.json(), {
        error: {
          type: 'invalid_request_error', code: 'unsupported_endpoint',
          message: 'Unsupported OpenAI /v1 endpoint', param: null
        }
      });
    }
    const unauthenticated = await fetch(base + '/v1/embeddings', { method: 'POST' });
    assert.equal(unauthenticated.status, 401);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone Codex search scopes references and uses normal eligibility and accounting', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-search-'));
  const { store, codexUpstream } = configuredStore(dir, { compass: true });
  const fallback = store.create(codex({ email: 'fallback@example.com', accountId: 'fallback' }));
  store.setCap(fallback.id, { capDollars: 100 });
  store.setPriorityList([codexUpstream.id, fallback.id]);
  store.createApiKey({ key: 'search-other-key' });
  const calls = [];
  const result = { output: 'search result', encrypted_output: 'opaque', results: [{ type: 'example' }], usage: { input_tokens: 12, output_tokens: 5 } };
  const { server, base } = await start(store, async (url, options) => {
    calls.push({ url: new URL(url).pathname, headers: options.headers, body: JSON.parse(options.body) });
    return options.headers['chatgpt-account-id'] === 'acct-routes' && calls.at(-1).body.commands?.fail
      ? new Response('{}', { status: 429, headers: { 'retry-after': '3600' } })
      : Response.json(calls.at(-1).body.commands?.malformed ? { output: [], private: 'hidden' } : result);
  });
  t.after(async () => { await close(server); store.sqlite.close(); rmSync(dir, { recursive: true, force: true }); });
  const path = '/backend-api/codex/alpha/search';
  const payload = { id: 'synthetic-search-id', model: 'gpt-6.1-sol', input: [{ type: 'message', role: 'user', content: 'query' }], commands: { search_query: [{ q: 'synthetic' }] } };
  const post = (body, headers = {}) => gatewayFetch(base, path, { method: 'POST', headers: { 'content-type': 'application/json', 'session-id': 'responses-session', 'x-codex-turn-state': 'private-state', ...headers }, body: JSON.stringify(body) });
  assert.equal((await fetch(base + path, { method: 'POST', body: '{' })).status, 401);
  assert.equal((await post(payload, { 'content-type': 'text/plain' })).status, 415);
  const invalid = await post({ ...payload, previous_response_id: 'resp_not_a_search' });
  assert.equal((await invalid.json()).error.code, 'unsupported_parameter');
  assert.equal(calls.length, 0);

  assert.deepEqual(await (await post(payload)).json(), result);
  assert.equal(calls[0].url, path);
  assert.match(calls[0].body.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0].body, { ...payload, id: calls[0].body.id });
  assert.equal(calls[0].headers['session-id'], undefined);
  assert.equal(calls[0].headers['x-codex-turn-state'], undefined);
  store.setPriorityList([fallback.id, codexUpstream.id]);
  assert.deepEqual(await (await post({ ...payload, commands: { open: [{ ref_id: 'turn0search0' }] } })).json(), result);
  assert.equal(calls[1].headers['chatgpt-account-id'], 'acct-routes');
  assert.equal(calls[1].body.id, calls[0].body.id);
  assert.equal((await post(payload, { authorization: 'Bearer search-other-key' })).status, 200);
  assert.notEqual(calls[2].body.id, calls[0].body.id);
  assert.deepEqual(await (await post({ ...payload, commands: { fail: {} } })).json(), result);
  assert.equal(calls.at(-1).headers['chatgpt-account-id'], 'fallback');
  const malformed = await post({ ...payload, commands: { malformed: true } });
  assert.equal(malformed.status, 502);
  assert.equal((await malformed.json()).error.code, 'invalid_upstream_response');
  assert.equal(store.sessionUpstream('responses-session', 'default', store.authenticateApiKey(API_KEY).id), null);
  const usage = await (await gatewayFetch(base, '/v1/usage')).json();
  assert.equal(usage.request_count, 3);
  assert.equal(usage.total_tokens, 51);
  assert.ok(usage.total_cost_usd > 0);
});

test('validates native JSON image references before dispatch while preserving the native envelope', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-inline-image-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const base64Png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
  const result = { data: [{ b64_json: base64Png }] };
  let badResult = false;
  const { server, base } = await start(store, async (url, options) => {
    calls.push({ path: new URL(url).pathname, body: Buffer.from(options.body).toString() });
    return Response.json(badResult ? { data: [{ url: 'https://example.com/not-downloaded' }] } : result);
  });
  t.after(async () => { await close(server); store.sqlite.close(); rmSync(dir, { recursive: true, force: true }); });
  const path = '/backend-api/codex/images/edits';
  const png = `data:image/png;base64,${base64Png}`;
  const webp = Buffer.from('524946460e000000574542505650384c020000000001', 'hex').toString('base64');
  const payload = { model: 'gpt-image-2', prompt: 'Edit these', images: [{ image_url: png }, { image_url: `data:image/webp;base64,${webp}` }] };
  const post = (body, route = path) => gatewayFetch(base, route, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body, null, 2) });
  for (const invalid of [
    { ...payload, images: [{ image_url: 'https://example.com/image.png' }] },
    { ...payload, images: [{ image_url: png.replace('/png', '/jpeg') }] },
    { ...payload, images: [{ file_id: 'file_abc' }] },
    { ...payload, images: Array(17).fill(payload.images[0]) },
    { ...payload, image: 'mixed' }, { ...payload, mask: null }
  ]) {
    assert.equal((await post(invalid)).status, 400);
    assert.equal((await post(invalid, '/v1/images/edits')).status, 400);
  }
  assert.equal((await post({ ...payload, model: 'gpt-image-1' }, '/v1/images/edits')).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post(payload)).status, 200);
  assert.deepEqual(calls, [{ path, body: JSON.stringify(payload, null, 2) }]);
  const edited = await post({ ...payload, user: 'not forwarded', output_format: 'png', response_format: 'b64_json' }, '/v1/images/edits');
  assert.deepEqual(await edited.json(), result);
  assert.equal(calls[1].path, path);
  assert.deepEqual(JSON.parse(calls[1].body), { ...payload, output_format: 'png', n: 1 });
  badResult = true;
  const failed = await post(payload, '/v1/images/edits');
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error.code, 'image_generation_failed');
  assert.equal(calls.length, 3);
});

test('maps compact and native backend media routes while preserving request bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-raw-routes-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, headers: options.headers, body: options.body });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'request-1',
        'x-oai-request-id': 'request-oai-1',
        'openai-request-id': 'request-openai-1'
      }
    });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const compact = await gatewayFetch(base, '/backend-api/codex/v1/responses/compact', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'compact', max_output_tokens: 128, temperature: 0.2, top_p: 0.9, reasoning: { effort: 'ultra' } })
    });
    assert.equal(compact.status, 200);
    assert.equal(JSON.parse(calls[0].body).input, 'compact');
    assert.equal(JSON.parse(calls[0].body).reasoning.effort, 'max');
    assert.equal(JSON.parse(calls[0].body).max_output_tokens, 128);
    assert.equal(JSON.parse(calls[0].body).temperature, 0.2);
    assert.equal(JSON.parse(calls[0].body).top_p, 0.9);
    assert.equal(compact.headers.get('x-request-id'), 'request-1');
    assert.equal(compact.headers.get('x-oai-request-id'), 'request-oai-1');
    assert.equal(compact.headers.get('openai-request-id'), 'request-openai-1');

    const bytes = Buffer.from([0, 1, 2, 255]);
    const raw = await gatewayFetch(base, '/backend-api/transcribe', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes
    });
    assert.equal(raw.status, 200);
    assert.equal(new URL(calls[0].url).pathname, '/backend-api/codex/responses/compact');
    assert.equal(new URL(calls[1].url).pathname, '/backend-api/transcribe');
    assert.equal(calls[1].headers['content-type'], 'application/octet-stream');
    assert.deepEqual(Buffer.from(calls[1].body), bytes);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizes raw Codex quota failures and cools the account immediately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-raw-failure-'));
  const { store, codexUpstream } = configuredStore(dir);
  const { server, base } = await start(store, async () => new Response('provider-secret', { status: 429, headers: { 'retry-after': '17' } }));
  try {
    const response = await gatewayFetch(base, '/backend-api/wham/usage');
    const body = await response.text();
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('retry-after'), '17');
    assert.equal(body.includes('provider-secret'), false);
    const health = store.get(codexUpstream.id).health;
    assert.equal(health.status, 'cooldown');
    assert.equal(health.failureClass, 'quota');
    assert.equal(health.cooldownSource, 'retry-after');
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cools compatibility routes on one quota response and relays Retry-After', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-compatibility-cooldown-'));
  const { store, codexUpstream } = configuredStore(dir);
  const { server, base } = await start(store, async () => new Response('private quota body', {
    status: 429,
    headers: { 'retry-after': '23', 'content-type': 'application/json' }
  }));
  try {
    const form = new FormData();
    form.append('model', 'gpt-4o-transcribe');
    form.append('file', new Blob(['audio']), 'audio.wav');
    const response = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: form });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('retry-after'), '23');
    assert.equal((await response.text()).includes('private quota body'), false);
    assert.equal(store.get(codexUpstream.id).health.status, 'cooldown');
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('records malformed successful compatibility responses as transient evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-compatibility-malformed-'));
  const { store, codexUpstream } = configuredStore(dir);
  const { server, base } = await start(store, async () => new Response('not-json', {
    status: 200,
    headers: { 'content-type': 'application/json' }
  }));
  try {
    const form = new FormData();
    form.append('model', 'gpt-4o-transcribe');
    form.append('file', new Blob(['audio']), 'audio.wav');
    const response = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: form });
    assert.equal(response.status, 502);
    const circuit = Object.values(store.get(codexUpstream.id).circuits)[0];
    assert.equal(circuit.failureClass, 'transient');
    assert.equal(circuit.failures, 1);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retries one rejected Codex field immediately and promotes it after independent evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-compact-fallback-'));
  const { store, codexUpstream } = configuredStore(dir);
  const bodies = [];
  const fetchImpl = async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    if (Object.hasOwn(bodies.at(-1), 'max_output_tokens')) return new Response('{"detail":"Unsupported parameter: max_output_tokens"}', { status: 400 });
    return new Response(JSON.stringify({ object: 'response.compaction' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const response = await gatewayFetch(base, '/backend-api/codex/responses/compact', {
      method: 'POST', headers: { 'content-type': 'application/json', version: 'v'.repeat(128) },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'compact', max_output_tokens: 128, temperature: 0.2 })
    });
    assert.equal(response.status, 200);
    assert.equal(bodies[0].max_output_tokens, 128);
    assert.equal('reasoning' in bodies[0], false);
    assert.equal('reasoning' in bodies[1], false);
    assert.equal('max_output_tokens' in bodies[1], false);
    assert.equal(bodies[1].temperature, 0.2);
    const learned = await gatewayFetch(base, '/backend-api/codex/responses/compact', {
      method: 'POST', headers: { 'content-type': 'application/json', version: 'v'.repeat(128) },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'compact again', max_output_tokens: 256, temperature: 0.4 })
    });
    assert.equal(learned.status, 200);
    assert.equal(bodies.length, 4);
    assert.equal(bodies[2].max_output_tokens, 256);
    assert.equal('max_output_tokens' in bodies[3], false);
    const facts = Object.values(store.get(codexUpstream.id).compatibility.facts);
    assert.equal(facts.some(({ value }) => value.unsupportedFields?.includes('max_output_tokens')), true);

    const promoted = await gatewayFetch(base, '/backend-api/codex/responses/compact', {
      method: 'POST', headers: { 'content-type': 'application/json', version: 'v'.repeat(128) },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'compact promoted', max_output_tokens: 512, temperature: 0.6 })
    });
    assert.equal(promoted.status, 200);
    assert.equal(bodies.length, 5);
    assert.equal(bodies[4].model, 'gpt-5.6-sol');
    assert.equal('max_output_tokens' in bodies[4], false);
    assert.equal(bodies[4].temperature, 0.6);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridges terminal backend compaction triggers through compact JSON and returns Responses SSE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-compact-trigger-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      id: 'resp-compact-trigger',
      output: [{
        id: 'cmp-1',
        type: 'compaction_summary',
        encrypted_content: 'encrypted-summary',
        internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
        plaintext: 'must-not-leak'
      }],
      usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
      raw_compact_detail: 'must-not-leak'
    }), { status: 200, headers: { 'content-type': 'application/json', 'x-codex-turn-state': 'response-turn' } });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const response = await gatewayFetch(base, '/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-codex-turn-state': 'request-turn' },
      body: JSON.stringify({
        model: 'gpt-5.6-sol',
        instructions: 'compact this',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible history', prompt_cache_breakpoint: { mode: 'explicit' } }] },
          { type: 'compaction_trigger' }
        ],
        stream: true,
        tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
        parallel_tool_calls: true,
        reasoning: { effort: 'low' },
        service_tier: 'priority',
        promptCacheKey: 'compact-cache',
        text: { format: { type: 'text' } },
        include: ['reasoning.encrypted_content'],
        store: false,
        previous_response_id: 'resp-old'
      })
    });
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    assert.equal(response.headers.get('x-codex-turn-state'), 'response-turn');
    assert.equal(new URL(calls[0].url).pathname, '/backend-api/codex/responses/compact');
    assert.equal(calls[0].headers['x-codex-turn-state'], 'request-turn');
    assert.deepEqual(calls[0].body, {
      model: 'gpt-5.6-sol',
      instructions: 'compact this',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible history' }] }],
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
      parallel_tool_calls: true,
      reasoning: { effort: 'low' },
      service_tier: 'priority',
      prompt_cache_key: 'compact-cache',
      text: { format: { type: 'text' } }
    });
    assert.match(body, /event: response\.output_item\.done/);
    assert.match(body, /event: response\.completed/);
    assert.match(body, /"type":"compaction"/);
    assert.match(body, /"encrypted_content":"encrypted-summary"/);
    assert.match(body, /"turn_id":"turn-1"/);
    assert.match(body, /data: \[DONE\]/);
    assert.doesNotMatch(body, /must-not-leak/);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridges V2 backend compaction SSE including an unframed terminal event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-v2-compact-'));
  const { store } = configuredStore(dir);
  const compact = { type: 'compaction', id: 'cmp-v2', encrypted_content: 'encrypted-v2' };
  const completed = { type: 'response.completed', response: { id: 'resp-v2', status: 'completed', output: [compact], usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } } };
  const { server, base } = await start(store, async (_url, options) => {
    assert.equal(JSON.parse(options.body).stream, true);
    return new Response(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: compact })}\n\nevent: response.completed\ndata: ${JSON.stringify(completed)}`, { headers: { 'content-type': 'text/event-stream' } });
  });
  try {
    const response = await gatewayFetch(base, '/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ compaction: { implementation: 'responses_compaction_v2' } }) },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible' }] }, { type: 'compaction_trigger' }], stream: true })
    });
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /"encrypted_content":"encrypted-v2"/);
    assert.match(body, /data: \[DONE\]/);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects V2 compaction data after its terminal event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-v2-compact-terminal-'));
  const { store } = configuredStore(dir);
  const compact = { type: 'compaction', encrypted_content: 'encrypted-v2' };
  const { server, base } = await start(store, async () => new Response([
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: compact })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp-v2', status: 'completed' } })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'must-not-accept' })}`
  ].join(''), { headers: { 'content-type': 'text/event-stream' } }));
  try {
    const response = await gatewayFetch(base, '/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ compaction: { implementation: 'responses_compaction_v2' } }) },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible' }] }, { type: 'compaction_trigger' }], stream: true })
    });
    assert.equal(response.status, 502);
    assert.match(await response.text(), /invalid_compaction_response/);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridges public compaction triggers across JSON and SSE through ordinary backend Responses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-public-compact-trigger-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      id: 'resp-public-compact',
      output: [{
        type: 'compaction',
        id: null,
        encrypted_content: 'encrypted-public',
        internal_chat_message_metadata_passthrough: { turn_id: 'must-not-leak' },
        summary: 'must-not-leak'
      }],
      usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 }
    }), { headers: { 'content-type': 'application/json' } });
  };
  const { server, base } = await start(store, fetchImpl);
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible' }] },
    { type: 'compaction_trigger' }
  ];
  try {
    const json = await gatewayFetch(base, '/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input, stream: false })
    });
    assert.deepEqual(await json.json(), {
      id: 'resp-public-compact',
      object: 'response',
      status: 'completed',
      output: [{ type: 'compaction', id: null, encrypted_content: 'encrypted-public' }],
      usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 }
    });

    const sse = await gatewayFetch(base, '/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input, stream: true })
    });
    assert.match(await sse.text(), /"object":"response"/);
    assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ['/backend-api/codex/responses', '/backend-api/codex/responses']);
    assert.deepEqual(calls.map((call) => ({
      lastInput: call.body.input.at(-1),
      stream: Object.hasOwn(call.body, 'stream') ? call.body.stream : 'omitted'
    })), [
      { lastInput: { type: 'compaction_trigger' }, stream: 'omitted' },
      { lastInput: { type: 'compaction_trigger' }, stream: 'omitted' }
    ]);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects blank public compaction output without leaking a later candidate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-public-compact-blank-'));
  const { store } = configuredStore(dir);
  const { server, base } = await start(store, async () => new Response(JSON.stringify({
    output: [
      { type: 'compaction', encrypted_content: '   ' },
      { type: 'compaction_summary', encrypted_content: 'must-not-leak' }
    ]
  }), { headers: { 'content-type': 'application/json' } }));
  try {
    const response = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.6-sol',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible' }] },
          { type: 'compaction_trigger' }
        ]
      })
    });
    const body = await response.text();
    assert.equal(response.status, 502);
    assert.match(body, /invalid_compaction_response/);
    assert.doesNotMatch(body, /must-not-leak/);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('routes ultrafast Responses only to exact advertised Codex models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ultrafast-routing-'));
  const { store, codexUpstream } = configuredStore(dir, { compass: true });
  const dispatched = [];
  const { server, base } = await start(store, async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/backend-api/codex/models') {
      return new Response(JSON.stringify({
        models: [{
          slug: 'gpt-5.6-sol',
          service_tiers: [{ id: 'ultrafast' }]
        }]
      }), { headers: { 'content-type': 'application/json' } });
    }
    dispatched.push({ path, body: JSON.parse(options.body), authorization: options.headers.authorization });
    return new Response('data: {"type":"response.completed","response":{"id":"resp-ultrafast","status":"completed","service_tier":"ultrafast","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n', {
      headers: { 'content-type': 'text/event-stream' }
    });
  });
  try {
    assert.equal((await gatewayFetch(base, '/v1/models')).status, 200);
    let response = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'fast', service_tier: 'ultrafast' })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).service_tier, 'ultrafast');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].body.service_tier, 'ultrafast');
    assert.match(dispatched[0].authorization, /^Bearer header\./);
    assert.equal(store.getPublic(codexUpstream.id).spending.spentDollars, 0);

    response = await gatewayFetch(base, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content: 'fast' }],
        service_tier: 'ultrafast'
      })
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.param, 'service_tier');
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not route ultrafast Responses to unadvertised Codex or Compass accounts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ultrafast-unadvertised-'));
  const { store } = configuredStore(dir, { compass: true });
  let dispatches = 0;
  const { server, base } = await start(store, async (url) => {
    if (new URL(url).pathname === '/backend-api/codex/models') {
      return new Response(JSON.stringify({
        models: [{ slug: 'gpt-5.6-sol', additional_speed_tiers: ['priority'] }]
      }), { headers: { 'content-type': 'application/json' } });
    }
    dispatches += 1;
    return new Response('{}');
  });
  try {
    assert.equal((await gatewayFetch(base, '/v1/models')).status, 200);
    const response = await gatewayFetch(base, '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'fast', service_tier: 'ultrafast' })
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'no_compatible_backend');
    assert.equal(dispatches, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects misplaced or malformed compaction trigger requests before dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-compact-trigger-invalid-'));
  const { store } = configuredStore(dir);
  let calls = 0;
  const { server, base } = await start(store, async () => { calls += 1; return new Response('{}'); });
  try {
    const invalidTrigger = await gatewayFetch(base, '/backend-api/codex/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: [{ type: 'compaction_trigger' }, { type: 'message', content: 'later' }], stream: true })
    });
    assert.equal(invalidTrigger.status, 400);
    assert.equal((await invalidTrigger.json()).error.param, 'input');

    const invalidTools = await gatewayFetch(base, '/backend-api/codex/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.6-sol',
        input: [{ type: 'message', content: 'visible' }, { type: 'compaction_trigger' }],
        stream: true,
        tools: {}
      })
    });
    assert.equal(invalidTools.status, 400);
    assert.deepEqual(await invalidTools.json(), {
      error: { type: 'invalid_request_error', code: 'invalid_request', message: 'tools must be an array', param: 'tools' }
    });
    assert.equal(calls, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('implements the complete public file create, upload, finalize, list, and retrieve flow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-files-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const path = new URL(url).pathname;
    if (path === '/backend-api/files') {
      assert.deepEqual(JSON.parse(options.body), { file_name: 'notes.txt', file_size: 11, use_case: 'codex' });
      return new Response(JSON.stringify({ file_id: 'file-1', upload_url: 'https://upload.oaiusercontent.com/file-1', expires_at: 2_000_000_000 }), { status: 200 });
    }
    if (url === 'https://upload.oaiusercontent.com/file-1') {
      assert.equal(options.method, 'PUT');
      assert.equal(options.headers['content-type'], 'text/plain');
      assert.equal(options.headers['x-ms-blob-type'], 'BlockBlob');
      assert.equal(Buffer.from(options.body).toString(), 'hello world');
      return new Response('', { status: 200 });
    }
    assert.equal(path, '/backend-api/files/file-1/uploaded');
    return new Response(JSON.stringify({ status: 'success', download_url: 'https://download.test/file-1' }), { status: 200 });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const form = new FormData();
    form.append('purpose', 'user_data');
    form.append('file', new Blob(['hello world'], { type: 'text/plain' }), 'notes.txt');
    const created = await gatewayFetch(base, '/v1/files', { method: 'POST', body: form });
    const file = await created.json();
    assert.equal(created.status, 200);
    assert.deepEqual(file, {
      id: 'file-1', object: 'file', bytes: 11, created_at: file.created_at,
      filename: 'notes.txt', purpose: 'user_data', status: 'uploaded', expires_at: 2_000_000_000
    });

    const list = await gatewayFetch(base, '/v1/files');
    assert.deepEqual((await list.json()).data, [file]);
    const show = await gatewayFetch(base, '/v1/files/file-1');
    assert.deepEqual(await show.json(), file);
    const content = await gatewayFetch(base, '/v1/files/file-1/content');
    assert.equal(content.status, 404);
    assert.equal((await content.json()).error.code, 'unsupported_endpoint');
    const removed = await gatewayFetch(base, '/v1/files/file-1', { method: 'DELETE' });
    assert.equal(removed.status, 404);
    assert.equal(calls.length, 3);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('answers requests with unreadable stored credentials as a service error and releases the slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-file-credentials-'));
  const { store, codexUpstream } = configuredStore(dir);
  const db = store.load();
  const record = db.upstreams.find((upstream) => upstream.id === codexUpstream.id);
  record.credentials = Object.fromEntries(Object.keys(record.credentials).map((name) => [name, 'v1:corrupt:tag:data']));
  store.save(db);
  const settlements = [];
  const settle = store.settleUpstreamAttempt.bind(store);
  store.settleUpstreamAttempt = (...args) => { settlements.push(args[2]); return settle(...args); };
  let calls = 0;
  const { server, base } = await start(store, async () => { calls += 1; return new Response('{}', { status: 200 }); });
  try {
    const expected = { type: 'server_error', code: 'upstream_credential_unavailable', message: 'upstream credentials are unavailable', param: null };
    const form = new FormData();
    form.append('purpose', 'user_data');
    form.append('file', new Blob(['x'], { type: 'text/plain' }), 'x.txt');
    const created = await gatewayFetch(base, '/v1/files', { method: 'POST', body: form });
    assert.equal(created.status, 503);
    assert.deepEqual((await created.json()).error, expected);

    for (const path of ['/backend-api/files', '/backend-api/files/file-1/uploaded']) {
      const raw = await gatewayFetch(base, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_name: 'x.txt', file_size: 1, use_case: 'codex' }) });
      assert.equal(raw.status, 503);
      assert.deepEqual((await raw.json()).error, expected);
    }
    const proxied = await gatewayFetch(base, '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hello' }) });
    assert.equal(proxied.status, 503);
    assert.deepEqual((await proxied.json()).error, expected);
    assert.deepEqual(settlements, Array(3).fill({ class: 'neutral', retryable: false }));
    assert.equal(calls, 0);
    assert.equal(store.listFiles().length, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not persist files when upload finalization is incomplete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-file-finalize-error-'));
  const { store } = configuredStore(dir);
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/backend-api/files') return new Response(JSON.stringify({ file_id: 'file-bad', upload_url: 'https://upload.oaiusercontent.com/file-bad' }), { status: 200 });
    if (url === 'https://upload.oaiusercontent.com/file-bad') return new Response('', { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const form = new FormData();
    form.append('purpose', 'user_data');
    form.append('file', new Blob(['x'], { type: 'text/plain' }), 'x.txt');
    const response = await gatewayFetch(base, '/v1/files', { method: 'POST', body: form });
    assert.equal(response.status, 502);
    assert.equal(store.listFiles().length, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects unsafe provider upload URLs before fetching them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-file-ssrf-'));
  const { store } = configuredStore(dir);
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ file_id: 'file-ssrf', upload_url: 'https://[::1]/target' }), { status: 200 });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const form = new FormData();
    form.append('purpose', 'user_data');
    form.append('file', new Blob(['x']), 'x.txt');
    const response = await gatewayFetch(base, '/v1/files', { method: 'POST', body: form });
    assert.equal(response.status, 502);
    assert.equal(calls, 1);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizes public transcription multipart fields and response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-audio-'));
  const { store } = configuredStore(dir);
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls += 1;
    assert.equal(new URL(url).pathname, '/backend-api/transcribe');
    const form = await new Request('http://upstream', { method: 'POST', body: options.body }).formData();
    assert.equal(form.get('file').name, 'audio.wav');
    assert.equal(await form.get('file').text(), 'wave-bytes');
    assert.equal(form.get('prompt'), 'Shopee');
    assert.deepEqual(form.getAll('keywords[]'), ['alpha', 'beta']);
    assert.deepEqual(form.getAll('languages[]'), ['en', 'vi']);
    assert.equal(form.get('model'), 'gpt-4o-transcribe');
    assert.equal(form.has('response_format'), false);
    return new Response(JSON.stringify({ text: 'hello', languages: ['en'], duration: 1.2 }), { status: 200 });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const form = new FormData();
    form.append('model', 'gpt-transcribe');
    form.append('file', new Blob(['wave-bytes'], { type: 'audio/wav' }), 'secret-name.wav');
    form.append('prompt', 'Shopee');
    form.append('keywords[]', 'alpha');
    form.append('keywords[]', 'beta');
    form.append('languages[]', 'en');
    form.append('languages[]', 'vi');
    form.append('response_format', 'json');
    const response = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: form });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: 'hello', duration: 1.2 });

    const invalid = new FormData();
    invalid.append('model', 'whisper-1');
    invalid.append('file', new Blob(['x']), 'x.wav');
    const rejected = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: invalid });
    assert.equal(rejected.status, 404);
    assert.equal(calls, 1);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renders validated transcription text without changing settlement or JSON errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-audio-text-'));
  const { store, codexUpstream } = configuredStore(dir);
  let calls = 0;
  const { server, base } = await start(store, async (_url, options) => {
    calls += 1;
    const upstreamForm = await new Request('http://upstream', { method: 'POST', body: options.body }).formData();
    assert.equal(upstreamForm.has('response_format'), false);
    if (calls === 2) return new Response('private provider failure', { status: 500 });
    return new Response(JSON.stringify({ text: 'hello\nworld', languages: ['en'], usage: { input_tokens: 2, output_tokens: 3, price_cost_usd: '0.25' } }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  });
  try {
    const form = new FormData();
    form.append('model', 'gpt-4o-transcribe');
    form.append('file', new Blob(['audio']), 'audio.wav');
    form.append('response_format', 'text');
    const response = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: form });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/plain/);
    assert.equal(await response.text(), 'hello\nworld');
    assert.equal(store.get(codexUpstream.id).spending.spentCredits, 6.25);

    const failed = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: form });
    assert.equal(failed.status, 502);
    assert.match(failed.headers.get('content-type'), /^application\/json/);
    assert.equal((await failed.text()).includes('private provider failure'), false);

    const invalid = new FormData();
    invalid.append('model', 'gpt-4o-transcribe');
    invalid.append('file', new Blob(['audio']), 'audio.wav');
    invalid.append('response_format', 'srt');
    const rejected = await gatewayFetch(base, '/v1/audio/transcriptions', { method: 'POST', body: invalid });
    assert.equal(rejected.status, 400);
    assert.match(rejected.headers.get('content-type'), /^application\/json/);
    assert.equal((await rejected.json()).error.param, 'response_format');
    assert.equal(calls, 2);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses image edit uploads over 50 MiB in total before selecting an upstream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-image-limit-'));
  const { store } = configuredStore(dir);
  const paths = [];
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === '/backend-api/codex/models') {
      return new Response(JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['text', 'image'] }] }), { status: 200 });
    }
    return new Response([
      'data: {"type":"response.completed","response":{"output":[{"type":"image_generation_call","result":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC"}]}}',
      'data: [DONE]', ''
    ].join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const limit = 50 * 1024 * 1024;
  const edit = (imageBytes, maskBytes) => {
    const form = new FormData();
    form.append('model', 'gpt-image-1');
    form.append('prompt', 'make blue');
    form.append('image[]', new Blob([Buffer.alloc(imageBytes)], { type: 'image/png' }), 'a.png');
    form.append('mask', new Blob([Buffer.alloc(maskBytes)], { type: 'image/png' }), 'mask.png');
    return form;
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const rejected = await gatewayFetch(base, '/v1/images/edits', { method: 'POST', body: edit(limit - 1024, 1025) });
    assert.equal(rejected.status, 413);
    assert.deepEqual((await rejected.json()).error, {
      type: 'invalid_request_error', code: 'request_too_large',
      message: 'image and mask uploads must total at most 50 MiB', param: 'image'
    });
    assert.deepEqual(paths, []);

    const accepted = await gatewayFetch(base, '/v1/images/edits', { method: 'POST', body: edit(limit - 1024, 1024) });
    assert.equal(accepted.status, 200);
    assert.ok(paths.includes('/backend-api/codex/responses'));
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('translates public image generations and edits through Responses SSE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-images-'));
  const { store } = configuredStore(dir);
  const responseBodies = [];
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/backend-api/codex/models') {
      return new Response(JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['text', 'image'] }] }), { status: 200 });
    }
    assert.equal(path, '/backend-api/codex/responses');
    responseBodies.push(JSON.parse(options.body));
    return new Response([
      'data: {"type":"response.output_item.done","item":{"type":"image_generation_call","result":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC","revised_prompt":"better"}}',
      'data: {"type":"response.completed","response":{"output":[{"type":"image_generation_call","result":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC","revised_prompt":"better"}],"tool_usage":{"image_gen":{"input_tokens":7,"output_tokens":13}}}}',
      'data: [DONE]', ''
    ].join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { server, base } = await start(store, fetchImpl);
  try {
    const generation = await gatewayFetch(base, '/v1/images/generations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat', size: '1024x1024', quality: 'low', n: 1 })
    });
    const generated = await generation.json();
    assert.equal(generation.status, 200);
    assert.deepEqual(generated.data, [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', revised_prompt: 'better' }]);
    assert.deepEqual(generated.usage, { input_tokens: 7, output_tokens: 13, total_tokens: 20 });
    assert.equal(responseBodies[0].model, 'gpt-5.6-sol');
    assert.deepEqual(responseBodies[0].input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'a cat' }] }]);
    assert.deepEqual(responseBodies[0].tools, [{ type: 'image_generation', model: 'gpt-image-1', size: '1024x1024', quality: 'low' }]);

    const edit = new FormData();
    edit.append('model', 'gpt-image-1');
    edit.append('prompt', 'make blue');
    edit.append('image', new Blob([Buffer.from([1, 2, 3])], { type: 'image/png' }), 'private.png');
    edit.append('mask', new Blob([Buffer.from([4, 5])], { type: 'image/png' }), 'mask.png');
    const edited = await gatewayFetch(base, '/v1/images/edits', { method: 'POST', body: edit });
    assert.equal(edited.status, 200);
    const content = responseBodies[1].input[0].content;
    assert.match(content[0].text, /transparent mask/);
    assert.equal(content[1].image_url, 'data:image/png;base64,AQID');
    assert.equal(content[2].image_url, 'data:image/png;base64,BAU=');

    const invalid = await gatewayFetch(base, '/v1/images/generations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-1', prompt: 'bad', size: '2048x2048' })
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.param, 'size');
    assert.equal(responseBodies.length, 2);

    for (const model of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare-2026-09-08', 'gpt-image-2.5-sunburst-2026-09-08']) {
      const image25 = await gatewayFetch(base, '/v1/images/generations', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: 'a cat', quality: 'xhigh', size: '1536x864' })
      });
      assert.equal(image25.status, 200);
      assert.deepEqual(responseBodies.at(-1).tools, [{ type: 'image_generation', model, size: '1536x864', quality: 'xhigh' }]);
    }

    for (const payload of [
      { model: 'gpt-image-2.5-flare', prompt: 'bad', quality: 'ultra' },
      { model: 'gpt-image-2.5-flare', prompt: 'bad', size: '1537x864' },
      { model: 'gpt-image-2.5-flare', prompt: 'bad', size: '3856x2048' }
    ]) {
      const rejected = await gatewayFetch(base, '/v1/images/generations', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
      });
      assert.equal(rejected.status, 400);
    }
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects an image when its terminal event exhausts quota after image output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-image-quota-'));
  const { store, codexUpstream } = configuredStore(dir);
  const fetchImpl = async (url) => new URL(url).pathname === '/backend-api/codex/models'
    ? new Response(JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['image'] }] }), { status: 200 })
    : new Response([
      'data: {"type":"response.output_item.done","item":{"type":"image_generation_call","result":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC"}}',
      'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"credit_balance_exhausted"},"error":{"message":"private account details"}}}',
      'data: [DONE]', ''
    ].join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const { server, base } = await start(store, fetchImpl);
  try {
    const response = await gatewayFetch(base, '/v1/images/generations', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-codex-session-id': 'image-quota-session' },
      body: JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat' })
    });
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {
      error: { type: 'rate_limit_error', code: 'upstream_rate_limited', message: 'Upstream rate limit exceeded', param: null }
    });
    assert.equal(store.get(codexUpstream.id).health.status, 'cooldown');
    assert.equal(store.sessionUpstream('image-quota-session', undefined, store.listApiKeys()[0].id), null);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redacts public image provider 5xx errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-image-errors-'));
  const { store } = configuredStore(dir);
  const fetchImpl = async (url) => new URL(url).pathname === '/backend-api/codex/models'
    ? new Response(JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['image'] }] }), { status: 200 })
    : new Response(JSON.stringify({ secret: 'provider-internal-secret' }), { status: 500 });
  const { server, base } = await start(store, fetchImpl);
  try {
    const response = await gatewayFetch(base, '/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-image-1-mini', prompt: 'x' }) });
    const body = await response.json();
    assert.equal(response.status, 502);
    assert.equal(JSON.stringify(body).includes('provider-internal-secret'), false);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projects provider-controlled invalid image SSE failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-image-sse-errors-'));
  const { store } = configuredStore(dir);
  const fetchImpl = async (url) => new URL(url).pathname === '/backend-api/codex/models'
    ? new Response(JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['image'] }] }), { status: 200 })
    : new Response('data: {"type":"response.output_item.done","item":{"type":"image_generation_call","status":"failed","error":{"type":"invalid_request_error","code":"provider_secret","message":"private provider message","param":"secret"}}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const { server, base } = await start(store, fetchImpl);
  try {
    const response = await gatewayFetch(base, '/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-image-1-mini', prompt: 'x' }) });
    assert.equal(response.status, 400);
    assert.deepEqual((await response.json()).error, { type: 'invalid_request_error', code: 'provider_secret', message: 'private provider message', param: 'secret' });
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshes and retries a rejected upstream WebSocket handshake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-refresh-'));
  const store = new Store(dir);
  const input = codex();
  const authJson = JSON.parse(input.authJson);
  authJson.tokens.refresh_token = 'refresh-token';
  input.authJson = JSON.stringify(authJson);
  const upstream = store.create(input);
  store.setCap(upstream.id, { capDollars: 100 });

  const upstreamAuth = [];
  const targetServer = createServer();
  const targetWs = new WebSocketServer({ noServer: true });
  targetWs.on('connection', (socket) => socket.on('message', () => socket.send(JSON.stringify({ type: 'response.output_text.delta', model: 'gpt-5.6-sol', delta: 'ok' }))));
  targetServer.on('upgrade', (request, socket, head) => {
    upstreamAuth.push(request.headers.authorization);
    if (request.headers.authorization !== 'Bearer rotated-token') {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    targetWs.handleUpgrade(request, socket, head, (client) => targetWs.emit('connection', client, request));
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));

  const fetchImpl = async (url) => {
    assert.equal(url, 'https://auth.openai.com/oauth/token');
    return new Response(JSON.stringify({ access_token: 'rotated-token', expires_in: 3600 }), { status: 200 });
  };
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, {
    store, apiKey: API_KEY, fetchImpl,
    websocketUrl: () => `ws://127.0.0.1:${targetServer.address().port}`
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      client.once('open', () => client.send('{"type":"response.create","model":"gpt-5.6-sol","input":"retry-me"}'));
      client.once('message', (data) => { resolve(data.toString()); client.close(); });
      client.once('error', reject);
    });
    assert.equal(JSON.parse(message).model, 'gpt-5.6-sol');
    assert.equal(upstreamAuth.length, 2);
    assert.match(upstreamAuth[0], /^Bearer header\./);
    assert.equal(upstreamAuth[1], 'Bearer rotated-token');
    assert.equal(store.credentials(upstream.id).accessToken, 'rotated-token');
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => targetWs.close(resolve));
    await close(targetServer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rechecks a scoped API key before each public WebSocket turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-key-recheck-'));
  const { store } = configuredStore(dir);
  const scopedKey = 'scoped-websocket-key';
  const scope = store.createScope();
  const record = store.createApiKey({ key: scopedKey, scopeId: scope.id });
  let upstreamConnections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', () => { upstreamConnections += 1; });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    fetchImpl: async () => new Response('{}'),
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const code = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${scopedKey}` }
      });
      client.once('open', () => {
        store.updateApiKey(record.id, { status: 'disabled' });
        client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'must-not-dispatch' }));
      });
      client.once('close', resolve);
      client.once('error', reject);
    });
    assert.equal(code, 1008);
    assert.equal(upstreamConnections, 0);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recovers after a public WebSocket handshake failure without replaying the failed turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-handshake-recovery-'));
  const { store } = configuredStore(dir);
  let upgrades = 0;
  const upstreamInputs = [];
  const targetServer = createServer();
  const targetWs = new WebSocketServer({ noServer: true });
  targetWs.on('connection', (socket) => socket.on('message', (data) => {
    const input = JSON.parse(data).input[0].content[0].text;
    upstreamInputs.push(input);
    socket.send(JSON.stringify({ type: 'response.completed', response: { id: input, status: 'completed', output: [] } }));
  }));
  targetServer.on('upgrade', (request, socket, head) => {
    upgrades += 1;
    if (upgrades === 1) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    targetWs.handleUpgrade(request, socket, head, (client) => targetWs.emit('connection', client, request));
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${targetServer.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: {
          authorization: `Bearer ${API_KEY}`,
          'x-codex-session-id': 'ws-provider-4xx-session'
        }
      });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'failed-turn' })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        received.push(message);
        if (message.type === 'error') {
          client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'recovered-turn' }));
        } else {
          client.close();
          resolve(received);
        }
      });
      client.once('error', reject);
    });
    assert.deepEqual(messages.map(({ type }) => type), ['error', 'response.completed']);
    assert.equal(messages[1].response.id, 'recovered-turn');
    assert.equal(upgrades, 2);
    assert.deepEqual(upstreamInputs, ['recovered-turn']);
    assert.equal(store.load().gatewayRequests.some(({ status }) => status === 'in_progress'), false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => targetWs.close(resolve));
    await close(targetServer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not open an upstream WebSocket after the client closes during credential refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-refresh-cancel-'));
  const store = new Store(dir);
  const upstream = store.create(codex({ refreshToken: 'refresh-after-close' }));
  store.setCap(upstream.id, { capDollars: 100 });
  store.persistCredentials(upstream.id, store.credentials(upstream.id), new Date(Date.now() - 1_000).toISOString());
  let resolveRefresh;
  let markRefreshStarted;
  const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });
  const fetchImpl = async () => new Promise((resolve) => {
    resolveRefresh = resolve;
    markRefreshStarted();
  });
  let upstreamConnections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', () => { upstreamConnections += 1; });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    });
    await new Promise((resolve, reject) => {
      client.once('open', () => {
        client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'cancel-refresh' }));
        resolve();
      });
      client.once('error', reject);
    });
    await refreshStarted;
    const clientClosed = new Promise((resolve) => client.once('close', resolve));
    client.close();
    await clientClosed;
    resolveRefresh(new Response(JSON.stringify({ access_token: 'rotated-after-close', expires_in: 3600 }), { status: 200 }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(upstreamConnections, 0);
    assert.equal(store.load().gatewayRequests.some(({ status }) => status === 'in_progress'), false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('continues a public Responses WebSocket anchor on its producing connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-turns-'));
  const { store } = configuredStore(dir);
  const frames = [];
  let connections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => {
    connections += 1;
    socket.on('message', (data) => {
      const request = JSON.parse(data);
      frames.push(request);
      socket.send(JSON.stringify({ type: 'response.completed', response: { id: frames.length === 1 ? 'resp_first' : 'resp_second', status: 'completed', output: [] } }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'first' })));
      client.on('message', (data) => {
        received.push(JSON.parse(data));
        if (received.length === 1) client.send(JSON.stringify({
          type: 'response.create', model: 'gpt-5.6-sol', previous_response_id: 'resp_first',
          input: [{ type: 'function_call_output', call_id: 'call-1', output: 'second' }]
        }));
        else { client.close(); resolve(received); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(messages.map((message) => [message.response.id, message.sequence_number]), [['resp_first', 0], ['resp_second', 0]]);
    assert.equal(connections, 1);
    assert.equal(frames.length, 2);
    assert.equal(frames[1].previous_response_id, 'resp_first');
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('paces repeated turns on a reused public Responses WebSocket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-paced-turns-'));
  const { store, codexUpstream } = configuredStore(dir);
  store.update(codexUpstream.id, {
    pacing: { enabled: true, minStartIntervalMs: 40, maxQueueDepth: 4, maxQueueAgeMs: 2_000 }
  });
  const starts = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.on('message', (data) => {
    starts.push(Date.now());
    const request = JSON.parse(data);
    socket.send(JSON.stringify({ type: 'response.completed', response: { id: request.input[0].content[0].text, status: 'completed', output: [] } }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      let received = 0;
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'first' })));
      client.on('message', () => {
        received += 1;
        if (received === 1) client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'second' }));
        else { client.close(); resolve(); }
      });
      client.once('error', reject);
    });
    assert.equal(starts.length, 2);
    assert.ok(starts[1] - starts[0] >= 30, `turns started only ${starts[1] - starts[0]}ms apart`);
    assert.equal(store.get(codexUpstream.id).health, undefined);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves public Responses WebSocket warmups and validates generate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-warmup-'));
  const { store } = configuredStore(dir);
  const upstreamFrames = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.on('message', (data) => {
    const frame = JSON.parse(data);
    upstreamFrames.push(frame);
    socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'resp-warmup', status: 'completed', output: [] } }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        input: 'warm up',
        generate: false
      })));
      client.on('message', (data) => {
        received.push(JSON.parse(data));
        if (received.length === 1) {
          client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'bad', generate: 'false' }));
        } else {
          client.close();
          resolve(received);
        }
      });
      client.once('error', reject);
    });
    assert.equal(messages[0].type, 'response.completed');
    assert.equal(messages[0].response.id, 'resp-warmup');
    assert.equal(messages[1].type, 'error');
    assert.equal(messages[1].status, 400);
    assert.equal(messages[1].error.param, 'generate');
    assert.equal(upstreamFrames.length, 1);
    assert.equal(upstreamFrames[0].generate, false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recovers WebSocket compatibility immediately and promotes it after independent turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-compatibility-'));
  const { store } = configuredStore(dir);
  const upstreamFrames = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let completed = 0;
  target.on('connection', (socket) => socket.on('message', (data) => {
    const frame = JSON.parse(data);
    upstreamFrames.push(frame);
    if (Object.hasOwn(frame, 'max_output_tokens')) {
      socket.send(JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', param: 'max_output_tokens', message: 'Unsupported parameter: max_output_tokens' }
      }));
      return;
    }
    completed += 1;
    socket.send(JSON.stringify({
      type: 'response.completed',
      error: { param: 'temperature', message: 'Unsupported parameter: temperature' },
      response: { id: `ws-compatible-${completed}`, status: 'completed', output: [] }
    }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const turn = () => new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        input: 'compatibility',
        max_output_tokens: 128,
        temperature: 0.2
      })));
      client.once('message', (data) => {
        resolve(JSON.parse(data));
        client.close();
      });
      client.once('error', reject);
    });
    const first = await turn();
    assert.equal(first.response.id, 'ws-compatible-1');
    assert.equal(store.get(store.list()[0].id).compatibility, undefined);

    const second = await turn();
    assert.equal(second.response.id, 'ws-compatible-2');
    const facts = Object.values(store.get(store.list()[0].id).compatibility.facts);
    assert.equal(facts.some(({ value }) => value.unsupportedFields?.includes('max_output_tokens')), true);

    const result = await turn();
    assert.equal(result.type, 'response.completed');
    assert.equal(result.response.id, 'ws-compatible-3');
    assert.equal(upstreamFrames.length, 5);
    assert.equal(upstreamFrames[0].max_output_tokens, 128);
    assert.equal('max_output_tokens' in upstreamFrames[1], false);
    assert.equal(upstreamFrames[2].max_output_tokens, 128);
    assert.equal('max_output_tokens' in upstreamFrames[3], false);
    assert.equal('max_output_tokens' in upstreamFrames[4], false);
    assert.equal(store.load().gatewayRequests.some(({ status }) => status === 'in_progress'), false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconnects a public Responses WebSocket after the idle upstream closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-idle-reconnect-'));
  const { store } = configuredStore(dir);
  let connections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => {
    connections += 1;
    socket.once('message', (data) => {
      const input = JSON.parse(data).input[0].content[0].text;
      socket.send(JSON.stringify({ type: 'response.completed', response: { id: input, status: 'completed', output: [] } }), () => socket.terminate());
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'first' })));
      client.on('message', (data) => {
        received.push(JSON.parse(data));
        if (received.length === 1) {
          setTimeout(() => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'second' })), 20);
        } else {
          client.close();
          resolve(received);
        }
      });
      client.once('error', reject);
    });
    assert.deepEqual(messages.map(({ response }) => response.id), ['first', 'second']);
    assert.equal(connections, 2);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridges public WebSocket compaction turns over HTTP and echoes stream IDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-public-compact-'));
  const { store } = configuredStore(dir);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      id: 'resp-ws-compact',
      output: [{ type: 'compaction_summary', encrypted_content: 'encrypted-ws' }],
      usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 }
    }), { headers: { 'content-type': 'application/json' } });
  };
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, fetchImpl });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const apiKeyId = store.authenticateApiKey(API_KEY).id;
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}`, 'x-codex-session-id': 'ws-compact-session' }
      });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        stream_id: 'compact-lane',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible' }] },
          { type: 'compaction_trigger' }
        ]
      })));
      client.on('message', (data) => {
        received.push(JSON.parse(data));
        if (received.length === 2) { client.close(); resolve(received); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(messages.map(({ type, stream_id }) => [type, stream_id]), [
      ['response.output_item.done', 'compact-lane'],
      ['response.completed', 'compact-lane']
    ]);
    assert.equal(messages[1].response.object, 'response');
    assert.equal(new URL(calls[0].url).pathname, '/backend-api/codex/responses');
    assert.equal(calls[0].body.input.at(-1).type, 'compaction_trigger');
    assert.equal(Object.hasOwn(calls[0].body, 'stream'), false);
    assert.equal(store.sessionUpstream('ws-compact-session', undefined, apiKeyId), store.list()[0].id);
  } finally {
    relay.close();
    await close(gateway);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projects public WebSocket compaction policy failures without refreshing or penalizing the account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-public-compact-policy-'));
  const store = new Store(dir);
  const upstream = store.create(codex({ refreshToken: 'must-not-refresh' }));
  store.setCap(upstream.id, { capDollars: 100 });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      error: {
        type: 'provider_policy',
        code: 'misalignment_policy_violation',
        message: 'Compaction blocked.',
        param: 'must-not-leak'
      }
    }), { status: 403, headers: { 'content-type': 'application/json' } });
  };
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, fetchImpl });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'visible' }] },
          { type: 'compaction_trigger' }
        ]
      })));
      client.once('message', (data) => {
        resolve(JSON.parse(data));
        client.close();
      });
      client.once('error', reject);
    });
    assert.deepEqual(message.error, {
      type: 'invalid_request_error',
      code: 'misalignment_policy_violation',
      message: 'Compaction blocked.',
      param: null
    });
    assert.equal(message.status, 403);
    assert.equal(calls, 1);
    assert.equal(store.get(upstream.id).health, undefined);
    assert.equal(store.get(upstream.id).tokenRefresh?.status, undefined);
  } finally {
    relay.close();
    await close(gateway);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects invalid WebSocket stream IDs and recovers on the next turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-stream-id-'));
  const { store } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.on('message', () => {
    socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'stream-id-recovered', status: 'completed', output: [] } }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'invalid', stream_id: 'invalid/id' })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        received.push(message);
        if (message.type === 'error') client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'valid' }));
        else { client.close(); resolve(received); }
      });
      client.once('error', reject);
    });
    assert.equal(messages[0].status, 400);
    assert.equal(messages[0].error.param, 'stream_id');
    assert.equal(Object.hasOwn(messages[0], 'stream_id'), false);
    assert.equal(messages[1].response.id, 'stream-id-recovered');
    assert.equal(Object.hasOwn(messages[1], 'stream_id'), false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconnects public WebSockets when prompt-cache session identity changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-cache-session-'));
  const { store } = configuredStore(dir);
  const sessions = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket, request) => {
    sessions.push(request.headers['session-id']);
    socket.on('message', (data) => {
      const input = JSON.parse(data).input;
      socket.send(JSON.stringify({ type: 'response.completed', response: { id: `ws-${input}`, status: 'completed', output: [] } }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      let turns = 0;
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'one', prompt_cache_key: 'cache-one' })));
      client.on('message', () => {
        if (++turns === 1) client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'two', prompt_cache_key: 'cache-two' }));
        else { client.close(); resolve(); }
      });
      client.once('error', reject);
    });
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((session) => /^[0-9a-f-]{36}$/.test(session)));
    assert.notEqual(sessions[0], sessions[1]);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retires an upstream WebSocket after a connection-limit terminal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-connection-limit-'));
  const { store } = configuredStore(dir);
  let connections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => {
    connections += 1;
    socket.on('message', () => {
      if (connections === 1) socket.send(JSON.stringify({ type: 'response.failed', error: { code: 'websocket_connection_limit_reached' } }));
      else socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'after-limit', status: 'completed', output: [] } }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      let failed = false;
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'limit' })));
      client.on('message', (data) => {
        const event = JSON.parse(data);
        if (!failed && event.type === 'response.failed') { failed = true; setTimeout(() => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'after' })), 10); }
        else if (event.type === 'response.completed') { client.close(); resolve(); }
      });
      client.once('error', reject);
    });
    assert.equal(connections, 2);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails over a public WebSocket turn before output and settles its terminal usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-failover-'));
  const store = new Store(dir);
  const first = store.create(codex({ email: 'first-ws@example.com', accountId: 'first-ws' }));
  const second = store.create(codex({ email: 'second-ws@example.com', accountId: 'second-ws' }));
  store.setCap(first.id, { capDollars: 100 });
  store.setCap(second.id, { capDollars: 100 });
  const firstToken = store.credentials(first.id).accessToken;
  const upstreamAuth = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket, request) => {
    upstreamAuth.push(request.headers.authorization);
    socket.on('message', (data) => {
      if (request.headers.authorization === `Bearer ${firstToken}`) return socket.send(JSON.stringify({ type: 'response.failed', error: { code: 'rate_limit_exceeded', message: 'provider-secret' } }));
      const input = JSON.parse(data).input[0].content[0].text;
      socket.send(JSON.stringify({ type: 'response.completed', response: { id: `ws-${input}`, status: 'completed', output: [], ...(input === 'fallback' ? { usage: { input_tokens: 1, output_tokens: 1 } } : {}) } }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const apiKeyId = store.authenticateApiKey(API_KEY).id;
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}`, 'x-codex-session-id': 'ws-failover-session' } });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'fallback' })));
      client.on('message', (data) => {
        received.push(JSON.parse(data));
        if (received.length === 1) client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'next' }));
        else { client.close(); resolve(received); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(messages.map((message) => message.response.id), ['ws-fallback', 'ws-next']);
    assert.equal(upstreamAuth.length, 2);
    assert.equal(store.sessionUpstream('ws-failover-session', undefined, apiKeyId), second.id);
    assert.equal(store.getPublic(first.id).spending.spentDollars, 0);
    assert.deepEqual(Object.values(store.get(second.id).spending.settlements).map(({ settledCostMicros, costSource }) => ({ settledCostMicros, costSource })), [{ settledCostMicros: 24, costSource: 'pricing_snapshot' }]);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('opens shared host health on refused public WebSocket connections without penalizing accounts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-host-health-'));
  const store = new Store(dir);
  const upstreams = [
    store.create(codex({ email: 'first-ws-host@example.com', accountId: 'first-ws-host' })),
    store.create(codex({ email: 'second-ws-host@example.com', accountId: 'second-ws-host' }))
  ];
  for (const upstream of upstreams) store.setCap(upstream.id, { capDollars: 100 });

  const closedTarget = createServer();
  await new Promise((resolve) => closedTarget.listen(0, '127.0.0.1', resolve));
  const closedPort = closedTarget.address().port;
  await close(closedTarget);

  const hostHealth = new CodexHostHealth({ failureThreshold: 2, cooldownMs: 30_000 });
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}'), codexHostHealth: hostHealth }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${closedPort}`,
    fetchImpl: async () => new Response('{}'),
    codexHostHealth: hostHealth
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        input: 'refused'
      })));
      client.once('message', (data) => {
        resolve(JSON.parse(data));
        client.close();
      });
      client.once('error', reject);
    });
    assert.equal(message.type, 'error');
    assert.equal(message.error.code, 'codex_host_unavailable');
    assert.equal(hostHealth.status().openOriginCount, 1);
    for (const upstream of upstreams) assert.equal(store.get(upstream.id).health, undefined);
  } finally {
    relay.close();
    await close(gateway);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizes a public WebSocket request when a retryable failure has no fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-retry-exhausted-'));
  const { store } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.once('message', () => {
    socket.send(JSON.stringify({ type: 'response.failed', error: { code: 'rate_limit_exceeded' } }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'fail' })));
      client.once('message', (data) => {
        resolve(JSON.parse(data));
        client.close();
      });
      client.once('error', reject);
    });
    assert.equal(message.type, 'response.failed');
    const requests = store.load().gatewayRequests;
    assert.equal(requests.some(({ status }) => status === 'in_progress'), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].status, 'failed');
    assert.deepEqual(store.gatewayAttempts(requests[0].id).map(({ status, errorCode }) => ({ status, errorCode })), [
      { status: 'failed', errorCode: 'upstream_response_failed' }
    ]);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projects public WebSocket policy failures without retrying or penalizing the account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-policy-'));
  const { store, codexUpstream } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let turns = 0;
  target.on('connection', (socket) => socket.once('message', () => {
    turns += 1;
    socket.send(JSON.stringify({
      type: 'response.failed',
      sequence_number: 8,
      response: {
        id: 'resp-ws-policy',
        status: 'failed',
        error: {
          type: 'provider_policy',
          code: 'misalignment_policy_violation',
          message: 'WebSocket blocked.',
          param: 'drop',
          sibling: 'drop'
        }
      },
      provider_sibling: 'drop'
    }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        input: 'blocked'
      })));
      client.once('message', (data) => {
        resolve(JSON.parse(data));
        client.close();
      });
      client.once('error', reject);
    });
    assert.deepEqual(message.response.error, {
      type: 'invalid_request_error',
      code: 'misalignment_policy_violation',
      message: 'WebSocket blocked.'
    });
    assert.equal(JSON.stringify(message).includes('provider_policy'), false);
    assert.equal(turns, 1);
    assert.equal(store.get(codexUpstream.id).health, undefined);
    const [requestRecord] = store.load().gatewayRequests;
    assert.equal(requestRecord.lastErrorCode, 'misalignment_policy_violation');
    assert.equal(store.gatewayAttempts(requestRecord.id).length, 1);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshes authentication independently for each public WebSocket fallback connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-fallback-refresh-'));
  const store = new Store(dir);
  const first = store.create(codex({ email: 'first-refresh@example.com', accountId: 'first-refresh', refreshToken: 'refresh-first' }));
  const second = store.create(codex({ email: 'second-refresh@example.com', accountId: 'second-refresh', refreshToken: 'refresh-second' }));
  store.setCap(first.id, { capDollars: 100 });
  store.setCap(second.id, { capDollars: 100 });
  const initialTokens = new Map([
    ['first-refresh', store.credentials(first.id).accessToken],
    ['second-refresh', store.credentials(second.id).accessToken]
  ]);
  const refreshedTokens = new Map([
    ['first-refresh', 'rotated-first'],
    ['second-refresh', 'rotated-second']
  ]);
  const upstreamAuth = [];
  const refreshes = [];
  const targetServer = createServer();
  const targetWs = new WebSocketServer({ noServer: true });
  targetWs.on('connection', (socket, request) => socket.once('message', () => {
    if (request.headers['chatgpt-account-id'] === 'first-refresh') {
      socket.send(JSON.stringify({ type: 'response.failed', error: { code: 'rate_limit_exceeded' } }));
    } else {
      socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'refreshed-fallback', status: 'completed', output: [] } }));
    }
  }));
  targetServer.on('upgrade', (request, socket, head) => {
    const accountId = request.headers['chatgpt-account-id'];
    const authorization = request.headers.authorization;
    upstreamAuth.push({ accountId, authorization });
    if (authorization !== `Bearer ${refreshedTokens.get(accountId)}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    targetWs.handleUpgrade(request, socket, head, (client) => targetWs.emit('connection', client, request));
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://auth.openai.com/oauth/token');
    const refreshToken = new URLSearchParams(options.body).get('refresh_token');
    refreshes.push(refreshToken);
    return new Response(JSON.stringify({
      access_token: refreshToken === 'refresh-first' ? 'rotated-first' : 'rotated-second',
      expires_in: 3600
    }), { status: 200 });
  };
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${targetServer.address().port}`,
    fetchImpl
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'refresh-both' })));
      client.on('message', (data) => {
        const event = JSON.parse(data);
        if (event.type === 'response.completed') {
          resolve(event);
          client.close();
        }
      });
      client.once('error', reject);
    });
    assert.equal(message.response.id, 'refreshed-fallback');
    assert.deepEqual(refreshes, ['refresh-first', 'refresh-second']);
    assert.deepEqual(upstreamAuth, [
      { accountId: 'first-refresh', authorization: `Bearer ${initialTokens.get('first-refresh')}` },
      { accountId: 'first-refresh', authorization: 'Bearer rotated-first' },
      { accountId: 'second-refresh', authorization: `Bearer ${initialTokens.get('second-refresh')}` },
      { accountId: 'second-refresh', authorization: 'Bearer rotated-second' }
    ]);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => targetWs.close(resolve));
    await close(targetServer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cools a public WebSocket account after one quota failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-circuit-'));
  const store = new Store(dir);
  const first = store.create(codex({ email: 'first-ws-circuit@example.com', accountId: 'first-ws-circuit' }));
  const second = store.create(codex({ email: 'second-ws-circuit@example.com', accountId: 'second-ws-circuit' }));
  store.setCap(first.id, { capDollars: 100 });
  store.setCap(second.id, { capDollars: 100 });
  const firstToken = store.credentials(first.id).accessToken;
  const upstreamAuth = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket, request) => {
    upstreamAuth.push(request.headers.authorization);
    socket.on('message', (data) => {
      if (request.headers.authorization === `Bearer ${firstToken}`) {
        socket.send(JSON.stringify({ type: 'response.failed', error: { code: 'rate_limit_exceeded' } }));
        return;
      }
      const input = JSON.parse(data).input[0].content[0].text;
      socket.send(JSON.stringify({ type: 'response.completed', response: { id: `ws-circuit-${input}`, status: 'completed', output: [] } }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const responseIds = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'one' })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type !== 'response.completed') return;
        received.push(message.response.id);
        if (received.length < 4) {
          client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: ['one', 'two', 'three', 'four'][received.length] }));
        } else {
          client.close();
          resolve(received);
        }
      });
      client.once('error', reject);
    });
    assert.deepEqual(responseIds, ['ws-circuit-one', 'ws-circuit-two', 'ws-circuit-three', 'ws-circuit-four']);
    assert.equal(upstreamAuth.filter((authorization) => authorization === `Bearer ${firstToken}`).length, 1);
    const health = store.get(first.id).health;
    assert.equal(health.status, 'cooldown');
    assert.equal(health.failureClass, 'quota');
    assert.equal(typeof store.get(second.id).lastSuccessfulAt, 'string');
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recovers a reusable public WebSocket after a post-output interruption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-recover-'));
  const { store, codexUpstream } = configuredStore(dir);
  let connections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => {
    connections += 1;
    socket.once('message', () => {
      if (connections === 1) {
        socket.send(JSON.stringify({ type: 'response.created', response: {
          id: 'interrupted', status: 'in_progress',
          usage: { input_tokens: 10, output_tokens: 2, price_cost_usd: 0.1 }
        } }));
        setTimeout(() => socket.close(1011, 'interrupted'), 5);
      } else socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'recovered', status: 'completed', output: [] } }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, websocketUrl: () => `ws://127.0.0.1:${target.address().port}`, fetchImpl: async () => new Response('{}') });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      const received = [];
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'first' })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        received.push(message);
        if (message.type === 'error') client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'second' }));
        if (message.response?.id === 'recovered') { client.close(); resolve(received); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(messages.map((message) => message.type), ['response.created', 'error', 'response.completed']);
    assert.equal(connections, 2);
    assert.equal(store.get(codexUpstream.id).spending.spentCostMicros, 100_000);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('closes oversized public WebSocket frames with code 1009', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-frame-limit-'));
  const { store } = configuredStore(dir);
  const ingress = { websocketFrameBytes: 2 * 1024 * 1024 };
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}'), ingress }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, fetchImpl: async () => new Response('{}'), ingress });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const code = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      client.once('open', () => client.send(Buffer.alloc(2 * 1024 * 1024 + 1)));
      client.once('close', resolve);
      client.once('error', () => {});
    });
    assert.equal(code, 1009);
  } finally {
    relay.close();
    await close(gateway);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projects upstream public WebSocket 4xx refusals as sanitized error events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-provider-4xx-'));
  const { store } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.once('message', () => {
    socket.send(JSON.stringify({
      type: 'error',
      status: 400,
      error: {
        type: 'invalid_request_error',
        code: 'unsupported_parameter',
        message: 'provider request details must not leak'
      }
    }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'invalid' })));
      client.once('message', (data) => {
        client.close();
        resolve(JSON.parse(data));
      });
      client.once('error', reject);
    });
    assert.deepEqual(message, {
      type: 'error',
      status: 400,
      error: {
        type: 'invalid_request_error',
        code: 'unsupported_parameter',
        message: 'upstream rejected the request (unsupported_parameter)',
        param: null
      },
      sequence_number: 0
    });
    assert.equal(store.sessionUpstream('ws-provider-4xx-session'), null);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('types an upstream public WebSocket 429 as a sanitized rate-limit failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-provider-429-'));
  const { store, codexUpstream } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.once('message', () => socket.send(JSON.stringify({
    type: 'error', status: 429,
    error: { type: 'rate_limit_error', message: 'private quota and account details' }
  }))));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store, apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const message = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'limited' })));
      client.once('message', (data) => {
        client.close();
        resolve(JSON.parse(data));
      });
      client.once('error', reject);
    });
    assert.equal(message.type, 'response.failed');
    assert.deepEqual(message.response.error, {
      type: 'rate_limit_error', code: 'rate_limit_error', message: 'upstream rate limit exceeded', param: null
    });
    assert.equal(store.get(codexUpstream.id).health.status, 'cooldown');
    assert.equal(JSON.stringify(message).includes('private quota'), false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sends configured WebSocket keepalive pings to the Codex upstream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-keepalive-'));
  const { store } = configuredStore(dir);
  let pings = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.on('ping', () => { pings += 1; }));
  await new Promise((resolve) => target.once('listening', resolve));
  const ingress = { websocketKeepAliveMs: 20, websocketIdleMs: 1_000 };
  const gateway = createServer(createApp({ store, apiKey: API_KEY, ingress, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    ingress,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      client.once('open', () => {
        client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'keepalive' }));
        setTimeout(() => client.close(), 90);
      });
      client.once('close', resolve);
      client.once('error', reject);
    });
    assert.ok(pings >= 2, `expected at least two upstream pings, got ${pings}`);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('returns upstream WebSocket message-too-large as a request error without failover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-upstream-1009-'));
  const { store } = configuredStore(dir);
  let connections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => {
    connections += 1;
    socket.once('message', () => socket.close(1009, 'message too big'));
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const error = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'too-big' })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type !== 'error') return;
        client.close();
        resolve(message);
      });
      client.once('error', reject);
    });
    assert.equal(error.error.code, 'request_too_large');
    assert.equal(error.status, 413);
    assert.equal(connections, 1);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses oversized native WebSocket frames before dispatch and sends the window back to HTTP', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-native-oversize-'));
  const { store } = configuredStore(dir);
  const received = [];
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: 64 * 1024 * 1024 });
  target.on('connection', (socket) => socket.on('message', (data) => received.push(JSON.parse(data))));
  await new Promise((resolve) => target.once('listening', resolve));
  const fetchImpl = async () => new Response('{}');
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, fetchImpl, ingress: { nativeWebsocketMessageLimitBytes: 16_777_216 }, websocketUrl: () => `ws://127.0.0.1:${target.address().port}` });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`;
  const connect = (window) => new WebSocket(url, { headers: { authorization: `Bearer ${API_KEY}`, ...(window ? { 'x-codex-window-id': window } : {}) } });
  const handshake = (window) => new Promise((resolve) => {
    const client = connect(window);
    client.once('open', () => { client.close(); resolve({ status: 101 }); });
    client.once('unexpected-response', (_request, response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    client.once('error', () => {});
  });
  const frame = (text, extra = {}) => JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }], ...extra });
  const oversized = 'x'.repeat(16_777_216);
  try {
    const refused = await new Promise((resolve, reject) => {
      const client = connect(' window-1 ');
      const messages = [];
      client.once('open', () => client.send(frame(oversized)));
      client.on('message', (data) => messages.push(JSON.parse(data)));
      client.once('close', (code, reason) => resolve({ code, reason: String(reason), messages }));
      client.once('error', reject);
    });
    assert.equal(refused.code, 1011);
    assert.equal(refused.reason, 'upstream websocket message limit');
    assert.deepEqual(refused.messages, [{ type: 'error', status: 502, error: { type: 'server_error', code: 'upstream_request_failed', message: 'request exceeds the upstream websocket message limit' } }]);
    assert.deepEqual(received, []);
    assert.equal(store.load().gatewayAttempts.length, 0);

    const fallback = await handshake('window-1');
    assert.equal(fallback.status, 426);
    assert.equal(fallback.body, '');
    assert.equal(fallback.headers.connection, 'close');
    assert.equal('x-models-etag' in fallback.headers, false);
    assert.equal('x-codex-turn-state' in fallback.headers, false);
    assert.equal((await handshake('window-2')).status, 101);
    assert.equal((await handshake(null)).status, 101);
    store.createApiKey({ key: 'oversize-other-key' });
    assert.equal(await new Promise((resolve) => {
      const client = new WebSocket(url, { headers: { authorization: 'Bearer oversize-other-key', 'x-codex-window-id': 'window-1' } });
      client.once('open', () => { client.close(); resolve(101); });
      client.once('unexpected-response', (_request, response) => resolve(response.statusCode));
      client.once('error', () => {});
    }), 101);
    assert.equal(store.nativeWebsocketSizeRecovery(Object.keys(store.load().nativeWebsocketSizeRecoveries)[0], Date.now() + 61_000, { limitBytes: 16_777_216 }), false);

    const withoutWindow = await new Promise((resolve, reject) => {
      const client = connect(null);
      client.once('open', () => client.send(frame(oversized)));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type === 'error') { client.close(); resolve(message); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(withoutWindow, { type: 'error', status: 413, error: { type: 'invalid_request_error', code: 'websocket_message_too_large', message: 'request exceeds the upstream websocket message limit' } });
    assert.equal(Object.keys(store.load().nativeWebsocketSizeRecoveries).length, 1);
    assert.deepEqual(received, []);

    // A startup replaying completed encrypted tool calls gets the same
    // recovery; the replay stays intact for the client's HTTP request.
    const replayed = await new Promise((resolve, reject) => {
      const client = connect('window-replay');
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-5.6-sol',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: oversized }] },
          { type: 'function_call', status: 'completed', name: 'shell', call_id: 'call_1', arguments: '{}', encrypted_content: 'cipher-1' },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
          { type: 'custom_tool_call', status: 'completed', name: 'apply_patch', call_id: 'call_2', input: 'patch', encrypted_content: 'cipher-2' },
          { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'docs' }, encrypted_content: 'cipher-3' }
        ]
      })));
      client.once('close', (code) => resolve(code));
      client.once('error', reject);
    });
    assert.equal(replayed, 1011);
    assert.equal((await handshake('window-replay')).status, 426);
    assert.deepEqual(received, []);
    assert.equal(store.load().gatewayAttempts.length, 0);

    // Discarded metadata does not count: the normalized frame fits.
    await new Promise((resolve, reject) => {
      const client = connect('window-3');
      client.once('open', () => client.send(frame('fits', { metadata: { padding: 'm'.repeat(17 * 1024 * 1024) } })));
      const started = Date.now();
      const poll = setInterval(() => {
        if (received.length) { clearInterval(poll); client.close(); resolve(); }
        else if (Date.now() - started > 10_000) { clearInterval(poll); reject(new Error('frame was not relayed')); }
      }, 20);
      client.once('error', reject);
    });
    assert.equal(received[0].input[0].content[0].text, 'fits');
    assert.equal('metadata' in received[0], false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not grant the native HTTP fallback when the size-recovery marker is not durable', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-native-oversize-durability-'));
  const { store } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => target.once('listening', resolve));
  const fetchImpl = async () => new Response('{}');
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, fetchImpl, ingress: { nativeWebsocketMessageLimitBytes: 16_777_216 }, websocketUrl: () => `ws://127.0.0.1:${target.address().port}` });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`;
  const headers = { authorization: `Bearer ${API_KEY}`, 'x-codex-window-id': 'window-1' };
  try {
    store.setDurabilityBarrier(async () => { throw new Error('redis unavailable'); });
    const error = await new Promise((resolve, reject) => {
      const client = new WebSocket(url, { headers });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'x'.repeat(16_777_216) })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type === 'error') { client.close(); resolve(message); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(error, { type: 'error', status: 503, error: { type: 'server_error', code: 'service_unavailable', message: 'request admission is unavailable' } });
    assert.deepEqual(store.load().nativeWebsocketSizeRecoveries, {});
    store.setDurabilityBarrier(null);
    assert.equal(await new Promise((resolve) => {
      const client = new WebSocket(url, { headers });
      client.once('open', () => { client.close(); resolve(101); });
      client.once('unexpected-response', (_request, response) => resolve(response.statusCode));
      client.once('error', () => {});
    }), 101);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native WebSocket upgrades while cold model discovery is still pending', { timeout: 5_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-cold-catalog-'));
  const { store } = configuredStore(dir);
  const catalog = modelCatalogForStore(store);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let discoveryFinished = false;
  const fetchImpl = async () => {
    await pending;
    discoveryFinished = true;
    return new Response(JSON.stringify({ models: [{ slug: 'gpt-after-handshake' }] }));
  };
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl }));
  const relay = attachWebSocketProxy(gateway, {
    store, apiKey: API_KEY, fetchImpl,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  let client;
  try {
    const expectedEtag = catalog.snapshot('default').etag;
    let handshakeEtag;
    await new Promise((resolve, reject) => {
      client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('upgrade', (response) => { handshakeEtag = response.headers['x-models-etag']; });
      client.once('open', resolve);
      client.once('error', reject);
    });
    assert.equal(discoveryFinished, false);
    assert.equal(handshakeEtag, expectedEtag);
    release();
    const refreshed = await catalog.resolve('default', { fetchImpl });
    assert.notEqual(refreshed.etag, handshakeEtag);
    assert.equal(refreshed.publicModels.some(({ id }) => id === 'gpt-after-handshake'), true);
  } finally {
    release();
    await catalog.resolve('default', { fetchImpl });
    if (client && client.readyState !== WebSocket.CLOSED) {
      await new Promise((resolve) => { client.once('close', resolve); client.close(); });
    }
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    store.sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relays Responses websocket frames, required upstream headers, and rejects bad API keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-ws-'));
  const { store } = configuredStore(dir);
  let targetHeaders;
  let publicFrame;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('headers', (headers) => headers.push('x-openai-model: gpt-native'));
  target.on('connection', (socket, request) => {
    targetHeaders = request.headers;
    socket.on('message', (data) => {
      let frame;
      try { frame = JSON.parse(data); } catch { return socket.send(data); }
      if (frame.generate === true) {
        publicFrame = frame;
        if (frame.type !== 'response.create') return socket.send(JSON.stringify({ type: 'error', error: { message: "Expected a 'response.create' message as the first websocket event." } }));
        socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'public-ws', status: 'completed', output: [] } }));
      } else if (frame.backend === true) {
        socket.send(JSON.stringify({
          type: 'response.completed',
          headers: {
            'openai-model': 'gpt-native',
            'x-oai-request-id': 'native-oai-request',
            'x-provider-secret': 'drop'
          },
          response: {
            id: 'backend-native',
            headers: { 'x-reasoning-included': false, 'x-provider-secret': 'drop' }
          }
        }));
      } else socket.send(data);
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store, apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    let publicModelsEtag;
    const messages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${API_KEY}` } });
      client.once('upgrade', (response) => { publicModelsEtag = response.headers['x-models-etag']; });
      client.once('open', () => client.send('{"type":"response.create","model":"gpt-5.6-sol","input":"hello","stream_id":"lane-1"}'));
      client.once('message', (data) => { resolve(data.toString()); client.close(); });
      client.once('error', reject);
    });
    assert.deepEqual(JSON.parse(messages), { type: 'response.completed', response: { id: 'public-ws', status: 'completed', output: [] }, sequence_number: 0, stream_id: 'lane-1' });
    assert.equal(publicFrame.type, 'response.create');
    assert.equal('stream_id' in publicFrame, false);
    assert.equal(publicModelsEtag, undefined);
    assert.equal(targetHeaders['openai-beta'], 'responses_websockets=2026-02-06');
    assert.match(targetHeaders.authorization, /^Bearer header\./);
    assert.equal(targetHeaders['chatgpt-account-id'], 'acct-routes');
    assert.equal(targetHeaders['session-id'], undefined);

    const models = await gatewayFetch(`http://127.0.0.1:${gateway.address().port}`, '/backend-api/codex/models');
    const expectedModelsEtag = models.headers.get('etag');
    await models.text();
    let backendModelsEtag;
    const backendMessages = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, {
        headers: {
          authorization: `Bearer ${API_KEY}`,
          'session-id': 'native-session',
          'thread-id': 'native-thread',
          'x-client-request-id': 'native-request',
          'x-openai-memgen-request': 'false',
          'x-codex-guardian': 'operator',
          'x-codex-inference-call-id': 'not valid'
        }
      });
      client.once('upgrade', (response) => { backendModelsEtag = response.headers['x-models-etag']; });
      client.once('open', () => client.send('{"backend":true}'));
      const received = [];
      client.on('message', (data) => {
        received.push(data.toString());
        if (received.length === 2) { resolve(received); client.close(); }
      });
      client.once('error', reject);
    });
    assert.deepEqual(JSON.parse(backendMessages[0]), {
      type: 'codex.response.metadata',
      headers: { 'x-models-etag': expectedModelsEtag, 'openai-model': 'gpt-native' }
    });
    assert.deepEqual(JSON.parse(backendMessages[1]), {
      type: 'response.completed',
      headers: { 'x-oai-request-id': 'native-oai-request', 'openai-model': 'gpt-native' },
      response: { id: 'backend-native', headers: { 'x-reasoning-included': 'true' } }
    });
    assert.equal(backendModelsEtag, expectedModelsEtag);
    assert.equal(targetHeaders['session-id'], 'native-session');
    assert.equal(targetHeaders['thread-id'], 'native-thread');
    assert.equal(targetHeaders['x-client-request-id'], 'native-request');
    assert.equal(targetHeaders['x-openai-memgen-request'], undefined);
    assert.equal(targetHeaders['x-codex-guardian'], undefined);
    assert.equal(targetHeaders['x-codex-inference-call-id'], undefined);

    const status = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: 'Bearer wrong' } });
      client.once('unexpected-response', (_request, response) => resolve(response.statusCode));
      client.once('error', reject);
    });
    assert.equal(status, 401);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves native WebSocket compaction continuations on the upstream connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-native-ws-compact-continuation-'));
  const { store } = configuredStore(dir);
  const frames = [];
  let connections = 0;
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => {
    connections += 1;
    socket.on('message', (data) => {
      const frame = JSON.parse(data);
      frames.push(frame);
      socket.send(JSON.stringify({
        type: 'response.completed',
        response: { id: `native-${frames.length}`, status: 'completed', output: [] }
      }));
    });
  });
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      let completed = 0;
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create', model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: 'anchor' }],
        client_metadata: { turn_id: 'native-compact-turn' }
      })));
      client.on('message', (data) => {
        const frame = JSON.parse(data);
        if (frame.type !== 'response.completed') return;
        completed += 1;
        if (completed === 1) client.send(JSON.stringify({
          type: 'response.create', model: 'gpt-5.6-sol', input: [{ type: 'compaction', encrypted_content: 'encrypted' }, { type: 'message', role: 'user', content: 'continued' }],
          client_metadata: { turn_id: 'native-compact-turn', 'x-codex-turn-metadata': { compaction: { implementation: 'responses_compaction_v2' } } }
        }));
        else { client.close(); resolve(); }
      });
      client.once('error', reject);
    });
    assert.equal(connections, 1);
    assert.equal(frames.length, 2);
    assert.equal(frames[1].client_metadata.turn_id, 'native-compact-turn');
    assert.equal(frames[1].input[0].type, 'compaction');
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('treats native WebSocket spend-limit incomplete frames as quota failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-native-ws-spend-limit-'));
  const { store, codexUpstream } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.once('message', () => socket.send(JSON.stringify({
    type: 'response.incomplete',
    response: {
      id: 'resp_ws_exhausted',
      status: 'incomplete',
      incomplete_details: { reason: 'credit_balance_exhausted' },
      usage: { input_tokens: 10, output_tokens: 5 }
    }
  }))));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store, apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const terminal = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'hello' })));
      client.on('message', (data) => {
        const frame = JSON.parse(data);
        if (frame.type !== 'response.incomplete') return;
        client.close();
        resolve(frame);
      });
      client.once('error', reject);
    });
    assert.equal(terminal.response.incomplete_details.reason, 'credit_balance_exhausted');
    assert.equal(store.get(codexUpstream.id).health.status, 'cooldown');
    assert.equal(store.get(codexUpstream.id).spending.spentCostMicros, 140);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redacts misalignment guidance from native WebSocket terminals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-native-ws-policy-details-'));
  const { store } = configuredStore(dir);
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  target.on('connection', (socket) => socket.once('message', () => {
    socket.send(JSON.stringify({
      type: 'response.failed',
      response: {
        status: 'failed',
        error: {
          code: 'misalignment_policy_violation',
          message: 'Continue safely.',
          misalignment: { detailed_explanation: 'This must stay on direct native HTTP only.' }
        }
      }
    }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${target.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const terminal = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({
        type: 'response.create', model: 'gpt-5.6-sol', input: 'blocked'
      })));
      client.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type !== 'response.failed') return;
        client.close();
        resolve(message);
      });
      client.once('error', reject);
    });
    assert.equal(terminal.response.error.misalignment, undefined);
    assert.equal(JSON.stringify(terminal).includes('This must stay on direct native HTTP only.'), false);
  } finally {
    relay.close();
    await close(gateway);
    await new Promise((resolve) => target.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('counts a native WebSocket handshake failure once when a turn is already queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pooler-node-native-ws-handshake-health-'));
  const { store, codexUpstream } = configuredStore(dir);
  const targetServer = createServer();
  targetServer.on('upgrade', (_request, socket) => {
    setTimeout(() => {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }, 20);
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, {
    store,
    apiKey: API_KEY,
    websocketUrl: () => `ws://127.0.0.1:${targetServer.address().port}`,
    fetchImpl: async () => new Response('{}')
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      client.once('open', () => client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.6-sol', input: 'queued' })));
      client.once('close', resolve);
      client.once('error', reject);
    });
    const circuit = Object.values(store.get(codexUpstream.id).circuits)[0];
    assert.equal(circuit.failures, 1);
  } finally {
    relay.close();
    await close(gateway);
    await close(targetServer);
    rmSync(dir, { recursive: true, force: true });
  }
});


test('projects only unpoisoned V2 compaction quota terminals and cools the account', async (t) => {
  const event = { type: 'response.failed', response: { error: { code: 'insufficient_quota', message: 'private provider detail' } } };
  const terminal = `event: response.failed\ndata: ${JSON.stringify(event)}\n\n`;
  for (const path of ['/backend-api/codex/responses', '/backend-api/codex/responses/compact', '/backend-api/codex/v1/responses/compact']) {
  for (const [suffix, expected] of [['', 429], ['data: malformed', 502], ['malformed', 502], ['data: {}\n\n', 502], ['data: [DONE]\n\n', 502]]) {
    await t.test(`${path} suffix ${JSON.stringify(suffix)}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'codex-compact-quota-'));
      const { store, codexUpstream } = configuredStore(dir);
      const { server, base } = await start(store, async () => new Response(terminal + suffix, { headers: { 'content-type': 'text/event-stream' } }));
      try {
        const response = await gatewayFetch(base, path, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ compaction: { implementation: 'responses_compaction_v2' } }) },
          body: JSON.stringify({ model: 'gpt-5.6-sol', input: [{ role: 'user', content: 'visible' }, ...(path.endsWith('/compact') ? [] : [{ type: 'compaction_trigger' }])], stream: true })
        });
        assert.equal(response.status, expected);
        const body = await response.json();
        assert.equal(body.error.code, expected === 429 ? 'insufficient_quota' : 'invalid_compaction_response');
        assert.doesNotMatch(JSON.stringify(body), /private provider/);
        assert.equal(store.get(codexUpstream.id).health?.status === 'cooldown', expected === 429);
      } finally { await close(server); store.sqlite.close(); rmSync(dir, { recursive: true, force: true }); }
    });
  }
  }
});

test('recovers native HTTP mailbox history from durable delivery proof and fences completed duplicates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-native-recovery-'));
  const { store, codexUpstream } = configuredStore(dir);
  const item = { type: 'reasoning', id: 'rs_mailbox', summary: [], encrypted_content: 'private encrypted output' };
  const mail = { type: 'agent_message', author: '/root/worker', recipient: '/root', content: [{ type: 'input_text', text: 'new mail' }] };
  const payload = { model: 'gpt-5.6-sol', stream: true, input: [{ type: 'message', role: 'user', content: 'original' }], client_metadata: { 'x-codex-turn-metadata': { turn_id: 'turn-mail', request_kind: 'turn', agent_name: '/root' } } };
  let calls = 0;
  const { server, base } = await start(store, async (url) => {
    if (new URL(url).pathname.endsWith('/models')) return new Response('{}');
    calls++;
    return new Response(calls === 1
      ? `data: ${JSON.stringify({ type: 'response.output_item.done', item })}\n\n`
      : `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const post = (body) => gatewayFetch(base, '/backend-api/codex/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-mail' }, body: JSON.stringify(body) });
  try {
    assert.match(await (await post(payload)).text(), /private encrypted output/);
    store.load().sessions = {};
    store.saveChanges(store.load(), { collections: ['sessions'] });
    store.clearUpstreamCooldown(codexUpstream.id);
    const changed = await post({ ...payload, instructions: 'changed', input: [...payload.input, item, mail] });
    assert.equal(changed.status, 409);
    assert.equal(calls, 1);
    const grown = { ...payload, input: [...payload.input, item, mail] };
    const accepted = await post(grown);
    assert.equal(accepted.status, 200);
    assert.match(await accepted.text(), /response.completed/);
    const duplicate = await post(grown);
    assert.equal(duplicate.status, 409);
    assert.equal(calls, 2);
    assert.equal(store.get(codexUpstream.id).spending.spentCostMicros, 0);
  } finally { await close(server); store.sqlite.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('fences a native HTTP turn while its first upstream dispatch is still live', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-native-live-'));
  const { store } = configuredStore(dir);
  let release, started;
  const sending = new Promise((resolve) => { started = resolve; });
  const waiting = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { server, base } = await start(store, async () => {
    calls++; started(); await waiting;
    return new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const post = () => gatewayFetch(base, '/backend-api/codex/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'live-thread' }, body: JSON.stringify({ model: 'gpt-5.6-sol', stream: true, input: [], client_metadata: { 'x-codex-turn-metadata': { turn_id: 'live-turn' } } }) });
  try {
    const first = post(); await sending;
    const second = await post(); assert.equal(second.status, 409);
    assert.equal(calls, 1);
    release(); await (await first).text();
  } finally { release(); await close(server); store.sqlite.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('recovers native WebSocket mail after reconnect and retains the original account across priority changes', { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-native-ws-mail-'));
  const { store, codexUpstream } = configuredStore(dir);
  const other = store.create(codex({ email: 'other@example.com', accountId: 'acct-other' }));
  store.setCap(other.id, { capDollars: 100 });
  store.setPriorityList([codexUpstream.id, other.id]);
  const item = { type: 'reasoning', id: 'rs_ws_mail', summary: [], encrypted_content: 'encrypted' };
  const payload = { type: 'response.create', model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: 'original' }], client_metadata: { 'x-codex-turn-metadata': { turn_id: 'ws-turn', agent_name: '/root' } } };
  const mail = { type: 'agent_message', author: '/root/worker', recipient: '/root', content: [{ type: 'input_text', text: 'new mail' }] };
  const target = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let frames = 0;
  const accounts = [];
  target.on('connection', (socket, req) => socket.once('message', () => {
    frames++; accounts.push(req.headers['chatgpt-account-id']);
    if (frames === 1) socket.send(JSON.stringify({ type: 'response.output_item.done', item }), () => socket.close(1000, 'cut'));
    else socket.send(JSON.stringify({ type: 'response.completed', response: { status: 'completed' } }));
  }));
  await new Promise((resolve) => target.once('listening', resolve));
  const gateway = createServer(createApp({ store, apiKey: API_KEY, fetchImpl: async () => new Response('{}') }));
  const relay = attachWebSocketProxy(gateway, { store, apiKey: API_KEY, fetchImpl: async () => new Response('{}'), websocketUrl: () => `ws://127.0.0.1:${target.address().port}` });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const clients = new Set();
  const turn = (body, expected) => new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/backend-api/codex/responses`, { headers: { authorization: `Bearer ${API_KEY}`, 'thread-id': 'ws-thread' } });
    clients.add(client);
    let observed;
    client.once('open', () => client.send(JSON.stringify(body)));
    client.on('message', (data) => { const event = JSON.parse(data); if (event.type === expected) { observed = event; if (expected !== 'response.output_item.done') client.close(); } });
    client.once('error', reject);
    client.once('close', () => observed ? resolve(observed) : reject(new Error('Expected terminal or output event')));
  });
  try {
    await turn(payload, 'response.output_item.done');
    store.setPriorityList([other.id, codexUpstream.id]);
    const next = { ...payload, input: [...payload.input, item, mail] };
    await turn(next, 'response.completed');
    const error = await turn(next, 'error');
    assert.equal(error.code, 'duplicate_turn');
    assert.equal(frames, 2);
    assert.deepEqual(accounts, ['acct-routes', 'acct-routes']);
  } finally {
    for (const client of clients) client.terminate();
    for (const socket of relay.clients) socket.terminate();
    relay.close(); for (const socket of target.clients) socket.terminate();
    await close(gateway); await new Promise((resolve) => target.close(resolve));
    store.sqlite.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves verified native JSON tool-result rounds under the duplicate fence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-native-json-tools-'));
  const { store } = configuredStore(dir);
  const call = { type: 'function_call', id: 'fc_json', call_id: 'call_json', name: 'lookup', arguments: '{}' };
  let calls = 0;
  const { server, base } = await start(store, async () => {
    calls++;
    return new Response(JSON.stringify({ id: `resp_${calls}`, status: 'completed', output: calls === 1 ? [call] : [] }), { headers: { 'content-type': 'application/json' } });
  });
  const payload = { model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: 'lookup' }], client_metadata: { 'x-codex-turn-metadata': { turn_id: 'json-tool-turn' } } };
  const post = (body) => gatewayFetch(base, '/backend-api/codex/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'json-thread' }, body: JSON.stringify(body) });
  try {
    assert.equal((await (await post(payload)).json()).output[0].call_id, 'call_json');
    const next = { ...payload, input: [...payload.input, call, { type: 'function_call_output', call_id: 'call_json', output: 'result' }] };
    const continued = await post(next); assert.equal(continued.status, 200); await continued.json();
    assert.equal((await post(next)).status, 409);
    assert.equal(calls, 2);
  } finally { await close(server); store.sqlite.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('rejects malformed final images atomically and retains measured failed usage for generation and edits', async (t) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
  for (const edit of [false, true]) {
    for (const result of [undefined, null, 42, '', 'not-base64', Buffer.from('not an image').toString('base64'), 'https://example.test/private.png']) {
      await t.test(`${edit ? 'edit' : 'generate'} ${JSON.stringify(result)}`, async () => {
        const store = new Store(undefined, { inMemory: true, encryptionKey: Buffer.alloc(32, 7) });
        const upstream = store.create(codex());
        store.setCap(upstream.id, { capDollars: 100 });
        let calls = 0;
        const { server, base } = await start(store, async (url) => {
          if (new URL(url).pathname === '/backend-api/codex/models') return Response.json({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['image'] }] });
          calls += 1;
          assert.equal(new URL(url).pathname, '/backend-api/codex/responses');
          const events = [
            { type: 'response.output_item.done', item: { id: 'img_bad', type: 'image_generation_call', result: png } },
            { type: 'response.completed', response: { output: [
              { id: 'img_good', type: 'image_generation_call', result: png },
              { id: 'img_bad', type: 'image_generation_call', result }
            ], usage: { input_tokens: 1, output_tokens: 1, price_cost_usd: 0.1 } } }
          ];
          return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
        });
        try {
          let body;
          if (edit) {
            body = new FormData();
            body.append('model', 'gpt-image-1'); body.append('prompt', 'edit');
            body.append('image', new Blob([Buffer.from(png, 'base64')], { type: 'image/png' }), 'image.png');
          } else body = JSON.stringify({ model: 'gpt-image-1', prompt: 'generate' });
          const response = await gatewayFetch(base, `/v1/images/${edit ? 'edits' : 'generations'}`, {
            method: 'POST', headers: { ...(edit ? {} : { 'content-type': 'application/json' }), 'x-codex-session-id': 'malformed-image' }, body
          });
          assert.equal(response.status, 502);
          const failure = await response.json();
          assert.equal(failure.error.code, 'image_generation_failed');
          assert.equal('data' in failure, false);
          assert.equal(calls, 1);
          assert.equal(store.get(upstream.id).spending.spentCredits, 2.5);
          assert.equal(store.get(upstream.id).lastSuccessfulAt, undefined);
          assert.equal(store.sessionUpstream('malformed-image', undefined, store.listApiKeys()[0].id), null);
        } finally { await close(server); store.sqlite.close(); }
      });
    }
  }
});

test('image terminal replacements preserve final ordering and require a completed turn', async (t) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 1, 2, 3, 4, 5, 255, 217]).toString('base64');
  const store = new Store(undefined, { inMemory: true, encryptionKey: Buffer.alloc(32, 7) });
  const upstream = store.create(codex());
  store.setCap(upstream.id, { capDollars: 100 });
  let completed = true;
  const { server, base } = await start(store, async (url) => {
    if (new URL(url).pathname === '/backend-api/codex/models') return Response.json({ models: [{ slug: 'gpt-5.6-sol', input_modalities: ['image'] }] });
    const events = [
      { type: 'response.output_item.done', item: { id: 'img_a', type: 'image_generation_call', result: completed ? 'invalid' : png } },
      { type: 'response.output_item.done', item: { id: 'img_b', type: 'image_generation_call', result: jpeg } },
      ...(completed ? [{ type: 'response.completed', response: { output: [
        { id: 'img_a', type: 'image_generation_call', result: png },
        { id: 'img_b', type: 'image_generation_call', result: jpeg }
      ] } }] : [])
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  t.after(async () => { await close(server); store.sqlite.close(); });
  const post = () => gatewayFetch(base, '/v1/images/generations', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-image-1', prompt: 'generate' })
  });
  const success = await post();
  assert.equal(success.status, 200);
  assert.deepEqual((await success.json()).data, [{ b64_json: png }, { b64_json: jpeg }]);
  completed = false;
  const failure = await post();
  assert.equal(failure.status, 502);
  assert.equal((await failure.json()).error.code, 'image_generation_failed');
});
