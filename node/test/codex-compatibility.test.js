import test from 'node:test';
import assert from 'node:assert/strict';
import {
  codexGatewayOptions,
  continuityAliasSessionId,
  prepareCodexMultiAgentRequest,
  promptCacheSessionId,
  restoreCodexMultiAgentResponse,
  sanitizeCodexInputItemIds
} from '../src/codex-compatibility.js';
import { inspectInitialSseEvent } from '../src/proxy.js';
import { restoreClaudeThinkingReplay } from '../src/claude-thinking-replay.js';

const officialCodexRequest = {
  headers: {
    'user-agent': 'codex_cli_rs/0.152.0',
    'x-openai-subagent': 'collab_spawn'
  }
};

test('derives bounded tenant-scoped UUIDv5 prompt-cache session IDs', () => {
  assert.equal(promptCacheSessionId({ scopeId: 'default', apiKeyId: 'key-1' }, 'cache-key'), '85f2fffb-3108-5039-be08-60f5b2d93928');
  assert.equal(promptCacheSessionId({ scopeId: 'default', apiKeyId: 'key-2' }, 'cache-key'), 'af207d10-ce5d-5d42-b886-c30e5e961c5c');
  assert.equal(promptCacheSessionId({ scopeId: 'default', apiKeyId: 'key-1' }, ''), '');
  assert.equal(promptCacheSessionId({ scopeId: 'default', apiKeyId: 'key-1' }, 'x'.repeat(513)), '');
  const alias = continuityAliasSessionId({ scopeId: 'default', apiKeyId: 'key-1' }, 'cache-key');
  assert.match(alias, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(alias, promptCacheSessionId({ scopeId: 'default', apiKeyId: 'key-1' }, 'cache-key'));
  assert.notEqual(alias, continuityAliasSessionId({ scopeId: 'default', apiKeyId: 'key-2' }, 'cache-key'));
  assert.equal(continuityAliasSessionId({ scopeId: 'default', apiKeyId: 'key-1' }, 'x'.repeat(513)), '');
});

test('Codex gateway options keep transport defaults bounded and protocol rewrites opt-in', () => {
  const options = codexGatewayOptions({ websocketFrameBytes: 128 * 1024, websocketPendingBytes: 128 * 1024, streamBootstrapBytes: 128 * 1024 });
  assert.equal(options.websocketFrameBytes, 128 * 1024);
  assert.equal(options.websocketPendingBytes, 128 * 1024);
  assert.equal(options.websocketBackpressureBytes, 16 * 1024 * 1024);
  assert.equal(options.streamBootstrapBytes, 128 * 1024);
  assert.equal(options.streamBootstrapBuffering, false);
  assert.equal(options.optimizeMultiAgentV2, false);
});

test('sanitizes Codex input IDs deterministically and drops oversized encrypted reasoning', () => {
  const source = {
    input: [
      { type: 'message', id: 'short' },
      { type: 'reasoning', id: 'r'.repeat(80), encrypted_content: 'opaque' },
      { type: 'function_call', id: 'f'.repeat(80) },
      { type: 'custom_tool_call', id: 'c'.repeat(80) }
    ]
  };
  const first = sanitizeCodexInputItemIds(source);
  const second = sanitizeCodexInputItemIds(source);
  assert.deepEqual(first, second);
  assert.equal(first.input.length, 3);
  assert.equal(first.input[0].id, 'msg_short');
  assert.match(first.input[1].id, /^fc_.+_[0-9a-f]{16}$/);
  assert.match(first.input[2].id, /^ctc_.+_[0-9a-f]{16}$/);
  assert.ok([...first.input].every((item) => Array.from(item.id).length <= 64));
});

test('applies multi-agent v2 and orphan delegation transforms only to official clients', () => {
  const payload = {
    tools: [{
      type: 'namespace',
      name: 'collaboration',
      tools: [{
        type: 'function',
        name: 'spawn_agent',
        parameters: { properties: { message: { encrypted: true } } }
      }]
    }],
    input: [
      { type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: 'agent result' }] },
      { type: 'function_call_output', namespace: 'codex_app', name: 'create_thread', call_id: 'orphan', output: 'delegated result' }
    ]
  };
  const options = { optimizeMultiAgentV2: true, orphanDelegationCompatibility: true };
  const optimized = prepareCodexMultiAgentRequest(payload, officialCodexRequest, options);
  assert.equal(optimized.optimized, true);
  assert.equal(optimized.payload.tools[0].name, 'collaboration-optimize');
  assert.equal(optimized.payload.tools[0].tools[0].parameters.properties.message.encrypted, undefined);
  assert.deepEqual(optimized.payload.input[0].content, [{ type: 'input_text', text: 'agent result' }]);
  assert.equal(optimized.payload.input[1].type, 'message');
  assert.match(optimized.payload.input[1].content[0].text, /^Tool output from codex_app__create_thread:/);

  const terminalMarker = Symbol('terminal');
  const responseWithMarker = {
    type: 'response.completed',
    response: { output: [{ type: 'function_call', namespace: 'collaboration-optimize', name: 'collaboration-optimize__spawn_agent' }] }
  };
  Object.defineProperty(responseWithMarker, terminalMarker, { value: 'response.incomplete' });
  const restored = restoreCodexMultiAgentResponse(responseWithMarker, true);
  assert.equal(restored.response.output[0].namespace, 'collaboration');
  assert.equal(restored.response.output[0].name, 'collaboration__spawn_agent');
  assert.equal(restored[terminalMarker], 'response.incomplete');

  const untrusted = prepareCodexMultiAgentRequest(payload, { headers: { 'user-agent': 'curl/8.0' } }, options);
  assert.equal(untrusted.optimized, false);
  assert.deepEqual(untrusted.payload, payload);
});

test('buffers Codex SSE bootstrap events so overload can fail over before output', async () => {
  const raw = [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n',
    'event: response.failed\ndata: {"type":"response.failed","error":{"code":"server_is_overloaded"}}\n\n'
  ].join('');
  let firstEvents = 0;
  const inspected = await inspectInitialSseEvent(
    new Response(raw, { headers: { 'content-type': 'text/event-stream' } }),
    {},
    () => { firstEvents += 1; },
    { bootstrap: true, maxBytes: 64 * 1024, maxEvents: 8, timeoutMs: 1_000 }
  );
  assert.equal(inspected.retryable, true);
  assert.equal(inspected.firstEvent.error.code, 'server_is_overloaded');
  assert.equal(firstEvents, 1);
  assert.equal(await inspected.response.text(), raw);
});

test('classifies a retryable terminal behind a zero-output preamble in one read without bootstrap buffering', async () => {
  const raw = [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n',
    'event: response.failed\ndata: {"type":"response.failed","error":{"code":"server_is_overloaded"}}\n\n'
  ].join('');
  const inspected = await inspectInitialSseEvent(
    new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
  );
  assert.equal(inspected.retryable, true);
  assert.equal(inspected.firstEvent.error.code, 'server_is_overloaded');
  assert.equal(await inspected.response.text(), raw);
});

test('retains an observed zero-output preamble when it is relayed normally', async () => {
  const raw = 'event: response.created\ndata: {"type":"response.created"}\n\n';
  const inspected = await inspectInitialSseEvent(
    new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
  );
  assert.equal(inspected.retryable, false);
  assert.equal(inspected.firstEvent.type, 'response.created');
  assert.equal(await inspected.response.text(), raw);
});

test('releases stalled Codex SSE bootstrap buffering at its total timeout', async () => {
  const body = new ReadableStream({ start() {} });
  const started = Date.now();
  const inspected = await inspectInitialSseEvent(
    new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    { bodyIdleMs: 10_000 },
    null,
    { bootstrap: true, timeoutMs: 50 }
  );
  assert.equal(inspected.retryable, false);
  assert.ok(Date.now() - started < 500);
  await inspected.response.body.cancel();
});

test('passes through bootstrap data unchanged when event or byte bounds are reached', async () => {
  const raw = [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n'
  ].join('');
  for (const limits of [{ maxEvents: 1 }, { maxBytes: 8 }]) {
    const inspected = await inspectInitialSseEvent(
      new Response(raw, { headers: { 'content-type': 'text/event-stream' } }),
      {},
      null,
      { bootstrap: true, maxEvents: limits.maxEvents ?? 8, maxBytes: limits.maxBytes ?? 64 * 1024, timeoutMs: 1_000 }
    );
    assert.equal(inspected.retryable, false);
    assert.equal(await inspected.response.text(), raw);
  }
});

test('prepareCodexMultiAgentRequest and restoreClaudeThinkingReplay skip deep cloning when untouched', () => {
  const plainCodexPayload = {
    model: 'gpt-5.4',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    tools: [{ type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } }]
  };
  const untouched = prepareCodexMultiAgentRequest(plainCodexPayload, officialCodexRequest, {
    optimizeMultiAgentV2: true,
    orphanDelegationCompatibility: true
  });
  assert.equal(untouched.optimized, false);
  assert.equal(untouched.payload, plainCodexPayload, 'must not deep-clone payload when no rewrite targets exist');

  const untouchedClaudeBody = {
    model: 'claude-sonnet-4-6',
    system: [{ type: 'text', text: 'system' }],
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }
    ]
  };
  const noReplay = restoreClaudeThinkingReplay(untouchedClaudeBody, []);
  assert.equal(noReplay.restored, false);
  assert.equal(noReplay.body, untouchedClaudeBody);

  const cached = [
    { type: 'thinking', thinking: 'hmm', signature: 'sig-1' },
    { type: 'text', text: 'hello' }
  ];
  const replayed = restoreClaudeThinkingReplay(untouchedClaudeBody, [cached]);
  assert.equal(replayed.restored, true);
  assert.notEqual(replayed.body, untouchedClaudeBody);
  assert.equal(replayed.body.system, untouchedClaudeBody.system, 'untouched fields stay shared via copy-on-write');
  assert.equal(replayed.body.messages[0], untouchedClaudeBody.messages[0], 'untouched messages stay shared');
  assert.deepEqual(replayed.body.messages[1].content, cached);
  assert.deepEqual(untouchedClaudeBody.messages[1].content, [{ type: 'text', text: 'hello' }], 'original body stays immutable');
});
