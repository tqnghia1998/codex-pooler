# Relaydeck — Node.js

Relaydeck is a deliberately small local dashboard for:

- adding, editing, and deleting Codex, Compass, or Claude Enterprise OAuth upstreams (Codex/Compass URLs are fixed; Claude may use an operator-supplied Anthropic-compatible `base_url`);
- reading the provider's current quota window (monthly when the provider reports one); AIS/CQP accounts are marked `ais` because their quota requires a separate Compass SSO session;
- setting individual or bulk spending caps in dollars;
- exposing spending-cap state and eligibility;
- observing normal/reached cap status and continuation eligibility;
- proxying the core Responses, Chat Completions, Compass Anthropic Messages, and native Claude Anthropic Messages APIs.

This is the primary implementation for new development. It is a small single-process proxy with scoped API keys and the core HTTP/WebSocket compatibility layer. The Elixir application is retained unchanged from upstream as a reference, not as a second maintained implementation. Codex and Claude Enterprise OAuth access tokens are refreshed lazily before proxy requests, and proactively once per hour when they expire within 12 hours.

The dashboard supports English and Simplified Chinese. Its **Language** selector
persists the choice in browser local storage and synchronizes it across tabs;
the initial choice follows the browser language. Switching preserves open
forms and filters. Dashboard copy, dates, numbers, and Astryx accessibility
labels follow the selected language; account names, model IDs, protocol codes,
credentials, and unrecognized provider error messages retain their source text.

QuotaHub is maintained only in the standalone `codex-share` repository. Its
Redis/KMS persistence, DW relay, product server, and UI stay there. Its
`vendor/gateway` submodule pins a minimal runtime snapshot on the standalone
repository's own internal `gateway` branch, not this repository or its history.
It imports the snapshot through `@quotahub/gateway/gateway/*`. Relaydeck does not initialize
or expose QuotaHub accounts, routes, sessions, or storage. Both products use
`src/gateway-dispatch.js` for client-facing gateway routes; add protocol and
compatibility behavior here. QuotaHub sets `CODEX_GATEWAY_IDENTITY=codex-share`
before loading the gateway to preserve its persisted Claude identities.

### Syncing QuotaHub

For "sync code to codex-share" or equivalent requests, follow the
[agent sync procedure](../AGENTS.md#syncing-code-to-codex-share). The standalone
checkout is normally `~/Documents/Git/codex-share`; its `publish-gateway`
script selects the source checkout. Check that the intended changes have
reached that clean, committed checkout before building standalone.

`npm run build` in standalone publishes the minimal gateway snapshot and
updates its vendor pin before building the UI. This is not a source fetch,
rebase, full application port, product-branch push, or deployment. The
publisher currently uses fixed entry modules and npm dependencies with a
regex-based import walk. Audit new imports/assets/packages and any required
QuotaHub routes, configuration, or Redis integration; a passing UI build
does not prove complete feature coverage. Upstream Elixir-only changes must
be ported to Node before they can be shared.

Keep standalone free of source branding, remote URLs, source commit metadata,
and full-source history. Review and test both sides, then commit/push the
standalone pin and integration changes when requested. Do not restore the
old embedded app or copy Relaydeck's dashboard into the vendor.

## Proxy compatibility status

The Node proxy covers the client-visible local compatibility path:

| Area | Implemented contract | Regression coverage |
| --- | --- | --- |
| Requests and headers | Responses aliases, reasoning/service-tier normalization, configurable and native-client Codex version/beta negotiation, Anthropic header defaults/forwarding, dynamic Codex model discovery, native Codex response-control projection, model ETags, unsupported-route envelopes | `test/proxy.test.js`, `test/gateway-routes.test.js`, `test/codex-model-catalog.test.js`, `test/native-payload.test.js` |
| OpenAI adapters | Validated Responses access programs and forward-compatible fields/tools, Responses and Chat message/content/tool conversion, Chat reasoning aliases and non-strict function defaults, oversized UTF-8 text and replay call-ID normalization, multimodal input, continuation/replay validation including URL citations and closed hosted-shell history, strict object-root schemas with nested recursion, function tool names limited to 1-128 ASCII letters, digits, `_` or `-` without trimming, content `prompt_cache_breakpoint` TTLs of `30m` or `12h`, non-stream Chat output and finish reasons | `test/openai-adapters.test.js`, `test/proxy.test.js` |
| HTTP ingress and errors | Bounded JSON/compressed bodies (128 MiB compressed, 256 MiB decoded by default), gzip/deflate/zstd, timeouts, OpenAI-shaped errors, provider-detail redaction, bounded native-only misalignment guidance, allowlisted parameter-validation relay, sanitized upstream 429 with `Retry-After`, valid Anthropic 4xx passthrough | `test/http-ingress.test.js`, `test/http-errors.test.js`, `test/gateway-routes.test.js` |
| Pricing and settlement | OpenAI/Anthropic JSON and streaming usage, cache fields, dated model suffix pricing, coherent per-tier context rules and rates, requested Priority or Ultrafast pricing when Codex echoes `default`, exact Ultrafast-tier pricing without fallback, authoritative `price_cost_usd`, measured usage retained across interrupted turns, idempotent replacement deltas | `test/pricing.test.js`, `test/domain.test.js`, `test/proxy.test.js`, `test/gateway-routes.test.js` |
| Routing | Ordered spend-cap-eligible candidates, per-account discovered Codex model support and advertised ultrafast capability, an optional operator-managed priority list ahead of least-recent-success balancing, explicit/session pins, response-continuation pins with the 125% allowance, safe pre-output failover capped at eight attempts per request (per provider phase for automatic Anthropic routing), immediate account cooldown for quota responses, reauthentication blocking, health-neutral policy failures, shared Codex-origin reachability protection, and durable model/route circuit recovery | `test/routing.test.js`, `test/proxy.test.js`, `test/gateway-routes.test.js`, `test/codex-model-catalog.test.js`, `test/codex-host-health.test.js`, `test/upstream-outcomes.test.js`, `test/store.test.js` |
| Pacing | Optional per-account and per-model minimum start intervals, bounded abort-aware queues, local `429`/`Retry-After`, and sanitized runtime diagnostics | `test/upstream-pacer.test.js`, `test/proxy.test.js`, `test/gateway-routes.test.js`, `test/server.test.js` |
| Compatibility learning | Passive structured evidence, versioned HTTP/WebSocket protocol fingerprints, route-scoped Compass sampling fallbacks, repeated-evidence promotion, sanitized status/reset APIs, and dashboard controls | `test/compatibility-learning.test.js`, `test/proxy.test.js`, `test/gateway-routes.test.js` |
| Compatibility fixtures | Offline sanitized Codex/Claude client captures replayed through live request projection, with deterministic fingerprint/route/shape/rejection drift reports | `test/compatibility-fixtures.test.js` |
| Compatibility intake | Bounded local capture sanitization, closest-fixture matching, deterministic drift classification, review suggestions, draft output, and CI failure mode | `test/compatibility-intake.test.js` |
| Client release gate | Reviewed npm manifest, latest-version discovery, integrity-pinned platform packages, loopback-only synthetic client execution, and sanitized intake reports | `test/compatibility-release-gate.test.js` |
| Readiness and diagnostics | Immediate liveness, startup-settled readiness with documented degradation, bounded sanitized terminal failure reasons, and phase timing summaries | `test/readiness.test.js`, `test/gateway-diagnostics.test.js`, `test/server.test.js`, `test/accounting-lifecycle.test.js` |
| SSE | Incremental UTF-8/SSE parsing across LF, CRLF, standalone CR, and transport boundaries; bounded complete and incomplete events; quota-incomplete failure and account cooldown; OpenAI and Anthropic terminal recognition; first-event failover; optional bounded Codex bootstrap buffering before headers; public Responses sequencing; Chat translation with verified final tool-argument recovery and inconsistent-snapshot failure, and failures after output started reported as a final error chunk rather than a normal finish; cancellation and usage settlement | `test/openai-streaming.test.js`, `test/proxy.test.js`, `test/codex-compatibility.test.js` |
| Responses WebSocket | Public `response.create` normalization, `generate: false` warmups, validated per-turn `stream_id` echo, public compaction bridging, per-turn routing/session pinning, sequential multi-turn reuse, independent frame/queue/backpressure limits, keepalive pings, pre-output reconnect, request-scoped `1009` handling, oversized native frame refusal with a `426` HTTP fallback per window, sanitized terminals and terminal usage settlement; native portable full-history turns can reconnect between turns when the prior account is unavailable or reports quota exhaustion | `test/gateway-routes.test.js`, `test/codex-compatibility.test.js`, `test/native-websocket-ports.test.js` |

### Responses stream and request contracts

Responses replay treats a function call's `namespace: null` and a compaction
item's `id: null` as omitted optional fields. Explicit namespaces, call IDs,
arguments, encrypted compaction content, and validation of unsupported shapes
remain intact. Input-item adapter errors identify the original input index and
protocol type; additional-tools, function-call, and compaction checks also name
the rejected field or requirement without including content values.

Failed or cancelled turns retain complete measured usage, including an explicit
provider cost without token counts. This includes collected JSON/SSE, initial
SSE failures, raw streams, and public/native WebSocket turns. Failed attempts
are charged before failover without turning them into successful requests;
missing usage is never estimated. Successful Chat streams ending in `[DONE]`
clear their health lease, and downstream cancellation remains health-neutral.
An error thrown by an injected fetch before the request is sent and marked
`dispatchBlocked` (anywhere in its `cause` chain), such as an embedding app's
own storage being unavailable, is also health-neutral for the account and never
counts as Codex host pre-connect evidence.

Request-level `prompt_cache_options.ttl` accepts `30m` and `12h` on public
Responses and translated Chat. Omitted breakpoint TTLs remain omitted, and
explicit per-part TTLs are preserved rather than overwritten by the request TTL.
Codex egress still strips these unsupported cache-control knobs; accepting a
TTL does not promise provider-side cache retention.

Public Responses and Chat Completions accept the legacy `user` field as a
string or null and discard it before routing or provider dispatch. Other types
return `400 invalid_request` with `param: user`. The Responses adapter supports
Home Assistant's message history and function-call replay shapes.

Chat requests retain top-level `instructions` when developer/system messages
are lifted. Invalid instructions are rejected before lifting. Responses replay
preserves nonempty assistant text and phase before assistant tool calls; strict
function root errors report the indexed `tools.*.parameters` path.

Chat usage, in JSON responses and in the streamed `stream_options.include_usage`
chunk, carries `prompt_tokens_details` and `completion_tokens_details`. A valid
Chat-shaped details object wins, even when empty; otherwise the Responses
`input_tokens_details`/`output_tokens_details` object is used. Only documented
fields with non-negative integer values are kept, so explicit zeros survive and
nothing is invented. Accounting is unchanged.

Streamed Compass Chat requests always ask the provider for
`stream_options.include_usage`, because the stream otherwise carries no usage
and the turn would settle nothing. When the client did not ask for it, the
usage-only chunk is dropped and any usage on a content chunk is removed before
relaying.

Product share credentials may use token-priced routes (`/v1/responses`,
`/v1/responses/compact`, `/v1/chat/completions`, `/v1/messages`, and native
Codex responses) only with a model the pricing snapshot can price. Other
models return `400 model_not_priced` before an upstream is selected, and share
admission also fails closed on WebSocket and native paths; unpriced usage would
otherwise be free and uncapped. Token counting and image, audio, and file
routes, which settle provider-reported costs, are not affected.

Native Codex HTTP SSE observes ordinary events up to 8 MiB and potential
terminals up to 64 MiB. Larger events pass through unchanged without observation
or settlement inferred from their suffixes. Created/in-progress/metadata
preambles are held until output, with an aggregate 8 MiB admission limit;
overflow is a local health-neutral failure. Successful terminal delivery must
finish before successful settlement or response pinning. Public adapters retain
their existing 8 MiB event limits.

Public Responses SSE and WebSocket terminals recover empty or missing `output`
from the delivered `response.output_item.done` items, ordered by output index
(or arrival order when indexes are absent). Announcements are never used as
completed output, and nonempty provider output is preserved. Recovery retains
at most 8 MiB of decoded done events per turn. Function/custom tool completion
must correlate indexes and item/call IDs and finish with a done item whose status
is absent or `completed`; malformed or unfinished calls turn a claimed success
into a failure without successful settlement or response pinning. Provider
incomplete/failure outcomes remain authoritative.

A public Responses SSE completed or incomplete terminal that arrives before
`response.created` is preceded by a `response.created` snapshot (the terminal's
id, `created_at`, and model, with empty output). When no output item or text
delta was relayed, every terminal output item is then announced in order with
`output_item.added`/`done`; message items carry addressed content parts and
`output_text` delta/done events, with annotations only on the done part. Only
`output_text` parts become text. Public WebSocket turns are not prefixed.

Public replay preserves assistant `commentary`, `partial_answer`, and
`final_answer` phases; native mailbox recovery accepts the first two but never
the terminal phase. `web_search` uses `indexed_web_access`, location and context
options, and text/image content types. `tool_search` declarations accept optional
execution, description, and parameters and validate call/output replay items.
`web_search_preview` is refused rather than rewritten. Node serves Full Responses,
so public `programmatic_tool_calling` declarations are refused; native requests
still relay provider decisions. Public metadata is validated as at most 16
string-valued properties with 64-code-point names and 512-code-point values (or
null), then removed before Codex HTTP/WebSocket dispatch, including native routes.
Direct Compass payloads retain their provider-specific metadata behavior.

Provider validation refusals preserve allowlisted codes (including
`unknown_parameter` and `invalid_parameter`) and bounded field paths, never raw
provider messages. Codeless WebSocket refusal templates are recognized with the
same privacy boundary and remain non-retryable. Every method under `/v1/agents`
and `/v1/vaults` returns an authenticated `404 unsupported_endpoint` explaining
that the beta Agents API is not supported. Every method under `/v1/decisions`,
including nested paths, returns an authenticated unsupported envelope with a
Decisions-specific explanation.

Responses input accepts ordered `configuration_update` items containing exactly
`reasoning.effort` as a string. Effort values and consecutive-update policy
remain provider-owned. Developer/system messages stay in place whenever an
update is present instead of being lifted into top-level instructions.
Function/custom tool declarations and replay calls accept boolean `async`;
namespace-level `async` is refused. These contracts apply to public HTTP and
WebSocket projections. Native requests keep provider-owned options opaque.

Public Responses JSON, SSE and WebSocket outputs restore a missing or null
`namespace` on function/custom calls only when the request declares that name
exactly once inside a namespace. Top-level or repeated declarations (including
function/custom name collisions) prevent inference; explicit provider values,
including an empty string, are preserved. This also applies to terminal outputs
recovered from delivered items. Namespace inference does not affect native
provider-owned outputs, share authorization, pricing or settlement.

Only direct typed `input_image` parts in array-valued function/custom tool
outputs are checked for declared SVG data URLs, which are refused before Codex
dispatch on public and native HTTP/WebSocket routes. Text, JSON objects,
nested values, and non-SVG references in tool outputs remain opaque.

Native WebSockets support live `response.steer` on the producing connection,
including provider-accepted late steering. Extra control fields stay on the
wire. Accepted successors receive separate attempts, usage settlement, share
reservations, and keyed delivery receipts; admission repeats authorization,
credential-generation, model, capacity, and spending checks on the original
account. Receipt writes are flushed before output and after delivery. An
in-flight delivery retains its receipt across disconnects for at most five
seconds, including both durability barriers and the write callback. Each
barrier makes at most three attempts for transient SQLite contention or
network errors, within that same deadline. Writes and charges are never
replayed; persistence conflicts and permanent failures fail closed.
The steering lane retains only model, reasoning, output limit, service tier,
and account identity for admission and billing; prompt history, tools, client
metadata, and account catalogs are not retained in its turn context.
Provider steering refusals do not terminate the original turn or reserve
another request. Public `/v1/responses` steering remains unsupported, and
steered successors cannot be recovered on a new connection.

Native `codex.response.metadata` includes `x-reasoning-included: true` only
when the current upstream WebSocket handshake carries a valid presence flag.
An absent flag stays absent, and no connection-wide downstream handshake flag
is synthesized. Public Responses metadata remains unchanged.

### Intentional limitations

- The server is single-process. It does not implement distributed WebSocket owners, leases, takeover, remote forwarding, or cross-process in-flight continuity.
- There are no Pools, assignments, banked quota resets, or bulkheads. Routing uses spending caps, provider capacity observations, explicit/session pins, model policy, and circuit state.
- Public Responses WebSocket turns queue in-process while an active turn terminates. A process restart loses queued and in-flight socket state.
- Native backend turns carrying scoped thread/session identity and `x-codex-turn-metadata` are fenced against duplicate dispatch. Durable keyed request and delivery receipts permit exact retries with no completed output (except partial tools), or full-history retries carrying exactly the completed output prefix. Mailbox continuations require reasoning/commentary output and matching incoming `agent_message` recipients; drained function/custom calls require ordered, typed, unique results. Recovery lasts 330 seconds, binds the original account and credential identity, and survives soft session-affinity expiry. Ambiguous writes, changed request options/history, unknown completed output, and more than four completed items fail closed. Successful turns cannot be replayed; verified ordinary tool-result rounds remain supported. Receipts are bounded to 1,000 entries, retained for up to 24 hours, and contain no client/provider content. Distributed owner takeover and anchored connection-local recovery remain unsupported.
- Codex resolves `previous_response_id` only on the WebSocket connection that produced the earlier response. Public `POST /v1/responses` over HTTP therefore returns `400 previous_response_not_found` before dispatch; resend the full input without the anchor. A public Responses WebSocket can continue an anchor on the same live upstream connection, but a reconnect cannot recover its connection-local history. Native backend HTTP remains a direct provider route and may return sanitized `unsupported_parameter` for an anchored request.
- Automatic Anthropic Messages and token-count requests try Claude before Compass, including when a previous turn has a soft Compass session preference. The existing Compass session pin is replaced only when a Claude response completes successfully. Accounts with missing or zero spending caps are excluded before candidate selection and consume no attempts. Spending eligibility is rechecked before later attempts and immediately before dispatch after pacing; removing a cap prevents pending sends. Each provider phase has an eight-attempt budget, including configured Claude retry rounds. Safe pre-output transport, quota, account/model availability, and Claude credential preparation/refresh failures can advance to another eligible account and then Compass. Caller validation errors, request-scoped stop rules, and failures after output starts do not fail over. Explicit account/type selections and product share authorization remain strict. Other routes retain their existing credential-refresh failure behavior.
- Pricing is a small generated snapshot, not the Elixir catalog/database sync. Refresh it explicitly with `npm run pricing:refresh`; the snapshot carries each selected model and tier's context rule with its rates. Unknown context rules and ambiguous models remain unpriced unless the provider reports a cost. A rate the feed omits for cached input stays unavailable rather than free, so usage with billable cached input is unpriced while usage without it is still priced. Settlements are deduplicated per attempt across the 100 most recent settlements; a replay older than that window is counted again.
- Compass Messages translates legacy `thinking.type: "enabled"` requests to adaptive thinking by default, removes the legacy token budget, and supplies `output_config.effort: "medium"` when the client did not specify an effort. Compatibility learning remains deliberately narrow: a provider may teach the proxy that one allowlisted optional Codex field is rejected or that a Compass route rejects an allowlisted sampling control. Messages may learn `temperature`, `top_p`, or `top_k`; Compass Chat Completions and Responses may learn `temperature` or `top_p`. Facts are isolated by route. The current request retries immediately, but later requests change only after two independent structured observations. Versioned per-upstream/model/protocol facts expire after 24 hours, and persisted state is validated against fixed code allowlists.
- Compatibility fixtures are deliberately content-free. They reject credentials, hosts, real model/account/project IDs, request text, provider messages, and unknown schema fields. Fixture drift never updates runtime compatibility facts or fallback allowlists automatically.
- Compatibility intake reads raw captures only from a local file. Reports and drafts replace content, credentials, IDs, URLs, binary data, dynamic schema/tool-argument keys, and provider messages with deterministic markers. A review suggestion is never permission to expand a fallback allowlist.
- The client release gate executes only reviewed, integrity-pinned npm packages inside a supported loopback-only network sandbox. A newer registry release is reported but not executed; unsupported isolation fails closed.
- Only the routes listed below are supported. Other OpenAI endpoints return the deterministic `unsupported_endpoint` envelope rather than attempting partial compatibility. Claude Enterprise OAuth upstreams forward native Messages inference directly; first-party `POST /v1/messages/count_tokens` uses Anthropic's native counter, while custom Claude origins and Compass use the local O200kBase estimator.
- The encrypted local SQLite store is suitable for one local process, not concurrent replicas or production high-availability storage.

## Run

Node 20+ is enough for the dashboard, Codex/Compass routes, and Claude egress.
Claude OAuth compatibility, including Claude Code body shaping and CCH signing,
runs entirely in Node; Claude requests use the Enterprise OAuth compatibility path
unless `fingerprint_profile: "claude-code-cli"` is explicitly configured.

Gateway-shaped Claude requests normalize cache markers in Anthropic's processing
order: tools, system, then messages. An omitted TTL means five minutes; any
one-hour marker after a five-minute marker is shortened to five minutes, including
after payload overrides and before OAuth signing. Trailing system messages use
the same normalization. Native Claude Code request cache markers stay caller-owned.

```bash
cd node
npm install
npm start
# open http://localhost:3000
```

`npm start` loads `node/.env`. Use `npm run dev` for Node's watch mode. Set one client key in `CODEX_POOLER_API_KEY`; startup fails without it. Proxy routes require `Authorization: Bearer ...`, except `POST /v1/messages`, `POST /v1/messages/count_tokens`, and Claude model listings (`GET /v1/models` with `anthropic-version` or a `claude-cli` user agent), which also accept `x-api-key`.

By default, the server binds `127.0.0.1` and accepts only localhost Host headers. For a reverse proxy deployment, set `CODEX_POOLER_BIND_HOST` and `CODEX_POOLER_ALLOWED_HOSTS` (comma-separated). Optional `CODEX_POOLER_ALLOWED_ORIGINS`, `CODEX_POOLER_TRUSTED_PROXIES`, and `CODEX_POOLER_FIREWALL_ALLOWLIST` configure browser origins, trusted forwarding peers, and runtime CIDR/IP admission. External `/api/*` administration requests require the Bearer key; localhost administration remains dashboard-compatible.

Repeated Host fields are rejected with `400 Bad Request` and connection close
before authentication, body parsing, or WebSocket admission, including requests
with absolute-form targets and incomplete bodies. HTTP hosts consuming the
gateway must call `hasDuplicateHost` from `http-ingress.js` before admission;
`attachWebSocketProxy` applies the same check to upgrade requests.

Native Codex HTTP/WebSocket routes forward validated client `version`, `originator`, and `openai-beta` negotiation headers. Public OpenAI routes use the proxy defaults. Operators can override the fallback fingerprint with `CODEX_POOLER_CODEX_CLIENT_VERSION` and `CODEX_POOLER_CODEX_ORIGINATOR`, add HTTP beta tokens with `CODEX_POOLER_CODEX_HTTP_BETA`, or replace the required WebSocket beta token with `CODEX_POOLER_CODEX_WEBSOCKET_BETA`. Invalid or control-character-bearing values are ignored.
The fallback Codex wire identity and the dashboard's bundled Codex login
executable are pinned to `0.180.0`. The integrity-pinned release manifest
targets the npm `latest` releases Codex `0.180.0` and Claude Code `2.1.358`. The
native Codex catalog decoder's qualified range is tracked separately.

Codex Responses WebSockets send a ping every `CODEX_POOLER_CODEX_WEBSOCKET_KEEPALIVE_MS` (30 seconds by default) and close an idle upstream after `CODEX_POOLER_CODEX_WEBSOCKET_IDLE_MS`. The upstream frame limit is independently configurable (16 MiB by default); the pending-turn queue remains 2 MiB and outbound backpressure remains 16 MiB. An upstream close with code `1009` is request-scoped and is returned as a 413-style `request_too_large` error without rotating credentials. An ordinary native `response.create` (generating, unanchored, not a compaction trigger) is measured after normalization against the 16,777,216-byte upstream message limit before any attempt starts. A larger frame never reaches an upstream and changes no usage or health. With exactly one non-blank `x-codex-window-id`, the client gets a `502 upstream_request_failed` error event and Close `1011`; for the next 60 seconds a native Responses WebSocket handshake for the same scope, credential and window answers `426` with an empty body, so the Codex client retries over HTTP. The marker is persisted, and a failed write answers `503 service_unavailable` without granting the fallback. Without a usable window id, the frame gets a local `413 websocket_message_too_large` error and the socket stays open. Other frames above the frame limit still close with `1009`. A `websocket_connection_limit_reached` terminal retires its upstream socket before the next turn. Set `CODEX_POOLER_CODEX_WEBSOCKET_KEEPALIVE_MS=0` to disable pings.

`CODEX_POOLER_CODEX_STREAM_BOOTSTRAP_BUFFERING` enables bounded pre-output SSE buffering for public Codex Responses. When enabled, the proxy holds at most the configured bytes/events/time window so an overload terminal delivered after `response.created` can still fail over before downstream output. It is disabled by default because holding headers can conflict with unusually short client timeouts.

`CODEX_POOLER_CODEX_OPTIMIZE_MULTI_AGENT_V2` and `CODEX_POOLER_CODEX_ORPHAN_DELEGATION_COMPATIBILITY` are opt-in compatibility transforms. They run only for recognized Codex user-agent patterns; User-Agent is client-controlled and is only a compatibility hint, not an authentication boundary. The former rewrites the collaboration namespace and readable agent-message content, while the latter handles unmatched `codex_app` delegation outputs when `x-openai-subagent: collab_spawn` is present. Responses are restored before returning to the client. Image-generation tool injection is intentionally not performed.

Passive compatibility observation is enabled by default with `CODEX_POOLER_COMPATIBILITY_PASSIVE_ENABLED=true`. It retains at most 256 content-free observations in memory and promotes only allowlisted structured rejections after independent requests. The dashboard's explicit Test connection action performs one minimal live generation through the selected upstream; no compatibility probes run automatically.

Sanitized release fixtures live in `fixtures/compatibility/` and cover Codex public HTTP/SSE,
native HTTP, compact HTTP, public/native WebSockets, and Compass Anthropic Messages. Run
`npm run compatibility:check` for a deterministic offline drift report. After adding or deliberately
changing a sanitized fixture, run `npm run compatibility:update`, inspect the expectation diff, then
run the check again. Expectations contain only target routes, normalized protocol fingerprints,
sorted JSON paths/types, `type` discriminator values, and structured rejection status/code/param
fields. The capture checklist and safety contract are in `COMPATIBILITY_FIXTURE_PLAN.md`.

For a new Codex or Claude client release, create a local capture file using the bounded envelope
below. Raw capture files may contain sensitive data and should stay outside the repository. The
committed files in `fixtures/compatibility-intake/` are synthetic test corpus entries only.

```json
{
  "schemaVersion": 1,
  "profile": "codex-public-sse",
  "client": { "family": "codex", "version": "0.200.0" },
  "request": {
    "path": "/v1/responses",
    "headers": {},
    "body": { "model": "gpt-example", "input": "example", "stream": true }
  },
  "response": {
    "status": 400,
    "body": { "error": { "type": "invalid_request_error", "code": "unsupported_parameter", "param": "example" } }
  }
}
```

Run intake without writing anything:

```bash
npm run compatibility:intake -- --capture=/absolute/path/to/capture.json
```

Add `--json` for machine-readable output, or `--fail-on-review` to return exit code 1 unless the
capture exactly matches its closest same-profile fixture. Write a new sanitized draft with
`--output=/absolute/path/to/draft.json`; the command refuses to overwrite an existing file.
`draftReady: false` means the live adapter rejected the sanitized shape and the draft has no
generated expectation yet. Review the report and draft manually before moving it into
`fixtures/compatibility/` and running `npm run compatibility:check`.

The client release gate uses `fixtures/compatibility-releases.json` as a reviewed allowlist for
Codex CLI and Claude Code versions, root-package integrity, and per-platform executable packages:

```bash
npm run compatibility:release-check
```

Online mode discovers the latest published versions, verifies the reviewed root and platform
package metadata, downloads only exact pinned packages, verifies SHA-512, and executes each client
against a temporary loopback synthetic endpoint. A newer release is reported as `new_release` but
is not executed until its exact provenance is reviewed and added to the manifest. Client execution
requires platform network isolation that denies external traffic; unsupported hosts fail closed.
Temporary client state, raw captures, and output are deleted after Phase 9 sanitization. Use
`--client=codex` or `--client=claude-code`, `--json`, `--fail-on-review`, or `--offline` for a
verified cache-only run. The full contract is in `COMPATIBILITY_RELEASE_GATE_PLAN.md`.

Shared Codex host health is enabled conservatively by default. Two proven pre-connect failures within 30 seconds open a 15-second circuit for the normalized Codex origin; requests receive a local retryable `503 codex_host_unavailable` with `Retry-After`, and one half-open probe is admitted after cooldown. Only `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `ENETDOWN`, and `EHOSTUNREACH` count. Timeouts, resets, broken pipes, TLS failures, HTTP responses, and authentication failures remain account-attributed, while any actual HTTP response clears host reachability evidence. Configure this with `CODEX_POOLER_CODEX_HOST_CIRCUIT_ENABLED`, `CODEX_POOLER_CODEX_HOST_FAILURE_THRESHOLD`, `CODEX_POOLER_CODEX_HOST_FAILURE_WINDOW_MS`, `CODEX_POOLER_CODEX_HOST_COOLDOWN_MS`, and `CODEX_POOLER_CODEX_HOST_MAX_ENTRIES`.

Compass requests use HTTPS. Compass quota reads use the deployment-wide `CODEX_POOLER_COMPASS_GATEWAY_TOKEN`. Codex quota reads use the access token imported from `auth.json`; Claude Enterprise OAuth credentials use the Claude Code PKCE exchange and refresh endpoints, then call the configured Anthropic-compatible base URL (default `https://api.anthropic.com`) at `/v1/messages?beta=true`. Background quota refresh runs every 10 minutes; while the focused dashboard is open, it requests a non-forced refresh every 5 minutes for visible upstream cards. Claude OAuth quota/profile reads use Anthropic's read-only `/api/oauth/usage` and `/api/oauth/profile` control-plane endpoints; usage supports both the current structured `limits` response and the legacy flat windows. Gateway-generated Claude requests and quota reads identify as Claude Code `2.1.358` by default; set `CODEX_POOLER_CLAUDE_CODE_VERSION` to a newer numeric version when needed. Native Claude Code requests retain their actual client version and may still require `claude update`. When Anthropic reports enabled extra usage, its `monthly_limit` and `used_credits` are exposed as actual USD remaining alongside the percentage-only subscription windows. Successful Claude Messages responses also seed session, weekly, and overage windows from Anthropic's rate-limit headers when the usage endpoint is unavailable, and headers from a request whose credentials were replaced while it was in flight are discarded; when `/api/oauth/usage` specifically rejects `user:profile`, the dashboard performs a bounded one-token Messages probe to read those headers immediately. OAuth exchange performs a best-effort Claude profile lookup; upstream creation and credential replacement perform a best-effort profile lookup, and `POST /api/upstreams/:id/refresh-profile` refreshes identity metadata for manually imported credentials. If identity endpoints are unavailable, Relaydeck assigns a deterministic local UUID derived from the refresh token (or access token when no refresh token exists); it stores only the UUID, never the token-derived digest input. Quota refresh and profile refresh are separate management actions. Codex and Claude OAuth tokens are refreshed lazily before proxy requests and proactively once per hour when they expire within 12 hours. Transient refresh failures retry with bounded exponential backoff (eight total attempts), then re-enter recovery after six hours; missing or revoked refresh tokens require reauthentication. Claude usage reads are not success-cached: each scheduled or manual refresh queries the provider unless that credential is in a rate-limit cooldown. When Anthropic returns `429`, the provider's `Retry-After` value is used for the cooldown (bounded to one hour), with a 10-minute local fallback when none is supplied; provider failures do not roll back the saved upstream or erase the last known quota.
Adding an upstream performs a best-effort quota refresh before the create response returns when the provider exposes quota data. Replacing Codex, Compass, or Claude OAuth quota credentials does the same, while provider failures do not roll back the saved upstream.

Relaydeck alone supports Enterprise employee spend allowances. Optionally configure
`CODEX_POOLER_CLAUDE_SPEND_LIMITS_API_KEY` with a separate organization key
granting `read:spend_limits`, and `CODEX_POOLER_CLAUDE_SPEND_LIMITS_MAP_FILE`
with an absolute path to a private JSON email-to-user-ID catalog, for example
`{"employee@example.com":"user_example"}`. Keep both in ignored local state
(`node/.env` and `node/.data/`); the key and employee catalog are not gateway
assets and must not be published. The catalog contains lowercase email keys
and `user_` IDs. Lookup prefers the saved email; when it is blank, it uses the
upstream name. A local part such as `employee.name` resolves to
`employee.name@shopee.com`; a full email remains unchanged. The resolved address
must match the catalog exactly, and an explicit saved email takes precedence
over the display name. Matching accounts query
`GET https://api.anthropic.com/v1/organizations/spend_limits/effective`
with `user_ids[]` and `limit=1`, following validated pagination and matching
both email and ID. The admin key is sent only to that fixed endpoint; the
account's OAuth token and custom inference base URL are not used for this read.
When Enterprise lookup is configured, missing or unmapped resolved employee emails
fail immediately with an employee-catalog error, before any network request
or OAuth fallback. Without Enterprise configuration, the existing OAuth
usage/header path remains available. Missing records or provider failures
retain the previous quota rather than reporting zero.

Every refresh reads fresh spend; amounts are decimal cents with up to three
fractional digits, subtracted exactly before conversion to dashboard USD.
Overspend is clamped to zero remaining; a null cap is displayed as unlimited.
All returned periods are retained, and the most constrained finite period
drives the displayed percentage and ordinary quota routing (monthly wins ties).
No reset timestamp is inferred. Non-USD amounts stay in their reported minor
units. These are employee spend allowances, which may lag and do not replace
organization or model/session limits. Messages response headers cannot
overwrite an Enterprise spend allowance. Background, create-time, manual,
and bulk refreshes use the Relaydeck quota integration and existing
credential-generation fencing and storage writes. AIS refresh is unchanged.
Spend-reader success cannot clear OAuth reauthentication requirements, and
employee identity changes invalidate stored and in-flight allowance results.
Renaming a fallback name to its equivalent full email retains the allowance;
changing the resolved employee clears it and rejects older in-flight readings.
Inferred email addresses are used only for quota lookup, without changing the
saved OAuth identity. Dashboard saves omit the Codex-only `allowProviderCredits`
field for Claude and Compass/AIS upstreams; API validation remains strict.

The employee query and its environment configuration belong only to Relaydeck.
`relaydeck-quota.js` is loaded by the product server and is outside the gateway
publisher's runtime import graph, together with `claude-spend-limits.js`.
Do not sync either module, the employee catalog, or the read key to QuotaHub.
The shared gateway exposes optional reader/storage-policy hooks without
importing this product logic. QuotaHub keeps its existing delayed Claude/AIS
observation path. QuotaHub sync is not applicable to this feature.

Codex monthly `spend_control.individual_limit` totals respect the provider's
`unit`: `usd` amounts are already dollars; `credits` and legacy responses
without a unit use 25 credits per dollar. Unknown units retain percentage
quota without a dollar estimate. Missing USD totals are not replaced with
the separate provider credit balance.

Data is stored in `.data/`. Credential fields are encrypted with a local `.data/.key`. Public upstream records never include credentials; an authenticated operator can explicitly reveal an upstream's current credential export from the Edit upstream dialog or `GET /api/upstreams/:id/credentials`. `db.sqlite` keeps configuration, spending state, 90 days of compact daily usage counters, and at most 100 terminal failure diagnostics; successful request histories are not stored. Existing `db.json` files migrate automatically on startup. Back up `.data/.key` and `db.sqlite` together if you need to move the data; startup refuses to create a replacement key for an existing database. Set `CODEX_POOLER_NODE_DATA_DIR` to choose another data directory.

The gateway store uses SQLite WAL with `synchronous=FULL` and the default
automatic checkpoint policy. Common request writes serialize only the affected
upstream or accounting/pin collections, reuse prepared statements, and commit
before returning; there is no delayed settlement queue. Keep the database on a
local persistent filesystem. Stop the service before copying its data directory,
preserving any `db.sqlite-wal` and `db.sqlite-shm` files with `db.sqlite`; copying
only a live main database file can omit committed writes. The standalone
QuotaHub documents its own Redis/KMS storage and snapshot backup.

`GET /healthz` is immediate process liveness. Exact `GET /readyz` returns `200` only after local storage and API-key setup plus the initial token-recovery, quota-refresh, and model-discovery passes have settled. Both probes also accept `HEAD`, with the same status and headers and no body. Provider/network failures degrade those startup checks without blocking readiness because requests can still recover credentials on demand, quota refresh continues in the background, and model discovery has the documented static fallback. Pending or failed readiness returns `503`, `Retry-After: 1`, and only sanitized fixed states.

Spending caps use 25 credits per dollar, rounded to whole credits, and a positive cap is never rounded down to zero (which would read as no cap). A cap update starts a new cap period and resets spend. Proxy requests require a positive cap: accounts remain eligible until they reach 100%, and a `previous_response_id` continuation stays pinned to its original account below 125%. A valid provider-reported cost is authoritative, accepted only as a plain non-negative decimal: Compass reports `price_cost_usd` on Anthropic Messages, `price_cost` on Responses and Chat, and `priceCostUsd` for Gemini, inside `usage` or beside it; otherwise supported Codex and Anthropic token usage is priced from the local snapshot, which applies OpenAI's long-context rates above 272,000 input tokens. A known model with no snapshot for an ordinary requested service tier or context bucket bills at its standard default rates rather than going unpriced. The distinct `ultrafast` tier remains unpriced without an exact snapshot. A provider `total_tokens` that disagrees with input plus output is reported as received without discarding the priced tokens. The usage endpoint remains available for other integrations.

When Codex reports the `default` service tier for a request that explicitly asked for `priority`, snapshot accounting retains the requested priority rate. An explicitly reported different tier still takes precedence.

The October 23 pricing snapshot includes exact GPT-6.1 Sol `ultrafast` input,
cached-input, and output rates for both ordinary and long contexts. OpenAI now
publishes cache-write prices only per TTL (`30m` and `12h`); the snapshot keeps
both as `cacheWriteRates`. Usage does not report a write's TTL, so writes settle
at the `30m` rate unless the request set a `12h` `prompt_cache_breakpoint`, in
which case all of its writes settle at the `12h` rate (exact, or an upper bound
for mixed TTLs). Leaving them unpriced would let the request escape the spending cap.
Anthropic usage reports its TTL split in `cache_creation`: 1-hour writes settle
at twice the input rate and 5-minute writes at the listed cache-write rate. A refresh keeps the last imported
rows for a tier the feed stops listing (currently `flex`) instead of letting it
fall back to standard rates.

## API

```text
GET    /api/upstreams
GET    /api/upstreams/:id/credentials  # explicit current credential export
GET    /api/upstreams/events             # SSE: ready + upstream-change notifications
GET    /api/model-catalog                 # sanitized discovery source/freshness/failure status
GET    /api/codex-host-health             # sanitized aggregate shared-origin circuit status
GET    /api/pacing                       # sanitized per-account runtime queue/start status
GET    /api/diagnostics                  # readiness, memory-only successes, and bounded terminal failures
GET    /api/compatibility                # sanitized fingerprints, counts, and allowlisted facts
DELETE /api/compatibility/facts          # reset all learned compatibility state
DELETE /api/compatibility/facts/:id      # reset one opaque compatibility fact
GET    /api/routing                       # persisted routing strategy
PUT    /api/routing                       { "strategy": "least-recent-success|most-remaining-quota|cache-locality|deterministic-rotation" }
POST   /api/routing/dry-run               # sanitized live-planner candidate/exclusion diagnostics
POST   /api/upstreams
POST   /api/upstreams/refresh-quota         # all upstreams, concurrent batches of 10
PATCH  /api/upstreams/:id
DELETE /api/upstreams/:id
POST   /api/upstreams/remove-reauth-required  # { "ids": [...] }; removes only accounts still requiring reauth
POST   /api/upstreams/:id/refresh-quota
POST   /api/upstreams/:id/test-connection  # live minimal generation through this upstream
POST   /api/upstreams/:id/refresh-token
POST   /api/upstreams/:id/clear-cooldown
POST   /api/upstreams/:id/refresh-profile  # Claude OAuth identity only
PUT    /api/upstreams/:id/cap       { "capDollars": 100 }
POST   /api/upstreams/:id/usage     { "attemptId": "...", "startedAt": "...", "settledCostMicros": 40000, "costSource": "upstream_reported" }
                                 or { "costUsd": 1 } instead of settledCostMicros
GET    /api/upstreams/:id/spending
GET    /api/upstreams/eligibility?continuationId=...
PUT    /api/upstreams/priority     { "ids": ["first", "second"] }   # ordered priority list; [] clears it
POST   /api/spending-caps/bulk

# Model proxy
POST   /v1/responses
GET    /v1/responses                # WebSocket upgrade
POST   /v1/chat/completions
POST   /v1/messages                 # Compass or Claude; native Anthropic Messages
POST   /v1/messages/count_tokens    # Claude native/local or Compass local O200k count
POST   /v1/responses/compact        # deterministic unsupported_endpoint, matching origin
GET    /v1/models
GET    /v1/files                    # complete list: has_more is always false
POST   /v1/files
GET    /v1/files/:id
DELETE /v1/files/:id               # deterministic unsupported_endpoint
GET    /v1/files/:id/content        # deterministic unsupported_endpoint
POST   /v1/audio/transcriptions
POST   /v1/images/generations
POST   /v1/images/edits

# Codex-compatible aliases
POST   /backend-api/codex/responses
GET    /backend-api/codex/responses # WebSocket upgrade
POST   /backend-api/codex/v1/responses
POST   /backend-api/codex/v1/chat/completions
POST   /backend-api/codex/responses/compact
POST   /backend-api/codex/v1/responses/compact
POST   /backend-api/codex/alpha/search
GET    /backend-api/codex/models
GET    /backend-api/codex/v1/models
POST   /backend-api/transcribe
POST   /backend-api/files
POST   /backend-api/files/:id/uploaded
POST   /backend-api/codex/images/generations
POST   /backend-api/codex/images/edits
```

The dashboard's bulk-cap dialog starts with the original quota presets: quota left above $1,000/$500/$200/$100/$50/$0 maps to caps of $100/$50/$20/$10/$5/$0. Rules are editable, and one-cap targets remain available.

`GET /v1/models`, `GET /backend-api/codex/models`, and `GET /backend-api/codex/v1/models` reuse each usable Codex account's in-memory catalog for one hour, then revalidate on the next listing request. A process restart starts with an empty cache. Discovery uses the configured Codex protocol fingerprint and normal credential-refresh path, coalesces concurrent requests, suppresses repeated failures for 30 seconds, and retains the last-known-good catalog when refresh fails. Internal capability lookups retain their separate five-minute freshness window; native WebSocket handshakes still attempt live discovery. No-account and discovery failures without a last-known-good catalog use the static catalog. Missing or invalid live token limits use the corresponding static defaults; valid live limits always take precedence. Native routes preserve bounded, sanitized upstream metadata; `/v1/models` returns stable OpenAI-shaped rows. Relaydeck never reads the Codex client's `~/.codex/models_cache.json`.

The static catalog includes context windows for every listed model and documented output limits where available. Public `/v1/models` rows expose these limits; live Codex metadata takes precedence over the static fallback. Claude model listings use the same published limits, while a credential's explicit `max-context-length` takes precedence. The static values were reviewed on September 28, 2026 against the [OpenAI model pages](https://developers.openai.com/api/docs/models), [Claude models overview](https://platform.claude.com/docs/en/models/overview), [Claude Opus 5 page](https://platform.claude.com/docs/en/models/opus-5/overview), [GLM 5.3 Flash page](https://docs.z.ai/guides/vlm/glm-5.3-flash), and [Kimi model list](https://platform.kimi.ai/docs/models).

Native Responses WebSocket handshakes attempt live discovery and wait at
most 250 ms before using the available cached/static/partial snapshot;
discovery continues through the shared cache with at most three concurrent
accounts per discovery pass. Share credentials restrict both discovery and the
handshake ETag to their authorized accounts. Credential replacement and account
removal invalidate cached account metadata as before.

Native catalogs vary by `User-Agent`, not the `client_version` query. Recognized
Codex builds at `0.148.0` or later omit duplicate legacy instructions when a
template exists. Builds in the upstream-qualified `0.154.0` through `0.177.4`
window also omit entries that violate the mirrored decoder contract. Older
or unknown clients keep the verbatim catalog; newer builds are not checked
against an unqualified decoder. Static rows without the required native
fields are omitted for checked clients, allowing their bundled fallback.
Catalog GET ETags and native HTTP/WebSocket `x-models-etag` values hash the
same served representation and remain scoped to authorized share accounts.

Codex standalone web search uses `POST /backend-api/codex/alpha/search` with
JSON containing a search `id` and `model`. Search references are scoped to the
API key and scope, prefer the last eligible account, and do not share affinity
with Responses. Normal model, quota, and spending checks apply. The gateway
returns the provider's `output`, optional `results` and `encrypted_output`, and
settles any reported usage separately. If a reference is lost after account
failover, run the search again. There is no `/v1` search alias.

When accounts advertise different metadata for the same model, fresh successful
discovery takes precedence over expired or failed-refresh caches. Token limits
are selected independently from the highest-ranked account that provides each
valid limit, using static defaults only when no discovered account provides it.

Discovered capability is account-specific. Once an account has an authoritative catalog, a model absent from that catalog is not routed to that account; accounts without authoritative discovery remain eligible. Scope model policy, per-upstream model restrictions, spending caps, explicit pins, continuation affinity, and circuit state remain authoritative. Provider `model_not_found` failures create an immediate bounded negative capability and force that account's catalog to refresh on the next discovery attempt. Public image compatibility uses the selected account's catalog, prefers an explicitly image-capable host model, and skips the account when its metadata authoritatively rules image input out. `GET /api/model-catalog` exposes only sanitized source, freshness, model count, timestamps, and failure class.

When no eligible route supports a requested model in the live Codex catalogs, HTTP proxy requests return `403 model_not_available` without dispatch. Public OpenAI requests for a Codex-owned model do not fall through to Compass when live Codex catalogs exclude it; an explicit Compass selection remains available. A Codex `403` without an explicit credential error returns a sanitized `403 upstream_permission_denied` without refreshing the token, failing over, or marking the account for reauthentication; explicit credential errors and `401` retain the refresh path. Static `/v1/models` entries alone do not imply account access.

Account health is settled consistently for public JSON/SSE, Chat adapters, native HTTP, public and native Responses WebSockets, and Codex file/audio/image helpers. One upstream `402` or credential-scoped `429` immediately removes the account from ordinary routing. Claude model-scoped rate limits (including CPA Fable-only unified-window rejection) create a bounded cooldown for only the requested model, so another Claude model on the same credential remains eligible; Fable-only `7d_oi` resets are not treated as week-long account cooldowns. A valid `Retry-After` is honored for up to 24 hours and relayed on terminal proxy failures; known quota-reset timestamps are capped to 15 minutes, and missing timing metadata uses a 60-second cooldown. Reset-derived cooldowns permit one generation-fenced early probe after five minutes, while explicit `Retry-After` cooldowns never probe early. A `401` or explicit credential error that remains after the normal Codex refresh retry marks the account reauthentication-required. Caller `4xx`, redirects, downstream cancellation, and local credential-preparation failures do not penalize account health.

A `response.incomplete` naming insufficient quota, exhausted credit, or organization/project spend limits fails the turn and cools that account; a collected non-streaming response may fail over before output. Other incomplete reasons such as `max_output_tokens` remain ordinary incomplete results. A final upstream HTTP `429` stays a sanitized `rate_limit_error` with `Retry-After`, and public WebSocket 429 failures use that error type without exposing provider details. Bounded `400` validation rejections relay only allowlisted codes and field paths; Chat input paths are mapped to `messages`, while provider messages are not exposed.

Native WebSocket 429 terminal errors preserve validated `Retry-After` advice
in the outer and client-parsed error headers. Integer seconds must fit an
unsigned 64-bit value, and dates must use canonical HTTP-date syntax; control
characters and values larger than 128 bytes are rejected. Valid nested advice
takes precedence, with fallback to outer advice. Other nested provider headers
are removed. Account cooldowns consume the same admitted hint under their
existing maximum delay. HTTP SSE and public WebSocket header policies are
unchanged.

A new native `response.create` with full history can move off an exhausted or
otherwise ineligible account. Completed `collaboration.spawn_agent`,
`send_message`, and `followup_task` calls retain their outer ciphertext and
client-authored results. Response/conversation anchors, nested file or item
references, other encrypted payloads, active steering, and durable recovery
ownership prevent a move. Each replacement account is reauthorized and admitted
normally; fixed share-session keys stay pinned, while personal keys can select
another authorized grant. Already received output is never automatically
replayed. Frames queued during a reconnect still receive normal admission or
an explicit refusal.

After a native WebSocket delivers a successful compaction, the next unanchored
full-history turn can use a fresh upstream socket if the old socket closes or
its credentials change. The turn gets a new admission under the usual routing
and share rules. Anchored turns and durable replay claims keep their existing
ownership restrictions.

Codex file, audio, and image requests retain downstream cancellation through provider body consumption. Disconnects release their share reservations without penalizing provider health; already reported usage still settles. Authentication retries collect at most 1 MiB for at most one second and dispose of the rejected response before credential refresh, including raw HTTP and WebSocket compaction. A rejection with measured usage is settled without replay.

Codex HTTP, compatibility, model-discovery, compaction, and WebSocket handshakes also share bounded in-memory origin reachability state. Proven DNS or pre-connect failures settle the selected account neutrally, preventing one local-network or ChatGPT-origin outage from opening every account circuit. Generation-fenced leases prevent an old half-open request from clearing a newer outage, while a real HTTP response of any status immediately restores normal host admission. The state is process-local and stores no credentials, request bodies, response bodies, or hostnames in diagnostics.

Quota and reauthentication transitions clear ordinary session affinity so new work can route elsewhere, but committed response-continuation pins are retained and never silently moved. A failed scheduled OAuth refresh does not remove an account from routing while its saved access-token expiry remains in the future; runtime refresh failures, missing expiries, expired tokens, and reauthentication-required state remain ineligible. Credential replacement and generation-fenced attempt leases prevent stale in-flight success or failure from overwriting newer account state. Public upstream records expose only sanitized health fields. `POST /api/upstreams/:id/clear-cooldown` clears quota cooldown state without clearing reauthentication-required state or unrelated routing history.

Model/route circuit probes have generation-fenced ownership. Replacement and
neutral-release probes invalidate older leases, and completed probes retain a
bounded closed generation marker so duplicate outcomes cannot reopen them.

Create a Codex upstream with `{ "type": "codex", "authJson": "..." }`, a Compass upstream with `{ "type": "compass", "projectId": "...", "projectKey": "...", "quotaSource": "compass|ais" }`, or a Claude Enterprise OAuth upstream with `{ "type": "claude", "authJson": "{\"access_token\":\"...\",\"refresh_token\":\"...\"}" }`. The API endpoints `POST /api/claude/oauth/start` and `POST /api/claude/oauth/exchange` support the Claude Code PKCE flow; the dashboard supports importing OAuth credential JSON and manual OAuth quota/profile refresh. Claude OAuth profile metadata is hydrated best-effort on create or credential replacement; manually imported records can be updated with `POST /api/upstreams/:id/refresh-profile`. Claude requests are native `/v1/messages` and `/v1/messages/count_tokens` calls; use `x-upstream-type: claude` when Compass and Claude upstreams coexist. Names are derived server-side from masked account email or a generic Claude account label. Claude credential metadata may carry CPA-compatible `cloak_mode` (`never` preserves caller placement), `cloak_strict_mode`, `cloak_sensitive_words` (array or comma-separated string), IANA `timezone`, `fingerprint_profile: "claude-code-cli"`, opt-in `rebuild_mid_system_message`, `header:<name>` overrides (including `$<incoming-header>` substitutions, a nested `headers` object, or cookies), per-auth `model_aliases` entries such as `{ "name": "claude-sonnet-4-6", "alias": "team-sonnet", "force-mapping": true }`, and `request_scoped_errors` rules with CPA actions `stop`, `stop-and-cooldown`, `continue`, or `continue-and-cooldown`. The management API also accepts CPA-style top-level Claude fields: `headers`, `models`, `excluded-models`, `proxy-url`, `prefix`, `rebuild-mid-system-message`, `disable-cooling`, `request-retry`, `request-scoped-errors`, `fingerprint-profile`, and `cloak`; `models` replaces the default catalog for that credential and supports CPA `name`, `alias`, `display-name`, `max-context-length`, `force-mapping`, and `is-compat` fields. Claude model suffixes such as `claude-sonnet-4-6(8192)`, `(high)`, `(auto)`, and `(none)` are applied before direct Messages dispatch. Aliases rewrite the upstream model and force-mapped responses use the client alias; scoped rules can stop or fail over a matching HTTP/SSE error and optionally cool the credential. These are applied only to the Claude wire transformation and never to authentication. The single Claude OAuth device identity is persisted in exported credential metadata. Bulk caps accept either `{ "target": "all|cap_reached|uncapped", "capDollars": 100 }` or quota rules such as `{ "rules": [{ "minQuotaLeft": 1000, "capDollars": 100 }] }`. Quota rules may also carry `unknownQuotaDollars`, applied as the cap for upstreams whose remaining quota is unknown; omitting it skips those upstreams, and the dashboard pre-fills $5. Bulk updates are sequential, not atomic.

Codex session cookies returned by ordinary Codex responses are saved with the
credential but do not count as a credential change: tokens, expiry, routing
health and in-flight admissions keyed on the credential version are unaffected.

Claude per-credential `disable_cooling` (or legacy `disable-cooling`) suppresses account and transient circuit cooldown scheduling. `request_retry` (or `request-retry`) allows up to eight additional bounded local retry rounds for that credential; retryable failures still fail over normally when another candidate is available.

HTTP dispatch generates retry attempts lazily from the ordered candidate plan
and uses an in-memory account-ID index for scope-checked lookups. Each attempt
still checks current account admission, and the eight-attempt request limit,
Claude retry order, final-attempt pacing, and durable settlement are unchanged.

For `count_tokens`, first-party Anthropic is called natively; custom Claude origins and Compass use the local O200kBase estimator and never receive a network call.

The Node host also accepts the CPA global Claude controls through
`CODEX_POOLER_CLAUDE_CONFIG_JSON` (a bounded JSON object). It supports
`disable-claude-cloak-mode`, `disableCooling`, `requestRetry`, and the
`claudeHeaderDefaults` object (`userAgent`, `packageVersion`, `runtimeVersion`,
`os`, `arch`, `timeout`, `timezone`, and `stabilizeDeviceProfile`). The global
OAuth maps `oauthModelAlias`, `oauthExcludedModels`, and
`oauthRequestScopedErrors` are also supported for Claude. `oauthProxyUrl` can
route the initial PKCE exchange and advisory profile lookup through the
same egress proxy. Its `payload` object supports CPA's
`default`, `default-raw`, `override`, `override-raw`, and `filter` rules,
including model/protocol/source-protocol/header gates and JSON-path conditions.
For example: `CODEX_POOLER_CLAUDE_CONFIG_JSON='{"claudeHeaderDefaults":{"timezone":"Asia/Tokyo"},"payload":{"override":[{"models":[{"name":"claude-*","protocol":"claude"}],"params":{"temperature":0.2}}]}}'`.

Claude `prefix` metadata namespaces model routing (for example, `team-a/claude-sonnet-4-6`) and the matching prefix is removed before dispatch. `proxy_url` metadata selects an HTTP, HTTPS, SOCKS5, or SOCKS5h egress proxy for that credential's direct Messages, `count_tokens`, and OAuth profile/refresh control-plane calls; proxy agents are bounded and reused per proxy URL. SOCKS URLs may include percent-encoded credentials.

Bulk spending-cap updates accept optional `accountTypes: ["codex", "claude", "compass"]` for every strategy (quota rules, all, uncapped, and reached caps). Omit the field to include all three types; an empty selection or unknown type is rejected before any caps change. The dashboard provides an **Account types** checkbox group, and AIS upstreams remain excluded.

Request pacing is disabled by default and configured per upstream through create or patch with `{ "pacing": { "enabled": true, "minStartIntervalMs": 1000, "modelIntervals": [{ "model": "gpt-5.6-sol", "minStartIntervalMs": 2000 }], "maxQueueDepth": 20, "maxQueueAgeMs": 30000 } }`. Account and matching model intervals both apply. Runtime queues are process-local and independent per account; queue overflow or expiration returns local `429` with `Retry-After` and never changes account or host health. `GET /api/pacing` exposes only upstream ID, queue depth, next slot time, and last start time.

`GET /api/diagnostics` and the dashboard **Diagnostics** dialog expose readiness plus at most 100 terminal gateway failures. Failure records contain only endpoint class, transport, HTTP status, stable error/exclusion codes, candidate failover count, a bounded latest-attempt sample, and integer phase durations for queue wait, credential preparation, connection, first response headers, first SSE/WebSocket event, and terminal completion. When a streamed public HTTP Responses or Chat attempt ends without a terminal event, its attempt records the first observed cause where one is known (`http_body_done`, `http_receive_timeout`, `http_transport_error`, `http_protocol_error`, `downstream_closed`, or `pooler_stream_cancel`). A clean body end yields to a later failure, unrecognized exceptions record no cause, and public error codes are unchanged. Account IDs, upstream IDs, API-key IDs, scope IDs, requested models, hostnames, credentials, request bodies, response bodies, and raw exceptions are removed. Detailed successful traces are process-local and limited to the 20 most recent successes; they are never persisted.

`GET /api/compatibility` and the dashboard **Compatibility** dialog expose only protocol fingerprint version/hash, aggregate active/stale counts, counters, and allowlisted fact metadata. They do not expose upstream/account IDs, model IDs, hostnames, credentials, request/response bodies, or raw errors. Persisted compatibility state is limited to 100 facts per upstream; credential identity replacement clears it.

Compass supports `deepseek-v4.1-flash`, `deepseek-v4.1-flash-1017`, and `deepseek-v4.1-flash-1214` over HTTP Chat Completions, Responses, and Messages. The models are listed when a Compass account is in scope and use Compass routing only. The gateway prefers the provider's reported cost and falls back to the [Compass Tencent TokenHub rates](https://compass.llm.shopee.io/docs/PLATFORM/tencent-tokenhub-api-proxy), including its weekday peak hours in Beijing time.

Proxy routing prefers Codex for OpenAI routes and Claude followed by Compass for `/v1/messages` and `/v1/messages/count_tokens`, without requiring client routing headers. OpenAI Chat/Responses routes retain their Compass preference for `claude-*` models. Type preference is soft except for native protocol boundaries: `/v1/messages` never reaches Codex, `/v1/messages/count_tokens` never reaches Codex and uses local counting for Compass, `/backend-api/codex/*` never reaches Compass or Claude, and Claude upstreams are not selected for OpenAI Chat/Responses routes until a dedicated translation adapter exists. Use `x-upstream-type: claude` or `x-upstream-id` to select Claude explicitly when both direct Anthropic upstream types are configured.

The persisted routing strategy defaults to `least-recent-success`, preserving the existing behavior. `most-remaining-quota` is optional and compares normalized remaining percentages only within the same strict priority tier. Quota observations are fresh for five minutes for routing decisions; this is separate from provider refresh scheduling and does not cache successful quota requests. Missing or stale quota remains eligible and receives the median fresh score in its tier, so unknown providers are not categorically placed last; least-recent-success and stable persisted order break ties. An exhausted quota window blocks routing until its reported reset; when no reset is known, a stale observation can be retried after five minutes, except for non-recurring Compass project balances, which remain blocked until refreshed. Spending caps and provider cooldowns still apply independently. Configure the strategy in dashboard **Routing** or with `GET/PUT /api/routing`. `POST /api/routing/dry-run` uses the live planner and returns sanitized ordered candidates, quota freshness, and exclusion codes without credentials or provider bodies.

`cache-locality` uses rendezvous ordering from a trimmed `prompt_cache_key`
(at most 256 UTF-8 bytes), falling back to the request seed.
`deterministic-rotation` rotates stable account-ID order from the request seed,
ignoring the cache key. Both isolate hashes by scope and API key, keep included
capacity and strict priority tiers ahead of seeded ordering, and retain all hard
eligibility, continuation and soft-affinity rules. Seeds prefer the session
alias, then `idempotency-key`, then `x-client-request-id`, then a fresh request
UUID (per public WebSocket turn). Without a seed the planner uses least-recent
ordering. Seeds and cache keys are not persisted by the routing planner.
Dry-run accepts `requestSeed`, `promptCacheKey`, and `apiKeyId` for reproducible
diagnostics; it never mutates state. These operator profiles do not override
QuotaHub's product-owned personal-key share selection.

Codex provider credits are disabled by default. Create or patch an account with `{ "allowProviderCredits": true }` to enable them; duplicate records of the same account within one scope share this policy. Included quota is preferred ahead of credit-backed accounts, including soft affinity and priority order. Capacity groups are outermost: accounts with reported account usage windows come first, then windowless accounts whose evidence has only spend-control or model-specific windows, then provider credits. Accounts without Codex capacity evidence remain in the first group. Strategy, affinity, and priority reorder only within a group. Credit admission requires explicit provider `has_credits` plus a positive balance or unlimited capacity, observed within five minutes under the current credential generation. All included windows and matching model-specific windows are checked. Credentials, hard pins, spend caps, model capability, and cooldowns remain authoritative; capacity is rechecked after pacing immediately before each HTTP or WebSocket send. Provider quota evidence arriving after credential replacement is discarded. Banked reset redemption is not implemented in Node.

The priority list is empty by default; upstreams added to it (dashboard **Set priority**, or `PUT /api/upstreams/priority`) are dispatched in list order ahead of unlisted upstreams of the same type. Each listed position is a strict tier, while all unlisted upstreams share the final tier. Spending caps, account health, capability and model filters, hard pins, and circuits are applied before strategy ordering. Use `x-upstream-type: codex|compass|claude` or `x-upstream-id` to select explicitly. `x-codex-session-id` is an API-key-isolated soft upstream preference. Native Codex HTTP requests forward a validated provider `session-id` when supplied, along with `thread-id` and `x-client-request-id`. Without a valid provider session, they derive a scoped UUIDv5 `session-id` from `prompt_cache_key`, then from a local continuity alias when no cache key is available. Public `/v1` Codex HTTP and Responses WebSocket requests with a valid `prompt_cache_key` derive a scoped UUIDv5 `session-id` upstream; a WebSocket reconnects when that key changes. Raw aliases and derived IDs are not logged. Each pin rotates after $5 of settled, priced spend: the next ordinary request excludes the prior upstream once, then applies priority routing among the remaining eligible upstreams (or safely falls back to the same one when it is the only candidate). Thus priority `[A, B]` alternates sessions in $5 chunks: A to B to A to B, while both remain eligible. Response continuations retain their response pin. Codex Chat Completions are translated to Responses upstream and converted back, while Compass requests are sent directly to `/chat/completions`, `/responses`, or `/messages`; Claude forwards native `/messages` and `/messages/count_tokens`. Claude Enterprise OAuth requests use the Claude Code identity and protocol profile. Requests default `anthropic-version` to `2023-06-01` and relay validated response/rate-limit headers.

Codex `response.incomplete` terminals reporting exhausted credit or organization/project spend limits are failures, not successful truncations. The affected account enters quota cooldown; a pre-output HTTP turn can fail over, while already visible output is not replayed. Failed or interrupted turns retain complete measured usage received before failure without becoming successful requests. Missing measured usage is not inferred from an estimate.

Public file creation validates and forwards provider `upload_headers` to storage, allowing provider content/storage headers to override defaults while rejecting identity, hop-by-hop, framing and case-duplicate headers. It performs the Codex create → upload → finalize protocol and stores only file metadata locally; file content and signed URLs are not persisted. Stored upstream credentials that cannot be decrypted return `503 upstream_credential_unavailable` rather than an upstream failure. Audio requests normalize OpenAI multipart fields for Codex transcription; `response_format=text` returns `text/plain`, while JSON remains the default and subtitle/verbose formats are unsupported. Public image edits refuse image and mask uploads totalling more than 50 MiB with `413 request_too_large` before any upstream is selected. Image results must contain structurally valid base64 PNG, JPEG, or WebP data. Missing or malformed final results fail atomically with `502 image_generation_failed`; result URLs are never downloaded. Measured upstream usage is retained on failure without session affinity or successful share accounting. Public image generation and multipart edits translate through the Responses image-generation tool and automatically select an image-capable Codex host model. The proxy binds to `127.0.0.1`. The API key is a single shared key, not a Pool or per-user key system.

Backend Responses requests with `stream: true` may end their input with a `compaction_trigger`. The Node gateway validates that trigger, projects the compact-compatible request fields, dispatches to `/backend-api/codex/responses/compact` on the selected Codex account, and returns the encrypted compaction item as Responses SSE. Codex V2 compaction requests (`responses_compaction_v2` turn metadata) collect streamed compact results, including an unframed final event, and reject malformed or post-terminal material. A complete `insufficient_quota` failure returns a sanitized HTTP 429 and cools the selected account; poisoned streams remain `502 invalid_compaction_response`. Public `/v1/responses` HTTP and WebSocket turns also accept exactly one terminal trigger after visible input; they dispatch the compact projection through the ordinary backend Responses endpoint and adapt the result to public JSON, SSE, or WebSocket events. The direct public `POST /v1/responses/compact` route remains intentionally unsupported.

Native `/backend-api/codex/images/edits` accepts JSON with `prompt` and 1 to 16
ordered `images` entries of the form `{ "image_url": "data:..." }`. Public
`/v1/images/edits` supports the same JSON form for `gpt-image-2`,
`gpt-image-2.6-flare`, and `gpt-image-2.6-sunburst` and uses Codex's native image
endpoint for those requests. The PNG, JPEG, or WebP references must total at
most 50 MiB decoded. Remote URLs, file IDs, masks, and mixed image fields in
this JSON form are rejected before upstream dispatch. Multipart behavior is unchanged.

The Claude catalog includes Fable 5.2, Opus 5.6, Sonnet 5.6, and Haiku 5.5
with the [published](https://platform.claude.com/docs/en/about-claude/models/overview)
1M input and 128K output token limits. The gateway uses Anthropic's published
standard rates, including the model-specific cache rates. A catalog entry does
not guarantee access on a particular upstream account.

The reviewed catalog includes `gpt-6.1-terra`, `gpt-6-astra-law`, and
`gpt-6-rosalind`. Specialist models publish standard-tier prices only; context
and cache rates come from that model's reviewed feed entry. No maximum context
window is inferred from a pricing threshold. Live account discovery remains
authoritative for model availability and limits.

The snapshot prices `gpt-6.2-sol` and `gpt-6.2-astra` at standard, priority,
and Ultrafast rates. Ultrafast uses the promotional rate for requests started
before March 1, 2027 at 08:00 UTC, and the list rate starting at that instant.
The snapshot also prices `gpt-6.3-astra` at standard and priority rates,
using long-context rates above 272,000 input tokens.

OpenAI billing rows and the advertised Codex model IDs come from `src/openai-pricing-snapshot.js`. Refresh that reviewable generated file from the configured upstream pricing feed with:

```bash
npm run pricing:refresh
```

Use `--source=<url-or-file-url>`, `--effective-at=<ISO-8601>`, or `--models=<comma-separated-ids>` when updating from a different vetted source or model selection.
Use `--only-models=<comma-separated-ids>` to refresh selected models while retaining the other catalog rows.

## Check

To validate unpublished gateway changes in a downstream checkout without
changing its vendor pin, preload `scripts/candidate-gateway-loader.js` with
Node's `--loader` option and set `CODEX_GATEWAY_TEST_SOURCE` to this repository's
absolute root. Run the downstream test command directly, including its normal
identity and TypeScript preloads, never its publishing npm lifecycle. The
loader redirects gateway package imports only and is not a runtime dependency.

```bash
npm run compatibility:check
npm run compatibility:release-check
npm test
```


### Recent compatibility updates

Function-call output replay accepts tool names, namespaces and API-returned
status/creator fields. Replay status is omitted before dispatch, nullable optional
fields normalize to omission, and explicit tool identity, caller and output content
are preserved. Invalid output-item fields receive content-free index/type/field
diagnostics.
The output `call_id` is optional, including for desktop-injected named results;
null normalizes to omission. Named results never borrow a neighboring call's ID.

Request body reads have a separate 60-second total budget (`bodyReadTimeoutMs`),
including plain JSON and multipart uploads. Compressed bodies receive a fresh
10-second decompression budget (`decompressionTimeoutMs`) after the read.
Both are configurable through the host's `ingress` options. Read expiry returns
`408 request_body_read_timeout`; decoding expiry remains
`408 request_decompression_timeout`. Byte and ratio limits are unchanged.

Runtime instance authentication denials are health-neutral and skip token
refresh on HTTP, compatibility, discovery, WebSocket handshakes and WebSocket
compaction. The classifier accepts the four terminal runtime codes in a bounded
JSON body or canonical base64 `x-error-json`; ordinary credential failures keep
their existing refresh behavior.

GPT Image `gpt-image-2.6-flare` and `gpt-image-2.6-sunburst` support generations
and edits with the extended quality and dimension validation. Existing 2.5
aliases remain accepted. `src/image-pricing.js` records the reviewed text/image
and cached-input rates, separately from host-model token prices. Image routes
continue settling the provider-reported total cost; rates never turn missing
usage into an inferred charge.

Native Responses HTTP requests and direct compaction requests reject an
identical overlapping request with `409 duplicate_turn`, including after visible
output. The process-local fence is isolated by store, scope, principal, native
continuity identity (thread, then session, alias or window) and endpoint class; it retains only keyed digests, holds through
response delivery and settlement, and releases on success, failure or cancellation.
Changed full-history resamples and other principals remain independent. A bounded
4096-request capacity fails closed without evicting live requests. This active HTTP fence is separate from durable metadata-based native turn recovery; it does
not provide cross-process deduplication or cache completed responses.

Buffered Chat Completions replies build `choices[].message.content` strictly
from `output_text` parts of `message` output items so reasoning items never leak
into visible assistant text. Public Responses requests explicitly refuse
`background_options` and `image` with `400 unsupported_parameter`, and
strictly validate replayed `image_generation_call` items (requiring a nonblank
inline `result` and dropping synthetic stream fallback IDs). Native Codex
WebSocket upgrades advertise `x-codex-websocket-max-message-bytes` capped at
the provider's 128 MiB limit (`134217728` bytes) or the inbound frame limit,
and fence size-recovery markers to the bound they were refused under. Terminal
API-key spend limits (`api_key_spend_limit_exceeded`) are classified as quota
failures across streaming, turn recovery, compaction, and native HTTP 429
relays (while public HTTP retains `upstream_rate_limited`), and statusless
native capacity failure frames (`policy_capacity_unavailable`,
`server_is_overloaded`) preserve validated `retry-after` headers.
