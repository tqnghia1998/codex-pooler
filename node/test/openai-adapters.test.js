import test from 'node:test';
import assert from 'node:assert/strict';
import { AdapterError, adaptChatRequest, adaptResponsesRequest, customToolNamespaces, lowerBackendNonStrictFunctionTools, lowerNonStrictFunctionTools } from '../src/openai-adapters.js';

function assertAdapterError(fn, { code = 'invalid_request', param }) {
  assert.throws(fn, (error) => {
    assert.equal(error instanceof AdapterError, true);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, code);
    assert.equal(error.param, param);
    return true;
  });
}

test('accepts and discards legacy user identifiers without changing caller payloads', () => {
  for (const [adapt, base] of [
    [adaptResponsesRequest, { model: 'gpt-5.6-sol', input: 'hi' }],
    [adaptChatRequest, { model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] }],
    [adaptChatRequest, { model: 'gpt-5.6-sol', input: 'hi' }]
  ]) {
    for (const user of ['', 'private-user', null]) {
      const payload = { ...base, user };
      assert.equal(Object.hasOwn(adapt(payload), 'user'), false);
      assert.equal(payload.user, user);
    }
    for (const user of [42, false, {}, [], undefined]) {
      assertAdapterError(() => adapt({ ...base, user }), { param: 'user' });
    }
  }
});

test('adapts Chat fallback and rich multimodal tool requests', () => {
  assert.deepEqual(adaptChatRequest({ model: 'gpt-5.6-sol', input: 'hello' }), {
    model: 'gpt-5.6-sol',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    instructions: ''
  });
  assert.deepEqual(adaptChatRequest({ model: 'gpt-5.6-sol', messages: [], input: 'hello' }).input[0].content[0], { type: 'input_text', text: 'hello' });
  assert.equal(adaptChatRequest({ model: 'gpt-5.6-sol', messages: [{ role: 'user', name: 'alice', content: 'hello' }] }).input[0].name, 'alice');

  const audio = Buffer.from('RIFF').toString('base64');
  const adapted = adaptChatRequest({
    model: 'gpt-5.6-sol',
    messages: [
      { role: 'system', content: 'Follow policy.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'image_url', image_url: { url: 'https://example.com/image.png', detail: 'high' } },
          { type: 'file', file: { filename: 'brief.pdf', file_data: 'data:application/pdf;base64,JVBERg==' } },
          { type: 'input_audio', input_audio: { data: ` ${audio.slice(0, 4)}\n${audio.slice(4)} `, format: 'wav' } }
        ]
      },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call-1', content: 'done' }
    ],
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { properties: { query: { type: 'string' } } } } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    response_format: { type: 'json_object' },
    verbosity: ' HIGH ',
    max_tokens: 20,
    max_completion_tokens: 30,
    reasoning_effort: ' MINIMAL '
  });

  assert.equal(adapted.instructions, 'Follow policy.');
  assert.deepEqual(adapted.input[0].content, [
    { type: 'input_text', text: 'inspect' },
    { type: 'input_image', image_url: 'https://example.com/image.png' },
    { type: 'input_file', filename: 'brief.pdf', file_data: 'data:application/pdf;base64,JVBERg==' },
    { type: 'input_audio', audio_url: `data:audio/wav;base64,${audio}` }
  ]);
  assert.deepEqual(adapted.input.slice(1), [
    { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-1', output: 'done' }
  ]);
  assert.deepEqual(adapted.tools, [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } }, strict: false }]);
  assert.deepEqual(adapted.tool_choice, { type: 'function', name: 'lookup' });
  assert.equal(adapted.max_output_tokens, 30);
  assert.deepEqual(adapted.reasoning, { effort: 'minimal' });
  assert.deepEqual(adapted.text, { format: { type: 'json_object' }, verbosity: 'high' });
});

test('validates Responses access programs and preserves Chat reasoning aliases and tool defaults', () => {
  for (const cyber of ['standard', 'daybreak_blue', 'daybreak_red']) {
    assert.deepEqual(adaptResponsesRequest({ model: 'gpt', input: 'hello', access_programs: { cyber } }).access_programs, { cyber });
  }
  assert.deepEqual(adaptResponsesRequest({ model: 'gpt', input: 'hello', access_programs: {} }).access_programs, {});
  for (const value of [null, [], 'standard', { extra: true }]) {
    assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'hello', access_programs: value }), { param: 'access_programs' });
  }
  assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'hello', access_programs: { cyber: 'other' } }), { param: 'access_programs.cyber' });

  const request = { model: 'gpt', messages: [{ role: 'user', content: 'hello' }], reasoning: ' LOW ', tools: [
    { type: 'function', function: { name: 'optional', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'nullable', parameters: { type: 'object' }, strict: null } },
    { type: 'function', function: { name: 'exact', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }, strict: true } }
  ] };
  const adapted = adaptChatRequest(request);
  assert.equal(adapted.reasoning.effort, 'low');
  assert.deepEqual(adapted.tools.map((tool) => tool.strict), [false, false, true]);
  assertAdapterError(() => adaptChatRequest({ ...request, reasoning_effort: 'high' }), { param: 'reasoning' });
  assertAdapterError(() => adaptChatRequest({ ...request, reasoning: 'invalid effort' }), { param: 'reasoning' });
  assertAdapterError(() => adaptChatRequest({ ...request, reasoning: { effort: 'low' } }), { param: 'reasoning' });
});

test('normalizes long Chat call IDs and splits oversized UTF-8 text without changing replay order', () => {
  const longId = 'call_' + 'é'.repeat(35);
  const text = `  ${'🙂'.repeat(2_621_441)}  `;
  const adapted = adaptChatRequest({ model: 'gpt', messages: [
    { role: 'developer', content: text },
    { role: 'assistant', content: null, tool_calls: [{ id: longId, type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: longId, content: text }
  ] });
  assert.equal(adapted.instructions, '');
  assert.equal(adapted.input[0].role, 'developer');
  assert.equal(adapted.input[0].content.map((part) => part.text).join(''), text.trim());
  assert.ok(adapted.input[0].content.every((part) => Buffer.byteLength(part.text) <= 262_144));
  assert.equal(adapted.input[1].call_id, adapted.input[2].call_id);
  assert.ok(Buffer.byteLength(adapted.input[1].call_id) <= 64);
  assert.equal(adapted.input[2].output.map((part) => part.text).join(''), text);
  const reordered = adaptChatRequest({ model: 'gpt', messages: [
    { role: 'tool', tool_call_id: longId, content: 'done' },
    { role: 'assistant', content: null, tool_calls: [{ id: longId, type: 'function', function: { name: 'lookup', arguments: '{}' } }] }
  ] });
  assert.equal(reordered.input[0].call_id, adapted.input[1].call_id);
  assertAdapterError(() => adaptChatRequest({ model: 'gpt', messages: [
    { role: 'tool', tool_call_id: adapted.input[1].call_id, content: 'done' },
    { role: 'tool', tool_call_id: longId, content: 'done' }
  ] }), { param: 'messages' });
});

test('lifts oversized and short Chat instructions in their original order', () => {
  const first = `${'a'.repeat(10_485_761)} ending `;
  const adapted = adaptChatRequest({ model: 'gpt', messages: [
    { role: 'system', content: first },
    { role: 'developer', content: '  final directive  ' },
    { role: 'user', content: 'hello' }
  ] });
  assert.equal(adapted.instructions, '');
  assert.equal(adapted.input[0].role, 'developer');
  assert.equal(adapted.input[0].content.map((part) => part.text).join(''), `${first.trim()}\nfinal directive`);
  assert.equal(adapted.input[1].role, 'user');
});

test('drops unbound turn metadata from id-less compaction replay', () => {
  assert.deepEqual(adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: [
      { type: 'compaction', encrypted_content: 'encrypted', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } },
      { role: 'user', content: 'continue' }
    ]
  }).input[0], { type: 'compaction', encrypted_content: 'encrypted' });
});

test('normalizes Responses instructions, replay, continuation, and cache controls', () => {
  const stateless = adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    instructions: 'Existing',
    prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    input: [
      { role: 'system', content: 'System' },
      { role: 'developer', content: [{ type: 'input_text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } }, { type: 'input_text', text: 'lifted' }] },
      { type: 'function_call', id: 'call-2', name: 'run', arguments: '{}', status: 'completed', caller: { type: 'program', caller_id: 'program-1' } },
      { type: 'function_call_output', output: [{ ok: true }, 'plain JSON'] },
      { type: 'reasoning', summary: [] }
    ]
  });
  assert.equal(stateless.instructions, 'Existing\nSystem\nlifted');
  assert.deepEqual(stateless.input, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } }] },
    { type: 'function_call', id: 'call-2', name: 'run', arguments: '{}', caller: { type: 'program', caller_id: 'program-1' }, call_id: 'call-2' },
    { type: 'function_call_output', output: [{ ok: true }, 'plain JSON'], call_id: 'call-2' }
  ]);

  const continuation = adaptResponsesRequest({
    model: 'gpt-5.6-sol', previous_response_id: 'resp-1',
    input: [
      { type: 'reasoning', encrypted_content: 'cipher', summary: [] },
      { type: 'item_reference', id: 'item-1' },
      { type: 'function_call_output', call_id: 'call-1', output: null }
    ]
  });
  assert.equal(continuation.input[0].type, 'reasoning');
  assert.deepEqual(continuation.input[1], { type: 'item_reference', id: 'item-1' });
  assert.equal(continuation.input[2].output, null);
});

test('accepts request-level cache TTLs without changing omitted or explicit breakpoint TTLs', () => {
  const responses = (options, breakpoint) => adaptResponsesRequest({
    model: 'gpt-5.6-sol', prompt_cache_options: options,
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'cached', prompt_cache_breakpoint: breakpoint }] }]
  });
  const chat = (options, breakpoint) => adaptChatRequest({
    model: 'gpt-5.6-sol', prompt_cache_options: options,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'cached', prompt_cache_breakpoint: breakpoint }] }]
  });
  for (const adapt of [responses, chat]) {
    for (const ttl of ['30m', '12h']) {
      const options = { mode: 'explicit', ttl };
      for (const breakpoint of [{ mode: 'explicit' }, { mode: 'explicit', ttl: '30m' }, { mode: 'explicit', ttl: '12h' }]) {
        const payload = adapt(options, breakpoint);
        assert.deepEqual(payload.prompt_cache_options, options);
        assert.deepEqual(payload.input[0].content[0].prompt_cache_breakpoint, breakpoint);
      }
    }
    assert.deepEqual(adapt({ mode: 'implicit' }, { mode: 'explicit' }).prompt_cache_options, { mode: 'implicit' });
    for (const ttl of [null, '1h', '24h', 12, true, {}, []]) {
      assertAdapterError(() => adapt({ ttl }, { mode: 'explicit' }), { param: 'prompt_cache_options.ttl' });
    }
  }
});

test('accepts 30m and 12h prompt cache breakpoint TTLs on Responses and Chat parts', () => {
  const responses = (breakpoint) => adaptResponsesRequest({ model: 'gpt-5.6-sol', input: [{ role: 'user', content: [{ type: 'input_text', text: 'cached', prompt_cache_breakpoint: breakpoint }] }] });
  const chat = (breakpoint) => adaptChatRequest({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: [{ type: 'text', text: 'cached', prompt_cache_breakpoint: breakpoint }] }] });
  for (const adapt of [responses, chat]) {
    for (const ttl of ['30m', '12h']) {
      assert.deepEqual(adapt({ mode: 'explicit', ttl }).input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit', ttl });
    }
    for (const ttl of [null, '1h', '24h', 12, true, {}, []]) {
      assertAdapterError(() => adapt({ mode: 'explicit', ttl }), { param: 'input.prompt_cache_breakpoint.ttl' });
    }
    assertAdapterError(() => adapt({ mode: 'explicit', zeta: 1, alpha: 1, ttl: '30m' }), { param: 'input.prompt_cache_breakpoint.alpha' });
  }
});

test('limits function tool names to 1-128 ASCII letters, digits, underscores and hyphens', () => {
  const parameters = { type: 'object', properties: {} };
  const responses = (name, layout = 'flat') => {
    const fn = { type: 'function', name, parameters, strict: false };
    const tools = layout === 'flat' ? [fn] : [{ type: 'namespace', name: 'catalog', description: 'Functions', tools: [fn] }];
    return adaptResponsesRequest({ model: 'gpt-5.6-sol', input: 'hi', tools, ...(layout === 'flat' ? { tool_choice: { type: 'function', name } } : {}) });
  };
  const chat = (name) => adaptChatRequest({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name, parameters } }], tool_choice: { type: 'function', function: { name } } });
  for (const name of ['a', 'LOOKUP_01-a', 'a'.repeat(64), 'a'.repeat(65), 'a'.repeat(128)]) {
    const adapted = responses(name);
    assert.equal(adapted.tools[0].name, name);
    assert.deepEqual(adapted.tool_choice, { type: 'function', name });
    assert.equal(responses(name, 'namespace').tools[0].tools[0].name, name);
  }
  assert.equal(chat('a'.repeat(128)).tools[0].name, 'a'.repeat(128));
  for (const name of ['catalog.lookup', 'lookup item', ' lookup', 'lookup ', 'look\nup', 'lookup_é', 'a'.repeat(129)]) {
    for (const layout of ['flat', 'namespace']) assertAdapterError(() => responses(name, layout), { param: 'tools' });
    assertAdapterError(() => chat(name), { param: 'tools' });
  }
});

test('preserves standard detail field on Responses input_image parts', () => {
  const adapted = adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' }] }]
  });
  assert.deepEqual(adapted.input[0].content[0], { type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' });
});

test('accepts pi replay shapes when switching models mid-session', () => {
  const citations = [{ type: 'url_citation', start_index: 0, end_index: 5.5, url: 'https://example.com', title: 'Example' }];
  const adapted = adaptResponsesRequest({
    model: 'gpt-5.6-luna',
    input: [
      { type: 'message', role: 'assistant', status: 'completed', id: 'msg_pi_0', phase: undefined,
        content: [{ type: 'output_text', text: 'prior answer', annotations: citations }] },
      { role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' }] }
    ]
  });
  assert.deepEqual(adapted.input[0].content[0], { type: 'output_text', text: 'prior answer', annotations: citations });
  assert.equal('phase' in adapted.input[0], false);
  assert.deepEqual(adapted.input[1].content[0], { type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' });
});

test('accepts and strips empty logprobs on replayed assistant output text', () => {
  const adapted = adaptResponsesRequest({
    model: 'gpt-5.6-luna',
    input: [
      { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed', phase: 'final_answer',
        content: [{ type: 'output_text', text: 'prior answer', annotations: [], logprobs: [] }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'bare', logprobs: [] }] },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'chat style', logprobs: [] }] },
      { role: 'user', content: 'next' }
    ]
  });
  assert.deepEqual(adapted.input[0].content, [{ type: 'output_text', text: 'prior answer', annotations: [] }]);
  assert.deepEqual(adapted.input[1].content, [{ type: 'output_text', text: 'bare' }]);
  assert.deepEqual(adapted.input[2].content, [{ type: 'output_text', text: 'chat style' }]);
  for (const logprobs of [null, {}, 'x']) {
    assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'x', logprobs }] }] }), { param: 'input' });
  }
});

test('translates official Chat custom tools and named choices', () => {
  const adapted = adaptChatRequest({
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', content: 'run code' }],
    tools: [{ type: 'custom', custom: { name: 'code_exec', description: 'Runs code', format: { type: 'text' } } }],
    tool_choice: { type: 'custom', custom: { name: 'code_exec' } }
  });
  assert.deepEqual(adapted.tools, [{ type: 'custom', name: 'code_exec', description: 'Runs code', format: { type: 'text' } }]);
  assert.deepEqual(adapted.tool_choice, { type: 'custom', name: 'code_exec' });
});

test('validates and preserves Responses tools and strict local schemas', () => {
  const schema = {
    type: 'object',
    properties: { city: { $ref: '#/$defs/city' } },
    required: ['city'],
    additionalProperties: false,
    $defs: { city: { type: 'string' } }
  };
  const adapted = adaptResponsesRequest({
    model: 'gpt-5.6-sol', input: 'weather',
    tools: [
      { type: 'function', name: 'weather', parameters: schema, strict: true },
      { type: 'namespace', name: 'ops', description: 'Operations', tools: [{ type: 'custom', name: 'shell', format: { type: 'text' } }] },
      { type: 'function', name: 'flexible', parameters: { type: 'object', properties: { labels: { type: 'object', additionalProperties: { type: 'string' } }, pair: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] } } }, strict: null },
      { type: 'tool_search', execution: 'client', description: 'Searches deferred tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } }
    ],
    tool_choice: { type: 'function', name: 'weather' },
    text: { format: { type: 'json_schema', name: 'answer', schema, strict: true }, verbosity: 'medium' }
  });
  assert.deepEqual(adapted.tools[0].parameters, schema);
  assert.deepEqual(adapted.tool_choice, { type: 'function', name: 'weather' });
  assert.deepEqual(adapted.tools[2].parameters.properties.labels.additionalProperties, { type: 'string' });
  assert.deepEqual(adapted.tools[2].parameters.properties.pair.items, [{ type: 'string' }, { type: 'number' }]);
  assert.equal('strict' in adapted.tools[2], false);
  assert.deepEqual(adapted.tools[3], { type: 'tool_search', execution: 'client', description: 'Searches deferred tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } });
  assert.equal(adapted.text.format.strict, true);

  const allowedToolsAdapted = adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: 'search weather',
    tools: [
      { type: 'function', name: 'weather', parameters: schema },
      { type: 'custom', name: 'exec', description: 'Run code', format: { type: 'text' } },
      { type: 'web_search' }
    ],
    tool_choice: {
      type: 'allowed_tools',
      mode: 'required',
      tools: [
        { type: 'function', name: 'weather' },
        { type: 'custom', name: 'exec' },
        { type: 'web_search' }
      ]
    }
  });
  assert.deepEqual(allowedToolsAdapted.tool_choice, {
    type: 'allowed_tools',
    mode: 'required',
    tools: [
      { type: 'function', name: 'weather' },
      { type: 'custom', name: 'exec' },
      { type: 'web_search' }
    ]
  });

  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: 'search',
    tools: [{ type: 'function', name: 'weather', parameters: schema }],
    tool_choice: {
      type: 'allowed_tools',
      mode: 'required',
      tools: [{ type: 'function', name: 'unknown' }]
    }
  }), { code: 'invalid_request', param: 'tool_choice' });

  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: 'search',
    tools: [
      { type: 'tool_search', execution: 'client', description: 'Searches deferred tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
      { type: 'function', name: 'weather', parameters: schema, defer_loading: true }
    ],
    tool_choice: {
      type: 'allowed_tools',
      mode: 'required',
      tools: [{ type: 'function', name: 'weather' }]
    }
  }), { code: 'invalid_request', param: 'tool_choice' });

  assertAdapterError(() => adaptChatRequest({
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', content: 'search' }],
    tools: [{ type: 'function', function: { name: 'weather', parameters: schema } }],
    tool_choice: {
      type: 'allowed_tools',
      mode: 'required',
      tools: [{ type: 'function', name: 'weather' }]
    }
  }), { code: 'invalid_request', param: 'tool_choice' });

  const inferred = adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: 'repair',
    tools: [{
      type: 'function',
      name: 'nested',
      strict: true,
      parameters: {
        type: 'object',
        properties: { value: { properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } },
        required: ['value'],
        additionalProperties: false
      }
    }]
  });
  assert.equal(inferred.tools[0].parameters.properties.value.type, 'object');

  const recursive = {
    type: 'object',
    properties: { node: { $ref: '#/$defs/node' } },
    required: ['node'],
    additionalProperties: false,
    $defs: {
      node: {
        type: 'object',
        properties: { children: { type: 'array', items: { $ref: '#/$defs/node' } } },
        required: ['children'],
        additionalProperties: false
      }
    }
  };
  assert.deepEqual(adaptResponsesRequest({
    model: 'gpt',
    input: 'recursive',
    text: { format: { type: 'json_schema', strict: true, schema: recursive } }
  }).text.format.schema, recursive);

  for (const schema of [
    { type: 'string' },
    { type: ['object', 'null'], properties: {}, required: [], additionalProperties: false },
    { $ref: '#/$defs/root', $defs: { root: { type: 'object', properties: {}, required: [], additionalProperties: false } } },
    { type: 'object', properties: {}, required: [], additionalProperties: false, anyOf: [{ type: 'object' }] }
  ]) {
    assertAdapterError(() => adaptResponsesRequest({
      model: 'gpt',
      input: 'invalid root',
      text: { format: { type: 'json_schema', strict: true, schema } }
    }), { code: 'invalid_json_schema', param: 'text.format.schema' });
  }

  const unionOpsSchema = {
    type: 'object',
    properties: {
      ops: {
        type: 'array',
        items: {
          anyOf: [
            {
              type: 'object',
              properties: { op: { const: 'add' }, mode: { enum: ['fast', 'safe'] } },
              required: ['op', 'mode'],
              additionalProperties: false
            },
            { $ref: '#/$defs/removeOp' }
          ]
        }
      },
      variant: {
        oneOf: [{ type: 'string' }, { type: 'null' }]
      },
      combined: {
        allOf: [{ type: 'string' }]
      }
    },
    required: ['ops', 'variant', 'combined'],
    additionalProperties: false,
    $defs: {
      removeOp: {
        type: 'object',
        properties: { op: { const: 'remove' }, index: { type: 'integer' } },
        required: ['op', 'index'],
        additionalProperties: false
      }
    }
  };
  assert.deepEqual(adaptResponsesRequest({
    model: 'gpt',
    input: 'union ops',
    text: { format: { type: 'json_schema', strict: true, schema: unionOpsSchema } }
  }).text.format.schema, unionOpsSchema);

  // Empty combinator, empty untyped object, or invalid nested branch still fail
  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt',
    input: 'empty anyOf',
    text: { format: { type: 'json_schema', strict: true, schema: {
      type: 'object',
      properties: { ops: { type: 'array', items: { anyOf: [] } } },
      required: ['ops'],
      additionalProperties: false
    } } }
  }), { code: 'invalid_json_schema', param: 'text.format.schema.properties.ops.items.anyOf' });

  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt',
    input: 'empty item node',
    text: { format: { type: 'json_schema', strict: true, schema: {
      type: 'object',
      properties: { ops: { type: 'array', items: {} } },
      required: ['ops'],
      additionalProperties: false
    } } }
  }), { code: 'invalid_json_schema', param: 'text.format.schema.properties.ops.items.type' });

  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt',
    input: 'bad branch',
    text: { format: { type: 'json_schema', strict: true, schema: {
      type: 'object',
      properties: { ops: { type: 'array', items: { anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }] } } },
      required: ['ops'],
      additionalProperties: false
    } } }
  }), { code: 'invalid_json_schema', param: 'text.format.schema.properties.ops.items.anyOf.0' });
});

test('accepts only closed hosted-shell history replay shapes', () => {
  const history = [
    {
      type: 'shell_call',
      call_id: 'call-shell',
      action: { commands: ['pwd', 'ls'], timeout_ms: null, max_output_length: 4096 },
      id: null,
      caller: { type: 'program', caller_id: 'program-1' },
      status: 'completed',
      environment: { type: 'local', skills: [{ name: '', description: '', path: '' }] }
    },
    {
      type: 'shell_call_output',
      call_id: 'call-shell',
      output: [
        { stdout: 'ok', stderr: '', outcome: { type: 'exit', exit_code: 0 } },
        { stdout: '', stderr: '', outcome: { type: 'timeout' } }
      ],
      max_output_length: null
    }
  ];
  assert.deepEqual(adaptResponsesRequest({ model: 'gpt', input: history }).input, history);
  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt',
    input: [{ ...history[0], unknown: true }]
  }), { param: 'input' });
  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt',
    input: [{ ...history[1], output: [{ stdout: '', stderr: '' }] }]
  }), { param: 'input' });
  assertAdapterError(() => adaptResponsesRequest({
    model: 'gpt',
    input: 'run',
    tools: [{ type: 'shell' }]
  }), { param: 'tools' });
});

test('keeps ultrafast Responses-only', () => {
  assert.equal(adaptResponsesRequest({ model: 'gpt', input: 'fast', service_tier: ' ULTRAFAST ' }).service_tier, 'ultrafast');
  assertAdapterError(() => adaptChatRequest({
    model: 'gpt',
    messages: [{ role: 'user', content: 'fast' }],
    service_tier: 'ultrafast'
  }), { param: 'service_tier' });
});

test('passes through native Codex replay items untranslated', () => {
  const items = [
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'local_shell_call', id: 'lsh_1', call_id: 'call_1', status: 'completed', action: { type: 'exec', command: ['ls'] } },
    { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'weather' } },
    { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'base64data' },
    { type: 'context_compaction', id: 'cc_1', encrypted_content: 'enc' },
    { type: 'agent_message', id: 'am_1', author: 'a', recipient: 'b', content: [] }
  ];
  const adapted = adaptResponsesRequest({ model: 'gpt-5.6-sol', input: items, previous_response_id: undefined });
  assert.deepEqual(adapted.input.slice(1), items.slice(1));
});

test('forwards unrecognized native item/tool types by default but still rejects mcp and shapeless garbage', () => {
  const futureItem = { type: 'future_native_item', id: 'x_1', anything: [1, 2, 3] };
  const adapted = adaptResponsesRequest({
    model: 'gpt-5.6-sol',
    input: [{ type: 'message', role: 'user', content: 'hi' }, futureItem],
    tools: [{ type: 'future_native_tool', anything: 'goes' }]
  });
  assert.deepEqual(adapted.input[1], futureItem);
  assert.deepEqual(adapted.tools[0], { type: 'future_native_tool', anything: 'goes' });

  assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: [{ foo: 'bar' }] }), { param: 'input' });
  assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'x', tools: [{ type: 'mcp', server_url: 'https://example.com' }] }), { param: 'tools' });
});

test('forwards future Responses fields and enum variants while preserving local semantic boundaries', () => {
  const adapted = adaptResponsesRequest({
    model: 'gpt',
    input: 'x',
    future_option: { mode: 'new' },
    reasoning: { effort: 'future_effort', summary: 'brief', future_mode: true },
    service_tier: 'burst',
    stream_options: { include_obfuscation: true, future_option: 1 },
    text: { format: { type: 'future_format', option: true } },
    tools: [{ type: 'future_tool', option: true }],
    tool_choice: { type: 'future_tool', option: true },
    store: false
  });
  assert.deepEqual(adapted.future_option, { mode: 'new' });
  assert.deepEqual(adapted.reasoning, { effort: 'future_effort', summary: 'brief', future_mode: true });
  assert.equal(adapted.service_tier, 'burst');
  assert.equal(adapted.stream_options.future_option, 1);
  assert.deepEqual(adapted.text.format, { type: 'future_format', option: true });
  assert.deepEqual(adapted.tool_choice, { type: 'future_tool', option: true });
  assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'x', store: true }), { code: 'unsupported_parameter', param: 'store' });
});

test('maps unique namespace custom tool names but skips ambiguous ones', () => {
  const tools = [
    { type: 'namespace', name: 'ops', description: 'Operations', tools: [{ type: 'custom', name: 'shell' }] },
    { type: 'namespace', name: 'files', description: 'Files', tools: [{ type: 'custom', name: 'dup' }] },
    { type: 'namespace', name: 'other', description: 'Other', tools: [{ type: 'custom', name: 'dup' }] },
    { type: 'custom', name: 'flat' }
  ];
  assert.deepEqual(customToolNamespaces(tools), { shell: 'ops' });
  assert.deepEqual(customToolNamespaces(undefined), {});
});

test('rejects malformed adapter shapes deterministically', () => {
  const responseCases = [
    [{ model: 'gpt', input: [] }, { param: 'input' }],
    [{ model: 'gpt', input: 'x', store: true }, { code: 'unsupported_parameter', param: 'store' }],
    [{ model: 'gpt', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'http://example.com/a.png' }] }] }, { code: 'unsupported_input_image_format', param: 'input' }],
    [{ model: 'gpt', input: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: '%%%%', format: 'wav' } }] }] }, { param: 'input' }],
    [{ model: 'gpt', input: 'x', tools: [{ type: 'mcp', server_url: 'https://example.com' }] }, { param: 'tools' }],
    [{ model: 'gpt', input: 'x', tools: [{ type: 'function', name: 'known', parameters: {} }], tool_choice: { type: 'function', name: 'missing' } }, { param: 'tool_choice' }],
    [{ model: 'gpt', input: 'x', previous_response_id: 'resp-1' }, { param: 'previous_response_id' }],
    [{ model: 'gpt', input: 'x', tools: [{ type: 'function', name: 'strict', parameters: { type: 'object' }, strict: true }] }, { code: 'invalid_function_parameters', param: 'tools.0.parameters' }],
    [{ model: 'gpt', input: [{ role: 'user', content: 'x', unsupported: true }] }, { param: 'input' }]
    ,[{ model: 'gpt', input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'x', annotations: [{ type: 'file_citation' }] }] }] }, { param: 'input' }]
  ];
  for (const [payload, expected] of responseCases) assertAdapterError(() => adaptResponsesRequest(payload), expected);

  const chatCases = [
    [{ model: 'gpt' }, { param: 'messages' }],
    [{ model: 'gpt', messages: [] }, { param: 'messages' }],
    [{ model: 'gpt', messages: [{ role: 'bogus', content: 'x' }] }, { param: 'messages' }],
    [{ model: 'gpt', messages: [{ role: 'user', content: 'x' }], functions: [] }, { param: 'functions' }],
    [{ model: 'gpt', messages: [{ role: 'user', content: 'x' }], max_tokens: 0 }, { param: 'max_tokens' }],
    [{ model: 'gpt', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_schema' } }, { param: 'response_format' }]
    ,[{ model: 'gpt', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'custom', name: 'flat' }] }, { param: 'tools' }]
  ];
  for (const [payload, expected] of chatCases) assertAdapterError(() => adaptChatRequest(payload), expected);
});
test('preserves assistant phases including partial answers and rejects invalid phase roles', () => {
  for (const phase of ['commentary', 'partial_answer', 'final_answer', null]) {
    const input = [{ type: 'message', role: 'assistant', phase, content: 'answer' }];
    assert.equal(adaptResponsesRequest({ model: 'gpt', input }).input[0].phase, phase);
  }
  for (const item of [{ role: 'assistant', phase: 'future' }, { role: 'user', phase: 'partial_answer' }]) {
    assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: [{ ...item, content: 'answer' }] }), { param: 'input' });
  }
});

test('validates metadata limits by Unicode code points without echoing names or values', () => {
  const metadata = { ['😀'.repeat(64)]: '😀'.repeat(512) };
  assert.deepEqual(adaptResponsesRequest({ model: 'gpt', input: 'hi', metadata }).metadata, metadata);
  for (const value of [undefined, null, {}]) adaptResponsesRequest({ model: 'gpt', input: 'hi', metadata: value });
  for (const [metadata, code] of [
    [[], 'invalid_type'],
    [{ secret: 42 }, 'invalid_type'],
    [Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`key${index}`, 'secret'])), 'object_above_max_properties'],
    [{ ['😀'.repeat(65)]: 'secret' }, 'property_name_above_max_length'],
    [{ secret: '😀'.repeat(513) }, 'string_above_max_length']
  ]) assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'hi', metadata }), { code, param: 'metadata' });
});

test('accepts current web-search keys and rejects obsolete spellings and invalid options', () => {
  const tool = { type: 'web_search', external_web_access: true, indexed_web_access: true, user_location: { type: 'approximate', city: 'Singapore' }, search_context_size: 'low', search_content_types: ['text', 'image'], filters: { allowed_domains: ['example.com'] } };
  assert.deepEqual(adaptResponsesRequest({ model: 'gpt', input: 'hi', tools: [tool] }).tools[0], tool);
  for (const invalid of [
    { type: 'web_search', index_gated_web_access: true },
    { type: 'web_search', indexed_web_access: false },
    { type: 'web_search', indexed_web_access: true },
    { type: 'web_search', external_web_access: false, indexed_web_access: true },
    { type: 'web_search', user_location: { city: 'Singapore' } },
    { type: 'web_search', user_location: { type: 'approximate', city: '' } },
    { type: 'web_search', search_context_size: 'huge' },
    { type: 'web_search', search_content_types: ['audio'] },
    { type: 'web_search_preview' },
    { type: 'programmatic_tool_calling' }
  ]) assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'hi', tools: [invalid] }), { param: 'tools' });
});

test('accepts optional tool-search declarations and validates replay payloads without rewriting them', () => {
  const input = [
    { type: 'tool_search_call', execution: 'server', status: 'completed', id: null, arguments: { paths: ['ops.lookup'] } },
    { type: 'tool_search_output', tools: [{ type: 'function', name: 'lookup', parameters: {} }] }
  ];
  for (const tool of [{ type: 'tool_search' }, { type: 'tool_search', execution: 'server', description: null, parameters: null }]) {
    const adapted = adaptResponsesRequest({ model: 'gpt', input, tools: [tool] });
    assert.deepEqual(adapted.tools[0], tool);
    assert.deepEqual(adapted.input, input);
  }
  for (const item of [
    { type: 'tool_search_call', arguments: '{}' },
    { type: 'tool_search_call', arguments: {}, execution: null },
    { type: 'tool_search_call', arguments: {}, status: 'failed' },
    { type: 'tool_search_output', tools: [], extra: true },
    { type: 'tool_search_output', tools: [{ type: 'mcp' }] },
    { type: 'tool_search_output', tools: [null] }
  ]) assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: [item] }), { param: 'input' });
  assertAdapterError(() => adaptResponsesRequest({ model: 'gpt', input: 'hi', tools: [{ type: 'tool_search', execution: 'future' }] }), { param: 'tools' });
});

test('hardens non-strict function tool schemas against common MCP and Codex schema incompatibilities', () => {
  const adapted = adaptResponsesRequest({
    model: 'gpt-6.2-sol',
    input: 'run tools',
    tools: [
      {
        type: 'function',
        name: 'union_root_tool',
        parameters: {
          anyOf: [
            { type: 'object', properties: { mode: { const: 'fast' }, query: { type: 'string', nullable: true } }, required: ['mode', 'query'] },
            { type: 'object', properties: { mode: { const: 'deep' }, limit: { type: 'integer' } }, required: ['mode', 'ghost'] }
          ]
        }
      },
      {
        type: 'function',
        name: 'ref_and_empty_keywords',
        parameters: {
          $ref: '#/$defs/RootArgs',
          $defs: {
            RootArgs: {
              type: 'object',
              properties: {
                node: { $ref: '#/$defs/Child', description: 'must strip sibling description on $ref' },
                broken: { $ref: '#/$defs/DoesNotExist', type: 'string', description: 'fallback kept' },
                badEnum: { type: 'string', enum: [], anyOf: [], oneOf: [], allOf: [] },
                tuple2020: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
                badType: { type: ['string', 'invalid_kind', 'string'] },
                strWithReq: { type: 'string', required: ['nope'] }
              },
              required: ['node', 'node', 'missing_key']
            },
            Child: { type: 'string' }
          }
        },
        output_schema: {
          type: 'object',
          properties: { items: { type: 'array' } },
          required: ['items', 'nonexistent']
        }
      }
    ]
  });

  const unionParams = adapted.tools[0].parameters;
  assert.equal(unionParams.type, 'object');
  assert.equal('anyOf' in unionParams, false);
  assert.deepEqual(unionParams.required, ['mode']);
  assert.deepEqual(unionParams.properties.query, { type: ['string', 'null'] });
  assert.deepEqual(unionParams.properties.limit, { type: 'integer' });
  assert.deepEqual(unionParams.properties.mode, { anyOf: [{ enum: ['fast'] }, { enum: ['deep'] }] });

  const refParams = adapted.tools[1].parameters;
  assert.equal(refParams.type, 'object');
  assert.equal('$ref' in refParams, false);
  assert.deepEqual(refParams.required, ['node']);
  assert.deepEqual(refParams.properties.node, { $ref: '#/$defs/Child' });
  assert.deepEqual(refParams.properties.broken, { type: 'string', description: 'fallback kept' });
  assert.deepEqual(refParams.properties.badEnum, { type: 'string' });
  assert.deepEqual(refParams.properties.tuple2020, { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } });
  assert.deepEqual(refParams.properties.badType, { type: 'string' });
  assert.deepEqual(refParams.properties.strWithReq, { type: 'string' });
  assert.deepEqual(adapted.tools[1].output_schema, {
    type: 'object',
    properties: { items: { type: 'array', items: {} } },
    required: ['items']
  });
});

test('keeps encrypted: true markers inside namespace tools during public lowering while dropping them from top-level functions', () => {
  const collaborationNamespace = {
    type: 'namespace',
    name: 'collaboration',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [
      {
        type: 'function',
        name: 'spawn_agent',
        description: 'Spawn a sub-agent.',
        strict: false,
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Initial task.', encrypted: true },
            items: {
              type: 'array',
              description: 'Structured input items.',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', description: 'Item type.' },
                  text: { type: 'string', description: 'Text content.' }
                },
                additionalProperties: false
              }
            },
            fork_context: { type: 'boolean', description: 'Fork context.' }
          },
          required: ['message'],
          additionalProperties: false
        }
      },
      {
        type: 'function',
        name: 'note_add',
        description: 'Test every schema position.',
        strict: false,
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', encrypted: true, title: 'dropped' },
            notes: { type: 'array', items: { type: 'string', encrypted: true } },
            choice: { anyOf: [{ type: 'string', encrypted: true }, { type: 'null' }] },
            named: { $ref: '#/$defs/secret' },
            loose: { type: 'string', encrypted: 'yes' },
            off: { type: 'string', encrypted: false },
            encrypted: { type: 'boolean' }
          },
          $defs: { secret: { type: 'string', encrypted: true } },
          additionalProperties: { type: 'string', encrypted: true },
          required: ['message']
        }
      }
    ]
  };
  const topLevelFn = {
    type: 'function',
    name: 'send_message',
    description: 'Top-level function.',
    strict: false,
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        message: { type: 'string', description: 'Message text.', encrypted: true }
      },
      required: ['target', 'message'],
      additionalProperties: false
    }
  };

  const adapted = adaptResponsesRequest({
    model: 'gpt-6.2-sol',
    input: 'hi',
    tools: [collaborationNamespace, topLevelFn]
  });

  // Collaboration tool schema is preserved identically including encrypted: true
  assert.deepEqual(adapted.tools[0].tools[0], collaborationNamespace.tools[0]);
  // Every schema position in namespace keeps only boolean encrypted: true and drops unsupported keys
  assert.deepEqual(adapted.tools[0].tools[1].parameters, {
    type: 'object',
    properties: {
      message: { type: 'string', encrypted: true },
      notes: { type: 'array', items: { type: 'string', encrypted: true } },
      choice: { anyOf: [{ type: 'string', encrypted: true }, { type: 'null' }] },
      named: { $ref: '#/$defs/secret' },
      loose: { type: 'string' },
      off: { type: 'string' },
      encrypted: { type: 'boolean' }
    },
    $defs: { secret: { type: 'string', encrypted: true } },
    additionalProperties: { type: 'string', encrypted: true },
    required: ['message']
  });
  // Top-level function still loses encrypted: true
  assert.deepEqual(adapted.tools[1].parameters.properties.message, {
    type: 'string',
    description: 'Message text.'
  });

  // lowerNonStrictFunctionTools matches public behavior; lowerBackendNonStrictFunctionTools leaves namespaces untouched
  const loweredPublic = lowerNonStrictFunctionTools([collaborationNamespace, topLevelFn]);
  assert.equal(loweredPublic[0].tools[0].parameters.properties.message.encrypted, true);
  assert.equal('encrypted' in loweredPublic[1].parameters.properties.message, false);

  const loweredBackend = lowerBackendNonStrictFunctionTools([collaborationNamespace, topLevelFn]);
  assert.equal(loweredBackend[0], collaborationNamespace);
  assert.equal('encrypted' in loweredBackend[1].parameters.properties.message, false);
});
