import { beginNativeHttpRequest } from './native-http-fence.js';
import { terminalRuntimeAuthDenial } from './runtime-auth.js';
import { CODEX_SEARCH_PATH, prepareCodexSearch, validCodexSearchResult } from './codex-search.js';
import { NATIVE_IMAGE_EDITS_PATH, isImageEditJson, validateNativeImageEdit } from './native-image-edits.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeChunk } from './http-stream.js';
import { createSseUsageObserver } from './sse-usage-observer.js';
import { collectRejectedResponse, downstreamAbortSignal, responseWithDownstreamAbort } from './upstream-response-lifecycle.js';
import { Readable } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { request as undiciRequest } from 'undici';
import { COMPASS_DEEPSEEK_MODELS, defaultBaseUrl, isClaudeOAuthUpstream, normalizeClaudeBaseUrl, parseClaudeQuotaHeaders, spendingEligibility, STATIC_MODEL_CATALOG } from './domain.js';
import { buildClaudeModelsResponse, isClaudeModelsRequest, resolveClaudeModelListId } from './claude-models.js';
import { DEFAULT_SCOPE_ID } from './store.js';
import { MODEL_LISTING_TTL_MS, modelCatalogForStore } from './codex-model-catalog.js';
import { projectCodexCatalog } from './codex-catalog-contract.js';
import { codexHostHealthForStore, withCodexHostHealth } from './codex-host-health.js';
import { captureCodexCookies, codexCookieHeaders } from './codex-cookies.js';
import { ensureProviderCredentials, refreshProviderCredentials } from './providers.js';
import { AdapterError, adaptChatRequest, adaptResponsesRequest, toolNamespaces, lowerBackendNonStrictFunctionTools, validateToolOutputImages, withoutUserIdentifier } from './openai-adapters.js';
import { codexHostUnavailable, pacingUnavailable, upstreamFailure } from './public-errors.js';
import { DEFAULT_INGRESS_LIMITS, HttpError, hasDuplicateHost } from './http-ingress.js';
import { callerRejectionError, classifyCallerErrorCategory } from './response-validation.js';
import { admissionPolicy, firewallAllowed, hostAllowed } from './admission.js';
import { cheapestPricedModel, hasMeasuredUsage, extractUsage, mergeUsage, priceUsage, requestCacheWriteTtl } from './pricing.js';
import { chatUsage, consumeSseChunk, createChatStreamState, createPublicResponsesState, createSseParserState, decodeSseBlock, failedIncompleteResponse, normalizeChatEvent, normalizePublicResponsesEvent, pendingSseBlock, quotaIncompleteReason, restoreToolCallNamespaces, retryableFirstSseEvent, splitSseBlocks } from './openai-streaming.js';
import { fetchWithHeaderDeadline, readWithIdleDeadline } from './upstream-deadlines.js';
import { codexProtocolHeaders, DEFAULT_ANTHROPIC_VERSION } from './protocol-compat.js';
import { applyClaudeRequestScopedAction, claudeRequestRetryLimit, classifyHttpResponse, classifySseEvent, classifyTransportError } from './upstream-outcomes.js';
import { MISALIGNMENT_POLICY_CODE, misalignmentPolicyFailure, nativeMisalignmentError, publicMisalignmentError } from './policy-failures.js';
import { PacingError, upstreamPacerForStore } from './upstream-pacer.js';
import { beginNativeTurn, bindNativeTurnUpstream, finishNativeTurn, nativeTurnIdentity, nativeRecoveryUpstream, nativeWriteStarted, nativeEventWritten } from './native-turn-recovery.js';
import { NativeResponseSteering } from './native-response-steering.js';
import { classifyNativeWebSocketEvent, nativeWebSocketRetryAfter, portableNativeHistory } from './native-websocket-policy.js';
import { gatewayDiagnosticsForStore } from './gateway-diagnostics.js';
import { consumeNativeSse, createNativeSseState, nativeSsePreamble, NATIVE_SSE_EVENT_BYTES } from './native-sse.js';
import {
  isShareCredential,
  personalShareSessions,
  releaseShareRequest,
  reserveShareRequest,
  selectPersonalShareSession,
  shareModelUnpriced,
  shareSessionDenial
} from './share-authorization.js';
import {
  compatibilityLearningForStore,
  compatibilityContext,
  compatibilityEvidenceFeature
} from './compatibility-learning.js';
import { compatibilityOptionalFields } from './compatibility-policy.js';
import { claudeDiagnosticsState, claudeModelAlias, claudeRequestHeaders, claudeRequestedBetas, claudeSessionIdForRequest, claudeToolAliases, commitClaudeDiagnostics, ensureClaudeCredentialIdentity, forgetClaudeThinkingReplay, isAnthropicClaudeBaseUrl, prepareClaudeLocalCountTokensBody, prepareClaudeRequestBody, prepareClaudeThinkingReplayRequest, restoreClaudeModelAlias, restoreClaudeToolAliases } from './claude-protocol.js';
import { captureClaudeThinkingReplayResponse } from './claude-thinking-replay.js';
import { claudeProxyDispatcher } from './claude-transport.js';
import { decodeClaudeResponse } from './upstream-response.js';
import { countClaudeInputTokensAsync } from './claude-input-tokens.js';
import {
  codexGatewayOptions,
  prepareCodexMultiAgentRequest,
  restoreCodexMultiAgentResponse,
  sanitizeCodexInputItemIds,
  promptCacheSessionId,
  continuityAliasSessionId
} from './codex-compatibility.js';

export const WEBSOCKET_ENDPOINTS = new Set(['/v1/responses', '/backend-api/codex/responses', '/backend-api/codex/v1/responses']);
export const PROXY_ENDPOINTS = new Set([
  '/v1/responses',
  '/v1/responses/compact',
  '/v1/chat/completions',
  '/v1/messages',
  '/backend-api/codex/responses',
  '/backend-api/codex/v1/responses',
  '/backend-api/codex/responses/compact',
  '/backend-api/codex/v1/responses/compact',
  '/backend-api/codex/v1/chat/completions',
  CODEX_SEARCH_PATH,
  '/v1/messages/count_tokens'
]);
const COLLECTED_USAGE = Symbol('collected usage');
const CODEX_RESPONSES_PATH = '/backend-api/codex/responses';
const CODEX_COMPACT_PATH = '/backend-api/codex/responses/compact';
const COMPASS_PATHS = {
  '/v1/responses': '/responses',
  '/v1/chat/completions': '/chat/completions',
  '/v1/messages': '/messages'
};
const ANTHROPIC_HEADERS = ['anthropic-version', 'anthropic-beta'];
const BACKEND_METADATA_HEADERS = [
  'x-codex-turn-metadata',
  'x-codex-window-id',
  'x-codex-parent-thread-id',
  'x-codex-installation-id',
  'x-codex-turn-state',
  'x-openai-subagent',
  'x-openai-memgen-request',
  'x-codex-guardian',
  'x-codex-inference-call-id'
];
const CODEX_OPTIONAL_FALLBACK_FIELDS = new Set(compatibilityOptionalFields('codex'));
const COMPASS_OPTIONAL_FALLBACK_FIELDS = new Set(compatibilityOptionalFields('compass'));
const COMPATIBILITY_RETRY_LIMIT = Math.max(CODEX_OPTIONAL_FALLBACK_FIELDS.size, COMPASS_OPTIONAL_FALLBACK_FIELDS.size + 1);
const ANTHROPIC_BETA_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORWARDED_HEADER_MAX_BYTES = 1024;
const PROVIDER_SESSION_HEADERS = ['session-id', 'thread-id', 'x-client-request-id'];
const PROVIDER_SESSION_HEADER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const CODEX_GUARDIAN_VALUES = new Set(['reviewer', 'classifier']);
const CLAUDE_HEADER_QUOTA_PERSIST_INTERVAL_MS = 5 * 60_000;
const CLAUDE_QUOTA_HEADER_NAMES = [
  'anthropic-ratelimit-unified-5h-utilization',
  'anthropic-ratelimit-unified-7d-utilization',
  'anthropic-ratelimit-unified-overage-utilization'
];
const PROMPT_CACHE_BREAKPOINT_TYPES = new Set(['input_text', 'input_image', 'input_file']);
const COMPACT_PAYLOAD_FIELDS = new Set([
  'model',
  'instructions',
  'input',
  'tools',
  'parallel_tool_calls',
  'reasoning',
  'service_tier',
  'prompt_cache_key',
  'text'
]);
const MAX_SESSION_ID_LENGTH = 200;
export const NATIVE_WEBSOCKET_MESSAGE_LIMIT = 134_217_728;
const NATIVE_RATE_LIMIT_TYPES = new Set(['usage_limit_reached', 'usage_not_included', 'insufficient_quota']);
const NATIVE_RATE_LIMIT_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'api_key_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'rate_limit_exceeded',
  'usage_limit_reached',
  'usage_limit_exceeded'
]);
const COMPACTION_QUOTA_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'api_key_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded'
]);
const MAX_NATIVE_RESET_SECONDS = 32 * 24 * 3_600;
const MAX_GATEWAY_CANDIDATE_ATTEMPTS = 8;
const STREAM_ID_PATTERN = /^[A-Za-z0-9_.-]{1,256}$/;
// Keep Claude Code and CPA-compatible affinity signals ahead of generic
// request IDs so OAuth conversations remain pinned across provider retries.
const SESSION_HEADERS = [
  'x-claude-code-session-id', 'x-codex-window-id', 'x-codex-session-id',
  'session-id', 'session_id', 'x-session-id', 'x-http-session-id',
  'x-session-affinity', 'x-slot-session-id', 'x-conversation-id', 'x-thread-id',
  'thread-id', 'x-codex-conversation-id', 'x-client-request-id'
];
const CLAUDE_MESSAGES_PATHS = new Set(['/v1/messages', '/v1/messages/count_tokens']);
const TERMINAL_EVENT_TYPE = Symbol('terminalEventType');
const POLICY_ROUTES = new Set([
  '/v1/responses',
  '/v1/chat/completions',
  '/backend-api/codex/responses',
  '/backend-api/codex/v1/responses',
  '/backend-api/codex/v1/chat/completions',
  '/v1/responses/compact',
  '/backend-api/codex/responses/compact',
  '/backend-api/codex/v1/responses/compact'
]);

export async function proxyRequest({ req, res, path, payload, store, apiKey = process.env.CODEX_POOLER_API_KEY, fetchImpl = globalThis.fetch, upstreamDeadlines = {}, logger = null, codexHostHealth = codexHostHealthForStore(store), claudeConfig = null, codexOptions = codexGatewayOptions() }) {
  const releaseFence = validApiKey(req, apiKey) ? beginNativeHttpRequest(store, req, path, payload) : null;
  try {
    return await proxyRequestWithRecovery({ req, res, path, payload, store, apiKey, fetchImpl, upstreamDeadlines, logger, codexHostHealth, claudeConfig, codexOptions });
  } finally {
    try { finishNativeTurn(req.nativeTurnLease); } finally { releaseFence?.(); }
    delete req.nativeTurnLease;
  }
}

async function proxyRequestWithRecovery({ req, res, path, payload, store, apiKey, fetchImpl, upstreamDeadlines, logger, codexHostHealth, claudeConfig, codexOptions }) {
  if (!validApiKey(req, apiKey)) {
    sendJson(res, 401, { error: { type: 'authentication_error', message: 'Invalid API key' } }, { 'www-authenticate': 'Bearer' });
    return;
  }
  const authScopeId = requestScopeId(req);
  const accounting = requestAccounting(req);
  const modelCatalog = modelCatalogForStore(store);
  const standaloneSearch = path === CODEX_SEARCH_PATH;
  if (standaloneSearch) {
    const auth = req.proxyAuth;
    payload = prepareCodexSearch(payload, {
      scopeId: authScopeId,
      apiKeyId: auth?.kind === 'personal_share' ? auth.personalKeyId : auth?.shareSessionId || auth?.id || 'local'
    });
    // This prefix cannot occur in a client HTTP affinity header.
    req.codexSearchAffinity = `\x01codex-search:${payload.id}`;
  }
  const sessionId = sessionAffinity(req);
  if (sessionId.length > MAX_SESSION_ID_LENGTH) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_session_id', message: `x-codex-session-id must be at most ${MAX_SESSION_ID_LENGTH} characters`, param: 'x-codex-session-id' } });
    return;
  }
  if (path === '/v1/responses/compact') {
    sendJson(res, 404, { error: { type: 'invalid_request_error', code: 'unsupported_endpoint', message: 'Unsupported OpenAI /v1 endpoint', param: null } });
    return;
  }
  if (['/v1/responses', '/v1/chat/completions'].includes(path)) {
    try { payload = withoutUserIdentifier(payload); } catch (error) {
      if (!(error instanceof AdapterError)) throw error;
      sendJson(res, 400, { error: { type: 'invalid_request_error', code: error.code, message: error.message, param: error.param } });
      return;
    }
  }
  const compactionBridge = prepareCompactionTriggerBridge(path, payload);
  if (compactionBridge?.error) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_request', message: compactionBridge.error.message, param: compactionBridge.error.param } });
    return;
  }
  const sourcePath = compactionBridge ? '/v1/responses/compact' : normalizeProxyPath(path);
  const v2Compaction = (compactionBridge || sourcePath === '/v1/responses/compact') && v2CompactionRequest(req);
  let dispatchPayload = v2Compaction
    ? { ...(compactionBridge?.payload || payload), stream: true }
    : compactionBridge?.payload || payload;
  if (CLAUDE_MESSAGES_PATHS.has(sourcePath) && typeof dispatchPayload?.model === 'string') {
    const resolvedModel = resolveClaudeModelListId(dispatchPayload.model);
    if (resolvedModel !== dispatchPayload.model) dispatchPayload = { ...dispatchPayload, model: resolvedModel };
  }
  if (sourcePath === '/v1/chat/completions' && normalizedServiceTier(payload?.service_tier) === 'ultrafast') {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_request', message: 'service_tier is not supported', param: 'service_tier' } });
    return;
  }
  if (CLAUDE_MESSAGES_PATHS.has(sourcePath)) {
    const anthropicHeaderError = validateAnthropicHeaders(req);
    if (anthropicHeaderError) {
      sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: anthropicHeaderError } });
      return;
    }
  }
  let codexPayload = payload;
  let codexAdapterError = null;
  try {
    if (isBackendResponsesRoute(path)) validateToolOutputImages(payload?.input);
    if (path === '/v1/responses') codexPayload = adaptResponsesRequest(payload);
    else if (sourcePath === '/v1/chat/completions') codexPayload = adaptChatRequest(payload);
  } catch (error) {
    if (!(error instanceof AdapterError)) throw error;
    codexAdapterError = error;
  }
  const model = typeof dispatchPayload?.model === 'string' ? dispatchPayload.model.toLowerCase() : '';
  if (model && !store.modelAllowed(authScopeId, model)) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_model', message: `Model ${payload.model} is not available`, param: 'model' } });
    return;
  }
  if (isShareCredential(req.proxyAuth) && shareModelUnpriced(model, path)) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: 'model_not_priced', message: `Model ${dispatchPayload?.model || '(none)'} has no price, so it cannot use a shared quota`, param: 'model' } });
    return;
  }
  const routingPlan = chooseUpstreamPlan(store, req, sourcePath, dispatchPayload, path, modelCatalog);
  let candidates = routingPlan.candidates;
  const nativeIdentity = isBackendResponsesRoute(path) && !compactionBridge ? nativeTurnIdentity(store, req, payload) : null;
  const recoveryUpstream = nativeRecoveryUpstream(store, nativeIdentity);
  if (recoveryUpstream) candidates = candidates.filter((candidate) => candidate.id === recoveryUpstream);
  const codexCatalogDenied = ['/v1/responses', '/v1/chat/completions'].includes(path)
    && STATIC_MODEL_CATALOG.some((entry) => entry.id === model && entry.owned_by === 'codex')
    && !header(req, 'x-upstream-type') && !header(req, 'x-upstream-id')
    && !isShareCredential(req.proxyAuth)
    && !candidates.some((candidate) => candidate.type === 'codex')
    && routingPlan.diagnostics.exclusions.some(({ type, code }) => type === 'codex' && code === 'model_not_supported');
  if (codexCatalogDenied) candidates = [];
  if (codexAdapterError) {
    candidates = candidates.filter((candidate) => ['compass', 'claude'].includes(store.get(candidate.id, authScopeId)?.type));
    if (!candidates.length) {
      routingPlan.diagnostics.exclusions.push({ code: 'codex_adapter_incompatible' });
      sendJson(res, 400, { error: { message: codexAdapterError.message, type: 'invalid_request_error', code: codexAdapterError.code, param: codexAdapterError.param } });
      return;
    }
  }
  if (path === '/v1/responses' && codexPayload?.previous_response_id && candidates[0]?.type === 'codex') {
    sendJson(res, 400, { error: {
      type: 'invalid_request_error',
      code: 'previous_response_not_found',
      message: 'previous_response_id requires the upstream WebSocket connection that produced the response; send the full input without previous_response_id',
      param: 'previous_response_id'
    } });
    return;
  }
  const lifecycle = accounting.apiKeyId && (path === '/v1/responses' || path === '/v1/chat/completions' || standaloneSearch)
    ? store.reserveGatewayRequest({ scopeId: authScopeId, apiKeyId: accounting.apiKeyId, endpoint: path, model, transport: payload?.stream === true ? 'http_sse' : 'http_json' })
    : null;
  if (!candidates.length) {
    const modelUnavailable = model
      && normalizedServiceTier(dispatchPayload?.service_tier) !== 'ultrafast'
      && routingPlan.diagnostics.exclusions.some(({ type, code }) => type === 'codex' && code === 'model_not_supported');
    finalizeGatewayFailure(store, lifecycle, null, {
      errorCode: modelUnavailable ? 'model_not_available' : 'no_compatible_backend',
      responseStatusCode: modelUnavailable ? 403 : 503,
      exclusionReasons: routingPlan.diagnostics.exclusions.map(({ code }) => code)
    });
    if (modelUnavailable) {
      sendJson(res, 403, { error: {
        type: 'permission_error', code: 'model_not_available',
        message: 'Model is not available on any eligible upstream', param: 'model'
      } });
      return;
    }
    return sendRoutingError(res, store, req, 'No compatible backend is available', 'no_compatible_backend');
  }
  if (nativeIdentity) req.nativeTurnLease = beginNativeTurn(store, nativeIdentity, payload, store.get(candidates[0].id));
  if (req.nativeTurnLease) await store.flushDurability();
  const dispatched = await dispatchCandidates({ store, candidates, sourcePath, payload: dispatchPayload, req, res, path, codexPayload, fetchImpl, lifecycle, upstreamDeadlines, logger, modelCatalog, codexHostHealth, claudeConfig, codexOptions });
  if (!dispatched) {
    finalizeGatewayFailure(store, lifecycle, null, { errorCode: 'upstream_request_failed', responseStatusCode: 502 });
    return sendFailure(res);
  }
  const { upstream, attemptId, startedAt, response, collected: dispatchedCollection, admission, hostBlocked, pacingError, failureCode, nativeRateLimit, claudeToolAliases: dispatchedToolAliases, claudeModelAlias: dispatchedModelAlias, claudeDiagnosticsState: dispatchedDiagnosticsState, codexMultiAgentOptimized } = dispatched;
  if (response.ok) bindNativeTurnUpstream(req.nativeTurnLease, store.get(upstream.id));
  if (pacingError) {
    finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: `local_pacing_${pacingError.code}`, responseStatusCode: 429 });
    const failure = pacingUnavailable(pacingError);
    sendJson(res, failure.status, failure.body, failure.headers);
    return;
  }
  if (hostBlocked) {
    finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: 'codex_host_unavailable', responseStatusCode: 503 });
    const failure = codexHostUnavailable(response.headers.get('retry-after'));
    sendJson(res, failure.status, failure.body, failure.headers);
    return;
  }
  if (response.ok && sessionId && req.proxyAuth?.kind !== 'personal_share' && !store.sessionUpstream(sessionId, authScopeId, accounting.apiKeyId)) {
    store.pinSession(sessionId, upstream.id, authScopeId, accounting.apiKeyId);
  }
  const recoverClaudeSession = sessionId && isAutomaticClaudeRoute(req, sourcePath) && upstream.type === 'claude'
    ? () => {
      try {
        const previousId = store.sessionUpstream(sessionId, authScopeId, accounting.apiKeyId);
        if (previousId && store.get(previousId, authScopeId)?.type === 'compass') {
          store.pinSession(sessionId, upstream.id, authScopeId, accounting.apiKeyId);
        }
      } catch {
        // Session affinity must not replace a completed provider response.
      }
    }
    : null;
  const responseOptions = {
    relayTurnState: isBackendMetadataRoute(path),
    nativeResponseControls: isBackendResponsesRoute(path)
  };
  const modelsEtag = isBackendResponsesRoute(path) ? projectCodexCatalog(
    req.proxyAuth?.kind === 'share_session' ? modelCatalog.scopedAccountCatalog(req.proxyAuth.upstreamId, authScopeId)
      : req.proxyAuth?.kind === 'personal_share' ? modelCatalog.scopedAccountsCatalog(personalShareSessions(req).map(({ upstreamId }) => upstreamId), authScopeId)
        : modelCatalog.snapshot(authScopeId), header(req, 'user-agent'))?.etag : null;
  if (modelsEtag) responseOptions.modelsEtag = modelsEtag;

  if (!response.ok) {
    finishNativeTurn(req.nativeTurnLease, 'failed');
    const errorBytes = await readBoundedResponse(response, 1024 * 1024, upstreamDeadlines);
    const errorBody = parseJson(errorBytes);
    const policyError = policyErrorForRoute(errorBytes, path, sourcePath);
    const outcome = classifyHttpResponse(response, errorBody, {
      allowMisalignmentPolicy: policyRoute(path, sourcePath),
      upstreamType: upstream.type,
      quotaSource: upstream.quotaSource
    });
    const resolvedErrorCode = policyError?.code || failureCode || gatewayOutcomeCode(outcome);
    finalizeGatewayFailure(store, lifecycle, attemptId, {
      errorCode: resolvedErrorCode,
      responseStatusCode: response.status
    });
    const validAnthropic = response.status >= 400 && response.status < 500 && ['compass', 'claude'].includes(upstream.type) && CLAUDE_MESSAGES_PATHS.has(sourcePath) && validAnthropicError(errorBytes);
    const callerDiag = response.status >= 400 && response.status < 500
      ? classifyCallerErrorCategory(errorBody, errorBytes, path)
      : null;
    const callerError = validAnthropic
      ? null
      : publicCallerError(response, errorBytes, path, sourcePath, { allowGenericBadRequest: outcome.class === 'caller' });
    const modelUnavailable = failureCode === 'upstream_model_unavailable' || outcome.modelNotFound;
    let publicStatus = 502;
    if (policyError) {
      publicStatus = response.status;
      sendJson(res, response.status, { error: policyError });
    } else if (validAnthropic) {
      publicStatus = response.status;
      writeResponse(res, response, errorBytes, responseOptions);
    } else if (callerError) {
      publicStatus = callerError.status;
      sendJson(res, callerError.status, callerError.body || { error: callerError.error });
    } else if (response.status === 429) {
      publicStatus = 429;
      sendJson(res, 429, { error: nativeRateLimit || nativeRateLimitError(errorBytes, path) }, retryAfterHeader(response));
    } else if (response.status === 403 && outcome.class === 'caller'
      && (upstream.type === 'codex' || (upstream.type === 'compass' && errorBody && typeof errorBody === 'object' && !Array.isArray(errorBody)))) {
      publicStatus = 403;
      sendJson(res, 403, { error: {
        type: 'permission_error', code: 'upstream_permission_denied',
        message: 'Upstream denied access to this request', param: null
      } });
    } else if (modelUnavailable) {
      publicStatus = 404;
      sendJson(res, 404, { error: {
        type: 'invalid_request_error', code: 'model_not_found',
        message: 'The requested model is not available on any eligible upstream', param: 'model'
      } });
    } else {
      sendFailure(res, retryAfterHeader(response));
    }
    logUpstreamHttpFailure(logger, {
      upstream,
      path: sourcePath,
      model: dispatchPayload?.model,
      upstreamStatus: response.status,
      publicStatus,
      outcome,
      callerDiag,
      errorCode: resolvedErrorCode
    });
    return;
  }
  const collectBody = async (collect) => {
    try {
      return await collect();
    } catch (error) {
      const cancelled = req.aborted || res.destroyed;
      if (admission) store.settleUpstreamAttempt(upstream.id, admission, classifyTransportError(error, { clientCancelled: cancelled }));
      releaseShareRequest(req, attemptId, cancelled ? 'downstream_closed' : 'upstream_response_failed');
      finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: cancelled ? 'downstream_closed' : 'upstream_response_failed', responseStatusCode: 502 });
      void response.body?.cancel(error).catch(() => {});
      throw error;
    }
  };
  if (standaloneSearch) {
    const result = await collectBody(async () => parseJson(await readResponseBytes(response, 16 * 1024 * 1024, upstreamDeadlines)));
    if (!validCodexSearchResult(result) || isEventStream(response)) {
      if (admission) store.settleUpstreamAttempt(upstream.id, admission, { class: 'transient', retryable: true });
      settleFailedAttempt(req, store, upstream, attemptId, startedAt, result, payload, 'invalid_upstream_response');
      finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: 'invalid_upstream_response', responseStatusCode: 502 });
      return sendJson(res, 502, { error: { type: 'server_error', code: 'invalid_upstream_response', message: 'Upstream returned an invalid standalone search result', param: null } });
    }
    if (admission) store.settleUpstreamAttempt(upstream.id, admission, { class: 'success', retryable: false });
    settleUsage(store, upstream, attemptId, startedAt, result, payload, accounting, lifecycle, response.status);
    try {
      if (req.proxyAuth?.kind === 'personal_share') {
        selectPersonalShareSession(req, upstream.id, { affinityId: req.codexSearchAffinity, allowReselect: true });
      } else {
        store.pinSession(req.codexSearchAffinity, upstream.id, authScopeId, accounting.apiKeyId);
      }
    } catch {
      // Affinity must not replace a completed provider response.
    }
    return sendJson(res, response.status, result);
  }
  if (compactionBridge || v2Compaction && isEventStream(response)) {
    const compactResult = await collectBody(async () => v2Compaction && isEventStream(response)
      ? collectV2CompactionResponse(response, upstreamDeadlines)
      : parseJson(await readResponseBytes(response, 16 * 1024 * 1024, upstreamDeadlines)));
    if (compactResult?.quotaFailure) {
      const quotaCode = typeof compactResult.quotaCode === 'string' && COMPACTION_QUOTA_CODES.has(compactResult.quotaCode)
        ? compactResult.quotaCode : 'insufficient_quota';
      const clientCode = path === '/v1/responses' ? 'insufficient_quota' : quotaCode;
      if (admission) store.settleUpstreamAttempt(upstream.id, admission, { class: 'quota', retryable: false, errorCode: quotaCode });
      settleFailedAttempt(req, store, upstream, attemptId, startedAt, compactResult, dispatchPayload, quotaCode, 429);
      finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: quotaCode, responseStatusCode: 429 });
      sendJson(res, 429, { error: { type: clientCode === 'insufficient_quota' ? 'insufficient_quota' : 'rate_limit_error', code: clientCode, message: 'Upstream rejected the compact request', param: null } });
      return;
    }
    const compact = compactionBridgeResult(compactResult, path === '/v1/responses');
    if (!compact) {
      if (admission) store.settleUpstreamAttempt(upstream.id, admission, { class: 'transient', retryable: true });
      settleFailedAttempt(req, store, upstream, attemptId, startedAt, compactResult, dispatchPayload, 'invalid_compaction_response', 502);
      finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: 'invalid_compaction_response', responseStatusCode: 502 });
      sendJson(res, 502, { error: { type: 'server_error', code: 'invalid_compaction_response', message: 'Upstream compact response did not include encrypted compaction content', param: null } });
      return;
    }
    if (admission) store.settleUpstreamAttempt(upstream.id, admission, { class: 'success', retryable: false });
    settleUsage(store, upstream, attemptId, startedAt, compactResult, dispatchPayload, accounting, lifecycle, response.status);
    if (path === '/v1/responses' && payload.stream !== true) {
      sendJson(res, 200, compact.response);
    } else {
      res.writeHead(200, responseHeaders(response, 'text/event-stream', responseOptions));
      res.end(compact.sse);
    }
    return;
  }
  const publicCodex = upstream.type === 'codex' && (path === '/v1/responses' || sourcePath === '/v1/chat/completions');
  if (publicCodex && payload.stream !== true) {
    const collected = dispatchedCollection;
    settleUsage(store, upstream, attemptId, startedAt, collected, payload, accounting, lifecycle, response.status);
    if (path === '/v1/responses') learnResponsePin(store, collected, upstream.id, authScopeId, accounting.apiKeyId, req);
    const restored = restoreCodexMultiAgentResponse(collected, codexMultiAgentOptimized);
    const output = sourcePath === '/v1/chat/completions' ? responsesToChat(restored, payload) : restoreToolCallNamespaces({ object: 'response', ...restored }, toolNamespaces(codexPayload.tools));
    sendJson(res, 200, output);
    return;
  }
  if (isEventStream(response) || upstream.type === 'codex' && payload.stream === true) {
    await streamResponse({
      response, res, sourcePath,
      transformChat: upstream.type === 'codex' && sourcePath === '/v1/chat/completions',
      hideChatUsage: upstream.type === 'compass' && sourcePath === '/v1/chat/completions' && payload?.stream_options?.include_usage !== true,
      sanitizePublicResponses: upstream.type === 'codex' && path === '/v1/responses',
      publicResponsesNamespaces: path === '/v1/responses' ? toolNamespaces(codexPayload.tools) : undefined,
      store, upstream, attemptId, startedAt, payload: dispatchPayload, accounting, lifecycle,
      responseStatusCode: response.status,
      responseOptions: { ...responseOptions, modelsEtag },
      upstreamDeadlines,
      admission,
      claudeDiagnosticsState: dispatchedDiagnosticsState,
      nativeMisalignmentDetails: isBackendResponsesRoute(path),
      restoreCodexMultiAgent: codexMultiAgentOptimized,
      claudeToolAliases: dispatchedToolAliases,
      claudeModelAlias: dispatchedModelAlias,
      onSuccessfulCompletion: recoverClaudeSession,
      onSuccessfulTerminal: path === '/v1/responses' ? (terminalResponse) => learnResponsePin(store, terminalResponse, upstream.id, authScopeId, accounting.apiKeyId, req) : null,
      logger,
      nativeTurnLease: req.nativeTurnLease
    });
    return;
  }

  const bytes = await collectBody(() => readResponseBytes(response, 16 * 1024 * 1024, upstreamDeadlines));
  if (upstream.type === 'claude') commitClaudeDiagnostics(dispatchedDiagnosticsState, parseJson(bytes)?.id);
  let output = bytes;
  if (upstream.type === 'claude' && (dispatchedToolAliases?.size || dispatchedModelAlias?.forceMapping)) {
    try {
      const parsed = restoreClaudeModelAlias(
        restoreClaudeToolAliases(JSON.parse(bytes.toString('utf8')), dispatchedToolAliases),
        dispatchedModelAlias
      );
      output = Buffer.from(JSON.stringify(parsed));
    } catch {
      // Preserve an unexpected successful upstream body rather than inventing a response.
    }
  }
  if (upstream.type === 'codex' && codexMultiAgentOptimized) {
    try {
      output = Buffer.from(JSON.stringify(restoreCodexMultiAgentResponse(JSON.parse(bytes.toString('utf8')), true)));
    } catch {
      // Preserve an unexpected successful upstream body rather than inventing a response.
    }
  }
  if (upstream.type === 'codex' && sourcePath === '/v1/chat/completions') {
    try {
      output = Buffer.from(JSON.stringify(responsesToChat(JSON.parse(bytes.toString('utf8')), payload)));
    } catch {
      // Preserve an unexpected successful upstream body rather than inventing an error.
    }
  }
  const terminalBody = parseJson(bytes);
  if (upstream.type === 'codex' && (terminalBody?.status === 'failed' || terminalBody?.error || failedIncompleteResponse({
    type: terminalBody?.status === 'incomplete' ? 'response.incomplete' : '',
    response: terminalBody
  }))) {
    if (admission) store.settleUpstreamAttempt(upstream.id, admission, classifySseEvent({ type: terminalBody?.status === 'failed' || terminalBody?.error ? 'response.failed' : 'response.incomplete', response: terminalBody }));
    settleFailedAttempt(req, store, upstream, attemptId, startedAt, terminalBody, payload, 'upstream_response_failed', 502);
    finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: 'upstream_response_failed', responseStatusCode: response.status });
    sendFailure(res);
    return;
  }
  if (admission) store.settleUpstreamAttempt(upstream.id, admission, { class: 'success', retryable: false });
  recoverClaudeSession?.();
  settleUsage(store, upstream, attemptId, startedAt, terminalBody, dispatchPayload, accounting, lifecycle, response.status);
  const nativeLease = req.nativeTurnLease;
  if (nativeLease) {
    nativeWriteStarted(nativeLease);
    await new Promise((resolve, reject) => {
      const cleanup = () => { res.off('close', closed); res.off('finish', delivered); };
      const closed = () => { cleanup(); reject(new Error('Downstream closed during response')); };
      const delivered = () => {
        cleanup();
        nativeEventWritten(nativeLease, { type: 'response.created' });
        for (const item of Array.isArray(terminalBody?.output) ? terminalBody.output : []) {
          nativeWriteStarted(nativeLease);
          nativeEventWritten(nativeLease, { type: 'response.output_item.done', item });
        }
        finishNativeTurn(nativeLease, 'succeeded');
        resolve();
      };
      res.once('close', closed);
      res.once('finish', delivered);
      writeResponse(res, response, output, responseOptions);
    });
  } else writeResponse(res, response, output, responseOptions);
}

export async function testUpstreamConnection({
  store,
  upstreamId,
  req,
  res,
  fetchImpl = globalThis.fetch,
  upstreamDeadlines = {},
  logger = null,
  codexHostHealth = codexHostHealthForStore(store),
  proxyAuth = null,
  sharingStore = null,
  allowUnavailableCandidate = true,
  claudeConfig = null
}) {
  const upstream = store.get(upstreamId);
  if (!upstream) throw new HttpError(404, 'not_found', 'Upstream not found');
  const modelCatalog = modelCatalogForStore(store);
  const model = await connectionTestModel(store, upstream, modelCatalog, {
    fetchImpl,
    upstreamDeadlines,
    codexHostHealth
  });
  if (!model) throw new HttpError(409, 'connection_test_model_unavailable', 'No compatible model is available for this upstream');

  const path = ['compass', 'claude'].includes(upstream.type) ? '/v1/messages' : '/v1/responses';
  const payload = ['compass', 'claude'].includes(upstream.type)
    ? {
        model,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'What is the current time?' }],
        stream: false
      }
    : {
        model,
        input: 'What is the current time?',
        max_output_tokens: 64,
        stream: false
      };
  const probeReq = connectionTestRequest(req, upstreamId, {
    proxyAuth,
    sharingStore,
    upstreamStore: store
  });
  let codexPayload = payload;
  if (upstream.type === 'codex') codexPayload = adaptResponsesRequest(payload);
  const started = Date.now();
  const dispatched = await dispatchCandidates({
    store,
    candidates: [upstream],
    sourcePath: path,
    payload,
    req: probeReq,
    res,
    path,
    codexPayload,
    fetchImpl,
    upstreamDeadlines,
    logger,
    modelCatalog,
    codexHostHealth,
    allowUnavailableCandidate,
    claudeConfig
  });
  if (!dispatched?.response?.ok) {
    throw new HttpError(502, 'connection_test_failed', connectionTestFailureMessage(dispatched?.response?.status));
  }

  let body;
  try {
    if (upstream.type === 'codex') {
      body = dispatched.collected;
      if (!validCodexConnectionTestResponse(body)) {
        throw new HttpError(502, 'connection_test_failed', 'Connection test returned an invalid Codex response');
      }
    } else {
      body = parseJson(await readResponseBytes(dispatched.response, 2 * 1024 * 1024, upstreamDeadlines));
      if (!validCompassConnectionTestResponse(body)) {
        throw new HttpError(502, 'connection_test_failed', `Connection test returned an invalid ${upstream.type === 'claude' ? 'Claude' : 'Compass'} response`);
      }
    }
    if (dispatched.admission) store.settleUpstreamAttempt(upstream.id, dispatched.admission, { class: 'success', retryable: false });
  } catch (error) {
    if (dispatched.admission) store.settleUpstreamAttempt(upstream.id, dispatched.admission, classifyTransportError(error, { clientCancelled: req.aborted || res.destroyed }));
    releaseShareRequest(probeReq, dispatched.attemptId, 'connection_test_failed');
    throw error;
  }
  settleUsage(
    store,
    dispatched.upstream,
    dispatched.attemptId,
    dispatched.startedAt,
    body,
    payload,
    requestAccounting(probeReq),
    null,
    dispatched.response.status
  );
  const answer = connectionTestAnswer(body);
  return {
    ok: true,
    upstreamId,
    type: upstream.type,
    endpoint: path,
    model,
    ...(answer ? { answer } : {}),
    latencyMs: Math.max(0, Date.now() - started)
  };
}

function connectionTestAnswer(body) {
  if (typeof body?.output_text === 'string' && body.output_text.trim()) return normalizeConnectionTestAnswer(body.output_text);
  const texts = [];
  const collect = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (typeof block?.text === 'string' && block.text.trim()) texts.push(block.text);
      if (Array.isArray(block?.content)) collect(block.content);
    }
  };
  collect(body?.content);
  collect(body?.output);
  for (const choice of body?.choices || []) {
    if (typeof choice?.message?.content === 'string') texts.push(choice.message.content);
  }
  return normalizeConnectionTestAnswer(texts.join(' '));
}

function normalizeConnectionTestAnswer(value) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 300) || null;
}

async function connectionTestModel(store, upstream, modelCatalog, options) {
  let models;
  if (upstream.type === 'codex') {
    const discovered = await modelCatalog.discoverAccount(upstream.id, options);
    models = discovered?.models?.map(({ id }) => id);
    if (!models?.length && !discovered?.authoritative) {
      models = modelCatalog.scopedAccountCatalog(upstream.id, DEFAULT_SCOPE_ID)?.publicModels
        ?.filter(({ owned_by: owner }) => owner === 'codex')
        .map(({ id }) => id);
    }
  } else {
    models = STATIC_MODEL_CATALOG
      .filter(({ owned_by: owner, id }) => owner === 'compass' && !COMPASS_DEEPSEEK_MODELS.includes(id))
      .map(({ id }) => id);
  }
  return cheapestPricedModel(models || []);
}

function connectionTestRequest(req, upstreamId, { proxyAuth, sharingStore, upstreamStore }) {
  const probe = Object.create(req || null);
  probe.headers = {
    ...(req?.headers || {}),
    'x-upstream-id': upstreamId
  };
  probe.proxyAuth = proxyAuth || { scopeId: DEFAULT_SCOPE_ID };
  probe.sharingStore = sharingStore;
  probe.upstreamStore = upstreamStore;
  return probe;
}

function connectionTestFailureMessage(status) {
  if (status === 401 || status === 403) return 'Connection test failed because the upstream credentials were rejected';
  if (status === 429) return 'Connection test was rate limited';
  if (status === 503) return 'Connection test could not reach a compatible provider backend';
  return 'Connection test failed';
}

function validCodexConnectionTestResponse(body) {
  return Boolean(body)
    && typeof body === 'object'
    && !Array.isArray(body)
    && typeof body.id === 'string'
    && body.status !== 'failed'
    && !body.error;
}

function validCompassConnectionTestResponse(body) {
  return Boolean(body)
    && typeof body === 'object'
    && !Array.isArray(body)
    && typeof body.id === 'string'
    && Array.isArray(body.content)
    && !body.error;
}

function isBackendResponsesRoute(path) {
  return path === '/backend-api/codex/responses' || path === '/backend-api/codex/v1/responses';
}

function isBackendMetadataRoute(path) {
  return isBackendResponsesRoute(path) || path === '/backend-api/codex/responses/compact' || path === '/backend-api/codex/v1/responses/compact';
}

function normalizeProxyPath(path) {
  if (path === '/backend-api/codex/responses' || path === '/backend-api/codex/v1/responses') return '/v1/responses';
  if (path === '/backend-api/codex/responses/compact' || path === '/backend-api/codex/v1/responses/compact') return '/v1/responses/compact';
  if (path === '/backend-api/codex/v1/chat/completions') return '/v1/chat/completions';
  return path;
}

function prepareCompactionTriggerBridge(path, payload) {
  const publicResponses = path === '/v1/responses';
  if ((!isBackendResponsesRoute(path) || payload?.stream !== true) && !publicResponses || !Array.isArray(payload?.input)) return null;
  const triggerIndexes = payload.input.flatMap((item, index) => plainObject(item) && item.type === 'compaction_trigger' ? [index] : []);
  if (!triggerIndexes.length) return null;
  const singletonTrigger = !publicResponses && payload.input.length === 1 && triggerIndexes[0] === 0;
  if (!singletonTrigger && (triggerIndexes.length !== 1 || triggerIndexes[0] !== payload.input.length - 1 || !visibleCompactionInput(payload.input.slice(0, -1)))) {
    return { error: { message: 'compaction_trigger must be the final input item and must follow visible input', param: 'input' } };
  }
  if (Object.hasOwn(payload, 'tools') && !Array.isArray(payload.tools)) return { error: { message: 'tools must be an array', param: 'tools' } };
  if (Object.hasOwn(payload, 'parallel_tool_calls') && typeof payload.parallel_tool_calls !== 'boolean') {
    return { error: { message: 'parallel_tool_calls must be a boolean', param: 'parallel_tool_calls' } };
  }
  if (Object.hasOwn(payload, 'text') && !plainObject(payload.text)) return { error: { message: 'text must be an object', param: 'text' } };
  const projected = Object.fromEntries(Object.entries(payload).filter(([key]) => COMPACT_PAYLOAD_FIELDS.has(key)));
  if (!Object.hasOwn(projected, 'prompt_cache_key') && Object.hasOwn(payload, 'promptCacheKey')) projected.prompt_cache_key = payload.promptCacheKey;
  projected.input = publicResponses ? payload.input : payload.input.slice(0, -1);
  return { payload: projected, publicResponses };
}

function visibleCompactionInput(input) {
  return input.some((item) => {
    if (typeof item === 'string') return item.trim().length > 0;
    if (!plainObject(item) || item.type === 'reasoning' || item.type === 'compaction_trigger') return false;
    if (visibleCompactionContent(item.content) || visibleCompactionContent(item.output)) return true;
    return typeof item.text === 'string' && item.text.trim().length > 0;
  });
}

function visibleCompactionContent(content) {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (typeof part === 'string') return part.trim().length > 0;
    if (!plainObject(part)) return false;
    if (['input_text', 'text', 'output_text'].includes(part.type)) return typeof part.text === 'string' && part.text.trim().length > 0;
    if (part.type === 'input_image') return cleanString(part.image_url) !== null || cleanString(part.file_id) !== null;
    if (part.type === 'input_audio') return cleanString(part.audio_url) !== null;
    if (part.type === 'input_file') return cleanString(part.file_id) !== null;
    return false;
  });
}

function v2CompactionRequest(req) {
  try {
    return JSON.parse(header(req, 'x-codex-turn-metadata'))?.compaction?.implementation === 'responses_compaction_v2';
  } catch {
    return false;
  }
}

async function collectV2CompactionResponse(response, upstreamDeadlines) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let parser = createSseParserState();
  let item = null;
  let terminal = null;
  let quotaFailure = false;
  let invalid = false;
  let usage = null;
  const failed = () => ({ [COLLECTED_USAGE]: usage });
  const collect = (block) => {
    const { kind, event } = decodeSseBlock(block);
    if (!hasSseData(block)) {
      if (block.split(/\r?\n/).some((line) => line.trim() && !line.startsWith(':'))) invalid = true;
      return;
    }
    if (kind !== 'event') { invalid = true; return; }
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    const rawEvent = parseJson(Buffer.from(data));
    if (!plainObject(rawEvent) || typeof rawEvent.type !== 'string') { invalid = true; return; }
    if (terminal || quotaFailure) { invalid = true; return; }
    usage = mergeUsage(usage, extractUsage(event));
    const namedEvent = block.split(/\r?\n/).find((line) => line.startsWith('event:'))?.slice(6).trim();
    if (namedEvent && namedEvent !== event.type) { invalid = true; return; }
    if (event.type === 'response.output_item.done' && plainObject(event.item) && ['compaction', 'compaction_summary'].includes(event.item.type) && !item) item = event.item;
    if (event.type === 'response.completed' && plainObject(event.response)) terminal = event.response;
    else if (['response.failed', 'error'].includes(event.type) && COMPACTION_QUOTA_CODES.has(event.response?.error?.code || event.error?.code || event.code)) {
      quotaFailure = event.response?.error?.code || event.error?.code || event.code;
    } else if (event.type === 'response.incomplete' && COMPACTION_QUOTA_CODES.has(event.response?.incomplete_details?.reason || event.incomplete_details?.reason)) {
      quotaFailure = event.response?.incomplete_details?.reason || event.incomplete_details?.reason;
    } else if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) invalid = true;
  };
  try {
    while (true) {
      const { done, value } = await readWithIdleDeadline(reader, upstreamDeadlines);
      const result = consumeSseChunk(parser, done ? decoder.decode() : decoder.decode(value, { stream: true }));
      parser = result.state;
      if (result.overflow) return failed();
      for (const block of result.blocks) collect(block);
      if (done) break;
    }
    const pending = pendingSseBlock(parser);
    if (pending.trim()) collect(pending);
  } catch {
    return failed();
  } finally {
    void reader.cancel('Compaction collection finished').catch(() => {});
    reader.releaseLock();
  }
  if (invalid) return failed();
  if (quotaFailure) return { quotaFailure: true, quotaCode: quotaFailure, [COLLECTED_USAGE]: usage };
  if (!terminal) return failed();
  return { ...terminal, output: item ? [item] : terminal.output, [COLLECTED_USAGE]: usage };
}

function compactionBridgeResult(decoded, publicResponses = false) {
  if (!plainObject(decoded)) return null;
  const sources = Array.isArray(decoded.output) ? decoded.output : [];
  const validContent = (item) => publicResponses ? cleanString(item?.encrypted_content) : typeof item?.encrypted_content === 'string';
  let source = publicResponses
    ? sources.find((item) => plainObject(item) && ['compaction', 'compaction_summary'].includes(item.type))
    : sources.find((item) => plainObject(item) && ['compaction', 'compaction_summary'].includes(item.type) && validContent(item));
  if (source && !validContent(source)) return null;
  if (!source && plainObject(decoded.compaction_summary) && validContent(decoded.compaction_summary)) source = decoded.compaction_summary;
  if (!source) return null;
  const item = {
    type: 'compaction',
    encrypted_content: source.encrypted_content,
    ...(publicResponses
      ? source.id === null || typeof source.id === 'string' ? { id: source.id } : {}
      : typeof source.id === 'string' ? { id: source.id } : {}),
    ...(!publicResponses && typeof source.internal_chat_message_metadata_passthrough?.turn_id === 'string'
      ? { internal_chat_message_metadata_passthrough: { turn_id: source.internal_chat_message_metadata_passthrough.turn_id } }
      : {})
  };
  const response = {
    id: typeof decoded.id === 'string' ? decoded.id : 'resp_compaction',
    ...(publicResponses ? { object: 'response' } : {}),
    status: 'completed',
    output: [item],
    ...(plainObject(decoded.usage) ? { usage: decoded.usage } : {})
  };
  const sse = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
  return { item, response, sse };
}

function chooseUpstreams(store, req, path, payload, originalPath = path, modelCatalog = modelCatalogForStore(store)) {
  return chooseUpstreamPlan(store, req, path, payload, originalPath, modelCatalog).candidates;
}

function chooseUpstreamPlan(store, req, path, payload, originalPath = path, modelCatalog = modelCatalogForStore(store)) {
  const scopeId = requestScopeId(req);
  const sessionId = path === CODEX_SEARCH_PATH ? req.codexSearchAffinity : sessionAffinity(req);
  const apiKeyId = requestAccounting(req).apiKeyId;
  const personalKey = req.proxyAuth?.kind === 'personal_share';
  const personalSessions = personalShareSessions(req, { sessionId, responseId: originalPath === '/v1/responses' ? payload?.previous_response_id : '' });
  if (personalKey) req.personalShareSessions = personalSessions;
  const sharedUpstreamId = req.proxyAuth?.kind === 'share_session' ? req.proxyAuth.upstreamId : '';
  const pinnedId = sharedUpstreamId || (personalKey ? '' : store.sessionUpstream(sessionId, scopeId, apiKeyId));
  const rotationUpstreamId = personalKey || path === CODEX_SEARCH_PATH ? null : store.sessionRotationUpstream(sessionId, scopeId, apiKeyId);
  const headerRequestedId = header(req, 'x-upstream-id');
  const requestedId = sharedUpstreamId || headerRequestedId;
  const requestedType = header(req, 'x-upstream-type');
  const responsePinnedId = !personalKey && originalPath === '/v1/responses'
    ? store.responseUpstream(payload?.previous_response_id, scopeId, apiKeyId)
    : null;
  const model = typeof payload?.model === 'string' ? payload.model.toLowerCase() : '';
  const nativeCodex = originalPath.startsWith('/backend-api/codex/');
  const ultrafast = normalizedServiceTier(payload?.service_tier) === 'ultrafast';
  const preferredType = CLAUDE_MESSAGES_PATHS.has(path) ? (requestedType || 'claude') : path === '/v1/responses/compact' || nativeCodex || ultrafast ? 'codex' : model.startsWith('claude-') ? 'compass' : 'codex';
  if (personalKey && (headerRequestedId || requestedType)) {
    return { candidates: [], diagnostics: { exclusions: [{ code: 'personal_key_upstream_conflict' }] } };
  }
  if (sharedUpstreamId && (headerRequestedId && headerRequestedId !== sharedUpstreamId
    || requestedType && store.get(sharedUpstreamId, scopeId)?.type !== requestedType
    || responsePinnedId && responsePinnedId !== sharedUpstreamId)) {
    return { candidates: [], diagnostics: { exclusions: [{ code: 'share_session_upstream_conflict' }] } };
  }
  if (responsePinnedId && (requestedId && requestedId !== responsePinnedId || requestedType && store.get(responsePinnedId, scopeId)?.type !== requestedType)) {
    return { candidates: [], diagnostics: { exclusions: [{ code: 'response_pin_conflict' }] } };
  }
  const candidateIds = personalKey
    ? personalSessions.map((session) => session.upstreamId)
    : (responsePinnedId || requestedId)
      ? [responsePinnedId || requestedId]
      : null;
  const plan = store.candidatePlanDetails({
    affinityId: pinnedId,
    ignoreQuotaCooldown: Boolean(req.ignoreQuotaCooldown),
    pinnedId: responsePinnedId,
    requestedId: responsePinnedId || requestedId, requestedType: responsePinnedId ? '' : requestedType, preferredType,
    requiredType: path === '/v1/responses/compact' || nativeCodex || ultrafast ? 'codex' : '',
    rotateFromId: pinnedId || responsePinnedId || requestedId || requestedType ? '' : rotationUpstreamId,
    candidateIds,
    model,
    modelSupport: (upstreamId, requestedModel, generation) => {
      const supported = modelCatalog.supports(upstreamId, requestedModel, generation);
      if (supported === false) return false;
      return ultrafast
        ? modelCatalog.supportsServiceTier(upstreamId, requestedModel, 'ultrafast', generation)
        : supported;
    },
    scopeId,
    apiKeyId,
    requestSeed: sessionId || header(req, 'idempotency-key') || header(req, 'x-client-request-id') || (req.gatewayRoutingSeed ||= randomUUID()),
    promptCacheKey: payload?.prompt_cache_key,
    requirements: requestRequirements(path, payload),
    allowUnknownQuota: Boolean(req.allowUnknownQuota),
    ignoreSpendingCap: isShareCredential(req.proxyAuth),
    routeClass: payload?.stream === true ? 'proxy_stream' : 'proxy_http'
  });
  // Claude OAuth is currently a native Anthropic Messages adapter. Do not
  // accidentally send OpenAI Chat/Responses payloads to /v1/messages upstreams.
  if (path === '/v1/messages') plan.candidates = plan.candidates.filter((candidate) => candidate.type !== 'codex');
  else if (path === '/v1/messages/count_tokens') plan.candidates = plan.candidates.filter((candidate) => ['claude', 'compass'].includes(candidate.type));
  else plan.candidates = plan.candidates.filter((candidate) => candidate.type !== 'claude');
  // A Compass soft affinity must not outrank the native Claude phase on
  // the next request. Account/type selectors and product share pins stay strict.
  if (isAutomaticClaudeRoute(req, path)) {
    plan.candidates = [
      ...plan.candidates.filter((candidate) => candidate.type === 'claude'),
      ...plan.candidates.filter((candidate) => candidate.type === 'compass')
    ];
  }
  if (!personalKey) return plan;
  const position = new Map(personalSessions.map((session, index) => [session.upstreamId, index]));
  plan.candidates = plan.candidates
    .filter((candidate) => position.has(candidate.id))
    .sort((left, right) => position.get(left.id) - position.get(right.id));
  return plan;
}

function isAutomaticClaudeRoute(req, sourcePath) {
  return CLAUDE_MESSAGES_PATHS.has(sourcePath)
    && !header(req, 'x-upstream-id') && !header(req, 'x-upstream-type')
    && !isShareCredential(req.proxyAuth);
}

export function* gatewayCandidateAttempts(candidates, claudeConfig = null, { claudeFirst = false } = {}) {
  if (claudeFirst) {
    // Finish configured Claude retry rounds before entering the fallback phase.
    for (const type of ['claude', 'compass']) {
      yield* gatewayCandidateAttempts(candidates.filter((candidate) => candidate.type === type), claudeConfig);
    }
    return;
  }
  // Snapshot retry policy, but leave account lookup/admission until each attempt.
  let lastRound = 0;
  let lastIndex = candidates.length - 1;
  const retryLimits = candidates.map((candidate, index) => {
    const limit = claudeRequestRetryLimit(candidate, claudeConfig);
    if (limit > 0 && limit >= lastRound) {
      lastRound = limit;
      lastIndex = index;
    }
    return limit;
  });
  for (let round = 0; round <= lastRound; round += 1) {
    for (let index = 0; index < candidates.length; index += 1) {
      if (retryLimits[index] < round) continue;
      yield { candidate: candidates[index], last: round === lastRound && index === lastIndex };
    }
  }
}

async function dispatchCandidates({ store, candidates, sourcePath, payload, req, res, path, codexPayload, fetchImpl, lifecycle = null, upstreamDeadlines = {}, logger = null, modelCatalog = modelCatalogForStore(store), codexHostHealth = codexHostHealthForStore(store), allowUnavailableCandidate = false, claudeConfig = null, codexOptions = codexGatewayOptions() }) {
  const scope = { model: payload?.model, routeClass: payload?.stream === true ? 'proxy_stream' : 'proxy_http', ignoreQuotaCooldown: Boolean(req.ignoreQuotaCooldown) };
  const scopeId = requestScopeId(req);
  let terminalFailure = null;
  let codexHostBlocked = false;
  const claudeFirst = isAutomaticClaudeRoute(req, sourcePath);
  const enforceSpendingCap = (CLAUDE_MESSAGES_PATHS.has(sourcePath) || path === CODEX_SEARCH_PATH)
    && !isShareCredential(req.proxyAuth) && !allowUnavailableCandidate;
  const attemptsByPhase = new Map();
  for (const { candidate, last } of gatewayCandidateAttempts(candidates, claudeConfig, { claudeFirst })) {
    if (req.aborted || res.destroyed) {
      finalizeGatewayFailure(store, lifecycle, null, { errorCode: 'downstream_closed' });
      throw Object.assign(new Error('Downstream request closed'), { upstreamFailureKind: 'cancelled', statusCode: 502 });
    }
    const phase = claudeFirst ? candidate.type : 'all';
    const candidatesAttempted = attemptsByPhase.get(phase) || 0;
    if (candidatesAttempted >= MAX_GATEWAY_CANDIDATE_ATTEMPTS) {
      if (!claudeFirst) break;
      continue;
    }
    if (!selectPersonalShareSession(req, candidate.id, { affinityId: sessionAffinity(req), allowReselect: true })) continue;
    const upstream = store.get(candidate.id, scopeId);
    if (codexHostBlocked && upstream?.type === 'codex') continue;
    if (enforceSpendingCap && upstream && !spendingEligibility(upstream).eligible) continue;
    let admission = upstream && store.beginUpstreamAttempt(upstream.id, scope);
    if (!upstream || !admission && !allowUnavailableCandidate) continue;
    attemptsByPhase.set(phase, candidatesAttempted + 1);
    const queuePacing = last || candidatesAttempted + 1 === MAX_GATEWAY_CANDIDATE_ATTEMPTS;
    let credentials;
    try {
      credentials = store.credentials(upstream.id);
    } catch (error) {
      store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
      throw error;
    }
    const startedAt = new Date().toISOString();
    const attempt = lifecycle ? store.beginGatewayAttempt(lifecycle.id, upstream.id, startedAt) : { id: randomUUID(), startedAt };
    const attemptId = attempt.id;
    if (!reserveShareRequest(req, attemptId, { model: payload?.model, route: path })) {
      store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
      terminalFailure = {
        upstream,
        attemptId: null,
        startedAt,
        response: new Response(null, { status: 429 }),
        admission: null,
        failureCode: 'share_session_exhausted'
      };
      continue;
    }
    const diagnostics = gatewayDiagnosticsForStore(store);
    let response;
    let collected;
    let request;
    const compatibilityService = compatibilityLearningForStore(store);
    let compatibilityScope = compatibilityFactContext(upstream, sourcePath, payload, req, path);
    let compatibility = compatibilityState(upstream, compatibilityService.activeFact(upstream.id, compatibilityScope), sourcePath);
    const localTokenCount = sourcePath === '/v1/messages/count_tokens'
      && (upstream.type === 'compass' || upstream.type === 'claude' && !isAnthropicClaudeBaseUrl(upstream.baseUrl));
    diagnostics.credentialStarted(attemptId);
    try {
      const refreshed = localTokenCount ? false : await ensureProviderCredentials(upstream, credentials, {
        fetchImpl,
        saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt)
      });
      if (refreshed) {
        store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
        admission = store.beginUpstreamAttempt(upstream.id, scope);
        if (!admission && !allowUnavailableCandidate) {
          releaseShareRequest(req, attemptId, 'no_eligible_backend');
          return { upstream, attemptId, startedAt, response: new Response(null, { status: 503 }) };
        }
        compatibilityScope = compatibilityFactContext(store.get(upstream.id) || upstream, sourcePath, payload, req, path);
        compatibility = compatibilityState(upstream, compatibilityService.activeFact(upstream.id, compatibilityScope), sourcePath);
      }
    } catch (error) {
      logProxyFailure(logger, 'credentials', upstream.id, error);
      releaseShareRequest(req, attemptId, 'upstream_credentials_failed');
      store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
      if (claudeFirst && upstream.type === 'claude') {
        retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'upstream_credentials_failed', responseStatusCode: 502 });
        terminalFailure = { upstream, attemptId: null, startedAt, response: new Response(null, { status: 502 }), admission: null, failureCode: 'upstream_credentials_failed' };
        continue;
      }
      return { upstream, attemptId, startedAt, response: new Response(null, { status: 502 }) };
    } finally {
      diagnostics.credentialPrepared(attemptId);
    }
    try {
      if (localTokenCount && enforceSpendingCap) assertUpstreamSpendingCap(store, upstream.id);
      if (!localTokenCount) await ensureClaudeCredentialIdentity({ upstream, credentials, store, fetchImpl });
      request = localTokenCount && upstream.type === 'compass'
        ? { body: prepareClaudeLocalCountTokensBody({ body: payload }) }
        : buildRequest(upstream, sourcePath, payload, req, credentials, path, codexPayload, compatibility, claudeConfig, store, codexOptions);
      response = localTokenCount
        ? new Response(JSON.stringify({ input_tokens: await countClaudeInputTokensAsync(request.body) }), { status: 200, headers: { 'content-type': 'application/json' } })
        : await requestUpstream(request, fetchImpl, { req, res }, upstreamDeadlines, upstream.type === 'codex' ? codexHostHealth : null, {
          store,
          upstreamId: upstream.id,
          model: payload?.model,
          queue: queuePacing,
          enforceSpendingCap,
          attemptId
        });
      persistResponseCookies(response, upstream, credentials, store);
      let authenticationUsage = null;
      let authenticationBody = null;
      if ([401, 403].includes(response.status) && ['codex', 'claude'].includes(upstream.type) && credentials.refreshToken) {
        const rejected = await collectRejectedResponse(response, upstreamDeadlines);
        response = rejected.response;
        authenticationBody = rejected.bytes;
        authenticationUsage = extractUsage(parseJson(rejected.bytes));
      }
      let authenticationRetried = false;
      const initialPolicyFailure = policyRoute(path, sourcePath) && [400, 403].includes(response.status)
        ? misalignmentPolicyFailure(parseJson(await readBoundedResponse(response.clone(), 1024 * 1024, upstreamDeadlines)))
        : null;
      const initialCodexDenial = response.status === 403 && upstream.type === 'codex'
        ? classifyHttpResponse(response, parseJson(await readBoundedResponse(response.clone(), 1024 * 1024, upstreamDeadlines)), { upstreamType: 'codex' })
        : null;
      if ((response.status === 401 || response.status === 403) && !terminalRuntimeAuthDenial(response, authenticationBody) && !hasMeasuredUsage(authenticationUsage) && !initialPolicyFailure
        && (!initialCodexDenial || initialCodexDenial.class === 'credential')
        && ['codex', 'claude'].includes(upstream.type) && credentials.refreshToken) {
        try {
          const refreshed = await refreshProviderCredentials(upstream, credentials, {
            fetchImpl,
            saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt)
          });
          if (refreshed) {
            store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
            admission = store.beginUpstreamAttempt(upstream.id, scope);
            if (!admission && !allowUnavailableCandidate) {
              releaseShareRequest(req, attemptId, 'no_eligible_backend');
              return { upstream, attemptId, startedAt, response: new Response(null, { status: 503 }) };
            }
            compatibilityScope = compatibilityFactContext(store.get(upstream.id) || upstream, sourcePath, payload, req, path);
            compatibility = compatibilityState(upstream, compatibilityService.activeFact(upstream.id, compatibilityScope), sourcePath);
          }
          await ensureClaudeCredentialIdentity({ upstream, credentials, store, fetchImpl });
          void response.body?.cancel('Retrying with refreshed credentials').catch(() => {});
          request = buildRequest(upstream, sourcePath, payload, req, credentials, path, codexPayload, compatibility, claudeConfig, store, codexOptions);
          response = await requestUpstream(request, fetchImpl, { req, res }, upstreamDeadlines, upstream.type === 'codex' ? codexHostHealth : null, {
            store,
            upstreamId: upstream.id,
            model: payload?.model,
            queue: queuePacing,
            enforceSpendingCap,
            attemptId
          });
          persistResponseCookies(response, upstream, credentials, store);
          authenticationRetried = true;
        } catch (error) {
          if (error?.upstreamSpendingChanged) throw error;
          store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
          releaseShareRequest(req, attemptId, 'upstream_authentication_failed');
          if (claudeFirst && upstream.type === 'claude') {
            retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'upstream_authentication_failed', responseStatusCode: response.status });
            void response.body?.cancel('Trying another eligible upstream').catch(() => {});
            terminalFailure = { upstream, attemptId: null, startedAt, response: new Response(null, { status: response.status }), admission: null };
            continue;
          }
          return { upstream, attemptId, startedAt, response, admission: null };
        }
      }
      let inspectedSse = null;
      for (let retries = 0; retries < COMPATIBILITY_RETRY_LIMIT; retries += 1) {
        if (response.ok && path !== CODEX_SEARCH_PATH && isEventStream(response)) {
          inspectedSse = await inspectInitialSseEvent(response, upstreamDeadlines, () => diagnostics.firstSseEvent(attemptId), {
            native: upstream.type === 'codex' && path.startsWith('/backend-api/codex/'),
            bootstrap: codexOptions.streamBootstrapBuffering && upstream.type === 'codex' && path === '/v1/responses' && payload?.stream === true,
            maxBytes: codexOptions.streamBootstrapBytes,
            maxEvents: codexOptions.streamBootstrapEvents,
            timeoutMs: codexOptions.streamBootstrapTimeoutMs
          });
          response = inspectedSse.response;
        }
        const compatibilityResponse = ['error', 'response.failed'].includes(inspectedSse?.firstEvent?.type)
          ? new Response(JSON.stringify(inspectedSse.firstEvent), { status: 400, headers: { 'content-type': 'application/json' } })
          : response;
        const learned = await compatibilityFallback(compatibilityResponse, upstream, sourcePath, payload, request, compatibility, upstreamDeadlines);
        if (!learned) break;
        const feature = compatibilityEvidenceFeature(compatibility, learned);
        compatibility = learned;
        compatibilityService.observe({
          upstream: store.get(upstream.id) || upstream,
          context: compatibilityScope,
          value: compatibility,
          feature,
          observationId: attemptId
        });
        void response.body?.cancel('Retrying with provider-directed compatibility fallback').catch(() => {});
        await ensureClaudeCredentialIdentity({ upstream, credentials, store, fetchImpl });
        request = buildRequest(upstream, sourcePath, payload, req, credentials, path, codexPayload, compatibility, claudeConfig, store, codexOptions);
        response = await requestUpstream(request, fetchImpl, { req, res }, upstreamDeadlines, upstream.type === 'codex' ? codexHostHealth : null, {
          store,
          upstreamId: upstream.id,
          model: payload?.model,
          queue: queuePacing,
          enforceSpendingCap,
          attemptId
        });
        persistResponseCookies(response, upstream, credentials, store);
        inspectedSse = null;
      }
      if (response.ok && path !== CODEX_SEARCH_PATH && isEventStream(response)) {
        const inspected = inspectedSse || await inspectInitialSseEvent(response, upstreamDeadlines, () => diagnostics.firstSseEvent(attemptId), {
          native: upstream.type === 'codex' && path.startsWith('/backend-api/codex/'),
          bootstrap: codexOptions.streamBootstrapBuffering && upstream.type === 'codex' && path === '/v1/responses' && payload?.stream === true,
          maxBytes: codexOptions.streamBootstrapBytes,
          maxEvents: codexOptions.streamBootstrapEvents,
          timeoutMs: codexOptions.streamBootstrapTimeoutMs
        });
        response = inspected.response;
        if (sourcePath !== '/v1/responses/compact' && inspected.retryable) {
          if (modelNotFoundFailure(inspected.firstEvent) && upstream.type === 'codex') {
            modelCatalog.markUnsupported(upstream.id, payload?.model);
          }
          void response.body?.cancel('Retrying a withheld first SSE event').catch(() => {});
          const sseOutcome = {
            ...applyClaudeRequestScopedAction(classifySseEvent(inspected.firstEvent, {
              allowMisalignmentPolicy: policyRoute(path, sourcePath),
              upstreamType: upstream.type,
              headers: response.headers
            }), upstream, response.status, inspected.firstEvent, claudeConfig),
            model: payload?.model
          };
          const quotaFailure = sseOutcome.class === 'quota';
          store.settleUpstreamAttempt(upstream.id, admission, sseOutcome);
          settleFailedAttempt(req, store, upstream, attemptId, startedAt, inspected.firstEvent, payload, quotaFailure ? sseOutcome.errorCode : 'upstream_first_event_failed', quotaFailure ? 429 : response.status);
          retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: quotaFailure ? sseOutcome.errorCode : 'upstream_first_event_failed', responseStatusCode: quotaFailure ? 429 : response.status });
          terminalFailure = {
            upstream,
            attemptId: null,
            startedAt,
            response: new Response(null, { status: quotaFailure ? 429 : 502 }),
            admission: null,
            failureCode: quotaFailure ? sseOutcome.errorCode : 'upstream_first_event_failed'
          };
          continue;
        }
      }
      if (authenticationRetried && (response.status === 401 || response.status === 403) && sourcePath !== '/v1/responses/compact') {
        const body = parseJson(await readBoundedResponse(response.clone(), 1024 * 1024, upstreamDeadlines));
        const outcome = {
          ...applyClaudeRequestScopedAction(classifyHttpResponse(response, body, {
            allowMisalignmentPolicy: policyRoute(path, sourcePath),
            upstreamType: upstream.type,
            quotaSource: upstream.quotaSource
          }), upstream, response.status, body, claudeConfig),
          model: payload?.model
        };
        if (outcome.errorCode === MISALIGNMENT_POLICY_CODE) {
          store.settleUpstreamAttempt(upstream.id, admission, outcome);
          releaseShareRequest(req, attemptId, outcome.errorCode, shareFailureDetails(upstream, response.status, outcome.errorCode));
          return { upstream, attemptId, startedAt, response, admission: null };
        }
        if (outcome.class === 'credential') {
          await readBoundedResponse(response, 1024 * 1024, upstreamDeadlines);
          store.settleUpstreamAttempt(upstream.id, admission, outcome);
          releaseShareRequest(req, attemptId, gatewayOutcomeCode(outcome), shareFailureDetails(upstream, response.status, outcome.errorCode));
          retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'upstream_authentication_failed', responseStatusCode: response.status });
          terminalFailure = {
            upstream,
            attemptId: null,
            startedAt,
            response: new Response(null, { status: 502 }),
            admission: null,
            failureCode: 'upstream_authentication_failed'
          };
          continue;
        }
      }
      const publicCodexCollection = response.ok
        && upstream.type === 'codex'
        && payload?.stream !== true
        && sourcePath !== '/v1/responses/compact'
        && (path === '/v1/responses' || sourcePath === '/v1/chat/completions');
      if (publicCodexCollection) {
        collected = await collectCodexResponse(response, upstreamDeadlines);
        const incompleteQuota = quotaIncompleteReason({
          type: collected?.[TERMINAL_EVENT_TYPE] || (collected?.status === 'incomplete' ? 'response.incomplete' : ''),
          response: collected
        });
        if (incompleteQuota) {
          store.settleUpstreamAttempt(upstream.id, admission, { class: 'quota', retryable: true, errorCode: incompleteQuota });
          settleFailedAttempt(req, store, upstream, attemptId, startedAt, collected, payload, incompleteQuota, 429);
          retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: incompleteQuota, responseStatusCode: 429 });
          terminalFailure = {
            upstream, attemptId: null, startedAt, response: new Response(null, { status: 429 }),
            admission: null, failureCode: incompleteQuota
          };
          continue;
        }
        const policyFailure = collected?.[TERMINAL_EVENT_TYPE] === 'response.failed'
          ? misalignmentPolicyFailure({ response: collected })
          : null;
        if (policyFailure) {
          store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false, errorCode: policyFailure.code });
          settleFailedAttempt(req, store, upstream, attemptId, startedAt, collected, payload, policyFailure.code, 403);
          return {
            upstream,
            attemptId,
            startedAt,
            response: new Response(JSON.stringify({ error: policyFailure }), {
              status: 403,
              headers: { 'content-type': 'application/json' }
            }),
            admission: null
          };
        }
        if (collected.status === 'failed' || collected.error || collected[TERMINAL_EVENT_TYPE] === 'response.failed' || failedIncompleteResponse({
          type: collected?.[TERMINAL_EVENT_TYPE] || (collected?.status === 'incomplete' ? 'response.incomplete' : ''),
          response: collected
        })) {
          const outcome = classifySseEvent({ type: collected.status === 'failed' || collected.error ? 'response.failed' : 'response.incomplete', response: collected });
          store.settleUpstreamAttempt(upstream.id, admission, outcome);
          settleFailedAttempt(req, store, upstream, attemptId, startedAt, collected, payload, 'upstream_response_failed', 502);
          retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'upstream_response_failed', responseStatusCode: response.status });
          terminalFailure = {
            upstream, attemptId: null, startedAt,
            response: new Response(null, { status: 502 }),
            admission: null,
            failureCode: 'upstream_response_failed'
          };
          continue;
        }
      }
    } catch (error) {
      if (error?.upstreamSpendingChanged) {
        store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
        releaseShareRequest(req, attemptId, error.code);
        retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: error.code, responseStatusCode: 503 });
        terminalFailure = { upstream, attemptId: null, startedAt, response: new Response(null, { status: 503 }), admission: null, failureCode: error.code };
        continue;
      }
      if (error?.codexCapacityChanged) {
        store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
        releaseShareRequest(req, attemptId, 'quota_exhausted');
        retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'quota_exhausted', responseStatusCode: 503 });
        terminalFailure = { upstream, attemptId: null, startedAt, response: new Response(null, { status: 503 }), admission: null, failureCode: 'quota_exhausted' };
        continue;
      }
      if (error instanceof HttpError) {
        store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
        releaseShareRequest(req, attemptId, error.code || 'invalid_request');
        throw error;
      }
      if (error instanceof PacingError) {
        try { store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false }); } catch {}
        releaseShareRequest(req, attemptId, `local_pacing_${error.code}`);
        retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: `local_pacing_${error.code}`, responseStatusCode: error.statusCode });
        if (error.code === 'aborted') throw error;
        if (['queue_full', 'queue_expired', 'would_wait'].includes(error.code)) {
          terminalFailure = {
            upstream,
            attemptId: null,
            startedAt,
            response: localPacingResponse(error),
            admission: null,
            pacingError: error
          };
        }
        continue;
      }
      logProxyFailure(logger, 'dispatch', upstream.id, error);
      if (error?.codexHostPreconnect || error?.codexHostCircuitOpen) {
        store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
        releaseShareRequest(req, attemptId, 'codex_host_unavailable');
        retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'codex_host_unavailable' });
        if (error.codexHostCircuitOpen) {
          codexHostBlocked = true;
          terminalFailure = {
            upstream,
            attemptId: null,
            startedAt,
            response: localHostFailureResponse(error.retryAfterSeconds),
            admission: null,
            hostBlocked: true
          };
          continue;
        }
        continue;
      }
      const cancelled = req.aborted || res.destroyed || error?.upstreamFailureKind === 'cancelled';
      store.settleUpstreamAttempt(upstream.id, admission, classifyTransportError(error, { clientCancelled: cancelled }));
      settleFailedAttempt(req, store, upstream, attemptId, startedAt, error.gatewayMeasuredUsage, payload, cancelled ? 'downstream_closed' : 'upstream_transport_failed');
      if (cancelled) throw error;
      retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: 'upstream_transport_failed' });
      terminalFailure = {
        upstream,
        attemptId: null,
        startedAt,
        response: new Response(null, { status: 502 }),
        admission: null,
        failureCode: 'upstream_transport_failed'
      };
      continue;
    }
    if (response.ok) {
      if (collected) store.settleUpstreamAttempt(upstream.id, admission, { class: 'success', retryable: false });
      return { upstream, attemptId, startedAt, response, collected, admission: collected ? null : admission, claudeToolAliases: request.claudeToolAliases, claudeModelAlias: request.claudeModelAlias, claudeDiagnosticsState: request.claudeDiagnosticsState, codexMultiAgentOptimized: request.codexMultiAgentOptimized === true };
    }
    const body = parseJson(await readBoundedResponse(response.clone(), 1024 * 1024, upstreamDeadlines));
    const outcome = {
      ...applyClaudeRequestScopedAction(classifyHttpResponse(response, body, {
        allowMisalignmentPolicy: policyRoute(path, sourcePath),
        upstreamType: upstream.type,
        quotaSource: upstream.quotaSource
      }), upstream, response.status, body, claudeConfig),
      model: payload?.model
    };
    const callerDiag = response.status >= 400 && response.status < 500
      ? classifyCallerErrorCategory(body, null, path)
      : null;
    const shareUpstreamCode = outcome.errorCode || callerDiag?.upstreamCode || null;
    const retryable = sourcePath !== '/v1/responses/compact' && outcome.retryable;
    if (retryable) {
      if (outcome.modelNotFound && upstream.type === 'codex') modelCatalog.markUnsupported(upstream.id, payload?.model);
      const errorBytes = await readBoundedResponse(response, 1024 * 1024, upstreamDeadlines);
      store.settleUpstreamAttempt(upstream.id, admission, outcome);
      settleFailedAttempt(req, store, upstream, attemptId, startedAt, body, payload, gatewayOutcomeCode(outcome), response.status, shareUpstreamCode);
      const failureCode = gatewayOutcomeCode(outcome);
      retryGatewayAttempt(store, lifecycle, attemptId, { errorCode: failureCode, responseStatusCode: response.status });
      terminalFailure = {
        upstream,
        attemptId: null,
        startedAt,
        response: new Response(null, { status: response.status, headers: retryAfterHeader(response) }),
        admission: null,
        failureCode,
        nativeRateLimit: response.status === 429 ? nativeRateLimitError(errorBytes, path) : null
      };
      continue;
    }
    store.settleUpstreamAttempt(upstream.id, admission, outcome);
    settleFailedAttempt(req, store, upstream, attemptId, startedAt, body, payload, gatewayOutcomeCode(outcome), response.status, shareUpstreamCode);
    return { upstream, attemptId, startedAt, response, admission: null };
  }
  return terminalFailure;
}

async function retryableUpstreamResponse(response, upstream) {
  if (upstream.type === 'compass' && (response.status === 401 || response.status === 403)) return { modelNotFound: false };
  if (response.status === 429 || response.status >= 500) return { modelNotFound: false };
  if (![400, 404, 422].includes(response.status)) return null;
  const body = parseJson(await readBoundedResponse(response.clone()));
  const error = body?.error || body?.response?.error;
  const modelNotFound = error?.code === 'model_not_found'
    || error?.type === 'model_not_found'
    || error?.type === 'invalid_request_error' && error?.param === 'model';
  return modelNotFound ? { modelNotFound: true } : null;
}

export async function inspectInitialSseEvent(response, upstreamDeadlines = {}, onFirstEvent = null, { native = false, bootstrap = false, maxBytes = 512 * 1024, maxEvents = 32, timeoutMs = 1_000 } = {}) {
  if (!response.body) return { response, retryable: true };
  const [probe, downstream] = response.body.tee();
  const reader = probe.getReader();
  const decoder = new TextDecoder();
  let parserState = createSseParserState();
  const nativeParser = native ? createNativeSseState() : null;
  let seenEvents = 0;
  let bootstrapBytes = 0;
  let nativePreambleBytes = 0;
  const startedAt = Date.now();
  let firstEvent;
  let firstEventObserved = false;
  const finish = (result) => {
    void reader.cancel('Initial SSE event classified').catch(() => {});
    return result;
  };
  try {
    while (true) {
      const remainingBootstrapMs = bootstrap ? timeoutMs - (Date.now() - startedAt) : 0;
      if (bootstrap && remainingBootstrapMs <= 0) {
        return finish({ response: streamResponseClone(response, downstream), retryable: false, firstEvent });
      }
      let read;
      if (bootstrap) {
        let timer;
        try {
          read = await Promise.race([
            readWithIdleDeadline(reader, upstreamDeadlines),
            new Promise((resolve) => {
              timer = setTimeout(() => {
                void reader.cancel('Initial SSE bootstrap timed out').catch(() => {});
                resolve({ bootstrapTimedOut: true });
              }, remainingBootstrapMs);
            })
          ]);
        } finally {
          clearTimeout(timer);
        }
      } else {
        read = await readWithIdleDeadline(reader, upstreamDeadlines);
      }
      if (read.bootstrapTimedOut) {
        return finish({ response: streamResponseClone(response, downstream), retryable: false, firstEvent });
      }
      const { done, value } = read;
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      const nativeParts = native ? consumeNativeSse(nativeParser, text, { eof: done }) : null;
      const result = native ? { state: parserState, blocks: [] }
        : consumeSseChunk(parserState, text);
      parserState = result.state;
      if (result.overflow) {
        void reader.cancel('Initial SSE event exceeded buffer limit').catch(() => {});
        void downstream.cancel('Initial SSE event exceeded buffer limit').catch(() => {});
        return { response: localSseFailure(response), retryable: false };
      }
      const pending = done && !native ? pendingSseBlock(parserState) : '';
      const events = native ? nativeParts : (pending.trim()
        ? [...result.blocks, pending]
        : result.blocks).map((block) => ({ kind: 'block', block }));
      let retryPreambleSeen = false;
      for (const part of events) {
        if (native && part.kind === 'block' && nativeSsePreamble(part.block)) nativePreambleBytes += Buffer.byteLength(part.wire);
        if (part.kind === 'preamble_overflow' || nativePreambleBytes > NATIVE_SSE_EVENT_BYTES) {
          void reader.cancel('Native SSE preamble exceeded buffer limit').catch(() => {});
          void downstream.cancel('Native SSE preamble exceeded buffer limit').catch(() => {});
          return { response: localSseFailure(response, 'native_preamble_limit_exceeded'), retryable: false };
        }
        if (part.kind === 'raw') return finish({ response: streamResponseClone(response, downstream), retryable: false, firstEvent });
        const event = part.block;
        if (!hasSseData(event)) continue;
        seenEvents += 1;
        bootstrapBytes += Buffer.byteLength(event);
        if (bootstrap && (seenEvents > maxEvents || bootstrapBytes > maxBytes || Date.now() - startedAt >= timeoutMs)) {
          return finish({ response: streamResponseClone(response, downstream), retryable: false, firstEvent });
        }
        if (!firstEventObserved) {
          firstEventObserved = true;
          onFirstEvent?.();
        }
        const parsed = eventData(event);
        if (parsed) {
          firstEvent ||= parsed;
          const retryable = retryableSseFailure(parsed);
          if (retryable || parsed.type === 'error' || parsed.type === 'response.failed' || isSseBootstrapComplete(parsed)) {
            return finish({ response: streamResponseClone(response, downstream), retryable, firstEvent: parsed });
          }
          // A created/in-progress preamble contains no output. Keep looking
          // through blocks already read so a terminal in the same transport
          // chunk can fail over before the response is committed downstream.
          if (isSseRetryPreamble(parsed)) {
            retryPreambleSeen = true;
            continue;
          }
          if (!bootstrap) return finish({ response: streamResponseClone(response, downstream), retryable: false, firstEvent: parsed });
          continue;
        }
        if (event.includes('data: [DONE]')) return finish({ response: streamResponseClone(response, downstream), retryable: false });
        if (!bootstrap) return finish({ response: streamResponseClone(response, downstream), retryable: false });
      }
      if (!bootstrap && retryPreambleSeen) {
        return finish({ response: streamResponseClone(response, downstream), retryable: false, firstEvent });
      }
      if (done) return finish({ response: streamResponseClone(response, downstream), retryable: true });
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    void downstream.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function isSseBootstrapComplete(event) {
  return !['response.created', 'response.queued', 'response.in_progress', 'codex.response.metadata'].includes(event?.type);
}

function isSseRetryPreamble(event) {
  return ['response.created', 'response.in_progress'].includes(event?.type);
}

function streamResponseClone(response, body) {
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function localSseFailure(response, code = 'server_error') {
  return new Response(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'server_error', code, message: 'Upstream stream event exceeded limit' } })}\n\n`, {
    status: response.status,
    headers: { 'content-type': 'text/event-stream' }
  });
}

function retryableSseFailure(event) {
  if (!['response.failed', 'error'].includes(event?.type) && !failedIncompleteResponse(event)) return false;
  if (retryableFirstSseEvent(event)) return true;
  if (failedIncompleteResponse(event) && classifySseEvent(event).class === 'quota') return true;
  const error = event.error || event.response?.error || {};
  return event.status === 429 || event.status_code === 429 || error.code === 'rate_limit_exceeded' || modelNotFoundFailure(event);
}

function modelNotFoundFailure(event) {
  const error = event?.error || event?.response?.error || event?.status_details?.error || event?.response?.status_details?.error || {};
  return error.code === 'model_not_found'
    || error.type === 'model_not_found'
    || error.type === 'invalid_request_error' && error.param === 'model';
}

function claudeProxyAgent(upstream) {
  if (upstream?.type !== 'claude') return null;
  const metadata = upstream.metadata && typeof upstream.metadata === 'object' ? upstream.metadata : {};
  return claudeProxyDispatcher(metadata.proxy_url ?? metadata['proxy-url']);
}

function buildRequest(upstream, sourcePath, payload, req, credentials, originalPath, codexPayload = payload, compatibility = {}, claudeConfig = null, store = null, codexOptions = codexGatewayOptions()) {
  const direct = ['compass', 'claude'].includes(upstream.type);
  const { targetPath, body: projectedBody, codexMultiAgentOptimized } = projectProxyRequest({
    upstreamType: upstream.type,
    sourcePath,
    payload,
    originalPath,
    codexPayload,
    compatibility,
    req,
    codexOptions
  });
  const countTokens = upstream.type === 'claude' && sourcePath === '/v1/messages/count_tokens';
  const sessionId = upstream.type === 'claude'
    ? claudeSessionIdForRequest(req, projectedBody, countTokens)
    : null;
  const claudeReplay = upstream.type === 'claude'
    ? prepareClaudeThinkingReplayRequest({ req, body: projectedBody, credentials, upstream, sessionId, claudeConfig })
    : { body: projectedBody, scope: null };
  const body = upstream.type === 'claude'
    ? countTokens && !isAnthropicClaudeBaseUrl(upstream.baseUrl)
      ? prepareClaudeLocalCountTokensBody({ body: projectedBody, upstream, claudeConfig })
      : prepareClaudeRequestBody({ req, body: claudeReplay.body, credentials, upstream, sessionId, countTokens, claudeConfig, requestPath: originalPath })
    : projectedBody;
  const requestedClaudeBetas = upstream.type === 'claude'
    ? claudeRequestedBetas({ req, body: projectedBody })
    : [];
  const baseUrl = upstream.type === 'claude'
    ? normalizeClaudeBaseUrl(upstream.baseUrl)
    : defaultBaseUrl(upstream.type);
  const headers = {
    'content-type': 'application/json',
    accept: body.stream ? 'text/event-stream' : 'application/json',
    ...(upstream.type === 'claude'
      ? {}
      : { authorization: `Bearer ${credentials.accessToken || credentials.projectKey}` })
  };
  if (upstream.type === 'claude') Object.assign(headers, claudeRequestHeaders({
    req,
    body,
    credentials,
    upstream,
    sessionId,
    requestedBetas: requestedClaudeBetas,
    countTokens,
    claudeConfig
  }));
  if (upstream.type === 'claude' && store?.persistClaudeDeviceProfiles && upstream.claudeDeviceProfiles) {
    store.persistClaudeDeviceProfiles(upstream.id, upstream.claudeDeviceProfiles);
  }
  if (!direct) Object.assign(
    headers,
    codexProtocolHeaders(req, { inheritClient: originalPath === CODEX_SEARCH_PATH || isBackendMetadataRoute(originalPath) }),
    codexCookieHeaders(credentials),
    upstream.accountId ? { 'chatgpt-account-id': upstream.accountId } : {}
  );
  const forwarded = upstream.type === 'compass' && sourcePath === '/v1/messages'
    ? ANTHROPIC_HEADERS
    : !direct && isBackendMetadataRoute(originalPath) && sourcePath !== '/v1/chat/completions'
      ? [...BACKEND_METADATA_HEADERS, ...PROVIDER_SESSION_HEADERS]
      : [];
  for (const name of forwarded) {
    const value = direct ? anthropicHeader(req, name) : header(req, name);
    if (!value) continue;
    if (PROVIDER_SESSION_HEADERS.includes(name)) {
      if (validProviderSessionHeader(value)) headers[name] = value;
    } else {
      const projected = projectBackendMetadataHeader(name, value);
      if (projected !== null) headers[name] = projected;
    }
  }
  if (!direct && isBackendMetadataRoute(originalPath) && !headers['session-id']) {
    const scope = providerSessionScope(req);
    const promptId = promptCacheSessionId(scope, projectedBody?.prompt_cache_key);
    const aliasId = promptId ? '' : continuityAliasSessionId(scope, nativeContinuityAlias(req));
    if (promptId || aliasId) headers['session-id'] = promptId || aliasId;
  }
  if (!direct && originalPath.startsWith('/v1/')) {
    const sessionId = promptCacheSessionId(providerSessionScope(req), projectedBody?.prompt_cache_key);
    if (sessionId) headers['session-id'] = sessionId;
  }
  if (direct && sourcePath === '/v1/messages' && !headers['anthropic-version']) headers['anthropic-version'] = DEFAULT_ANTHROPIC_VERSION;
  return {
    upstreamType: upstream.type,
    dispatcher: claudeProxyAgent(upstream),
    url: `${baseUrl}${targetPath}`,
    headers,
    body: JSON.stringify(body),
    codexMultiAgentOptimized,
    claudeThinkingReplay: claudeReplay.scope,
    claudeToolAliases: upstream.type === 'claude' ? claudeToolAliases(body) : new Map(),
    claudeModelAlias: upstream.type === 'claude' ? claudeModelAlias(body) : null,
    claudeDiagnosticsState: upstream.type === 'claude' ? claudeDiagnosticsState(body) : null
  };
}

export function projectProxyRequest({
  upstreamType,
  sourcePath,
  payload,
  originalPath = sourcePath,
  codexPayload = payload,
  compatibility = {},
  req = null,
  codexOptions = codexGatewayOptions()
}) {
  if (upstreamType === 'codex' && sourcePath === CODEX_SEARCH_PATH) {
    return { targetPath: CODEX_SEARCH_PATH, body: payload, codexMultiAgentOptimized: false };
  }
  const direct = ['compass', 'claude'].includes(upstreamType);
  const publicCompaction = sourcePath === '/v1/responses/compact' && originalPath === '/v1/responses';
  const targetPath = direct
    ? upstreamType === 'claude' ? `${sourcePath}?beta=true` : COMPASS_PATHS[sourcePath]
    : sourcePath === '/v1/responses/compact' && !publicCompaction ? CODEX_COMPACT_PATH : CODEX_RESPONSES_PATH;
  let normalizedBody = direct
    ? upstreamType === 'compass' ? directUpstreamPayload(payload, sourcePath) : payload
    : sourcePath === '/v1/chat/completions'
      ? normalizeCodexInput({ ...codexPayload, store: false, stream: true }, { native: isBackendMetadataRoute(originalPath) })
      : publicCompaction
        ? normalizeCodexInput(payload, { compact: true })
        : originalPath === '/v1/responses'
          ? publicResponsesPayload(codexPayload)
        : sourcePath === '/v1/responses/compact'
          ? normalizeCodexInput(payload, { compact: true, native: isBackendMetadataRoute(originalPath) })
          : normalizeCodexInput(payload, { native: isBackendMetadataRoute(originalPath) });
  let codexMultiAgentOptimized = false;
  if (!direct) {
    const prepared = prepareCodexMultiAgentRequest(normalizedBody, req, codexOptions);
    normalizedBody = sanitizeCodexInputItemIds(prepared.payload);
    codexMultiAgentOptimized = prepared.optimized;
  }
  return {
    targetPath,
    body: omitCompatibilityFields(
      normalizedBody,
      compatibility.unsupportedFields,
      new Set(compatibilityOptionalFields(upstreamType, sourcePath))
    ),
    codexMultiAgentOptimized
  };
}

export function projectPublicWebSocketFrame(payload, { generate = true, compatibility = {}, req = null, codexOptions = codexGatewayOptions() } = {}) {
  const prepared = prepareCodexMultiAgentRequest(publicResponsesPayload(payload), req, codexOptions);
  const normalized = sanitizeCodexInputItemIds(prepared.payload);
  const projected = {
    type: 'response.create',
    ...omitCompatibilityFields(normalized, compatibility.unsupportedFields, CODEX_OPTIONAL_FALLBACK_FIELDS),
    generate
  };
  Object.defineProperty(projected, 'codexMultiAgentOptimized', { value: prepared.optimized, enumerable: false });
  return projected;
}

function assertUpstreamSpendingCap(store, upstreamId) {
  const decision = spendingEligibility(store.get(upstreamId) || {});
  if (!decision.eligible) {
    throw Object.assign(new Error('Upstream spending eligibility changed before dispatch'), {
      upstreamSpendingChanged: true, code: decision.reason
    });
  }
}

async function requestUpstream(request, fetchImpl, downstream = null, upstreamDeadlines = {}, codexHostHealth = null, pacing = null) {
  const abort = downstream ? downstreamAbortSignal(downstream.req, downstream.res) : null;
  let bodyOwnsAbort = false;
  const diagnostics = pacing?.store && pacing.attemptId ? gatewayDiagnosticsForStore(pacing.store) : null;
  try {
    abort?.signal.throwIfAborted();
    if (pacing?.store && pacing.upstreamId && !pacing.disable && !downstream?.req?.disablePacing) {
      const pacingResult = await upstreamPacerForStore(pacing.store).acquire(pacing.upstreamId, {
        model: pacing.model,
        signal: abort?.signal,
        queue: pacing.queue
      });
      diagnostics?.queueWaited(pacing.attemptId, pacingResult.waitedMs);
    }
    if (pacing?.enforceSpendingCap) assertUpstreamSpendingCap(pacing.store, pacing.upstreamId);
    diagnostics?.connectionStarted(pacing.attemptId);
    if (request.upstreamType === 'codex' && pacing?.store) pacing.store.assertCodexCapacity(pacing.upstreamId, pacing.model);
    const wireHeaders = request.upstreamType === 'claude'
      ? claudeWireHeaders(request.headers)
      : request.headers;
    // The built-in fetch layer adds browser-oriented defaults such as
    // Accept-Language and Sec-Fetch-Mode. CPA's Claude transport uses the
    // lower-level HTTP client and sends only the negotiated request headers,
    // so keep Claude's real network path on the same lower-level boundary.
    const fetchRequest = request.upstreamType === 'claude' && fetchImpl === globalThis.fetch
      ? fetchWithHostOverride
      : fetchImpl;
    // Quota headers describe the credentials this request was sent with.
    const issuedCredentialEpoch = request.upstreamType === 'claude' && pacing?.store && pacing.upstreamId
      ? pacing.store.get(pacing.upstreamId)?.credentialEpoch ?? null
      : null;
    let response = await withCodexHostHealth(codexHostHealth, request.url, () => fetchWithHeaderDeadline(fetchRequest, request.url, {
        method: request.method || 'POST',
        headers: wireHeaders,
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(request.dispatcher ? { dispatcher: request.dispatcher } : {}),
        signal: abort?.signal
      }, upstreamDeadlines));
    abort?.headersReceived();
    if (abort && response.body) {
      response = responseWithDownstreamAbort(response, abort);
      bodyOwnsAbort = true;
    }
    if (request.upstreamType === 'claude') {
      response = await decodeClaudeResponse(response, { upstreamDeadlines });
      persistClaudeResponseQuota(response, pacing, issuedCredentialEpoch);
      if (request.claudeThinkingReplay) {
        if (response.ok) void captureClaudeThinkingReplayResponse(request.claudeThinkingReplay, response, upstreamDeadlines);
        else if ([400, 422].includes(response.status) && request.claudeThinkingReplay.replayApplied) forgetClaudeThinkingReplay(request.claudeThinkingReplay);
      }
    }
    diagnostics?.responseHeaders(pacing.attemptId);
    return response;
  } catch (error) {
    if (error?.codexCapacityChanged || error?.upstreamSpendingChanged) throw error;
    if (error instanceof PacingError) throw error;
    if (error?.codexHostCircuitOpen) throw error;
    const timedOut = error.name === 'AbortError' || error.name === 'TimeoutError';
    const wrapped = new Error(timedOut ? 'Upstream request timed out' : 'Upstream request failed');
    wrapped.statusCode = 502;
    wrapped.cause = error;
    wrapped.upstreamFailureKind = abort?.signal.reason?.message === 'Downstream request closed'
      ? 'cancelled'
      : timedOut ? 'timeout' : 'transport';
    if (error?.codexHostPreconnect) {
      wrapped.codexHostPreconnect = true;
      wrapped.codexHostPreconnectCode = error.codexHostPreconnectCode;
    }
    throw wrapped;
  } finally {
    if (!bodyOwnsAbort) abort?.cleanup();
  }
}

function persistClaudeResponseQuota(response, pacing, issuedCredentialEpoch = null) {
  if (!CLAUDE_QUOTA_HEADER_NAMES.some((name) => response?.headers?.get?.(name))) return;
  if (!pacing?.store || !pacing.upstreamId) return;
  try {
    const upstream = pacing.store.get(pacing.upstreamId);
    if (!upstream || !isClaudeOAuthUpstream(upstream)) return;
    const observedAt = Date.parse(upstream.quota?.observedAt);
    if (Number.isFinite(observedAt) && observedAt + CLAUDE_HEADER_QUOTA_PERSIST_INTERVAL_MS > Date.now()) return;
    const quota = parseClaudeQuotaHeaders(response.headers);
    const previousExtraUsage = upstream.quota?.extraUsage;
    if (previousExtraUsage && Number.isFinite(upstream.quota?.remainingDollars) && Number.isFinite(upstream.quota?.limitDollars)) {
      quota.extraUsage = previousExtraUsage;
      quota.remainingDollars = upstream.quota.remainingDollars;
      quota.limitDollars = upstream.quota.limitDollars;
    }
    pacing.store.setQuota(pacing.upstreamId, quota, { notify: false, expectedCredentialEpoch: issuedCredentialEpoch });
  } catch {
    // Quota observation is advisory and must never change the proxy outcome.
  }
}

// Node's fetch preserves the casing supplied by callers, while CPA's final
// Claude HTTP transport rewrites the one client header whose observed wire
// spelling differs from its normal canonical form. Keep request.headers in
// the lowercase shape used by the routing/projection pipeline and apply this
// cosmetic protocol detail only at the egress boundary.
function claudeWireHeaders(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const wire = { ...headers };
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'x-stainless-os') continue;
    delete wire[name];
    wire['X-Stainless-OS'] = value;
  }
  return wire;
}

async function fetchWithHostOverride(url, options = {}) {
  const response = await undiciRequest(url, {
    method: options.method || 'GET',
    headers: options.headers,
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  return new Response(Readable.toWeb(response.body), {
    status: response.statusCode,
    statusText: response.statusText,
    headers
  });
}

function localHostFailureResponse(retryAfterSeconds) {
  return new Response(null, {
    status: 503,
    headers: { 'retry-after': String(Math.max(1, Number(retryAfterSeconds) || 1)) }
  });
}

function localPacingResponse(error) {
  return new Response(null, {
    status: 429,
    headers: { 'retry-after': String(Math.max(1, Number(error?.retryAfterSeconds) || 1)) }
  });
}

async function compatibilityFallback(response, upstream, sourcePath, payload, request, current, upstreamDeadlines = {}) {
  if (![400, 422].includes(response.status)) return null;
  let text;
  let body;
  try {
    const bytes = await readBoundedResponse(response.clone(), 1024 * 1024, upstreamDeadlines);
    text = bytes.toString('utf8');
    body = parseJson(bytes);
    if (hasMeasuredUsage(extractUsage(body))) return null;
  } catch {
    return null;
  }
  if (upstream.type === 'codex') {
    const field = rejectedParameter(body, text);
    const requestBody = parseJson(Buffer.from(request.body));
    if (!CODEX_OPTIONAL_FALLBACK_FIELDS.has(field) || !Object.hasOwn(requestBody || {}, field) || current.unsupportedFields?.includes(field)) return null;
    return { ...current, unsupportedFields: [...new Set([...(current.unsupportedFields || []), field])] };
  }
  if (upstream.type === 'compass'
    && sourcePath === '/v1/messages'
    && payload?.thinking?.type === 'enabled'
    && current.adaptiveThinking !== true
    && adaptiveThinkingRequired(body, text)) {
    return { ...current, adaptiveThinking: true };
  }
  if (upstream.type === 'compass') {
    const field = rejectedParameter(body, text);
    const requestBody = parseJson(Buffer.from(request.body));
    const allowed = new Set(compatibilityOptionalFields('compass', sourcePath));
    if (!allowed.has(field) || !Object.hasOwn(requestBody || {}, field) || current.unsupportedFields?.includes(field)) return null;
    return { ...current, unsupportedFields: [...new Set([...(current.unsupportedFields || []), field])] };
  }
  return null;
}

function adaptiveThinkingRequired(body, text) {
  const messages = [body?.detail, body?.message, body?.error?.message, body?.response?.error?.message, text].filter((value) => typeof value === 'string');
  return messages.some((message) => /\b(?:adaptive thinking (?:is )?required|use adaptive thinking|thinking(?:\.type)? (?:must|should) (?:use|be) adaptive)\b/i.test(message)
    || /["'`]?thinking\.type\.enabled["'`]?\s+is not supported\b/i.test(message));
}

function rejectedParameter(body, text) {
  const param = cleanString(body?.error?.param || body?.response?.error?.param || body?.param);
  if (param && /^[A-Za-z][A-Za-z0-9_]*$/.test(param)) return param;
  const messages = [body?.detail, body?.message, body?.error?.message, body?.response?.error?.message, text].filter((value) => typeof value === 'string');
  for (const message of messages) {
    const match = /unsupported parameter(?:\s*[:=]\s*|\s+)[`'"]?([A-Za-z][A-Za-z0-9_]*)/i.exec(message);
    if (match) return match[1];
    const quoted = /["'`]([A-Za-z][A-Za-z0-9_]*)["'`]\s+(?:is|is currently)\s+not supported\b/i.exec(message);
    if (quoted) return quoted[1];
  }
  return '';
}

function compatibilityFactContext(upstream, sourcePath, payload, req, originalPath, { websocket = false } = {}) {
  return compatibilityContext(upstream, {
    req,
    inheritClient: isBackendMetadataRoute(originalPath),
    websocket,
    sourcePath,
    model: payload?.model,
    anthropicVersion: anthropicHeader(req, 'anthropic-version'),
    anthropicBeta: anthropicHeader(req, 'anthropic-beta')
  });
}

function compatibilityState(upstream, value, sourcePath = '') {
  const allowed = new Set(compatibilityOptionalFields(upstream?.type, sourcePath));
  const unsupportedFields = Array.isArray(value?.unsupportedFields)
    ? [...new Set(value.unsupportedFields.filter((field) => allowed.has(field)))]
    : [];
  return {
    ...(unsupportedFields.length ? { unsupportedFields } : {}),
    ...(upstream?.type === 'compass' && sourcePath === '/v1/messages' && value?.adaptiveThinking === true ? { adaptiveThinking: true } : {})
  };
}

function omitCompatibilityFields(payload, fields, allowed) {
  const blocked = new Set(Array.isArray(fields) ? fields.filter((field) => allowed.has(field)) : []);
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !blocked.has(key)));
}

function directUpstreamPayload(payload, sourcePath) {
  // Streamed Chat reports usage only on request; without it the turn settles nothing.
  if (sourcePath === '/v1/chat/completions' && payload?.stream === true && payload.stream_options?.include_usage !== true) {
    return { ...payload, stream_options: { ...(plainObject(payload.stream_options) ? payload.stream_options : {}), include_usage: true } };
  }
  if (sourcePath !== '/v1/messages' || payload?.thinking?.type !== 'enabled') return payload;
  const thinking = { ...payload.thinking, type: 'adaptive' };
  delete thinking.budget_tokens;
  const outputConfig = plainObject(payload.output_config) ? { ...payload.output_config } : {};
  if (!cleanString(outputConfig.effort)) outputConfig.effort = cleanString(payload.thinking.effort) || 'medium';
  return { ...payload, thinking, output_config: outputConfig };
}

function normalizeCodexInput(payload, { compact = false, native = false } = {}) {
  if (native) validateToolOutputImages(payload?.input);
  const normalized = normalizeReasoningAliases(payload);
  delete normalized.metadata;
  if (!native && typeof normalized.input === 'string') {
    normalized.input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: normalized.input }] }];
  }
  if (native) normalizeNativeCodexInput(normalized);
  if (typeof normalized.service_tier === 'string') {
    const tier = normalized.service_tier.trim().toLowerCase();
    if (tier === 'fast') normalized.service_tier = 'priority';
    else if (tier === 'auto' || tier === 'default') delete normalized.service_tier;
  }
  const reasoning = plainObject(normalized.reasoning) ? { ...normalized.reasoning } : {};
  if (typeof reasoning.effort === 'string') {
    const effort = reasoning.effort.trim().toLowerCase();
    if (effort === 'minimal') reasoning.effort = 'low';
    else if (effort === 'ultra') reasoning.effort = 'max';
  }
  if (!compact || Object.keys(reasoning).length) normalized.reasoning = reasoning;
  else delete normalized.reasoning;
  if (!compact) {
    delete normalized.type;
    delete normalized.generate;
    if (!Object.hasOwn(normalized, 'instructions')) normalized.instructions = '';
    const include = Array.isArray(normalized.include) ? normalized.include : [];
    let foundEncrypted = false;
    normalized.include = include.filter((entry) => {
      if (entry !== 'reasoning.encrypted_content') return true;
      if (foundEncrypted) return false;
      foundEncrypted = true;
      return true;
    });
    if (!foundEncrypted) normalized.include.push('reasoning.encrypted_content');
  }
  return stripPromptCacheControls(normalized);
}

// Codex's backend doesn't support these OpenAI Responses cache-control knobs;
// drop them before egress while leaving prompt_cache_key intact.
function stripPromptCacheControls(payload) {
  const { prompt_cache_options, ...rest } = payload;
  return stripPromptCacheBreakpoints(rest);
}

function stripPromptCacheBreakpoints(value) {
  if (Array.isArray(value)) return value.map(stripPromptCacheBreakpoints);
  if (!plainObject(value)) return value;
  const removeHere = PROMPT_CACHE_BREAKPOINT_TYPES.has(value.type) && Object.hasOwn(value, 'prompt_cache_breakpoint');
  const out = {};
  for (const [key, nested] of Object.entries(value)) {
    if (removeHere && key === 'prompt_cache_breakpoint') continue;
    out[key] = stripPromptCacheBreakpoints(nested);
  }
  return out;
}

function normalizeNativeCodexInput(payload) {
  if (Array.isArray(payload.input)) {
    payload.input = payload.input
      .filter((item) => !(plainObject(item) && item.content === null && Object.hasOwn(item, 'encrypted_content')))
      .map(cleanNativeInputItem);
  }
  if (!nativeToolResultContinuation(payload)) delete payload.previous_response_id;
  payload.tools = removeBackendEncryptedSchemaMarkers(lowerBackendNonStrictFunctionTools(payload.tools));
}

function nativeToolResultContinuation(payload) {
  return typeof payload.previous_response_id === 'string' && Array.isArray(payload.input) && payload.input.some((item) => plainObject(item) && ['function_call_output', 'computer_call_output', 'custom_tool_call_output'].includes(item.type));
}

function cleanNativeInputItem(item) {
  if (!plainObject(item) || item.type === 'compaction' || item.type === 'item_reference' || !Object.hasOwn(item, 'id')) return item;
  const id = item.id;
  return typeof id === 'string' && /^[^_]+_.+$/.test(id) ? item : Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'id'));
}

function removeBackendEncryptedSchemaMarkers(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!plainObject(tool) || tool.type === 'namespace') return tool;
    if (tool.type === 'function' && tool.strict !== true) return removeEncryptedSchemaMarkers(tool);
    return tool;
  });
}

function removeEncryptedSchemaMarkers(value) {
  if (Array.isArray(value)) return value.map(removeEncryptedSchemaMarkers);
  if (!plainObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => key !== 'encrypted_content' && key !== 'encrypted_content_marker' && !(key === 'encrypted' && child === true))
    .map(([key, child]) => [key, removeEncryptedSchemaMarkers(child)]));
}

function normalizeReasoningAliases(payload) {
  const normalized = { ...payload };
  const canonicalEffort = extractNativeReasoningEffort(payload);
  const effortAlias = popFirst(normalized, ['reasoning_effort', 'reasoningEffort']);
  const summaryAlias = popFirst(normalized, ['reasoning_summary', 'reasoningSummary']);
  const thinking = normalized.thinking;
  const enableThinking = normalized.enable_thinking;
  delete normalized.thinking;
  delete normalized.enable_thinking;

  const reasoning = plainObject(normalized.reasoning) ? { ...normalized.reasoning } : {};
  putMissingCleanString(reasoning, 'effort', effortAlias);
  putMissingCleanString(reasoning, 'summary', summaryAlias);
  const thinkingReasoning = normalizeThinkingAlias(thinking, enableThinking);
  if (thinkingReasoning) {
    for (const [key, value] of Object.entries(thinkingReasoning)) {
      if (!Object.hasOwn(reasoning, key)) reasoning[key] = value;
    }
  }
  if (canonicalEffort === null) delete reasoning.effort;
  else reasoning.effort = canonicalEffort;
  if (Object.keys(reasoning).length) normalized.reasoning = reasoning;
  else delete normalized.reasoning;
  return normalized;
}

function extractNativeReasoningEffort(payload) {
  if (plainObject(payload.reasoning) && Object.hasOwn(payload.reasoning, 'effort')) return cleanString(payload.reasoning.effort);
  for (const key of ['reasoning_effort', 'reasoningEffort']) {
    if (Object.hasOwn(payload, key)) return cleanString(payload[key]);
  }
  if (Object.hasOwn(payload, 'thinking')) return extractThinkingEffort(payload.thinking);
  if (Object.hasOwn(payload, 'enable_thinking')) return payload.enable_thinking === true ? 'medium' : null;
  return null;
}

function extractThinkingEffort(thinking) {
  if (typeof thinking === 'boolean') return thinking ? 'medium' : null;
  if (typeof thinking === 'string') {
    const value = thinking.trim().toLowerCase();
    if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value)) return value;
    return ['enabled', 'true', 'on'].includes(value) ? 'medium' : null;
  }
  if (plainObject(thinking)) {
    const effort = cleanString(thinking.effort);
    if (effort !== null) return effort.toLowerCase();
    if (typeof thinking.type === 'string' && thinking.type.trim().toLowerCase() === 'enabled') return 'medium';
    if (thinking.enabled === true) return 'medium';
  }
  return null;
}

function normalizeThinkingAlias(thinking, enableThinking) {
  if (typeof thinking === 'boolean') return thinking ? { effort: 'medium' } : null;
  if (typeof thinking === 'string') {
    const value = thinking.trim().toLowerCase();
    if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value)) return { effort: value };
    if (['enabled', 'true', 'on'].includes(value)) return { effort: 'medium' };
    return null;
  }
  if (plainObject(thinking)) {
    const result = {};
    putMissingCleanString(result, 'effort', thinking.effort, true);
    putMissingCleanString(result, 'summary', thinking.summary);
    if (Object.keys(result).length) return result;
    if (typeof thinking.type === 'string') return thinking.type.trim().toLowerCase() === 'enabled' ? { effort: 'medium' } : null;
    if (typeof thinking.enabled === 'boolean') return thinking.enabled ? { effort: 'medium' } : null;
  }
  return enableThinking === true ? { effort: 'medium' } : null;
}

function popFirst(object, keys) {
  let value = null;
  for (const key of keys) {
    if (value === null && Object.hasOwn(object, key) && object[key] !== null && object[key] !== undefined) value = object[key];
    delete object[key];
  }
  return value;
}

function putMissingCleanString(object, key, value, lowercase = false) {
  if (Object.hasOwn(object, key)) return;
  const cleaned = cleanString(value);
  if (cleaned !== null) object[key] = lowercase ? cleaned.toLowerCase() : cleaned;
}

function cleanString(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim();
  return cleaned || null;
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function publicResponsesPayload(payload) {
  return normalizeCodexInput({ ...payload, store: false, stream: true });
}

function projectMetadataHeader(name, value) {
  if (name !== 'x-codex-turn-metadata') return value;
  try {
    const metadata = JSON.parse(value);
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !Object.hasOwn(metadata, 'code_mode_tool_names')) return value;
    delete metadata.code_mode_tool_names;
    return JSON.stringify(metadata);
  } catch {
    return value;
  }
}

function projectBackendMetadataHeader(name, value) {
  if (name === 'x-openai-memgen-request') return value === 'true' ? value : null;
  if (name === 'x-codex-guardian') return CODEX_GUARDIAN_VALUES.has(value) ? value : null;
  if (name === 'x-codex-inference-call-id') return validProviderSessionHeader(value) ? value : null;
  return projectMetadataHeader(name, value);
}

function validateAnthropicHeaders(req) {
  const version = rawHeader(req, 'anthropic-version');
  if (version !== null && (!version || Buffer.byteLength(version) > FORWARDED_HEADER_MAX_BYTES || !validDateHeader(version))) {
    return 'anthropic-version must be a valid YYYY-MM-DD date';
  }
  const beta = rawHeader(req, 'anthropic-beta');
  if (beta !== null && (!beta || Buffer.byteLength(beta) > FORWARDED_HEADER_MAX_BYTES
    || beta.split(',').some((entry) => !ANTHROPIC_BETA_TOKEN_PATTERN.test(entry.trim())))) {
    return 'anthropic-beta must be a comma-separated list of beta identifiers';
  }
  return null;
}

function validDateHeader(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const timestamp = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const date = new Date(timestamp);
  return date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() === Number(match[2]) - 1
    && date.getUTCDate() === Number(match[3]);
}

function anthropicHeader(req, name) {
  const value = rawHeader(req, name);
  return value === null ? '' : value;
}

function rawHeader(req, name) {
  const wanted = String(name || '').trim().toLowerCase();
  const entry = Object.entries(req?.headers || {}).find(([headerName]) => headerName.toLowerCase() === wanted);
  if (!entry) return null;
  const value = Array.isArray(entry[1]) ? entry[1][0] : entry[1];
  return typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : '';
}

function nativeRateLimitError(errorBytes, path) {
  const base = { type: 'rate_limit_error', code: 'upstream_rate_limited', message: 'Upstream rate limit exceeded', param: null };
  const nativeCodexRoute = isBackendResponsesRoute(path)
    || path === '/backend-api/codex/responses/compact'
    || path === '/backend-api/codex/v1/responses/compact';
  if (!nativeCodexRoute) return base;
  if (!errorBytes || errorBytes.byteLength > 65_536) return base;
  const parsed = parseJson(errorBytes);
  const error = plainObject(parsed?.error) ? parsed.error : plainObject(parsed) ? parsed : null;
  if (!error) return base;
  const type = typeof error.type === 'string' && NATIVE_RATE_LIMIT_TYPES.has(error.type) ? error.type : 'rate_limit_error';
  const code = typeof error.code === 'string' && NATIVE_RATE_LIMIT_CODES.has(error.code) ? error.code : 'upstream_rate_limited';
  const result = { ...base, type, code };
  const nowSeconds = Math.floor(Date.now() / 1_000);
  if (Number.isInteger(error.resets_at) && error.resets_at >= nowSeconds - 300 && error.resets_at <= nowSeconds + MAX_NATIVE_RESET_SECONDS) {
    result.resets_at = error.resets_at;
  }
  if (Number.isInteger(error.resets_in_seconds) && error.resets_in_seconds >= 0 && error.resets_in_seconds <= MAX_NATIVE_RESET_SECONDS) {
    result.resets_in_seconds = error.resets_in_seconds;
  }
  return result;
}

function responsesToChat(response, chatPayload = {}) {
  const output = Array.isArray(response.output) ? response.output : [];
  const text = typeof response.output_text === 'string'
    ? response.output_text
    : output
      .filter((item) => item?.type === 'message' && Array.isArray(item.content))
      .flatMap((item) => item.content)
      .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  const calls = output.filter((item) => ['function_call', 'custom_tool_call'].includes(item?.type)).map((item) => item.type === 'custom_tool_call'
    ? {
        id: item.call_id || item.id,
        type: 'custom',
        custom: { name: typeof item.name === 'string' ? item.name : 'tool', input: typeof item.input === 'string' ? item.input : '' }
      }
    : {
        id: item.call_id || item.id,
        type: 'function',
        function: { name: typeof item.name === 'string' ? item.name : 'tool', arguments: typeof item.arguments === 'string' ? item.arguments : '' }
      });
  const usage = response.usage;
  const incomplete = response.status === 'incomplete' || response[TERMINAL_EVENT_TYPE] === 'response.incomplete';
  const finishReason = incomplete
    ? ['content_filter', 'content-filter'].includes(response.incomplete_details?.reason) ? 'content_filter' : 'length'
    : calls.length ? 'tool_calls' : 'stop';
  return {
    id: response.id || `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: Number.isInteger(response.created) ? response.created : Number.isInteger(response.created_at) ? response.created_at : Math.floor(Date.now() / 1000),
    model: typeof response.model === 'string' ? response.model : typeof chatPayload.model === 'string' ? chatPayload.model : 'unknown',
    choices: [{ index: 0, message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason }],
    ...(usage ? { usage: chatUsage(usage) || {} } : {}),
    ...(typeof response.service_tier === 'string' ? { service_tier: response.service_tier } : {})
  };
}

async function collectCodexResponse(response, upstreamDeadlines = {}) {
  let collectedUsage = null;
  const observer = isEventStream(response) ? createSseUsageObserver() : null;
  const observe = observer ? (chunk, final = false) => observer.write(chunk, final) : null;
  try {
    const bytes = await readResponseBytes(response, 16 * 1024 * 1024, upstreamDeadlines, observe);
    observe?.(new Uint8Array(), true);
    const collected = collectEventStreamText(bytes.toString('utf8')) || parseJson(bytes);
    collectedUsage = mergeUsage(observer?.usage, extractUsage(collected));
    const policyFailure = collected?.[TERMINAL_EVENT_TYPE] === 'response.failed' && misalignmentPolicyFailure({ response: collected });
    const validJsonResponse = policyFailure || collected && typeof collected === 'object' && !Array.isArray(collected) && typeof collected.id === 'string';
    if (!validJsonResponse) throw new Error('Invalid upstream response terminal');
    Object.defineProperty(collected, COLLECTED_USAGE, { value: collectedUsage });
    return collected;
  } catch (error) {
    // Retain statistics already parsed from complete events, never incomplete JSON.
    const usage = collectedUsage || observer?.usage;
    if (hasMeasuredUsage(usage)) error.gatewayMeasuredUsage = usage;
    throw error;
  }
}

function collectEventStreamText(text) {
  const events = splitSseBlocks(text).map(eventData).filter(Boolean);
  const terminal = events.findLast((event) => event?.response && ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type));
  if (!terminal) return null;
  const response = { ...terminal.response };
  Object.defineProperty(response, TERMINAL_EVENT_TYPE, { value: terminal.type });
  if (!Array.isArray(response.output) || response.output.length === 0) {
    const items = events.filter((event) => event.type === 'response.output_item.done' && event.item).map((event) => event.item);
    if (items.length) response.output = items;
    else {
      const deltas = events.filter((event) => event.type === 'response.output_text.delta' && typeof event.delta === 'string').map((event) => event.delta);
      const done = events.filter((event) => event.type === 'response.output_text.done' && typeof event.text === 'string').map((event) => event.text);
      const outputText = (deltas.length ? deltas : done).join('');
      if (outputText) response.output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: outputText }] }];
    }
  }
  return response;
}

async function streamResponse({ response, res, sourcePath, transformChat, hideChatUsage = false, sanitizePublicResponses, publicResponsesNamespaces, nativeMisalignmentDetails = false, restoreCodexMultiAgent = false, claudeToolAliases = new Map(), claudeModelAlias = null, claudeDiagnosticsState = null, store, upstream, admission = null, attemptId, startedAt, payload, accounting, lifecycle = null, responseStatusCode = null, responseOptions = {}, upstreamDeadlines = {}, onSuccessfulTerminal = null, onSuccessfulCompletion = null, logger = null, nativeTurnLease = null }) {
  const headers = responseHeaders(response, transformChat || sanitizePublicResponses ? 'text/event-stream' : null, responseOptions);
  res.writeHead(response.status, headers);
  const reader = response.body?.getReader();
  if (!reader) {
    if (transformChat) res.end(chatStreamFailure());
    else if (sanitizePublicResponses) res.end(publicStreamFailure());
    else res.end();
    finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: 'upstream_stream_failed', responseStatusCode, termination: 'http_protocol_error' });
    return;
  }
  let downstreamClosed = false;
  // The first observed cause wins; a clean body end yields to a later failure.
  let termination = null;
  const observeTermination = (cause) => { if (!termination || termination === 'http_body_done') termination = cause; };
  let visible = false;
  let terminal = false;
  let completed = false;
  let failedIncompleteTerminal = false;
  let usage;
  let claudeMessageId = '';
  let healthOutcome = null;
  let parserState = createSseParserState();
  const nativeSse = upstream.type === 'codex' && !transformChat && !sanitizePublicResponses;
  const nativeParser = nativeSse ? createNativeSseState() : null;
  let nativePreamble = [];
  let nativePreambleBytes = 0;
  let nativeOutputStarted = false;
  const decoder = new TextDecoder();
  const publicState = sanitizePublicResponses ? createPublicResponsesState(publicResponsesNamespaces) : null;
  // Synthetic terminals continue the stream's own sequence so a client never sees it restart.
  const nextPublicSequence = () => publicState ? (publicState.sequence = Math.min(Number.MAX_SAFE_INTEGER, publicState.sequence + 1)) : 0;
  const chatState = transformChat ? createChatStreamState(payload) : null;
  const writeNative = async (block, parsed) => {
    if (!nativeSse && !nativeTurnLease) return writeChunk(res, block);
    if (nativeTurnLease) {
      nativeWriteStarted(nativeTurnLease);
      await store.flushDurability();
    }
    await new Promise((resolve, reject) => {
      const onClose = () => { cleanup(); reject(new Error('Downstream closed during write')); };
      const cleanup = () => res.off('close', onClose);
      res.once('close', onClose);
      if (res.destroyed) return onClose();
      res.write(block, (error) => { cleanup(); if (error) reject(error); else { if (nativeTurnLease) nativeEventWritten(nativeTurnLease, parsed); resolve(); } });
    });
    if (nativeTurnLease) await store.flushDurability();
  };
  const flushNativePreamble = async () => {
    const held = nativePreamble;
    nativePreamble = [];
    nativePreambleBytes = 0;
    for (const part of held) await writeNative(part.wire, eventData(part.block));
  };
  res.once('close', () => {
    if (!res.writableEnded) {
      downstreamClosed = true;
      observeTermination('downstream_closed');
    }
    void reader.cancel('Downstream closed').catch(() => {});
  });
  const relayEvent = async (event, wire = `${event}\n\n`) => {
    if (terminal || downstreamClosed) return;
    if (hasSseData(event)) gatewayDiagnosticsForStore(store).firstSseEvent(attemptId);
    const decoded = decodeSseBlock(event);
    const parsedRaw = decoded.kind === 'event' ? restoreCodexMultiAgentResponse(decoded.event, restoreCodexMultiAgent) : null;
    const parsedWithTools = parsedRaw ? restoreClaudeToolAliases(parsedRaw, claudeToolAliases) : null;
    const parsed = parsedWithTools ? restoreClaudeModelAlias(parsedWithTools, claudeModelAlias) : null;
    if (!parsed) {
      if (!hasSseData(event)) return;
      if (event.includes('data: [DONE]')) {
        if (sanitizePublicResponses) await writeChunk(res, `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' }, sequence_number: nextPublicSequence() })}\n\n`);
        else if (!transformChat) await writeNative(wire, null);
        terminal = true;
        completed = true;
        healthOutcome = { class: 'success', retryable: false };
        void reader.cancel('Upstream terminal event').catch(() => {});
      } else if (sanitizePublicResponses || transformChat) {
        terminal = true;
        if (transformChat) await writeChunk(res, chatStreamFailure());
        else await writeChunk(res, publicStreamFailure(nextPublicSequence()));
      } else {
        await writeNative(wire, null);
      }
      return;
    }
    usage = mergeUsage(usage, extractUsage(parsed));
    if (failedIncompleteResponse(parsed)) failedIncompleteTerminal = true;
    if (upstream.type === 'claude' && parsed?.type === 'message_start' && typeof parsed.message?.id === 'string') claudeMessageId = parsed.message.id;
    const successfulTerminal = successfulSseTerminal(parsed, upstream.type, sourcePath);
    if (['response.failed', 'error'].includes(parsed.type) || parsed.type === 'response.incomplete' && !successfulTerminal) {
      healthOutcome = {
        ...classifySseEvent(parsed, {
          allowMisalignmentPolicy: transformChat || sanitizePublicResponses,
          upstreamType: upstream.type,
          headers: response.headers
        }),
        model: payload?.model
      };
    }
    if (transformChat) {
      for (const chunk of normalizeChatEvent(parsed, chatState)) await writeChunk(res, chunk === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(chunk)}\n\n`);
      visible ||= chatState.visible;
      terminal ||= chatState.terminal;
      if (chatState.reconciliationFailed) {
        completed = false;
        healthOutcome = { class: 'neutral', retryable: false, errorCode: 'upstream_tool_snapshot_inconsistent' };
        void reader.cancel('Upstream tool call snapshot is inconsistent').catch(() => {});
      } else if (successfulTerminal) {
        onSuccessfulTerminal?.(parsed.response);
        healthOutcome = { class: 'success', retryable: false };
        completed = true;
      }
      return;
    }
    if (sanitizePublicResponses) {
      const projected = normalizePublicResponsesEvent(parsed, publicState);
      for (const chunk of projected) await writeChunk(res, chunk);
      visible ||= publicState.visible;
      terminal ||= publicState.terminal;
      if (publicState.completionFailure) {
        completed = false;
        healthOutcome = { class: 'neutral', retryable: false, errorCode: publicState.completionFailure };
      } else if (projected.some((chunk) => ['response.completed', 'response.incomplete'].includes(decodeSseBlock(chunk).event?.type))) {
        const terminalResponse = decodeSseBlock(projected.at(-1)).event?.response;
        onSuccessfulTerminal?.(terminalResponse);
        healthOutcome = { class: 'success', retryable: false };
        completed = true;
      }
      return;
    }
    const type = parsed.type;
    if (type === 'response.failed' || type === 'error' || failedIncompleteResponse(parsed)) {
      terminal = true;
      healthOutcome = parsed.error?.code === 'native_preamble_limit_exceeded'
        ? { class: 'neutral', retryable: false, errorCode: 'native_preamble_limit_exceeded' } : {
        ...classifySseEvent(parsed, {
          allowMisalignmentPolicy: transformChat || sanitizePublicResponses,
          upstreamType: upstream.type,
          headers: response.headers
        }),
        model: payload?.model
      };
      if (transformChat) await writeChunk(res, chatStreamFailure('upstream_response_failed', 'Upstream response failed'));
      else if (sanitizePublicResponses) await writeChunk(res, publicStreamFailure(nextPublicSequence()));
      else {
        const nativeEvent = nativeMisalignmentDetails ? projectNativeMisalignmentEvent(parsed) : parsed;
        await writeNative(claudeToolAliases.size || claudeModelAlias?.forceMapping || nativeEvent !== parsed ? encodeSseEvent(nativeEvent) : wire, nativeEvent);
      }
      void reader.cancel('Upstream terminal event').catch(() => {});
      return;
    }
    if (hideChatUsage && parsed.usage !== undefined) {
      // The gateway asked for this usage itself; the client did not.
      const { usage: _usage, ...rest } = parsed;
      if (Array.isArray(rest.choices) && rest.choices.length) {
        await writeNative(`data: ${JSON.stringify(rest)}\n\n`, rest);
        visible = true;
      }
      return;
    }
    const nativeEvent = nativeMisalignmentDetails ? projectNativeMisalignmentEvent(parsed) : parsed;
    await writeNative(claudeToolAliases.size || claudeModelAlias?.forceMapping || nativeEvent !== parsed ? encodeSseEvent(nativeEvent) : wire, nativeEvent);
    visible = true;
    if (successfulTerminal) {
      onSuccessfulTerminal?.(parsed.response);
      healthOutcome = { class: 'success', retryable: false };
      terminal = true;
      completed = true;
      void reader.cancel('Upstream terminal event').catch(() => {});
    }
  };
  const relayNativeParts = async (parts) => {
    for (const part of parts) {
      if (terminal || downstreamClosed) break;
      if (part.kind === 'preamble_overflow' && !nativeOutputStarted) {
        throw Object.assign(new Error('Native SSE preamble exceeded buffer limit'), { nativePreambleLimit: true });
      }
      if (!nativeOutputStarted && part.kind === 'block' && nativeSsePreamble(part.block)
        && ['response.created', 'response.in_progress', 'response.metadata', 'codex.response.metadata'].includes(eventData(part.block)?.type)) {
        const bytes = Buffer.byteLength(part.wire);
        if (bytes > NATIVE_SSE_EVENT_BYTES - nativePreambleBytes) {
          throw Object.assign(new Error('Native SSE preamble exceeded buffer limit'), { nativePreambleLimit: true });
        }
        nativePreamble.push(part);
        nativePreambleBytes += bytes;
        continue;
      }
      if (part.kind === 'raw' || part.kind === 'preamble_overflow') {
        await flushNativePreamble();
        nativeOutputStarted = true;
        await writeNative(part.wire, null);
        visible = true;
      } else if (hasSseData(part.block)) {
        await flushNativePreamble();
        nativeOutputStarted = true;
        await relayEvent(part.block, part.wire);
      } else {
        await writeNative(part.wire, null);
      }
    }
  };
  try {
    while (!downstreamClosed && !terminal) {
      const { done, value } = await readWithIdleDeadline(reader, upstreamDeadlines);
      if (done) {
        // Cancelling the reader after a client close also ends the read.
        if (!downstreamClosed) observeTermination('http_body_done');
        break;
      }
      const text = decoder.decode(value, { stream: true });
      if (nativeSse) {
        await relayNativeParts(consumeNativeSse(nativeParser, text));
        continue;
      }
      const result = consumeSseChunk(parserState, text);
      parserState = result.state;
      if (result.overflow) throw Object.assign(new Error('SSE event exceeded buffer limit'), { sseOverflow: true });
      for (const event of result.blocks) await relayEvent(event);
    }
    if (nativeSse) await relayNativeParts(consumeNativeSse(nativeParser, decoder.decode(), { eof: true }));
    const final = consumeSseChunk(parserState, nativeSse ? '' : decoder.decode());
    parserState = final.state;
    if (final.overflow) throw Object.assign(new Error('SSE event exceeded buffer limit'), { sseOverflow: true });
    for (const event of final.blocks) await relayEvent(event);
    const pending = pendingSseBlock(parserState);
    if (pending.trim() && !terminal) await relayEvent(pending);
    if (!downstreamClosed && visible && !terminal) {
      terminal = true;
      if (transformChat) await writeChunk(res, chatStreamFailure());
      else if (sanitizePublicResponses) await writeChunk(res, publicStreamFailure(nextPublicSequence()));
    }
    if (transformChat && completed && !chatState.terminal && !downstreamClosed) await writeChunk(res, 'data: [DONE]\n\n');
  } catch (error) {
    logProxyFailure(logger, 'stream', upstream.id, error);
    const cause = downstreamClosed ? 'downstream_closed' : streamTerminationCause(error);
    if (cause) observeTermination(cause);
    healthOutcome ||= error.nativePreambleLimit
      ? { class: 'neutral', retryable: false, errorCode: 'native_preamble_limit_exceeded' }
      : classifyTransportError(error, { clientCancelled: downstreamClosed });
    if (!downstreamClosed && visible && !terminal) {
      terminal = true;
      if (transformChat) await writeChunk(res, chatStreamFailure());
      else if (sanitizePublicResponses) await writeChunk(res, publicStreamFailure(nextPublicSequence()));
    }
  } finally {
    finishNativeTurn(nativeTurnLease, completed ? 'succeeded' : 'interrupted');
    void reader.cancel('Stream response finished').catch(() => {});
    reader.releaseLock();
    if (!res.writableEnded && !res.destroyed) res.end();
    if (upstream.type === 'claude' && completed) commitClaudeDiagnostics(claudeDiagnosticsState, claudeMessageId);
    if (completed) {
      onSuccessfulCompletion?.();
      settleUsage(store, upstream, attemptId, startedAt, usage, payload, accounting, lifecycle, responseStatusCode);
    } else {
      if (chatState?.reconciliationFailed && usage) {
        settleUsage(store, upstream, attemptId, startedAt, usage, payload, accounting, lifecycle, responseStatusCode, {
          errorCode: 'upstream_tool_snapshot_inconsistent', termination
        });
      } else if (hasMeasuredUsage(usage)) {
        settleUsage(store, upstream, attemptId, startedAt, usage, payload, accounting, lifecycle, responseStatusCode, {
          errorCode: downstreamClosed ? 'downstream_closed' : healthOutcome?.errorCode || 'upstream_stream_failed', termination
        });
      } else {
        accounting.sharingStore?.releaseReservation(
          attemptId,
          downstreamClosed ? 'downstream_closed' : healthOutcome?.errorCode || 'upstream_stream_failed'
        );
        if (lifecycle) finalizeGatewayFailure(store, lifecycle, attemptId, { errorCode: downstreamClosed ? 'downstream_closed' : healthOutcome?.errorCode || 'upstream_stream_failed', responseStatusCode, termination });
        else if (response.ok && usage && !failedIncompleteTerminal && !nativeTurnLease && !publicState?.completionFailure) settleUsage(store, upstream, attemptId, startedAt, usage, payload, accounting);
      }
    }
    if (!completed && hasMeasuredUsage(usage)) await store.flushDurability().catch(() => {});
    if (admission) {
      const outcome = healthOutcome || (downstreamClosed
        ? { class: 'neutral', retryable: false, transport: 'cancelled' }
        : { class: 'transient', retryable: true, transport: 'incomplete_stream' });
      store.settleUpstreamAttempt(upstream.id, admission, outcome);
    }
  }
}

// Unrecognized exceptions may be gateway-side, so they record no cause.
function streamTerminationCause(error) {
  if (error?.nativePreambleLimit) return 'pooler_stream_cancel';
  if (error?.sseOverflow) return 'http_protocol_error';
  const { transport } = classifyTransportError(error);
  if (transport === 'timeout' || transport === 'UND_ERR_BODY_TIMEOUT') return 'http_receive_timeout';
  return ['transport', 'cancelled'].includes(transport) ? null : 'http_transport_error';
}

function publicStreamFailure(sequenceNumber = 0) {
  return `event: error\ndata: ${JSON.stringify({ type: 'error', sequence_number: sequenceNumber, code: 'server_error', message: 'upstream request failed: stream interrupted before terminal response event', param: null, error: { type: 'server_error', code: 'server_error', message: 'upstream request failed: stream interrupted before terminal response event', param: null } })}\n\n`;
}

function chatStreamFailure(code = 'server_error', message = 'upstream request failed: stream interrupted before terminal response event') {
  return `data: ${JSON.stringify({ error: { type: 'server_error', code, message, param: null } })}\n\n`;
}

function hasSseData(event) {
  return event.split(/\r?\n/).some((line) => line.startsWith('data:'));
}

function eventData(event) {
  const decoded = decodeSseBlock(event);
  return decoded.kind === 'event' ? decoded.event : null;
}

function successfulSseTerminal(event, upstreamType, sourcePath) {
  if (['compass', 'claude'].includes(upstreamType) && sourcePath === '/v1/messages' && event?.type === 'message_stop') return true;
  return ['response.completed', 'response.incomplete'].includes(event?.type)
    && !quotaIncompleteReason(event)
    && event.response?.status !== 'failed'
    && !event.error
    && !event.response?.error
    && !failedIncompleteResponse(event);
}

function gatewayOutcomeCode(outcome) {
  if (outcome?.class === 'caller') return outcome.modelNotFound ? 'upstream_model_unavailable' : 'upstream_request_rejected';
  if (outcome?.class === 'credential') return 'upstream_authentication_failed';
  if (outcome?.class === 'quota') return 'upstream_quota_exhausted';
  if (outcome?.class === 'transient') return 'upstream_response_failed';
  return 'upstream_response_failed';
}

function logProxyFailure(logger, stage, upstreamId, error) {
  logger?.warn?.(`proxy ${stage} failed for upstream ${upstreamId}: ${error?.name || 'Error'}`);
}

function logUpstreamHttpFailure(logger, { upstream, path, model = null, upstreamStatus, publicStatus, outcome, callerDiag = null, errorCode }) {
  if (!logger?.warn) return;
  const provider = upstream?.quotaSource ? `${upstream.type}/${upstream.quotaSource}` : (upstream?.type || 'unknown');
  const safeModel = typeof model === 'string' && /^[A-Za-z0-9_.:/-]{1,100}$/.test(model) ? `, model=${model}` : '';
  const rawCode = typeof outcome?.errorCode === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(outcome.errorCode) ? outcome.errorCode : '';
  const outcomeDetail = rawCode ? `${outcome?.class || 'unknown'}/${rawCode}` : (outcome?.class || 'unknown');
  const categoryPart = callerDiag?.category
    ? `, category=${callerDiag.category}${callerDiag.param ? `, param=${callerDiag.param}` : ''}, shape=${callerDiag.shape || 'unknown'}${callerDiag.errorType ? `, errorType=${callerDiag.errorType}` : ''}`
    : '';
  logger.warn(
    `proxy upstream error for upstream ${upstream?.id || 'unknown'} (${provider}, route=${path || 'unknown'}${safeModel}, upstreamStatus=${upstreamStatus}, publicStatus=${publicStatus}, outcome=${outcomeDetail}${categoryPart}, code=${errorCode || 'unknown'})`
  );
}

function shareFailureDetails(upstream, statusCode, upstreamCode = null) {
  const details = {};
  if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) details.statusCode = statusCode;
  if (typeof upstreamCode === 'string' && upstreamCode) details.upstreamCode = upstreamCode;
  if (upstream?.type) details.upstreamType = upstream.type;
  if (upstream?.quotaSource) details.quotaSource = upstream.quotaSource;
  return Object.keys(details).length ? details : null;
}

function settleUsage(store, upstream, attemptId, startedAt, body, payload = {}, accounting = {}, lifecycle = null, responseStatusCode = null, failure = null) {
  const usage = body?.[COLLECTED_USAGE] || (body?.inputTokens !== undefined || body?.upstreamCostMicros !== undefined ? body : extractUsage(body));
  const settlement = usage?.upstreamCostMicros === undefined
    ? priceUsage([body?.model, body?.response?.model, payload?.model], usage, startedAt, payload?.service_tier, { cacheWriteTtl: requestCacheWriteTtl(payload) })
    : { settledCostMicros: usage.upstreamCostMicros, costSource: 'upstream_reported' };
  const failureDetails = failure ? shareFailureDetails(upstream, responseStatusCode, failure.upstreamCode) : null;
  try {
    if (lifecycle) store.finalizeGatewayRequest({ requestId: lifecycle.id, attemptId, status: failure ? 'failed' : 'succeeded', errorCode: failure?.errorCode, termination: failure?.termination, responseStatusCode, usage, settledCostMicros: settlement?.settledCostMicros ?? null, costSource: settlement?.costSource ?? null });
    else {
      if (!accounting.shareSessionId) store.recordGatewayUsage({ ...accounting, attemptId, startedAt, usage, settledCostMicros: settlement?.settledCostMicros ?? null });
      if (settlement) store.addUsage(upstream.id, { attemptId, startedAt, ...settlement });
    }
    if (settlement) store.addSessionUsage(accounting.sessionId, upstream.id, settlement.settledCostMicros, accounting.scopeId, accounting.apiKeyId);
    if (settlement && accounting.shareSessionId) {
      accounting.sharingStore?.settleSession(accounting.shareSessionId, attemptId, settlement.settledCostMicros, failure?.errorCode || null, failureDetails);
    } else if (accounting.shareSessionId) {
      accounting.sharingStore?.releaseReservation(attemptId, failure?.errorCode || null, failureDetails);
    }
  } catch {
    if (accounting.shareSessionId) accounting.sharingStore?.releaseReservation(attemptId, 'accounting_failed', failureDetails);
    // Accounting must not replace a successful provider response.
  }
}

function settleFailedAttempt(req, store, upstream, attemptId, startedAt, body, payload, errorCode, responseStatusCode = 502, upstreamCode = null) {
  const usage = body?.[COLLECTED_USAGE] || (body?.inputTokens !== undefined || body?.upstreamCostMicros !== undefined ? body : extractUsage(body));
  if (hasMeasuredUsage(usage)) {
    settleUsage(store, upstream, attemptId, startedAt, usage, payload, requestAccounting(req), null, responseStatusCode, { errorCode, upstreamCode });
  } else releaseShareRequest(req, attemptId, errorCode, shareFailureDetails(upstream, responseStatusCode, upstreamCode));
}

function retryGatewayAttempt(store, lifecycle, attemptId, details) {
  if (!lifecycle) return;
  try { store.retryGatewayAttempt(lifecycle.id, attemptId, details); } catch {}
}

function finalizeGatewayFailure(store, lifecycle, attemptId, details) {
  if (!lifecycle) return;
  try { store.finalizeGatewayRequest({ requestId: lifecycle.id, attemptId, status: 'failed', ...details }); } catch {}
}

function learnResponsePin(store, response, upstreamId, scopeId, apiKeyId, req = null) {
  if (response?.[TERMINAL_EVENT_TYPE] === 'response.failed') return;
  try {
    if (req?.proxyAuth?.kind === 'personal_share' && req.proxyAuth.shareSessionId) {
      req.sharingStore?.pinPersonalResponse(req.proxyAuth.personalKeyId, response?.id, req.proxyAuth.shareSessionId, store);
    } else if (apiKeyId) {
      store.pinResponse(response?.id, upstreamId, scopeId, apiKeyId);
    }
  } catch {}
}

function parseJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
}

async function readResponseBytes(response, maxBytes = 16 * 1024 * 1024, upstreamDeadlines = {}, observe = null) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await readWithIdleDeadline(reader, upstreamDeadlines);
      if (done) return Buffer.concat(chunks, size);
      observe?.(value);
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel('Response body exceeded limit').catch(() => {});
        throw Object.assign(new Error('Upstream response body is too large'), { statusCode: 502 });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    void reader.cancel('Response collection finished').catch(() => {});
    reader.releaseLock();
  }
}

async function readBoundedResponse(response, maxBytes = 1024 * 1024, upstreamDeadlines = {}) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  try {
    while (size <= maxBytes) {
      const { done, value } = await readWithIdleDeadline(reader, upstreamDeadlines);
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) break;
      chunks.push(Buffer.from(value));
    }
    void reader.cancel('Error body exceeded limit').catch(() => {});
    return Buffer.alloc(0);
  } catch {
    // The HTTP status still classifies a failed/truncated error body.
    return Buffer.alloc(0);
  } finally {
    void reader.cancel('Error response inspection finished').catch(() => {});
    reader.releaseLock();
  }
}

function validAnthropicError(bytes) {
  const body = parseJson(bytes);
  return body?.type === 'error' && typeof body?.error?.type === 'string' && typeof body?.error?.message === 'string';
}

function sendFailure(res, extraHeaders = {}) {
  const failure = upstreamFailure();
  sendJson(res, failure.status, failure.body, extraHeaders);
}

function retryAfterHeader(response) {
  const value = response?.headers?.get?.('retry-after');
  return typeof value === 'string' && value.length <= 1_024 && !/[\x00-\x1f\x7f]/.test(value)
    ? { 'retry-after': value }
    : {};
}

function isEventStream(response) {
  return response.headers.get('content-type')?.includes('text/event-stream');
}

function writeResponse(res, response, body, responseOptions = {}) {
  res.writeHead(response.status, responseHeaders(response, null, responseOptions));
  res.end(body);
}

function responseHeaders(response, contentType = null, { relayTurnState = false, modelsEtag = null, nativeResponseControls = false } = {}) {
  const headers = { 'content-type': contentType || response.headers.get('content-type') || 'application/json' };
  for (const name of ['cache-control', 'content-disposition', 'request-id', 'retry-after', 'x-request-id', 'x-oai-request-id', 'openai-request-id']) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  for (const [name, value] of response.headers) {
    if ((name.startsWith('anthropic-ratelimit-') || name.startsWith('x-ratelimit-')) && validResponseControlValue(value, true)) headers[name] = value;
  }
  if (relayTurnState) {
    const turnState = response.headers.get('x-codex-turn-state');
    if (turnState) headers['x-codex-turn-state'] = turnState;
  }
  if (nativeResponseControls) Object.assign(headers, nativeResponseControlHeaders(response.headers));
  if (modelsEtag) headers['x-models-etag'] = modelsEtag;
  return headers;
}

function nativeResponseControlHeaders(headers) {
  const projected = {};
  for (const [outputName, inputNames, presence = false] of [
    ['openai-model', ['openai-model', 'x-openai-model']],
    ['x-reasoning-included', ['x-reasoning-included'], true],
    ['x-codex-safety-buffering-enabled', ['x-codex-safety-buffering-enabled'], true],
    ['x-codex-safety-buffering-faster-model', ['x-codex-safety-buffering-faster-model']]
  ]) {
    const value = inputNames.map((name) => headers.get(name)).find((candidate) => validResponseControlValue(candidate, presence));
    if (value !== undefined) projected[outputName] = presence ? 'true' : value;
  }
  return projected;
}

function validResponseControlValue(value, presence = false) {
  return typeof value === 'string'
    && Buffer.byteLength(value) >= (presence ? 0 : 1)
    && Buffer.byteLength(value) <= 1024
    && !/[\x00-\x1f\x7f]/.test(value);
}

function sessionAffinity(req) {
  if (req.codexSearchAffinity) return '';
  return SESSION_HEADERS.map((name) => header(req, name)).find(Boolean) || '';
}

function nativeContinuityAlias(req) {
  const alias = sessionAffinity(req);
  return ['x-codex-window-id', 'x-codex-session-id', 'session_id', 'x-session-id', 'x-session-affinity', 'x-codex-conversation-id']
    .some((name) => alias && header(req, name) === alias) ? alias : '';
}

function requestRequirements(path, payload = {}) {
  return {
    responses: !CLAUDE_MESSAGES_PATHS.has(path),
    streaming: payload.stream === true,
    tools: Array.isArray(payload.tools) && payload.tools.length > 0,
    imageInput: hasInputImage(payload.input || payload.messages),
    reasoning: payload.reasoning !== undefined || payload.reasoning_effort !== undefined,
    serviceTier: typeof payload.service_tier === 'string' && payload.service_tier.trim() ? payload.service_tier.trim().toLowerCase() : ''
  };
}

function hasInputImage(value) {
  if (Array.isArray(value)) return value.some(hasInputImage);
  if (!value || typeof value !== 'object') return false;
  if (value.type === 'input_image' || value.type === 'image_url' || value.type === 'image') return true;
  return Object.values(value).some(hasInputImage);
}

function requestScopeId(req) {
  return req.proxyAuth?.scopeId || DEFAULT_SCOPE_ID;
}

function requestAccounting(req) {
  return {
    get scopeId() { return requestScopeId(req); },
    get apiKeyId() { return isShareCredential(req.proxyAuth) ? null : req.proxyAuth?.id || null; },
    get shareSessionId() { return isShareCredential(req.proxyAuth) ? req.proxyAuth.shareSessionId || null : null; },
    get sharingStore() { return req.sharingStore || null; },
    get sessionId() { return sessionAffinity(req); }
  };
}

function nativeSizeCheckEligible(frame) {
  return frame.type === 'response.create' && frame.generate !== false && frame.previous_response_id == null
    && !(Array.isArray(frame.input) && frame.input.some((item) => plainObject(item) && item.type === 'compaction_trigger'));
}

// Keyed by scope, credential and the digest of exactly one non-blank
// x-codex-window-id; a missing or duplicated window gets no HTTP fallback.
function nativeWebsocketSizeRecoveryKey(req) {
  const windows = req.headersDistinct?.['x-codex-window-id'] || [];
  const window = windows.length === 1 ? windows[0].trim() : '';
  if (!window) return null;
  const { scopeId, apiKeyId } = providerSessionScope(req);
  return JSON.stringify([scopeId, apiKeyId || null, createHash('sha256').update(window).digest('hex')]);
}

function providerSessionScope(req) {
  return {
    scopeId: requestScopeId(req),
    apiKeyId: requestAccounting(req).apiKeyId || req.proxyAuth?.shareSessionId || req.proxyAuth?.personalKeyId
  };
}

function header(req, name) {
  const wanted = String(name || '').trim().toLowerCase();
  const entry = Object.entries(req?.headers || {}).find(([headerName]) => headerName.toLowerCase() === wanted);
  const value = Array.isArray(entry?.[1]) ? entry[1][0] : entry?.[1];
  return typeof value === 'string' ? value.trim() : '';
}

export function isAdditionalGatewayRoute(method, path) {
  return method === 'GET' && ['/api/codex/usage', '/wham/usage', '/backend-api/wham/usage'].includes(path) || method === 'POST' && [
    '/backend-api/transcribe',
    '/backend-api/files'
  ].includes(path) || method === 'POST' && /^\/backend-api\/files\/[^/]+\/uploaded$/.test(path) || method === 'POST' && [
    '/backend-api/codex/images/generations',
    NATIVE_IMAGE_EDITS_PATH
  ].includes(path);
}

export async function proxyRawRequest({ req, res, path, body, store, apiKey = process.env.CODEX_POOLER_API_KEY, fetchImpl = globalThis.fetch, upstreamDeadlines = {}, codexHostHealth = codexHostHealthForStore(store) }) {
  if (!validApiKey(req, apiKey)) {
    sendJson(res, 401, { error: { type: 'authentication_error', message: 'Invalid API key' } }, { 'www-authenticate': 'Bearer' });
    return;
  }
  if (path === NATIVE_IMAGE_EDITS_PATH && isImageEditJson(header(req, 'content-type'))) validateNativeImageEdit(parseJson(body));
  const upstream = chooseRawUpstream(store, req);
  if (!upstream) return sendRoutingError(res, store, req, 'No eligible Codex upstream is available');
  const scope = { model: '', routeClass: 'raw_native', ignoreQuotaCooldown: Boolean(req.ignoreQuotaCooldown) };
  let admission = store.beginUpstreamAttempt(upstream.id, scope);
  if (!admission) return sendRoutingError(res, store, req, 'No eligible Codex upstream is available');
  let credentials;
  try {
    credentials = store.credentials(upstream.id);
  } catch (error) {
    store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
    throw error;
  }
  const startedAt = new Date().toISOString();
  const attemptId = randomUUID();
  if (!reserveShareRequest(req, attemptId, { route: path })) {
    store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
    sendJson(res, 429, {
      error: {
        type: 'rate_limit_error',
        code: 'share_session_exhausted',
        message: 'The share session quota is exhausted'
      }
    });
    return;
  }
  let response;
  try {
    const refreshed = await ensureProviderCredentials(upstream, credentials, {
      fetchImpl,
      saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt)
    });
    if (refreshed) {
      store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
      admission = store.beginUpstreamAttempt(upstream.id, scope);
      if (!admission) {
        releaseShareRequest(req, attemptId, 'no_eligible_backend');
        return sendRoutingError(res, store, req, 'No eligible Codex upstream is available');
      }
    }
  } catch {
    store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
    releaseShareRequest(req, attemptId, 'upstream_credentials_failed');
    sendFailure(res);
    return;
  }
  try {
    let request = buildRawRequest(upstream, req, path, body, credentials);
    response = await requestUpstream(request, fetchImpl, { req, res }, upstreamDeadlines, codexHostHealth, {
      store,
      upstreamId: upstream.id
    });
    persistResponseCookies(response, upstream, credentials, store);
    let authenticationUsage = null;
    let authenticationBody = null;
    if ([401, 403].includes(response.status) && credentials.refreshToken && rawMethodIsSafe(req.method)) {
      const rejected = await collectRejectedResponse(response, upstreamDeadlines);
      response = rejected.response;
      authenticationBody = rejected.bytes;
      authenticationUsage = extractUsage(parseJson(rejected.bytes));
    }
    if ((response.status === 401 || response.status === 403) && !terminalRuntimeAuthDenial(response, authenticationBody) && !hasMeasuredUsage(authenticationUsage) && credentials.refreshToken && rawMethodIsSafe(req.method)) {
      try {
        void response.body?.cancel('Retrying with refreshed credentials').catch(() => {});
        const refreshed = await refreshProviderCredentials(upstream, credentials, {
          fetchImpl,
          saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt)
        });
        if (refreshed) {
          store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
          admission = store.beginUpstreamAttempt(upstream.id, scope);
          if (!admission) {
            releaseShareRequest(req, attemptId, 'no_eligible_backend');
            return sendRoutingError(res, store, req, 'No eligible Codex upstream is available');
          }
        }
      } catch {
        store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
        releaseShareRequest(req, attemptId, 'upstream_authentication_failed');
        sendFailure(res);
        return;
      }
      request = buildRawRequest(upstream, req, path, body, credentials);
      response = await requestUpstream(request, fetchImpl, { req, res }, upstreamDeadlines, codexHostHealth, {
        store,
        upstreamId: upstream.id
      });
      persistResponseCookies(response, upstream, credentials, store);
    }
  } catch (error) {
    if (error instanceof PacingError) {
      try { store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false }); } catch {}
      releaseShareRequest(req, attemptId, `local_pacing_${error.code}`);
      if (error.code === 'aborted') return;
      if (error.code === 'account_removed') {
        sendRoutingError(res, store, req, 'No eligible Codex upstream is available');
        return;
      }
      const failure = pacingUnavailable(error);
      sendJson(res, failure.status, failure.body, failure.headers);
      return;
    }
    if (error?.codexHostPreconnect || error?.codexHostCircuitOpen) {
      store.settleUpstreamAttempt(upstream.id, admission, { class: 'neutral', retryable: false });
      releaseShareRequest(req, attemptId, 'codex_host_unavailable');
      if (error.codexHostCircuitOpen) {
        const failure = codexHostUnavailable(error.retryAfterSeconds);
        sendJson(res, failure.status, failure.body, failure.headers);
      } else {
        sendFailure(res);
      }
      return;
    }
    store.settleUpstreamAttempt(upstream.id, admission, classifyTransportError(error, { clientCancelled: error?.upstreamFailureKind === 'cancelled' }));
    releaseShareRequest(req, attemptId, error?.upstreamFailureKind === 'cancelled' ? 'downstream_closed' : 'upstream_transport_failed');
    sendFailure(res);
    return;
  }
  if (!response.ok) {
    const structuredBody = parseJson(await readBoundedResponse(response.clone(), 1024 * 1024, upstreamDeadlines));
    store.settleUpstreamAttempt(upstream.id, admission, classifyHttpResponse(response, structuredBody));
    settleFailedAttempt(req, store, upstream, attemptId, startedAt, structuredBody, {}, `upstream_http_${response.status}`, response.status);
    await readBoundedResponse(response, 1024 * 1024, upstreamDeadlines);
    sendFailure(res, retryAfterHeader(response));
    return;
  }
  const sessionId = sessionAffinity(req);
  if (sessionId && req.proxyAuth?.kind !== 'personal_share') {
    store.pinSession(sessionId, upstream.id, requestScopeId(req), requestAccounting(req).apiKeyId);
  }
  if (isEventStream(response)) {
    let streamUsage;
    let terminalEvent = null;
    try {
      const streamed = await streamPassthrough(response, res, (event) => {
        streamUsage = mergeUsage(streamUsage, extractUsage(event));
        if (['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(event.type)) terminalEvent = event;
      }, upstreamDeadlines);
      const outcome = streamed.cancelled
        ? { class: 'neutral', retryable: false }
        : terminalEvent
          ? classifySseEvent(terminalEvent)
          : { class: 'transient', retryable: true };
      store.settleUpstreamAttempt(upstream.id, admission, outcome);
      if (['response.completed', 'response.incomplete'].includes(terminalEvent?.type) && !failedIncompleteResponse(terminalEvent)) {
        settleUsage(store, upstream, attemptId, startedAt, streamUsage, {}, requestAccounting(req));
      } else {
        settleFailedAttempt(req, store, upstream, attemptId, startedAt, streamUsage, {},
          streamed.cancelled ? 'downstream_closed' : terminalEvent?.type === 'error' || terminalEvent?.type === 'response.failed' || failedIncompleteResponse(terminalEvent)
            ? 'upstream_response_failed' : 'upstream_stream_incomplete');
      }
    } catch (error) {
      store.settleUpstreamAttempt(upstream.id, admission, classifyTransportError(error, { clientCancelled: error?.upstreamFailureKind === 'cancelled' }));
      settleFailedAttempt(req, store, upstream, attemptId, startedAt, streamUsage, {}, error?.upstreamFailureKind === 'cancelled' ? 'downstream_closed' : 'upstream_stream_failed');
      if (!res.headersSent) sendFailure(res);
      else res.destroy();
    }
    return;
  }
  let bytes;
  try {
    bytes = await readResponseBytes(response, 16 * 1024 * 1024, upstreamDeadlines);
  } catch (error) {
    const cancelled = req.aborted || res.destroyed || error?.upstreamFailureKind === 'cancelled';
    store.settleUpstreamAttempt(upstream.id, admission, classifyTransportError(error, { clientCancelled: cancelled }));
    releaseShareRequest(req, attemptId, cancelled ? 'downstream_closed' : 'upstream_response_failed');
    throw error;
  }
  store.settleUpstreamAttempt(upstream.id, admission, { class: 'success', retryable: false });
  settleUsage(store, upstream, attemptId, startedAt, parseJson(bytes), {}, requestAccounting(req));
  writeResponse(res, response, bytes);
}

export async function proxyModelsRequest({ req, res, path, store, apiKey = process.env.CODEX_POOLER_API_KEY, fetchImpl = globalThis.fetch, upstreamDeadlines = {}, codexHostHealth = codexHostHealthForStore(store), claudeConfig = null }) {
  if (!validApiKey(req, apiKey)) {
    sendJson(res, 401, { error: { type: 'authentication_error', message: 'Invalid API key' } }, { 'www-authenticate': 'Bearer' });
    return;
  }
  if (isClaudeModelsRequest(req)) {
    const upstreamIds = req.proxyAuth?.kind === 'share_session'
      ? [req.proxyAuth.upstreamId]
      : req.proxyAuth?.kind === 'personal_share'
        ? personalShareSessions(req).map(({ upstreamId }) => upstreamId)
        : null;
    sendJson(res, 200, buildClaudeModelsResponse(store, requestScopeId(req), claudeConfig, { upstreamIds }));
    return;
  }
  const modelCatalog = modelCatalogForStore(store);
  const discoveryOptions = { fetchImpl, upstreamDeadlines, codexHostHealth, cacheTtlMs: MODEL_LISTING_TTL_MS };
  let catalog;
  if (req.proxyAuth?.kind === 'share_session') {
    await modelCatalog.discoverAccount(req.proxyAuth.upstreamId, discoveryOptions);
    catalog = modelCatalog.scopedAccountCatalog(req.proxyAuth.upstreamId, requestScopeId(req), MODEL_LISTING_TTL_MS);
  } else if (req.proxyAuth?.kind === 'personal_share') {
    const sessions = personalShareSessions(req);
    await Promise.all(sessions.map(({ upstreamId }) => modelCatalog.discoverAccount(upstreamId, discoveryOptions)));
    catalog = modelCatalog.scopedAccountsCatalog(sessions.map(({ upstreamId }) => upstreamId), requestScopeId(req), MODEL_LISTING_TTL_MS);
  } else {
    catalog = await modelCatalog.resolve(requestScopeId(req), discoveryOptions);
  }
  if (!catalog) {
    sendJson(res, 503, { error: { type: 'server_error', code: 'share_session_upstream_unavailable', message: 'The share session upstream is unavailable' } });
    return;
  }
  if (path === '/v1/models') {
    sendJson(res, 200, { object: 'list', data: catalog.publicModels }, { etag: catalog.publicEtag });
  } else {
    const projected = projectCodexCatalog(catalog, header(req, 'user-agent'));
    sendJson(res, 200, { models: projected.nativeModels }, { etag: projected.etag, vary: 'User-Agent' });
  }
}

function chooseRawUpstream(store, req) {
  const scopeId = requestScopeId(req);
  const sessionId = sessionAffinity(req);
  const apiKeyId = requestAccounting(req).apiKeyId;
  const personalKey = req.proxyAuth?.kind === 'personal_share';
  const personalSessions = personalShareSessions(req, { sessionId });
  if (personalKey) req.personalShareSessions = personalSessions;
  const sharedUpstreamId = req.proxyAuth?.kind === 'share_session' ? req.proxyAuth.upstreamId : '';
  const pinnedId = sharedUpstreamId || (personalKey ? '' : store.sessionUpstream(sessionId, scopeId, apiKeyId));
  const rotationUpstreamId = personalKey ? null : store.sessionRotationUpstream(sessionId, scopeId, apiKeyId);
  const headerRequestedId = header(req, 'x-upstream-id');
  if (sharedUpstreamId && headerRequestedId && headerRequestedId !== sharedUpstreamId) return null;
  const requestedId = sharedUpstreamId || headerRequestedId;
  const candidateIds = personalKey
    ? personalSessions.map((session) => session.upstreamId)
    : requestedId
      ? [requestedId]
      : null;
  const candidates = store.candidatePlan({
    affinityId: pinnedId,
    ignoreQuotaCooldown: Boolean(req.ignoreQuotaCooldown),
    requestedId,
    preferredType: 'codex',
    requiredType: 'codex',
    rotateFromId: pinnedId || requestedId ? '' : rotationUpstreamId,
    candidateIds,
    scopeId,
    apiKeyId,
    requestSeed: sessionId || header(req, 'idempotency-key') || header(req, 'x-client-request-id') || (req.gatewayRoutingSeed ||= randomUUID()),
    routeClass: 'raw_native'
  });
  const allowed = personalKey
    ? candidates.filter((candidate) => personalSessions.some((session) => session.upstreamId === candidate.id))
    : candidates;
  const chosen = allowed.find((candidate) => selectPersonalShareSession(req, candidate.id, { affinityId: sessionId }));
  return chosen ? store.get(chosen.id, scopeId) : null;
}

function rawMethodIsSafe(method) {
  return ['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());
}

function buildRawRequest(upstream, req, path, body, credentials) {
  return {
    method: req.method,
    url: `${defaultBaseUrl(upstream.type)}${rawTargetPath(path)}`,
    headers: rawHeaders(upstream, credentials, req, { inheritClient: true }),
    body: body.length ? body : undefined
  };
}

function rawTargetPath(path) {
  if (path === '/v1/files') return '/backend-api/files';
  if (path.startsWith('/v1/files/')) return `/backend-api/files/${path.slice('/v1/files/'.length)}`;
  if (path === '/v1/audio/transcriptions') return '/backend-api/transcribe';
  if (path === '/v1/images/generations') return '/backend-api/codex/images/generations';
  if (path === '/v1/images/edits') return '/backend-api/codex/images/edits';
  return path;
}

function backendWebSocketMetadata(req) {
  const headers = {};
  for (const name of BACKEND_METADATA_HEADERS) {
    const value = header(req, name);
    if (!value) continue;
    const projected = projectBackendMetadataHeader(name, value);
    if (projected !== null) headers[name] = projected;
  }
  for (const name of PROVIDER_SESSION_HEADERS) {
    const value = header(req, name);
    if (validProviderSessionHeader(value)) headers[name] = value;
  }
  return headers;
}

function validProviderSessionHeader(value) {
  return typeof value === 'string' && PROVIDER_SESSION_HEADER_PATTERN.test(value);
}

function publicWebSocketSessionId(payload, req) {
  return promptCacheSessionId(providerSessionScope(req), payload?.prompt_cache_key);
}

function rawHeaders(upstream, credentials, req, protocolOptions = {}) {
  const headers = {
    authorization: `Bearer ${credentials.accessToken || credentials.projectKey}`,
    accept: typeof req.headers.accept === 'string' ? req.headers.accept : '*/*'
  };
  if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
  if (upstream.type === 'codex') Object.assign(headers, codexProtocolHeaders(req, protocolOptions), codexCookieHeaders(credentials), upstream.accountId ? { 'chatgpt-account-id': upstream.accountId } : {});
  return headers;
}

function persistResponseCookies(response, upstream, credentials, store) {
  if (upstream.type === 'codex' && captureCodexCookies(response, credentials)) {
    store.persistCredentials(upstream.id, credentials, upstream.accessTokenExpiresAt);
  }
}

async function streamPassthrough(response, res, onEvent = null, upstreamDeadlines = {}) {
  res.writeHead(response.status, responseHeaders(response));
  const reader = response.body?.getReader();
  if (!reader) {
    res.end();
    return { cancelled: false };
  }
  let parserState = createSseParserState();
  let downstreamClosed = false;
  const decoder = new TextDecoder();
  const observe = (chunk, final = false) => {
    if (!onEvent) return;
    const result = consumeSseChunk(parserState, decoder.decode(chunk, { stream: !final }));
    parserState = result.state;
    if (result.overflow) return;
    const pending = final ? pendingSseBlock(parserState) : '';
    const blocks = pending.trim()
      ? [...result.blocks, pending]
      : result.blocks;
    for (const block of blocks) {
      const decoded = decodeSseBlock(block);
      if (decoded.kind === 'event') onEvent(decoded.event);
    }
  };
  res.once('close', () => {
    downstreamClosed = true;
    void reader.cancel('Downstream closed').catch(() => {});
  });
  try {
    while (true) {
      const { done, value } = await readWithIdleDeadline(reader, upstreamDeadlines);
      if (done) break;
      observe(value);
      await writeChunk(res, Buffer.from(value));
    }
    observe(new Uint8Array(), true);
    return { cancelled: downstreamClosed };
  } catch (error) {
    if (downstreamClosed) {
      throw Object.assign(new Error('Downstream closed', { cause: error }), { upstreamFailureKind: 'cancelled' });
    }
    throw error;
  } finally {
    reader.releaseLock();
    res.end();
  }
}

export function authenticateProxyRequest(req, store, expected, { allowXApiKey = false, sharingStore = null, shareKeysOnly = false } = {}) {
  if (!expected && !shareKeysOnly) return { scopeId: DEFAULT_SCOPE_ID };
  if (expected && !shareKeysOnly) store.configureApiKey(expected);
  const authorization = req.headers.authorization;
  const key = typeof authorization === 'string'
    ? authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    : allowXApiKey && typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  return (shareKeysOnly ? null : store.authenticateApiKey(key)) || sharingStore?.authenticateShareKey(key, store) || null;
}

// Anthropic clients send their key as x-api-key, both for Messages and for
// listing models; every other route keeps Bearer auth only.
export function proxyAcceptsXApiKey(req, pathname) {
  if (req.method === 'POST') return ['/v1/messages', '/v1/messages/count_tokens'].includes(pathname);
  return req.method === 'GET' && pathname === '/v1/models' && isClaudeModelsRequest(req);
}

export function validProxyApiKey(req, expected) {
  return Boolean(req.proxyAuth) || validApiKey(req, expected);
}

export function attachWebSocketProxy(server, { store, sharingStore = null, shareKeysOnly = false, disablePacing = false, ignoreQuotaCooldown = false, apiKey = process.env.CODEX_POOLER_API_KEY, fetchImpl = globalThis.fetch, websocketUrl, ingress = {}, codexHostHealth = codexHostHealthForStore(store), beforeSend = null, codexOptions = codexGatewayOptions(ingress) } = {}) {
  const admission = admissionPolicy(ingress);
  const modelCatalog = modelCatalogForStore(store);
  const nativeWebsocketMessageLimit = Number.isInteger(ingress.nativeWebsocketMessageLimitBytes) && ingress.nativeWebsocketMessageLimitBytes > 0
    ? ingress.nativeWebsocketMessageLimitBytes : NATIVE_WEBSOCKET_MESSAGE_LIMIT;
  // Native frames are measured after normalization, so the socket admits
  // bodies up to the HTTP ingress limit; relayWebSocket enforces the frame
  // limit for everything that is not size-checked.
  const maxPayload = Math.max(codexOptions.websocketFrameBytes, ingress.maxDecompressedBodyBytes ?? DEFAULT_INGRESS_LIMITS.maxDecompressedBodyBytes);
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  wss.on('headers', (headers, req) => {
    if (req.codexModelsEtag) headers.push(`x-models-etag: ${req.codexModelsEtag}`);
    if (isBackendResponsesRoute(new URL(req.url, 'http://localhost').pathname)) {
      const turnState = header(req, 'x-codex-turn-state');
      if (turnState) headers.push(`x-codex-turn-state: ${turnState}`);
      headers.push(`x-codex-websocket-max-message-bytes: ${Math.min(nativeWebsocketMessageLimit, maxPayload)}`);
    }
  });
  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      if (hasDuplicateHost(req)) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
        return;
      }
      const path = new URL(req.url, 'http://localhost').pathname;
      if (!hostAllowed(req.headers.host, admission) || !WEBSOCKET_ENDPOINTS.has(path) || !firewallAllowed(req, admission)) {
        socket.destroy();
        return;
      }
      const auth = authenticateProxyRequest(req, store, apiKey, { sharingStore, shareKeysOnly });
      if (!auth) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      req.proxyAuth = auth;
      req.sharingStore = sharingStore;
      req.upstreamStore = store;
      req.ignoreQuotaCooldown = ignoreQuotaCooldown;
      const denial = shareSessionDenial(req.proxyAuth);
      if (denial) {
        socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ error: { type: 'permission_error', ...denial } })}`);
        socket.destroy();
        return;
      }
      if (sessionAffinity(req).length > MAX_SESSION_ID_LENGTH) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (isBackendResponsesRoute(path)) {
        const recoveryKey = nativeWebsocketSizeRecoveryKey(req);
        let httpRequired = false;
        try {
          httpRequired = Boolean(recoveryKey) && store.nativeWebsocketSizeRecovery(recoveryKey, Date.now(), { limitBytes: nativeWebsocketMessageLimit });
        } catch {
          const body = JSON.stringify({ error: { type: 'server_error', code: 'service_unavailable', message: 'request admission is unavailable', param: null } });
          socket.end(`HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, () => socket.destroy());
          return;
        }
        // A recent oversized frame on this window tells the Codex client to
        // continue over HTTP; the client retries the request itself.
        if (httpRequired) {
          socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
          return;
        }
        const upstreamIds = req.proxyAuth.kind === 'share_session' ? [req.proxyAuth.upstreamId]
          : req.proxyAuth.kind === 'personal_share' ? personalShareSessions(req).map(({ upstreamId }) => upstreamId)
            : null;
        req.codexModelsEtag = projectCodexCatalog(await modelCatalog.forHandshake(requestScopeId(req), {
          upstreamIds, fetchImpl, codexHostHealth
        }), header(req, 'user-agent'))?.etag;
      }
      if (socket.destroyed) return;
      wss.handleUpgrade(req, socket, head, (client) => {
        wss.emit('connection', client, req);
      });
    })().catch(() => socket.destroy());
  });
  wss.on('connection', (client, req) => {
    if (beforeSend) deferWebSocketSends(client, beforeSend);
    relayWebSocket(client, req, store, fetchImpl, websocketUrl, codexOptions, modelCatalog, codexHostHealth, disablePacing, ignoreQuotaCooldown, apiKey, nativeWebsocketMessageLimit);
  });
  return wss;
}

function deferWebSocketSends(client, beforeSend) {
  const send = client.send.bind(client);
  client.send = (...args) => {
    const callback = typeof args.at(-1) === 'function' ? args.at(-1) : null;
    void Promise.resolve().then(beforeSend).then(
      () => {
        if (client.readyState === WebSocket.OPEN) send(...args);
        else callback?.(new Error('Downstream websocket closed'));
      },
      () => {
        callback?.(new Error('Persistence is unavailable'));
        client.close(1011, 'QuotaHub persistence is unavailable');
      }
    );
  };
}

async function relayWebSocket(client, req, store, fetchImpl, websocketUrl, codexOptions = codexGatewayOptions(), modelCatalog = modelCatalogForStore(store), codexHostHealth = codexHostHealthForStore(store), disablePacing = false, ignoreQuotaCooldown = false, apiKey = null, nativeWebsocketMessageLimit = NATIVE_WEBSOCKET_MESSAGE_LIMIT) {
  const publicResponses = new URL(req.url, 'http://localhost').pathname === '/v1/responses';
  const sessionId = sessionAffinity(req);
  const scopeId = requestScopeId(req);
  const accounting = requestAccounting(req);
  let upstream = publicResponses ? null : chooseRawUpstream(store, req);
  const nativeLane = publicResponses ? null : new NativeResponseSteering({
    store, req,
    authorize: () => {
      const previous = req.proxyAuth;
      const auth = authenticateProxyRequest(req, store, apiKey, { sharingStore: req.sharingStore, shareKeysOnly: isShareCredential(previous) });
      if (!auth || auth.scopeId !== previous.scopeId
        || (previous.kind !== 'personal_share' && auth.id !== previous.id) || auth.personalKeyId !== previous.personalKeyId
        || (previous.kind === 'share_session' && auth.shareSessionId !== previous.shareSessionId)) return true;
      const denial = refreshShareSessionAuthorization(req);
      if (denial) return denial;
      return previous.kind === 'personal_share' && !personalShareSessions(req)
        .some((session) => session.shareSessionId === previous.shareSessionId && session.upstreamId === previous.upstreamId);
    },
    admit: (payload, candidate) => chooseUpstreams(store, req, '/backend-api/codex/responses', payload, '/backend-api/codex/responses', modelCatalog)
      .some(({ id }) => id === candidate.id),
    settle: (turn, failure = null) => settleUsage(store, turn.upstream, turn.attempt.id, turn.attempt.startedAt,
      { ...turn.usage, model: turn.servedModel }, turn.payload, accounting, turn.lifecycle, 200, failure),
    pin: (response, upstreamId) => learnResponsePin(store, response, upstreamId, scopeId, accounting.apiKeyId, req)
  });
  if (!upstream && !publicResponses) {
    client.close(1013, 'No eligible Codex upstream is available');
    return;
  }
  let credentials = upstream && store.credentials(upstream.id);
  let targetSocket;
  let targetUpstreamId = upstream?.id || null;
  let targetPromptCacheSessionId = null;
  const retireUpstreamSocket = (socket) => {
    if (socket !== targetSocket) return;
    targetSocket = undefined;
    targetUpstreamId = null;
    targetPromptCacheSessionId = null;
    if ([WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)) socket.close();
  };
  let pendingBytes = 0;
  let publicSequence = 0;
  let publicTurnActive = false;
  let publicCompactionActive = false;
  let publicAttempt;
  let publicLifecycle;
  let publicPayload;
  let publicUsage;
  let publicState;
  let publicOutput = false;
  let publicStreamId = null;
  let publicGenerate = true;
  let publicMultiAgentOptimized = false;
  let nativeResponseControls = {};
  let nativeMetadataSent = false;
  let nativeMultiAgentOptimized = false;
  let nativeQuotaUpstreamId = null;
  let nativeCompactionDelivered = false;
  let nativeAfterCompactionClose = false;
  let retriedTurn = false;
  let publicCompatibilityRetries = 0;
  let activeFrame;
  let turnCandidates = [];
  let turnCandidateIndex = 0;
  let publicAdmission = null;
  const nativeCircuitScope = { model: '', routeClass: 'raw_native', ignoreQuotaCooldown: Boolean(ignoreQuotaCooldown) };
  let nativeConnectionAdmission = null;
  let nativeAdmission = null;
  const pending = [];
  const queuedTurns = [];
  let queuedTurnBytes = 0;
  let nativeSizeRecoveryStopping = false;
  // An ordinary native frame larger than the upstream message limit never
  // reaches an upstream: no attempt, usage or health change. With a window id
  // the next handshake on that window answers 426 so the client retries over
  // HTTP; queued frames are dropped rather than dispatched.
  const refuseOversizedNativeFrame = async (messageBytes) => {
    const key = nativeWebsocketSizeRecoveryKey(req);
    const refuse = (status, type, code, message) => client.send(JSON.stringify({ type: 'error', status, error: { type, code, message } }));
    if (!key) return refuse(413, 'invalid_request_error', 'websocket_message_too_large', 'request exceeds the upstream websocket message limit');
    nativeSizeRecoveryStopping = true;
    try {
      store.recordNativeWebsocketSizeRecovery(key, { messageBytes, limitBytes: nativeWebsocketMessageLimit });
      await store.flushDurability();
    } catch {
      try { store.discardNativeWebsocketSizeRecovery(key); } catch {}
      nativeSizeRecoveryStopping = false;
      return refuse(503, 'server_error', 'service_unavailable', 'request admission is unavailable');
    }
    pending.length = 0;
    pendingBytes = 0;
    queuedTurns.length = 0;
    queuedTurnBytes = 0;
    if (client.readyState !== WebSocket.OPEN) return;
    refuse(502, 'server_error', 'upstream_request_failed', 'request exceeds the upstream websocket message limit');
    client.close(1011, 'upstream websocket message limit');
  };
  let idleTimer = null;
  let keepAliveTimer = null;
  const pacingAbort = new AbortController();
  let sendChain = Promise.resolve();
  let receiveChain = Promise.resolve();
  let receiveBytes = 0;
  let receiveCount = 0;
  const socketPacingAborts = new WeakMap();
  const socketEpochs = new WeakMap();
  const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = null; };
  const clearKeepAlive = () => { if (keepAliveTimer) clearInterval(keepAliveTimer); keepAliveTimer = null; };
  const settlePublicAdmission = (outcome) => {
    const active = publicAdmission;
    publicAdmission = null;
    if (!active) return;
    try { store.settleUpstreamAttempt(active.upstreamId, active.admission, outcome); } catch {}
  };
  const settleNativeAdmission = (outcome) => {
    const active = nativeAdmission;
    nativeAdmission = null;
    if (!active) return;
    try { store.settleUpstreamAttempt(active.upstreamId, active.admission, outcome); } catch {}
  };
  const settleNativeConnectionAdmission = (outcome) => {
    const active = nativeConnectionAdmission;
    nativeConnectionAdmission = null;
    if (!active) return;
    try { store.settleUpstreamAttempt(active.upstreamId, active.admission, outcome); } catch {}
  };
  const releasePublicAttempt = (errorCode) => {
    releaseShareRequest(req, publicAttempt?.id, errorCode);
  };
  const settlePublicFailure = (errorCode, responseStatusCode = 200) => {
    if (publicAttempt && upstream && hasMeasuredUsage(publicUsage)) {
      settleUsage(store, upstream, publicAttempt.id, publicAttempt.startedAt,
        publicUsage, publicPayload, accounting, publicLifecycle, responseStatusCode, { errorCode });
      return;
    }
    releasePublicAttempt(errorCode);
    finalizeGatewayFailure(store, publicLifecycle, publicAttempt?.id, { errorCode, responseStatusCode });
  };
  const renewPublicAdmission = (candidate) => {
    settlePublicAdmission({ class: 'neutral', retryable: false });
    const scope = { model: publicPayload?.model, routeClass: 'proxy_stream', ignoreQuotaCooldown: Boolean(ignoreQuotaCooldown) };
    const admission = store.beginUpstreamAttempt(candidate.id, scope);
    if (!admission) return false;
    publicAdmission = { upstreamId: candidate.id, admission };
    return true;
  };
  const renewNativeAdmissions = (candidate) => {
    const hadTurn = Boolean(nativeAdmission);
    settleNativeAdmission({ class: 'neutral', retryable: false });
    settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
    if (!hadTurn) return true;
    const admission = store.beginUpstreamAttempt(candidate.id, nativeCircuitScope);
    if (!admission) return false;
    nativeAdmission = { upstreamId: candidate.id, admission };
    return true;
  };
  const acquirePublicCandidate = (startIndex, scope) => {
    for (let index = startIndex; index < turnCandidates.length; index += 1) {
      const candidate = turnCandidates[index];
      const admission = store.beginUpstreamAttempt(candidate.id, scope);
      if (!admission) continue;
      return { candidate, index, activeAdmission: { upstreamId: candidate.id, admission } };
    }
    return null;
  };
  const activatePublicCandidate = ({ candidate, index, activeAdmission }) => {
    turnCandidateIndex = index;
    publicAdmission = activeAdmission;
    return candidate;
  };
  const publicWebSocketFrame = (candidate, payload, generate = publicGenerate, compatibilityOverride = null) => {
    const context = compatibilityFactContext(candidate, '/v1/responses', payload, req, '/v1/responses', { websocket: true });
    const compatibility = compatibilityState(candidate, compatibilityOverride || compatibilityLearningForStore(store).activeFact(candidate.id, context));
    const projected = projectPublicWebSocketFrame(payload, { generate, compatibility, req, codexOptions });
    publicMultiAgentOptimized = projected.codexMultiAgentOptimized === true;
    return Buffer.from(JSON.stringify(projected));
  };
  const replacePendingPublicFrame = (candidate) => {
    if (!publicTurnActive || !publicPayload) return;
    activeFrame = { data: publicWebSocketFrame(candidate, publicPayload), isBinary: false };
    pending.splice(0, pending.length, activeFrame);
    pendingBytes = activeFrame.data.byteLength;
  };
  const framePacingModel = (frame) => {
    if (!frame || frame.isBinary) return '';
    if (frame.nativePayload) return frame.nativePayload.type === 'response.create' ? frame.nativePayload.model || '' : '';
    try {
      const payload = JSON.parse(frame.data.toString());
      return payload?.type === 'response.create' && typeof payload.model === 'string' ? payload.model : '';
    } catch {
      return '';
    }
  };
  const queueNativeFrame = (frame) => {
    if (pendingBytes + frame.data.byteLength > codexOptions.websocketPendingBytes) {
      closeBoth(1009, 'Pending websocket data exceeded limit');
      return false;
    }
    pending.push(frame);
    pendingBytes += frame.data.byteLength;
    return true;
  };
  const sendFrame = (socket, frame, candidate) => {
    const attemptId = publicResponses ? publicAttempt?.id : null;
    const task = async () => {
      if (!publicResponses && nativeAfterCompactionClose && client.readyState === WebSocket.OPEN) {
        const payload = frame.nativePayload;
        if (!portableNativeHistory(payload) || nativeRecoveryUpstream(store, nativeTurnIdentity(store, req, payload))) {
          return publicWebSocketFailure(client, 'upstream_unavailable', 'Send a new unanchored turn with full history after compaction', 0, null, null, 409);
        }
        const eligible = chooseUpstreams(store, req, '/backend-api/codex/responses', payload, '/backend-api/codex/responses', modelCatalog);
        const next = eligible.find((entry) => selectPersonalShareSession(req, entry.id, { affinityId: sessionId, allowReselect: true }));
        if (!next) return publicWebSocketFailure(client, 'upstream_unavailable', 'No eligible Codex upstream is available', 0, null, null, 503);
        if (!queueNativeFrame(frame)) return;
        nativeAfterCompactionClose = false;
        clearIdle();
        await reconnectNative(next);
        return;
      }
      if (!publicResponses && socket !== targetSocket && frame.nativePayload && client.readyState === WebSocket.OPEN) {
        // Frames queued on the former socket must still receive admission or
        // an explicit refusal after relocation; never silently drop them.
        if (targetSocket?.readyState !== WebSocket.OPEN) {
          queueNativeFrame(frame);
          return;
        }
        socket = targetSocket;
        candidate = upstream;
      }
      if (socket !== targetSocket || socket.readyState !== WebSocket.OPEN || client.readyState !== WebSocket.OPEN) return;
      const model = framePacingModel(frame);
      if (!publicResponses && frame.nativePayload) {
        let recoveryId;
        try { recoveryId = nativeRecoveryUpstream(store, nativeTurnIdentity(store, req, frame.nativePayload)); } catch (error) {
          client.send(JSON.stringify({ type: 'error', code: error.code, message: error.message }));
          return;
        }
        if (recoveryId && recoveryId !== candidate.id) {
          const eligible = chooseUpstreams(store, req, '/backend-api/codex/responses', frame.nativePayload, '/backend-api/codex/responses', modelCatalog).find((entry) => entry.id === recoveryId);
          if (!eligible) return closeBoth(1013, 'The original Codex upstream is unavailable');
          settleNativeAdmission({ class: 'neutral', retryable: false });
          retireUpstreamSocket(socket);
          upstream = store.get(recoveryId);
          credentials = store.credentials(recoveryId);
          await ensureProviderCredentials(upstream, credentials, { fetchImpl, saveCredentials: (updated, expiresAt) => store.persistCredentials(recoveryId, updated, expiresAt) });
          pending.push(frame);
          pendingBytes += frame.data.byteLength;
          await connect(false, upstream, credentials);
          return;
        }
        // The live socket is only a preference for a new portable history.
        // Active steering and durable recovery ownership remain hard fences.
        if (!recoveryId && !nativeLane.current && !nativeLane.accepted && !nativeLane.pending.size
          && portableNativeHistory(frame.nativePayload)) {
          const eligible = chooseUpstreams(store, req, '/backend-api/codex/responses', frame.nativePayload, '/backend-api/codex/responses', modelCatalog);
          const latest = nativeCompactionDelivered ? store.get(candidate.id, scopeId) : null;
          const socketEpoch = socketEpochs.get(socket);
          const staleCompactionSocket = latest && (latest.credentialEpoch !== socketEpoch?.credential
            || latest.nativeRecoveryEpoch !== socketEpoch?.recovery);
          const currentEligible = nativeQuotaUpstreamId !== candidate.id && eligible.some(({ id }) => id === candidate.id);
          if (!currentEligible || staleCompactionSocket) {
            const fallback = eligible.find((entry) => (entry.id !== candidate.id || currentEligible && staleCompactionSocket)
              && selectPersonalShareSession(req, entry.id, { affinityId: sessionId, allowReselect: true }));
            if (fallback) {
              if (!queueNativeFrame(frame)) return;
              settleNativeAdmission({ class: 'neutral', retryable: false });
              settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
              retireUpstreamSocket(socket);
              await reconnectNative(fallback);
              return;
            }
          }
        }
      }
      if (model && !disablePacing) {
        const pacingResult = await upstreamPacerForStore(store).acquire(candidate.id, {
          model,
          signal: socketPacingAborts.get(socket)?.signal || pacingAbort.signal
        });
        gatewayDiagnosticsForStore(store).queueWaited(attemptId, pacingResult.waitedMs);
      }
      if (socket !== targetSocket || socket.readyState !== WebSocket.OPEN || client.readyState !== WebSocket.OPEN) return;
      try { store.assertCodexCapacity(candidate.id, model); } catch {
        if (publicResponses) failActiveTurn('quota_exhausted', 'No eligible Codex capacity is available', { class: 'neutral', retryable: false });
        else closeBoth(1013, 'No eligible Codex capacity is available');
        return;
      }
      if (socket.bufferedAmount + frame.data.byteLength > codexOptions.websocketBackpressureBytes) {
        closeBoth(1009, 'Websocket backpressure limit exceeded');
        return;
      }
      if (!publicResponses && frame.nativePayload) {
        try {
          nativeLane.dispatch(frame.nativePayload, { ...candidate, nativeRecoveryEpoch: socketEpochs.get(socket)?.recovery });
        } catch (error) {
          const code = error instanceof HttpError ? error.code : 'upstream_dispatch_failed';
          const message = error instanceof HttpError ? error.message : 'Native upstream dispatch failed';
          client.send(JSON.stringify({ type: 'error', code, message, error: { type: 'invalid_request_error', code, message } }));
          return;
        }
      }
      if (!publicResponses && frame.nativePayload?.type === 'response.create') nativeCompactionDelivered = false;
      if (!publicResponses) await store.flushDurability();
      socket.send(frame.data, { binary: frame.isBinary });
    };
    sendChain = sendChain.then(task, task);
    return sendChain;
  };
  const handleFramePacingFailure = (error) => {
    if (!(error instanceof PacingError)) {
      if (!publicResponses) closeBoth(1011, 'Native upstream dispatch failed');
      else failActiveTurn('upstream_dispatch_failed', 'Upstream dispatch failed');
      return;
    }
    if (!(error instanceof PacingError) || error.code === 'aborted') return;
    const removed = error.code === 'account_removed';
    if (publicResponses && publicTurnActive) {
      settlePublicAdmission({ class: 'neutral', retryable: false });
      releasePublicAttempt(removed ? 'no_eligible_backend' : `local_pacing_${error.code}`);
      finalizeGatewayFailure(store, publicLifecycle, publicAttempt?.id, {
        errorCode: removed ? 'no_eligible_backend' : `local_pacing_${error.code}`,
        responseStatusCode: removed ? 503 : 429
      });
      publicWebSocketFailure(
        client,
        removed ? 'no_eligible_backend' : error.code === 'queue_expired' ? 'local_pacing_queue_expired' : 'local_pacing_queue_full',
        removed ? 'No eligible Codex upstream is available' : error.message,
        publicSequence++,
        publicStreamId,
        null,
        removed ? 503 : 429
      );
      publicTurnActive = false;
      activeFrame = null;
      publicAttempt = null;
      publicLifecycle = null;
      publicUsage = null;
      publicStreamId = null;
      startNextPublicTurn();
      return;
    }
    settleNativeAdmission({ class: 'neutral', retryable: false });
    client.close(1013, 'Local pacing queue is unavailable');
  };
  const retryPublicWebSocketCompatibility = (frame, candidate) => {
    if (!publicTurnActive || publicOutput || publicCompatibilityRetries >= COMPATIBILITY_RETRY_LIMIT) return false;
    if (!['error', 'response.failed'].includes(frame?.type) || hasMeasuredUsage(extractUsage(frame))) return false;
    const field = rejectedParameter(frame, JSON.stringify(frame));
    if (!CODEX_OPTIONAL_FALLBACK_FIELDS.has(field) || !Object.hasOwn(publicPayload || {}, field)) return false;
    const context = compatibilityFactContext(candidate, '/v1/responses', publicPayload, req, '/v1/responses', { websocket: true });
    const compatibility = compatibilityState(candidate, compatibilityLearningForStore(store).activeFact(candidate.id, context));
    if (compatibility.unsupportedFields?.includes(field)) return false;
    const learned = {
      ...compatibility,
      unsupportedFields: [...new Set([...(compatibility.unsupportedFields || []), field])]
    };
    compatibilityLearningForStore(store).observe({
      upstream: store.get(candidate.id) || candidate,
      context,
      value: learned,
      feature: `unsupported_field:${field}`,
      observationId: publicAttempt?.id || ''
    });
    retryGatewayAttempt(store, publicLifecycle, publicAttempt?.id, { errorCode: 'upstream_compatibility_retry' });
    if (publicLifecycle) {
      publicAttempt = store.beginGatewayAttempt(publicLifecycle.id, candidate.id);
    } else if (!isShareCredential(req.proxyAuth)) {
      publicAttempt = { id: randomUUID(), startedAt: new Date().toISOString() };
    }
    gatewayDiagnosticsForStore(store).credentialStarted(publicAttempt.id);
    gatewayDiagnosticsForStore(store).credentialPrepared(publicAttempt.id);
    publicCompatibilityRetries += 1;
    activeFrame = { data: publicWebSocketFrame(candidate, publicPayload, publicGenerate, learned), isBinary: false };
    if (targetSocket?.readyState === WebSocket.OPEN) {
      void sendFrame(targetSocket, activeFrame, candidate).catch(handleFramePacingFailure);
    }
    else {
      pending.splice(0, pending.length, activeFrame);
      pendingBytes = activeFrame.data.byteLength;
    }
    return true;
  };
  const failActiveTurn = (code, message, outcome = { class: 'transient', retryable: true }, publicError = {}) => {
    if (!publicResponses || !publicTurnActive) return;
    publicTurnActive = false;
    activeFrame = null;
    pending.length = 0;
    pendingBytes = 0;
    settlePublicAdmission(outcome);
    settlePublicFailure(code, publicError.status || 502);
    publicAttempt = null;
    publicLifecycle = null;
    publicUsage = null;
    publicWebSocketFailure(
      client,
      publicError.code || (code === 'codex_host_unavailable' || code === MISALIGNMENT_POLICY_CODE ? code : 'server_error'),
      message,
      publicSequence++,
      publicStreamId,
      null,
      publicError.status || (code === MISALIGNMENT_POLICY_CODE ? 403 : null)
    );
    publicStreamId = null;
    startNextPublicTurn();
  };
  const resetIdle = () => {
    clearIdle();
    if (publicCompactionActive) return;
    idleTimer = setTimeout(() => {
      if (publicTurnActive) failActiveTurn('upstream_websocket_idle_timeout', 'Upstream websocket timed out', classifyTransportError(Object.assign(new Error('WebSocket idle timeout'), { upstreamFailureKind: 'timeout' })));
      if (targetSocket?.readyState === WebSocket.OPEN || targetSocket?.readyState === WebSocket.CONNECTING) targetSocket.close(1011, 'Upstream websocket timed out');
    }, codexOptions.websocketIdleMs);
  };
  const startKeepAlive = () => {
    clearKeepAlive();
    if (codexOptions.websocketKeepAliveMs <= 0) return;
    keepAliveTimer = setInterval(() => {
      for (const socket of [client, targetSocket]) {
        if (socket?.readyState !== WebSocket.OPEN) continue;
        try { socket.ping(); } catch { closeBoth(1011, 'WebSocket keepalive failed'); }
      }
    }, codexOptions.websocketKeepAliveMs);
    keepAliveTimer.unref?.();
  };
  const startNextPublicTurn = () => {
    const next = queuedTurns.shift();
    if (!next || client.readyState !== WebSocket.OPEN) return;
    queuedTurnBytes -= next.byteLength;
    setImmediate(() => {
      if (client.readyState === WebSocket.OPEN) client.emit('message', next, false);
    });
  };
  const closeBoth = (code = 1000, reason = '') => {
    nativeLane?.close();
    if (client.readyState === WebSocket.OPEN) client.close(code, reason);
    if (targetSocket?.readyState === WebSocket.OPEN || targetSocket?.readyState === WebSocket.CONNECTING) targetSocket.close(code, reason);
  };
  const reconnectNative = async (candidate) => {
    nativeLane.predecessor = null;
    upstream = store.get(candidate.id, scopeId);
    credentials = store.credentials(upstream.id);
    await ensureProviderCredentials(upstream, credentials, { fetchImpl,
      saveCredentials: (updated, expiresAt) => store.persistCredentials(candidate.id, updated, expiresAt) });
    upstream = store.get(candidate.id, scopeId);
    nativeResponseControls = {};
    nativeMetadataSent = false;
    await connect(false, upstream, credentials);
  };
  client.on('message', (data, isBinary) => {
    if (client.readyState !== WebSocket.OPEN || nativeSizeRecoveryStopping) return;
    const oversizedFrame = data.byteLength > codexOptions.websocketFrameBytes;
    if (oversizedFrame && (publicResponses || isBinary)) return client.close(1009, 'WebSocket frame exceeded limit');
    if (isBinary) return client.close(1003, 'Binary WebSocket frames are not supported');
    if (!isShareCredential(req.proxyAuth) && req.proxyAuth?.id && !store.authorizeApiKey(req.proxyAuth.id)) {
      return client.close(1008, 'API key is no longer authorized');
    }
    const shareDenial = refreshShareSessionAuthorization(req);
    if (shareDenial) {
      if (!publicResponses) return client.close(1008, shareDenial.message);
      return publicWebSocketFailure(client, shareDenial.code, shareDenial.message, 0, null, null, 403);
    }
    if (publicResponses) {
      try {
        const frame = JSON.parse(data.toString());
        if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.type !== 'response.create') throw new AdapterError('Invalid response.create frame');
        if (publicTurnActive) {
          const queued = Buffer.from(data);
          if (queuedTurnBytes + queued.byteLength > codexOptions.websocketPendingBytes) return client.close(1009, 'Pending websocket data exceeded limit');
          queuedTurnBytes += queued.byteLength;
          queuedTurns.push(queued);
          return;
        }
        const streamId = validateStreamId(frame.stream_id);
        const generate = validateGenerate(frame.generate);
        const { type: _type, generate: _generate, stream_id: _streamId, ...request } = frame;
        const payload = adaptResponsesRequest({ ...request, stream: true });
        req.gatewayRoutingSeed = randomUUID();
        const compactionBridge = prepareCompactionTriggerBridge('/v1/responses', payload);
        if (compactionBridge?.error) throw new AdapterError(compactionBridge.error.message, compactionBridge.error.param);
        turnCandidates = chooseUpstreams(store, req, '/v1/responses', payload, '/v1/responses', modelCatalog).map((entry) => store.get(entry.id, requestScopeId(req))).filter((entry) => entry?.type === 'codex');
        const acquired = acquirePublicCandidate(0, { model: payload.model, routeClass: 'proxy_stream', ignoreQuotaCooldown: Boolean(ignoreQuotaCooldown) });
        if (!acquired) throw new AdapterError('No eligible Codex upstream');
        const candidate = activatePublicCandidate(acquired);
        if (!selectPersonalShareSession(req, candidate.id, { affinityId: sessionId })) throw new AdapterError('No eligible Codex upstream');
        const upstreamFrame = publicWebSocketFrame(candidate, payload, generate);
        const lifecycle = accounting.apiKeyId
          ? store.reserveGatewayRequest({ scopeId, apiKeyId: accounting.apiKeyId, endpoint: '/v1/responses', model: payload.model || '', transport: 'websocket' })
          : null;
        const attempt = lifecycle
          ? store.beginGatewayAttempt(lifecycle.id, candidate.id)
          : { id: randomUUID(), startedAt: new Date().toISOString() };
        if (!reserveShareRequest(req, attempt.id, { model: payload.model, route: '/v1/responses' })) {
          settlePublicAdmission({ class: 'neutral', retryable: false });
          return publicWebSocketFailure(
            client,
            'share_session_exhausted',
            'The share session quota is exhausted',
            0,
            streamId,
            null,
            429
          );
        }
        gatewayDiagnosticsForStore(store).credentialStarted(attempt.id);
        data = upstreamFrame;
        publicTurnActive = true;
        publicCompactionActive = Boolean(compactionBridge);
        publicSequence = 0;
        publicOutput = false;
        publicStreamId = streamId;
        publicGenerate = generate;
        publicPayload = payload;
        publicUsage = null;
        publicState = createPublicResponsesState(toolNamespaces(payload.tools), { websocket: true });
        retriedTurn = false;
        publicCompatibilityRetries = 0;
        activeFrame = { data: upstreamFrame, isBinary: false };
        publicLifecycle = lifecycle;
        publicAttempt = attempt;
        upstream = candidate;
        if (compactionBridge) {
          clearIdle();
          if (targetSocket?.readyState === WebSocket.CONNECTING) retireUpstreamSocket(targetSocket);
          void executePublicWebSocketCompaction(compactionBridge.payload, candidate);
          return;
        }
        const promptCacheSessionId = publicWebSocketSessionId(payload, req);
        const needsConnection = !compactionBridge
          && (!targetSocket || ![WebSocket.OPEN, WebSocket.CONNECTING].includes(targetSocket.readyState) || targetUpstreamId !== candidate.id || targetPromptCacheSessionId !== promptCacheSessionId);
        if (needsConnection) {
          if (targetSocket?.readyState === WebSocket.OPEN || targetSocket?.readyState === WebSocket.CONNECTING) targetSocket.close();
          credentials = store.credentials(upstream.id);
          targetSocket = undefined;
          targetUpstreamId = null;
          targetPromptCacheSessionId = null;
          void ensureProviderCredentials(upstream, credentials, { fetchImpl, saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt) }).then((refreshed) => {
            gatewayDiagnosticsForStore(store).credentialPrepared(attempt.id);
            if (refreshed && !renewPublicAdmission(upstream)) {
              failActiveTurn('upstream_credentials_failed', 'No eligible Codex upstream', { class: 'neutral', retryable: false });
              return;
            }
            if (refreshed) replacePendingPublicFrame(upstream);
            void connect().catch(() => failActiveTurn('upstream_connect_failed', 'Upstream websocket connection failed'));
          }).catch(() => {
            gatewayDiagnosticsForStore(store).credentialPrepared(attempt.id);
            failActiveTurn('upstream_credentials_failed', 'No eligible Codex upstream', { class: 'neutral', retryable: false });
          });
        } else {
          gatewayDiagnosticsForStore(store).credentialPrepared(attempt.id);
          gatewayDiagnosticsForStore(store).responseHeaders(attempt.id);
        }
      } catch (error) {
        settlePublicAdmission({ class: 'neutral', retryable: false });
        releasePublicAttempt('invalid_request');
        return publicWebSocketFailure(
          client,
          error instanceof AdapterError ? error.code : 'invalid_request_error',
          error instanceof AdapterError ? error.message : 'Invalid response.create frame',
          0,
          null,
          error instanceof AdapterError ? error.param : null,
          400
        );
      }
    }
    let nativePayloadForRecovery = null;
    let sizeChecked = false;
    if (!publicResponses && !isBinary) {
      try {
        const nativeFrame = JSON.parse(data.toString());
        if (['response.create', 'response.steer'].includes(nativeFrame?.type)) {
          validateToolOutputImages(nativeFrame.input);
          nativePayloadForRecovery = nativeFrame;
          const prepared = nativeFrame.type === 'response.create'
            ? prepareCodexMultiAgentRequest(nativeFrame, req, codexOptions) : { payload: nativeFrame, optimized: nativeMultiAgentOptimized };
          const sanitized = nativeFrame.type === 'response.create' ? sanitizeCodexInputItemIds(prepared.payload) : prepared.payload;
          if (nativeFrame.type === 'response.create') delete sanitized.metadata;
          nativeMultiAgentOptimized = prepared.optimized;
          data = Buffer.from(JSON.stringify(sanitized));
          if (nativeSizeCheckEligible(nativeFrame)) {
            sizeChecked = true;
            if (data.byteLength > nativeWebsocketMessageLimit) {
              void refuseOversizedNativeFrame(data.byteLength);
              return;
            }
          }
        }
      } catch (error) {
        if (error instanceof AdapterError) {
          client.send(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: error.code, message: error.message, param: error.param } }));
          return;
        }
      }
    }
    if (oversizedFrame && !sizeChecked) return client.close(1009, 'WebSocket frame exceeded limit');
    if (!publicResponses && !nativePayloadForRecovery && !nativeLane.current && !nativeAdmission && upstream) {
      settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
      const admission = store.beginUpstreamAttempt(upstream.id, nativeCircuitScope);
      if (!admission) return client.close(1013, 'No eligible Codex upstream is available');
      nativeAdmission = { upstreamId: upstream.id, admission };
    }
    if (targetSocket?.readyState === WebSocket.OPEN || nativeAfterCompactionClose) {
      const frame = { data, isBinary, nativePayload: nativePayloadForRecovery };
      void sendFrame(targetSocket, frame, upstream).catch(handleFramePacingFailure);
    } else {
      pendingBytes += data.byteLength;
      if (pendingBytes > codexOptions.websocketPendingBytes) client.close(1009, 'Pending websocket data exceeded limit');
      else pending.push({ data, isBinary, nativePayload: nativePayloadForRecovery });
    }
  });
  client.on('close', () => {
    const hadActiveTurn = publicTurnActive || Boolean(nativeLane?.current);
    nativeLane?.close();
    pacingAbort.abort(new DOMException('Downstream websocket closed', 'AbortError'));
    if (targetSocket) socketPacingAborts.get(targetSocket)?.abort(new DOMException('Downstream websocket closed', 'AbortError'));
    clearIdle();
    clearKeepAlive();
    if (publicTurnActive) {
      settlePublicAdmission({ class: 'neutral', retryable: false });
      settlePublicFailure('downstream_closed', 499);
    }
    settleNativeAdmission({ class: 'neutral', retryable: false });
    settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
    publicTurnActive = false;
    publicLifecycle = null;
    publicAttempt = null;
    publicStreamId = null;
    pending.length = 0;
    pendingBytes = 0;
    queuedTurns.length = 0;
    queuedTurnBytes = 0;
    if (targetSocket?.readyState === WebSocket.OPEN || targetSocket?.readyState === WebSocket.CONNECTING) targetSocket.close();
    targetSocket = undefined;
    targetUpstreamId = null;
    targetPromptCacheSessionId = null;
    if (hadActiveTurn) void store.flushDurability().catch(() => {});
  });
  client.on('error', () => closeBoth(1011, 'Client websocket error'));

  const retryPublicTurn = (outcome = { class: 'transient', retryable: true }) => {
    if (!publicResponses || !publicTurnActive || publicOutput || retriedTurn || !activeFrame || outcome.requestScoped) return false;
    settlePublicAdmission(outcome);
    const acquired = acquirePublicCandidate(turnCandidateIndex + 1, { model: publicPayload.model, routeClass: 'proxy_stream', ignoreQuotaCooldown: Boolean(ignoreQuotaCooldown) });
    if (!acquired) return false;
    if (publicAttempt && hasMeasuredUsage(publicUsage)) {
      settleFailedAttempt(req, store, upstream, publicAttempt.id, publicAttempt.startedAt, publicUsage, publicPayload, 'upstream_websocket_retryable_failure');
    }
    publicUsage = null;
    retryGatewayAttempt(store, publicLifecycle, publicAttempt?.id, { errorCode: 'upstream_websocket_retryable_failure' });
    retriedTurn = true;
    const fallback = activatePublicCandidate(acquired);
    if (!selectPersonalShareSession(req, fallback.id, { affinityId: sessionId, allowReselect: true })) return false;
    releasePublicAttempt('upstream_websocket_retryable_failure');
    upstream = fallback;
    credentials = store.credentials(upstream.id);
    const previousSocket = targetSocket;
    targetSocket = undefined;
    targetUpstreamId = null;
    targetPromptCacheSessionId = null;
    if (previousSocket?.readyState === WebSocket.OPEN || previousSocket?.readyState === WebSocket.CONNECTING) previousSocket.close();
    publicAttempt = publicLifecycle
      ? store.beginGatewayAttempt(publicLifecycle.id, upstream.id)
      : { id: randomUUID(), startedAt: new Date().toISOString() };
    if (!reserveShareRequest(req, publicAttempt.id, { model: publicPayload.model, route: '/v1/responses' })) {
      failActiveTurn(
        'share_session_exhausted',
        'The share session quota is exhausted',
        { class: 'neutral', retryable: false }
      );
      return true;
    }
    const retryAttemptId = publicAttempt.id;
    gatewayDiagnosticsForStore(store).credentialStarted(retryAttemptId);
    activeFrame = { data: publicWebSocketFrame(upstream, publicPayload), isBinary: false };
    pending.splice(0, pending.length, activeFrame);
    pendingBytes = activeFrame.data.byteLength;
    void ensureProviderCredentials(upstream, credentials, {
      fetchImpl,
      saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt)
    }).then((refreshed) => {
      gatewayDiagnosticsForStore(store).credentialPrepared(retryAttemptId);
      if (refreshed && !renewPublicAdmission(upstream)) {
        failActiveTurn('upstream_credentials_failed', 'Upstream response failed', { class: 'neutral', retryable: false });
        return;
      }
      if (refreshed) replacePendingPublicFrame(upstream);
      void connect().catch(() => failActiveTurn('upstream_connect_failed', 'Upstream websocket connection failed'));
    }).catch(() => {
      gatewayDiagnosticsForStore(store).credentialPrepared(retryAttemptId);
      failActiveTurn('upstream_credentials_failed', 'Upstream response failed', { class: 'neutral', retryable: false });
    });
    return true;
  };

  const executePublicWebSocketCompaction = async (compactPayload, candidate) => {
    let response;
    try {
      const candidateCredentials = store.credentials(candidate.id);
      const refreshed = await ensureProviderCredentials(candidate, candidateCredentials, {
        fetchImpl,
        saveCredentials: (updated, expiresAt) => store.persistCredentials(candidate.id, updated, expiresAt)
      });
      if (refreshed && !renewPublicAdmission(candidate)) throw new Error('Codex upstream is not currently eligible');
      if (!publicTurnActive || client.readyState !== WebSocket.OPEN) return;
      let compatibilityScope = compatibilityFactContext(candidate, '/v1/responses/compact', compactPayload, req, '/v1/responses');
      let compatibility = compatibilityState(candidate, compatibilityLearningForStore(store).activeFact(candidate.id, compatibilityScope));
      let request = buildRequest(candidate, '/v1/responses/compact', compactPayload, req, candidateCredentials, '/v1/responses', compactPayload, compatibility, null, store, codexOptions);
      response = await requestUpstream(request, fetchImpl, { req: null, res: client }, {}, codexHostHealth, {
        store,
        upstreamId: candidate.id,
        model: compactPayload?.model,
        disable: disablePacing
      });
      let authenticationUsage = null;
      let authenticationBody = null;
      if ([401, 403].includes(response.status) && candidateCredentials.refreshToken) {
        const rejected = await collectRejectedResponse(response);
        response = rejected.response;
        authenticationBody = rejected.bytes;
        authenticationUsage = extractUsage(parseJson(rejected.bytes));
      }
      const initialPolicyFailure = [400, 403].includes(response.status)
        ? misalignmentPolicyFailure(parseJson(await readBoundedResponse(response.clone())))
        : null;
      if ((response.status === 401 || response.status === 403) && !terminalRuntimeAuthDenial(response, authenticationBody) && !hasMeasuredUsage(authenticationUsage) && !initialPolicyFailure && candidateCredentials.refreshToken) {
        try {
          void response.body?.cancel('Retrying WebSocket compaction with refreshed credentials').catch(() => {});
          const refreshed = await refreshProviderCredentials(candidate, candidateCredentials, {
            fetchImpl,
            saveCredentials: (updated, expiresAt) => store.persistCredentials(candidate.id, updated, expiresAt)
          });
          if (refreshed && !renewPublicAdmission(candidate)) throw new Error('Codex upstream is not currently eligible');
          if (refreshed) {
            compatibilityScope = compatibilityFactContext(store.get(candidate.id) || candidate, '/v1/responses/compact', compactPayload, req, '/v1/responses');
            compatibility = compatibilityState(candidate, compatibilityLearningForStore(store).activeFact(candidate.id, compatibilityScope));
          }
          request = buildRequest(candidate, '/v1/responses/compact', compactPayload, req, candidateCredentials, '/v1/responses', compactPayload, compatibility, null, store, codexOptions);
          response = await requestUpstream(request, fetchImpl, { req: null, res: client }, {}, codexHostHealth, {
            store,
            upstreamId: candidate.id,
            model: compactPayload?.model,
            disable: disablePacing
          });
        } catch (error) {
          settlePublicAdmission({ class: 'neutral', retryable: false });
          throw Object.assign(error, { upstreamOutcomeSettled: true });
        }
      }
      for (let retries = 0; retries < COMPATIBILITY_RETRY_LIMIT; retries += 1) {
        const learned = await compatibilityFallback(response, candidate, '/v1/responses/compact', compactPayload, request, compatibility);
        if (!learned) break;
        const feature = compatibilityEvidenceFeature(compatibility, learned);
        compatibility = learned;
        compatibilityLearningForStore(store).observe({
          upstream: store.get(candidate.id) || candidate,
          context: compatibilityScope,
          value: compatibility,
          feature,
          observationId: publicAttempt?.id || ''
        });
        void response.body?.cancel('Retrying WebSocket compaction with provider-directed compatibility fallback').catch(() => {});
        request = buildRequest(candidate, '/v1/responses/compact', compactPayload, req, candidateCredentials, '/v1/responses', compactPayload, compatibility, null, store, codexOptions);
        response = await requestUpstream(request, fetchImpl, { req: null, res: client }, {}, codexHostHealth, {
          store,
          upstreamId: candidate.id,
          model: compactPayload?.model,
          disable: disablePacing
        });
      }
      if (!response.ok) {
        const body = parseJson(await readBoundedResponse(response.clone()));
        publicUsage = mergeUsage(publicUsage, extractUsage(body));
        const outcome = classifyHttpResponse(response, body, { allowMisalignmentPolicy: true });
        settlePublicAdmission(outcome);
        throw Object.assign(new Error('Upstream compact request failed'), {
          upstreamOutcomeSettled: true,
          policyFailure: [400, 403].includes(response.status) ? misalignmentPolicyFailure(body) : null
        });
      }
      const decoded = parseJson(await readResponseBytes(response));
      publicUsage = mergeUsage(publicUsage, extractUsage(decoded));
      const compact = compactionBridgeResult(decoded, true);
      if (!compact) throw new Error('Invalid upstream compact response');
      const events = [
        { type: 'response.output_item.done', item: compact.item, sequence_number: publicSequence++ },
        { type: 'response.completed', response: compact.response, sequence_number: publicSequence++ }
      ];
      for (const event of events) {
        const encoded = JSON.stringify(publicStreamId ? { ...event, stream_id: publicStreamId } : event);
        if (client.readyState === WebSocket.OPEN) client.send(encoded);
      }
      if (sessionId && req.proxyAuth?.kind !== 'personal_share') store.pinSession(sessionId, candidate.id, scopeId, accounting.apiKeyId);
      learnResponsePin(store, compact.response, candidate.id, scopeId, accounting.apiKeyId, req);
      if (publicAttempt) {
        settleUsage(store, candidate, publicAttempt.id, publicAttempt.startedAt, decoded, publicPayload, accounting, publicLifecycle, response.status);
      }
      settlePublicAdmission({ class: 'success', retryable: false });
      publicTurnActive = false;
      activeFrame = null;
      publicAttempt = null;
      publicLifecycle = null;
      publicUsage = null;
      publicStreamId = null;
      startNextPublicTurn();
    } catch (error) {
      if (error instanceof PacingError) {
        settlePublicAdmission({ class: 'neutral', retryable: false });
        releasePublicAttempt(`local_pacing_${error.code}`);
        const removed = error.code === 'account_removed';
        if (client.readyState === WebSocket.OPEN) {
          publicWebSocketFailure(
            client,
            removed ? 'no_eligible_backend' : error.code === 'queue_expired' ? 'local_pacing_queue_expired' : 'local_pacing_queue_full',
            removed ? 'No eligible Codex upstream is available' : error.message,
            publicSequence++,
            publicStreamId,
            null,
            removed ? 503 : 429
          );
        }
        publicTurnActive = false;
        activeFrame = null;
        publicAttempt = null;
        publicLifecycle = null;
        publicUsage = null;
        publicStreamId = null;
        startNextPublicTurn();
        return;
      }
      if (error?.policyFailure) {
        failActiveTurn(error.policyFailure.code, error.policyFailure.message, {
          class: 'neutral',
          retryable: false,
          errorCode: error.policyFailure.code
        });
        return;
      }
      failActiveTurn(
        'invalid_compaction_response',
        'Upstream compact response failed',
        error?.upstreamOutcomeSettled ? { class: 'neutral', retryable: false } : classifyTransportError(error)
      );
    } finally {
      void response?.body?.cancel('WebSocket compaction finished').catch(() => {});
    }
  };

  const connect = async (authenticationRetried = false, connectionUpstream = upstream, connectionCredentials = credentials) => {
    if (client.readyState !== WebSocket.OPEN || publicResponses && (!publicTurnActive || upstream?.id !== connectionUpstream?.id)) return;
    if (!publicResponses && !nativeConnectionAdmission && !nativeAdmission) {
      const admission = store.beginUpstreamAttempt(connectionUpstream.id, nativeCircuitScope);
      if (!admission) {
        client.close(1013, 'No eligible Codex upstream is available');
        return;
      }
      nativeConnectionAdmission = { upstreamId: connectionUpstream.id, admission };
    }
    try {
      if (!disablePacing) {
        const pacingResult = await upstreamPacerForStore(store).acquire(connectionUpstream.id, {
          model: publicResponses ? publicPayload?.model : '',
          signal: pacingAbort.signal
        });
        if (publicResponses) gatewayDiagnosticsForStore(store).queueWaited(publicAttempt?.id, pacingResult.waitedMs);
      }
    } catch (error) {
      if (error instanceof PacingError) {
        if (publicResponses) handleFramePacingFailure(error);
        else {
          settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
          settleNativeAdmission({ class: 'neutral', retryable: false });
          if (error.code !== 'aborted') client.close(1013, 'Local pacing queue is unavailable');
        }
        return;
      }
      throw error;
    }
    if (client.readyState !== WebSocket.OPEN || publicResponses && (!publicTurnActive || upstream?.id !== connectionUpstream?.id)) return;
    const target = websocketUrl?.(connectionUpstream) || `${defaultBaseUrl(connectionUpstream.type).replace(/^http/, 'ws')}/backend-api/codex/responses`;
    if (publicResponses) gatewayDiagnosticsForStore(store).connectionStarted(publicAttempt?.id);
    const hostAdmission = codexHostHealth.begin(target);
    if (!hostAdmission.admitted) {
      const outcome = { class: 'neutral', retryable: false };
      if (publicResponses && publicTurnActive) {
        failActiveTurn('codex_host_unavailable', 'Codex host is temporarily unreachable', outcome);
      } else {
        settleNativeConnectionAdmission(outcome);
        settleNativeAdmission(outcome);
        client.close(1013, 'Codex host is temporarily unreachable');
      }
      return;
    }
    let socket;
    try {
      socket = new WebSocket(target, {
        headers: {
          ...rawHeaders(connectionUpstream, connectionCredentials, req, { inheritClient: !publicResponses, websocket: true }),
          ...(publicResponses ? (() => {
            const sessionId = publicWebSocketSessionId(publicPayload, req);
            return sessionId ? { 'session-id': sessionId } : {};
          })() : backendWebSocketMetadata(req)),
          origin: 'https://chatgpt.com'
        },
        handshakeTimeout: 120_000,
        maxPayload: codexOptions.websocketFrameBytes
      });
    } catch (error) {
      codexHostHealth.release(hostAdmission.lease);
      throw error;
    }
    let refreshingConnection = false;
    let socketTransportOutcome = null;
    let hostLease = hostAdmission.lease;
    const socketPacingAbort = new AbortController();
    socketPacingAborts.set(socket, socketPacingAbort);
    socketEpochs.set(socket, { credential: connectionUpstream.credentialEpoch, recovery: connectionUpstream.nativeRecoveryEpoch });
    const settleHostResponse = () => {
      if (!hostLease) return;
      codexHostHealth.settleResponse(hostLease);
      hostLease = null;
    };
    const settleHostError = (error) => {
      if (!hostLease) return { preconnect: false, open: false };
      const outcome = codexHostHealth.settleError(hostLease, error);
      hostLease = null;
      return outcome;
    };
    const releaseHostLease = () => {
      if (!hostLease) return;
      codexHostHealth.release(hostLease);
      hostLease = null;
    };
    targetSocket = socket;
    targetUpstreamId = connectionUpstream.id;
    targetPromptCacheSessionId = publicResponses ? publicWebSocketSessionId(publicPayload, req) : null;
    socket.on('upgrade', (response) => {
      settleHostResponse();
      if (publicResponses) gatewayDiagnosticsForStore(store).responseHeaders(publicAttempt?.id);
      if (socket === targetSocket && !publicResponses) nativeResponseControls = nativeResponseControlHeaders(new Headers(response.headers));
    });
    socket.on('open', () => {
      settleHostResponse();
      if (socket !== targetSocket || client.readyState !== WebSocket.OPEN) return socket.close();
      if (!publicResponses) settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
      resetIdle();
      startKeepAlive();
      for (const frame of pending.splice(0)) void sendFrame(socket, frame, connectionUpstream).catch(handleFramePacingFailure);
      pendingBytes = 0;
    });
    const receiveFrame = async (data, isBinary) => {
      if (socket !== targetSocket || client.readyState !== WebSocket.OPEN || publicCompactionActive) return;
      resetIdle();
      if (publicResponses) {
        let frame;
        try { frame = JSON.parse(data.toString()); } catch { return; }
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
        frame = restoreCodexMultiAgentResponse(frame, publicMultiAgentOptimized);
        gatewayDiagnosticsForStore(store).firstSseEvent(publicAttempt?.id);
        publicUsage = mergeUsage(publicUsage, extractUsage(frame));
        if (retryPublicWebSocketCompatibility(frame, connectionUpstream)) return;
        const frameOutcome = classifySseEvent(frame, { allowMisalignmentPolicy: true });
        if (frameOutcome.errorCode === 'websocket_connection_limit_reached') retireUpstreamSocket(socket);
        if (!publicOutput && frameOutcome.retryable) {
          if (modelNotFoundFailure(frame)) modelCatalog.markUnsupported(connectionUpstream.id, publicPayload?.model);
          if (retryPublicTurn(frameOutcome)) return;
        }
        const projected = normalizePublicResponsesEvent(frame, publicState);
        if (!projected.length) return;
        const events = projected.map((block) => decodeSseBlock(block)).filter((decoded) => decoded.kind === 'event').map((decoded) => decoded.event);
        if (!events.length) return;
        publicOutput = true;
        const terminal = events.find((event) => ['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(event.type));
        if (sessionId && req.proxyAuth?.kind !== 'personal_share' && !['response.failed', 'error'].includes(terminal?.type)) {
          store.pinSession(sessionId, connectionUpstream.id, scopeId, requestAccounting(req).apiKeyId);
        }
        for (const event of events) {
          const encoded = JSON.stringify(publicStreamId ? { ...event, stream_id: publicStreamId } : event);
          if (client.bufferedAmount + Buffer.byteLength(encoded) > codexOptions.websocketBackpressureBytes) return closeBoth(1009, 'Websocket backpressure limit exceeded');
          client.send(encoded);
        }
        if (!terminal) return;
        publicTurnActive = false;
        activeFrame = null;
        if (['response.failed', 'error'].includes(terminal.type)) {
          const outcome = publicState.completionFailure
            ? { class: 'neutral', retryable: false, errorCode: publicState.completionFailure }
            : frameOutcome;
          settlePublicAdmission(outcome);
          settlePublicFailure(publicState.completionFailure || (outcome.errorCode === MISALIGNMENT_POLICY_CODE ? outcome.errorCode : 'upstream_response_failed'));
        }
        else {
          settlePublicAdmission({ class: 'success', retryable: false });
          learnResponsePin(store, terminal.response, connectionUpstream.id, scopeId, accounting.apiKeyId, req);
          if (publicAttempt) settleUsage(store, connectionUpstream, publicAttempt.id, publicAttempt.startedAt, publicUsage, publicPayload, accounting, publicLifecycle, 200);
        }
        publicAttempt = null;
        publicLifecycle = null;
        publicUsage = null;
        publicStreamId = null;
        clearIdle();
        startNextPublicTurn();
        return;
      }
      let nativeFrame = null;
      if (!isBinary) {
        try { nativeFrame = JSON.parse(data.toString()); } catch {}
      }
      const nativeTurn = nativeLane.event(nativeFrame, connectionUpstream);
      const compactionItem = (item) => ['compaction', 'compaction_summary'].includes(item?.type)
        && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;
      if (nativeTurn && (nativeFrame?.type === 'response.output_item.done' && compactionItem(nativeFrame.item)
        || nativeFrame?.type === 'response.completed' && Array.isArray(nativeFrame.response?.output)
          && nativeFrame.response.output.some(compactionItem))) nativeTurn.compaction = true;
      if (nativeFrame && ['error', 'response.failed', 'response.completed', 'response.incomplete'].includes(nativeFrame.type)) {
        const outcome = classifyNativeWebSocketEvent(nativeFrame);
        if (outcome.class === 'quota') nativeQuotaUpstreamId = connectionUpstream.id;
        else if (outcome.class === 'success') nativeQuotaUpstreamId = null;
        settleNativeAdmission(outcome);
      }
      if (classifySseEvent(nativeFrame).errorCode === 'websocket_connection_limit_reached') retireUpstreamSocket(socket);
      if (!nativeMetadataSent) {
        nativeMetadataSent = true;
        const metadata = JSON.stringify({
          type: 'codex.response.metadata',
          headers: {
            ...(req.codexModelsEtag ? { 'x-models-etag': req.codexModelsEtag } : {}),
            ...(nativeResponseControls['openai-model'] ? { 'openai-model': nativeResponseControls['openai-model'] } : {}),
            ...(nativeResponseControls['x-reasoning-included'] ? { 'x-reasoning-included': nativeResponseControls['x-reasoning-included'] } : {})
          }
        });
        if (client.bufferedAmount + Buffer.byteLength(metadata) > codexOptions.websocketBackpressureBytes) return closeBoth(1009, 'Websocket backpressure limit exceeded');
        client.send(metadata);
      }
      let nativeResponseData = data;
      if (!isBinary && nativeMultiAgentOptimized) {
        try { nativeResponseData = Buffer.from(JSON.stringify(restoreCodexMultiAgentResponse(JSON.parse(data.toString()), true))); } catch {}
      }
      const sanitized = sanitizeNativeResponseControlFrame(nativeResponseData, isBinary);
      if (client.bufferedAmount + sanitized.byteLength > codexOptions.websocketBackpressureBytes) closeBoth(1009, 'Websocket backpressure limit exceeded');
      else {
        await nativeLane.deliver(nativeTurn, nativeFrame, () => new Promise((resolve, reject) => {
          if (client.readyState !== WebSocket.OPEN) return reject(new Error('Downstream closed'));
          client.send(sanitized, { binary: isBinary }, (error) => error ? reject(error) : resolve());
        }));
        if (nativeFrame?.type === 'response.completed' && nativeTurn?.success && nativeTurn.compaction) nativeCompactionDelivered = true;
      }
    };
    socket.on('message', (data, isBinary) => {
      if (publicResponses) {
        void receiveFrame(data, isBinary).catch(() => closeBoth(1011, 'Upstream dispatch failed'));
        return;
      }
      receiveBytes += data.byteLength;
      receiveCount += 1;
      if (receiveBytes > codexOptions.websocketBackpressureBytes || receiveCount > 1024) {
        receiveBytes -= data.byteLength;
        receiveCount -= 1;
        closeBoth(1009, 'Websocket backpressure limit exceeded');
        return;
      }
      receiveChain = receiveChain.then(() => receiveFrame(data, isBinary))
        .catch(() => closeBoth(1011, 'Native upstream dispatch failed'))
        .finally(() => { receiveBytes -= data.byteLength; receiveCount -= 1; });
    });
    socket.on('unexpected-response', async (_request, response) => {
      settleHostResponse();
      if (socket !== targetSocket || client.readyState !== WebSocket.OPEN) {
        response.resume();
        return;
      }
      const body = await readWebSocketHandshakeBody(response);
      if (socket !== targetSocket || client.readyState !== WebSocket.OPEN) return;
      const policyFailure = publicResponses && [400, 403].includes(response.statusCode)
        ? misalignmentPolicyFailure(body)
        : null;
      if (policyFailure && publicTurnActive) {
        failActiveTurn(policyFailure.code, policyFailure.message, { class: 'neutral', retryable: false, errorCode: policyFailure.code });
      } else if (!terminalRuntimeAuthDenial(response, body) && !authenticationRetried && connectionCredentials.refreshToken && (response.statusCode === 401 || response.statusCode === 403)) {
        refreshingConnection = true;
        try {
          const refreshed = await refreshProviderCredentials(connectionUpstream, connectionCredentials, {
            fetchImpl,
            saveCredentials: (updated, expiresAt) => store.persistCredentials(connectionUpstream.id, updated, expiresAt)
          });
          if (refreshed) {
            const renewed = publicResponses
              ? renewPublicAdmission(connectionUpstream)
              : renewNativeAdmissions(connectionUpstream);
            if (!renewed) throw new Error('Codex upstream is not currently eligible');
            if (publicResponses) replacePendingPublicFrame(connectionUpstream);
          }
          if (socket === targetSocket) {
            targetSocket = undefined;
            targetUpstreamId = null;
          }
          void connect(true, connectionUpstream, connectionCredentials).catch((error) => {
            if (client.readyState !== WebSocket.OPEN) return;
            if (publicResponses && publicTurnActive) failActiveTurn('upstream_connect_failed', 'Upstream websocket connection failed');
            else closeBoth(1011, error.message || 'Upstream websocket connection failed');
          });
        } catch (error) {
          if (client.readyState !== WebSocket.OPEN) return;
          if (publicResponses && publicTurnActive) failActiveTurn('upstream_credentials_failed', 'Upstream websocket authentication failed', { class: 'neutral', retryable: false });
          else {
            settleNativeAdmission({ class: 'neutral', retryable: false });
            settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
            closeBoth(1011, error.message || 'Upstream websocket authentication failed');
          }
        }
      } else {
        const outcome = classifyHttpResponse({ statusCode: response.statusCode, headers: response.headers }, body, {
          allowMisalignmentPolicy: publicResponses
        });
        if (retryPublicTurn(outcome)) return;
        if (publicResponses && publicTurnActive) {
          if (socket === targetSocket) {
            targetSocket = undefined;
            targetUpstreamId = null;
          }
          failActiveTurn('upstream_websocket_handshake_failed', 'Upstream websocket handshake failed', outcome);
        }
        else {
          settleNativeConnectionAdmission(outcome);
          settleNativeAdmission(outcome);
          closeBoth(1011, 'Upstream websocket handshake failed');
        }
      }
    });
    socket.on('close', (code, reason) => {
      socketPacingAbort.abort(new DOMException('Upstream websocket closed', 'AbortError'));
      releaseHostLease();
      if (socket !== targetSocket || refreshingConnection || client.readyState !== WebSocket.OPEN) return;
      if (publicResponses) {
        targetSocket = undefined;
        targetUpstreamId = null;
        targetPromptCacheSessionId = null;
        if (publicCompactionActive) { clearIdle(); return; }
      }
      const outcome = code === 1009
        ? { class: 'neutral', retryable: false, requestScoped: true, status: 413, errorCode: 'request_too_large' }
        : socketTransportOutcome || classifyTransportError(new Error('Upstream WebSocket closed'));
      if (retryPublicTurn(outcome)) return;
      if (publicResponses && publicTurnActive) {
        clearIdle();
        if (code === 1009) {
          failActiveTurn('request_too_large', 'The Codex WebSocket request exceeded the upstream message limit', outcome, { code: 'request_too_large', status: 413 });
        } else {
          failActiveTurn('upstream_websocket_interrupted', 'Upstream response interrupted', outcome);
        }
        return;
      }
      if (publicResponses) {
        clearIdle();
        return;
      }
      settleNativeConnectionAdmission(outcome);
      settleNativeAdmission(outcome);
      // Drain already received terminals before interrupting the last turn.
      receiveChain = receiveChain.then(() => {
        if (socket !== targetSocket || client.readyState !== WebSocket.OPEN) return;
        if (code !== 1009 && nativeCompactionDelivered && !nativeLane.current && !nativeLane.accepted && !nativeLane.pending.size) {
          targetSocket = undefined;
          targetUpstreamId = null;
          nativeAfterCompactionClose = true;
          clearIdle();
          idleTimer = setTimeout(() => closeBoth(1001, 'WebSocket idle after compaction'), codexOptions.websocketIdleMs);
          idleTimer.unref?.();
          const frames = pending.splice(0);
          pendingBytes = 0;
          for (const frame of frames) void sendFrame(socket, frame, connectionUpstream).catch(handleFramePacingFailure);
          return;
        }
        nativeLane.close('upstream_websocket_interrupted', outcome);
        if (client.readyState === WebSocket.OPEN) client.close(code === 1005 || code === 1006 ? 1011 : code, reason);
      }).catch(() => closeBoth(1011, 'Native upstream dispatch failed'));
    });
    socket.on('error', (error) => {
      if (socket !== targetSocket || refreshingConnection) return;
      if (publicCompactionActive) { retireUpstreamSocket(socket); clearIdle(); return; }
      const hostOutcome = settleHostError(error);
      const outcome = hostOutcome.preconnect
        ? { class: 'neutral', retryable: false }
        : classifyTransportError(error);
      socketTransportOutcome = outcome;
      if (publicResponses) {
        if (hostOutcome.preconnect) {
          if (!hostOutcome.open && retryPublicTurn(outcome)) return;
          if (publicTurnActive) {
            targetSocket = undefined;
            targetUpstreamId = null;
            failActiveTurn(
              hostOutcome.open ? 'codex_host_unavailable' : 'upstream_websocket_connect_failed',
              hostOutcome.open ? 'Codex host is temporarily unreachable' : 'Upstream websocket connection failed',
              outcome
            );
          }
          return;
        }
        return socket.close();
      }
      settleNativeConnectionAdmission(outcome);
      settleNativeAdmission(outcome);
      nativeLane.close('upstream_websocket_error', outcome);
      closeBoth(hostOutcome.open ? 1013 : 1011, hostOutcome.open ? 'Codex host is temporarily unreachable' : 'Upstream websocket error');
    });
  };

  try {
    if (upstream) {
      const refreshed = await ensureProviderCredentials(upstream, credentials, {
        fetchImpl,
        saveCredentials: (updated, expiresAt) => store.persistCredentials(upstream.id, updated, expiresAt)
      });
      if (refreshed && !renewNativeAdmissions(upstream)) {
        client.close(1013, 'No eligible Codex upstream is available');
        return;
      }
      await connect();
    }
  } catch (error) {
    settleNativeAdmission({ class: 'neutral', retryable: false });
    settleNativeConnectionAdmission({ class: 'neutral', retryable: false });
    client.close(1011, error.message || 'Upstream websocket connection failed');
  }
}

function publicWebSocketFailure(client, code, message, sequenceNumber = 0, streamId = null, param = null, status = null) {
  if (client.readyState === WebSocket.OPEN) {
    client.send(JSON.stringify({
      type: 'error',
      ...(status ? { status } : {}),
      sequence_number: sequenceNumber,
      error: { type: status === 429 ? 'rate_limit_error' : status >= 400 && status < 500 ? 'invalid_request_error' : 'server_error', code, message, param },
      ...(streamId ? { stream_id: streamId } : {})
    }));
  }
}

function sanitizeNativeResponseControlFrame(data, isBinary) {
  if (isBinary) return data;
  let event;
  try { event = JSON.parse(data.toString()); } catch { return data; }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return data;
  const retryAfter = nativeWebSocketRetryAfter(event);
  let changed = false;
  if (Object.hasOwn(event, 'headers')) {
    event.headers = event.headers && typeof event.headers === 'object' && !Array.isArray(event.headers)
      ? nativeResponseControlMap(event.headers)
      : undefined;
    if (event.headers === undefined) delete event.headers;
    changed = true;
  }
  if (event.response && typeof event.response === 'object' && !Array.isArray(event.response) && Object.hasOwn(event.response, 'headers')) {
    event.response = { ...event.response };
    event.response.headers = event.response.headers && typeof event.response.headers === 'object' && !Array.isArray(event.response.headers)
      ? nativeResponseControlMap(event.response.headers)
      : undefined;
    if (event.response.headers === undefined) delete event.response.headers;
    changed = true;
  }
  for (const container of [event, event.response, event.status_details, event.response?.status_details]) {
    if (!plainObject(container?.error) || !Object.hasOwn(container.error, 'headers')) continue;
    delete container.error.headers;
    changed = true;
  }
  if (retryAfter !== null) {
    event.headers = { ...event.headers, 'retry-after': retryAfter };
    for (const container of [event, event.response]) {
      if (plainObject(container?.error)) container.error.headers = { 'retry-after': retryAfter };
    }
    changed = true;
  }
  changed = redactNativeMisalignmentDetails(event) || changed;
  return changed ? Buffer.from(JSON.stringify(event)) : data;
}

function redactNativeMisalignmentDetails(event) {
  let changed = false;
  for (const container of [event, event.response, event.status_details, event.response?.status_details]) {
    const error = container?.error;
    if (!plainObject(error) || error.code !== MISALIGNMENT_POLICY_CODE || !Object.hasOwn(error, 'misalignment')) continue;
    delete error.misalignment;
    changed = true;
  }
  return changed;
}

function nativeResponseControlMap(headers) {
  const entries = Object.entries(headers);
  const projected = {};
  for (const name of ['x-request-id', 'x-oai-request-id', 'openai-request-id']) {
    const value = entries.find(([headerName]) => headerName.toLowerCase() === name)?.[1];
    if (validResponseControlValue(value)) projected[name] = value;
  }
  for (const [outputName, inputNames, presence = false] of [
    ['openai-model', ['openai-model', 'x-openai-model']],
    ['x-reasoning-included', ['x-reasoning-included'], true],
    ['x-codex-safety-buffering-enabled', ['x-codex-safety-buffering-enabled'], true],
    ['x-codex-safety-buffering-faster-model', ['x-codex-safety-buffering-faster-model']]
  ]) {
    const selected = inputNames.flatMap((inputName) => {
      const exact = entries.filter(([name]) => name === inputName);
      const folded = entries.filter(([name]) => name !== inputName && name.toLowerCase() === inputName);
      return [...exact, ...folded];
    }).map(([, value]) => value).find((value) => presence
      ? (typeof value === 'string' && validResponseControlValue(value, true)) || typeof value === 'number' || typeof value === 'boolean'
      : validResponseControlValue(value));
    if (selected !== undefined) projected[outputName] = presence ? 'true' : selected;
  }
  return projected;
}

function validateStreamId(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !STREAM_ID_PATTERN.test(value)) {
    throw new AdapterError('stream_id must be 1-256 ASCII characters matching [A-Za-z0-9_.-]+', 'stream_id');
  }
  return value;
}

function validateGenerate(value) {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new AdapterError('generate must be a boolean', 'generate');
  return value;
}

function normalizedServiceTier(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function policyRoute(path, sourcePath) {
  return POLICY_ROUTES.has(path) || POLICY_ROUTES.has(sourcePath);
}

function policyErrorForRoute(bytes, path, sourcePath) {
  if (isBackendResponsesRoute(path)) return nativeMisalignmentError(parseJson(bytes));
  return publicPolicyError(bytes, path, sourcePath);
}

function publicPolicyError(bytes, path, sourcePath) {
  return policyRoute(path, sourcePath) ? publicMisalignmentError(parseJson(bytes)) : null;
}

function publicCallerError(response, bytes, path, sourcePath, { allowGenericBadRequest = false } = {}) {
  const isAnthropicMessages = CLAUDE_MESSAGES_PATHS.has(sourcePath);
  const inferenceRoute = ['/v1/responses', '/v1/chat/completions'].includes(path)
    || isBackendResponsesRoute(path)
    || isAnthropicMessages;
  if (![400, 404, 422].includes(response.status) || !inferenceRoute
    || sourcePath === '/v1/responses/compact' || bytes.length > 64 * 1024) return null;
  return callerRejectionError(response.status, parseJson(bytes), path, {
    allowGenericBadRequest,
    anthropicEnvelope: isAnthropicMessages
  });
}

function projectNativeMisalignmentEvent(event) {
  if (event?.type !== 'response.failed') return event;
  const replacement = nativeMisalignmentError(event);
  if (!replacement) return event;
  const projected = structuredClone(event);
  if (plainObject(projected.response)) projected.response.error = replacement;
  if (plainObject(projected.error)) projected.error = replacement;
  return projected;
}

function encodeSseEvent(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function readWebSocketHandshakeBody(response, maxBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) return null;
      chunks.push(Buffer.from(chunk));
    }
    return parseJson(Buffer.concat(chunks, size));
  } catch {
    return null;
  }
}

function sendRoutingError(res, store, req, fallback = 'No eligible upstream is available', code = 'no_eligible_backend') {
  const shareError = shareProviderRoutingError(req, store);
  if (shareError) {
    sendJson(res, shareError.status, { error: { type: 'server_error', code: shareError.code, message: shareError.message } });
    return;
  }
  const scopeId = requestScopeId(req);
  const pinnedId = store.sessionUpstream(sessionAffinity(req), scopeId, requestAccounting(req).apiKeyId);
  const error = store.eligibility(pinnedId, scopeId).error;
  sendJson(res, error?.status || 503, { error: { type: 'server_error', code: error?.code || code, message: error?.message || fallback, param: code === 'no_compatible_backend' ? 'model' : undefined } });
}

function shareProviderRoutingError(req, store) {
  const upstreamIds = req.proxyAuth?.kind === 'personal_share'
    ? req.proxyAuth.providerReauthUpstreamIds || personalShareSessions(req).map(({ upstreamId }) => upstreamId)
    : req.proxyAuth?.kind === 'share_session'
      ? [req.proxyAuth.upstreamId]
      : [];
  if (!upstreamIds.length) return null;
  const upstreams = [...new Set(upstreamIds)].map((id) => store.get(id, requestScopeId(req)));
  if (!upstreams.every((upstream) => upstream?.health?.status === 'reauth_required' || upstream?.tokenRefresh?.status === 'reauth_required')) return null;
  if (upstreams.every((upstream) => upstream?.quotaSource === 'ais' || upstream?.quotaSource === 'aiswitch')) {
    return {
      status: 503,
      code: 'share_provider_key_rejected',
      message: 'The provider must update their AIS project key before this shared quota can be used'
    };
  }
  return {
    status: 503,
    code: 'share_provider_reauth_required',
    message: upstreams.every((upstream) => upstream?.type === 'codex')
      ? 'The provider must sign in with Codex again before this shared quota can be used'
      : 'The providers must update their credentials before this shared quota can be used'
  };
}

function validApiKey(req, expected) {
  if (req.proxyAuth) return true;
  if (!expected) return true;
  const bearer = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : '';
  const left = Buffer.from(bearer);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function refreshShareSessionAuthorization(req) {
  if (!isShareCredential(req.proxyAuth)) return null;
  if (req.proxyAuth.kind === 'personal_share') {
    const access = req.sharingStore?.personalShareAccess(req.proxyAuth.personalKeyId, req.upstreamStore);
    if (!access || access.activeSessionCount <= 0) {
      return { code: 'personal_key_exhausted', message: 'No active share sessions are available for this personal key' };
    }
    const selected = req.proxyAuth.shareSessionId
      ? req.sharingStore?.personalShareSessionCandidates(req.proxyAuth.personalKeyId, {}, req.upstreamStore)
        .find((session) => session.shareSessionId === req.proxyAuth.shareSessionId)
      : null;
    req.proxyAuth = selected
      ? { ...req.proxyAuth, ...access, ...selected, kind: 'personal_share' }
      : { ...req.proxyAuth, ...access };
    return null;
  }
  const access = req.sharingStore?.shareSessionAccess(req.proxyAuth.shareSessionId, req.upstreamStore);
  if (!access
    || access.upstreamId !== req.proxyAuth.upstreamId
    || access.scopeId !== req.proxyAuth.scopeId) {
    return { code: 'share_session_revoked', message: 'The share session is no longer available' };
  }
  req.proxyAuth = { ...req.proxyAuth, ...access };
  return shareSessionDenial(req.proxyAuth);
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(body));
}
