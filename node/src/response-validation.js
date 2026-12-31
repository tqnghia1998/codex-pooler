const CODES = new Set([
  'unsupported_value', 'invalid_value', 'unsupported_parameter',
  'missing_required_parameter', 'invalid_type', 'string_above_max_length',
  'string_below_min_length', 'array_above_max_length', 'empty_array',
  'unknown_parameter', 'invalid_parameter', 'invalid_image_format',
  'invalid_image_url', 'image_parse_error', 'invalid_schema',
  'invalid_function_parameters', 'invalid_json'
]);

const SAFE_ERROR_TYPES = new Set([
  'invalid_request_error', 'permission_error', 'not_found_error', 'authentication_error',
  'rate_limit_error', 'api_error', 'overloaded_error', 'server_error', 'request_too_large'
]);

const MODEL_NOT_FOUND_TEXT = /\bmodel\b.{0,80}\b(?:is not supported|not found|does not exist|not available)\b|\bunsupported model\b/i;
const CONTEXT_LENGTH_TEXT = /exceeds the context window|context length exceeded|maximum context length|prompt is too long|input is too long|too many tokens|input exceeds/i;
const PREVIOUS_RESPONSE_TEXT = /previous response\b.{0,80}\bnot found|no response found with id/i;
const CONTENT_POLICY_TEXT = /content policy|safety system|usage polic|violat(?:es|ed) our/i;
const INSTRUCTIONS_REQUIRED_TEXT = /instructions are required/i;
const TOOL_CALL_MISMATCH_TEXT = /no tool call found|tool_use_id|tool_result|function_call_output|call_id|tool_use.*without.*tool_result/i;
const ENCRYPTED_CONTENT_TEXT = /encrypted_content|encrypted reasoning|cannot be decrypted|invalid signature|thinking block|signature.*invalid/i;
const IMAGE_ERROR_TEXT = /invalid image|unsupported image|image.*too large|image_url|could not process image|image.*format/i;
const STREAM_REQUIRED_TEXT = /stream must be set to true|streaming is required/i;
const STORE_FALSE_TEXT = /store must be set to false/i;
const SESSION_INVALID_TEXT = /conversation.*not found|session.*expired|turn.*invalid|state.*expired/i;
const PERMISSION_PLAN_TEXT = /not entitled|subscription|upgrade your plan|access denied|not authorized|not allowed/i;
const FUNCTION_SCHEMA_TEXT = /invalid schema for function/i;
const RESPONSE_FORMAT_SCHEMA_TEXT = /invalid schema for response_format|json_schema/i;
const GENERIC_SCHEMA_TEXT = /\bschema\b/i;
const INVALID_JSON_TEXT = /invalid json|could not parse the json|json parse|unexpected token|malformed json/i;
const MISSING_REQUIRED_TEXT = /missing required/i;
const UNSUPPORTED_PARAM_TEXT = /unsupported parameter/i;
const UNKNOWN_PARAM_TEXT = /unknown parameter/i;
const INVALID_TYPE_TEXT = /invalid type/i;
const UNSUPPORTED_VALUE_TEXT = /unsupported value/i;
const INVALID_VALUE_TEXT = /invalid value/i;
const VALIDATION_OTHER_TEXT = /\bvalidation\b/i;

export function validValidationParam(value) {
  return typeof value === 'string' && value.length <= 160
    && /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*|\[(?:0|[1-9][0-9]{0,3})\])*$/.test(value);
}

export function isModelNotFoundMessage(message) {
  return typeof message === 'string' && Buffer.byteLength(message) <= 2_048 && MODEL_NOT_FOUND_TEXT.test(message);
}

function errorSourceObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const candidate = body.error || body.response?.error || body.status_details?.error || body.response?.status_details?.error;
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : null;
}

function boundedErrorText(body) {
  const source = errorSourceObject(body);
  const text = typeof source?.message === 'string'
    ? source.message
    : typeof body?.detail === 'string'
      ? body.detail
      : typeof body?.message === 'string'
        ? body.message
        : typeof body?.error === 'string'
          ? body.error
          : '';
  return text && Buffer.byteLength(text) <= 2_048 ? text : '';
}

function errorShape(body, bytes = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return bytes && bytes.length === 0 ? 'empty' : 'non_json';
  }
  if (typeof body.detail === 'string') return 'detail';
  if (body.type === 'error' && errorSourceObject(body)) return 'anthropic_error';
  if (errorSourceObject(body)) return 'error_obj';
  if (body.code !== undefined || body.message !== undefined) return 'code_obj';
  return 'other_json';
}

export function classifyCallerErrorCategory(body, bytes = null, path = '/v1/responses') {
  const shape = errorShape(body, bytes);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { category: shape, shape, upstreamCode: null, errorType: null, param: null };
  }
  const source = errorSourceObject(body);
  const rawCode = typeof source?.code === 'string' || typeof source?.code === 'number'
    ? String(source.code)
    : typeof body.code === 'string' || typeof body.code === 'number'
      ? String(body.code)
      : '';
  const rawType = typeof source?.type === 'string' ? source.type : '';
  const errorType = SAFE_ERROR_TYPES.has(rawType) ? rawType : null;
  const sourceParam = validValidationParam(source?.param)
    ? source.param
    : validValidationParam(body.param)
      ? body.param
      : null;
  const validation = responseValidationError(body, path);
  if (validation) {
    return {
      category: `validation:${validation.code}`,
      shape,
      upstreamCode: validation.code,
      errorType,
      param: validation.param || sourceParam
    };
  }
  const text = boundedErrorText(body);
  const make = (category, upstreamCode = category) => ({
    category, shape, upstreamCode, errorType, param: sourceParam
  });
  if (rawCode === 'model_not_found' || rawType === 'model_not_found'
    || (rawType === 'invalid_request_error' && source?.param === 'model')
    || (text && MODEL_NOT_FOUND_TEXT.test(text))) {
    return make('model_not_found');
  }
  if (rawCode === 'previous_response_not_found' || (text && PREVIOUS_RESPONSE_TEXT.test(text))) {
    return make('previous_response_not_found');
  }
  if (rawCode === 'context_length_exceeded' || (text && CONTEXT_LENGTH_TEXT.test(text))) {
    return make('context_length_exceeded');
  }
  if (rawCode === 'content_policy_violation' || rawCode === 'invalid_prompt' || (text && CONTENT_POLICY_TEXT.test(text))) {
    const code = rawCode === 'invalid_prompt' ? 'invalid_prompt' : 'content_policy_violation';
    return make(code);
  }
  if (text && INSTRUCTIONS_REQUIRED_TEXT.test(text)) return make('instructions_required');
  if (text && TOOL_CALL_MISMATCH_TEXT.test(text)) return make('tool_call_mismatch');
  if (text && ENCRYPTED_CONTENT_TEXT.test(text)) return make('encrypted_content_invalid');
  if (text && IMAGE_ERROR_TEXT.test(text)) return make('invalid_image', 'invalid_image_format');
  if (text && STREAM_REQUIRED_TEXT.test(text)) return make('stream_required');
  if (text && STORE_FALSE_TEXT.test(text)) return make('store_must_be_false');
  if (rawCode === '400001') return make('ais_400001');
  if (text && SESSION_INVALID_TEXT.test(text)) return make('session_invalid');
  if (text && PERMISSION_PLAN_TEXT.test(text)) return make('permission_or_plan', 'upstream_permission_denied');
  if (text) {
    if (FUNCTION_SCHEMA_TEXT.test(text)) {
      const reason = schemaFailureReason(text);
      return make(reason ? `invalid_function_schema:${reason}` : 'invalid_function_schema', 'invalid_function_schema');
    }
    if (RESPONSE_FORMAT_SCHEMA_TEXT.test(text)) {
      const reason = schemaFailureReason(text);
      return make(reason ? `invalid_response_format_schema:${reason}` : 'invalid_response_format_schema', 'invalid_response_format_schema');
    }
    if (GENERIC_SCHEMA_TEXT.test(text)) {
      const reason = schemaFailureReason(text);
      return make(reason ? `invalid_schema:${reason}` : 'invalid_schema', 'invalid_schema');
    }
    if (INVALID_JSON_TEXT.test(text)) return make('invalid_json');
    if (MISSING_REQUIRED_TEXT.test(text)) return make('missing_required', 'missing_required_parameter');
    if (UNSUPPORTED_PARAM_TEXT.test(text)) return make('unsupported_parameter');
    if (UNKNOWN_PARAM_TEXT.test(text)) return make('unknown_parameter');
    if (INVALID_TYPE_TEXT.test(text)) return make('invalid_type');
    if (UNSUPPORTED_VALUE_TEXT.test(text)) return make('unsupported_value');
    if (INVALID_VALUE_TEXT.test(text)) return make('invalid_value');
    if (VALIDATION_OTHER_TEXT.test(text)) return make('validation_other');
  }
  if (/^\d{3,8}$/.test(rawCode)) {
    return make(`code_${rawCode}`, 'ais_invalid_request');
  }
  if (errorType === 'invalid_request_error') {
    return make('invalid_request_other', 'invalid_request_error');
  }
  const fallback = shape === 'detail' ? 'detail_other' : `${shape}_other`;
  return make(fallback);
}

export function responseValidationError(body, path = '/v1/responses') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const source = body.error || body.response?.error;
  if ((!source && typeof body.detail !== 'string') || Buffer.byteLength(JSON.stringify(source || body.detail)) > 64 * 1024) return null;
  const rawMessage = source?.message ?? body.detail;
  const reading = readRefusalMessage(rawMessage);
  const code = CODES.has(source?.code) ? source.code : reading?.code;
  if (!code || source?.type && source.type !== 'invalid_request_error') return null;
  const rawParam = validValidationParam(source?.param) ? source.param : reading?.param;
  const param = rawParam ? mapChatParam(rawParam, path) : null;
  const supported = ['unsupported_value', 'invalid_value'].includes(code) ? supportedValues(rawMessage) : null;
  return {
    type: 'invalid_request_error', code, param,
    message: `upstream rejected${param ? ` parameter ${param}` : ' the request'} (${code})${supported ? `; supported values: ${supported.join(', ')}` : ''}`
  };
}

export function callerRejectionError(status, body, path = '/v1/responses', { allowGenericBadRequest = false, anthropicEnvelope = false } = {}) {
  const numericStatus = Number(status);
  if (![400, 404, 422].includes(numericStatus)) return null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Buffer.byteLength(JSON.stringify(body)) > 64 * 1024) return null;
  const wrap = (outStatus, error) => (anthropicEnvelope
    ? { status: outStatus, body: { type: 'error', error: { type: error.type || 'invalid_request_error', message: error.message } }, error }
    : { status: outStatus, body: { error }, error });

  if (numericStatus === 400 || numericStatus === 422) {
    const validation = responseValidationError(body, path);
    if (validation) return wrap(numericStatus, validation);
  }
  const diag = classifyCallerErrorCategory(body, null, path);
  if (diag.category === 'model_not_found') {
    return wrap(404, {
      type: 'invalid_request_error',
      code: 'model_not_found',
      message: 'The requested model is not available on the selected upstream',
      param: 'model'
    });
  }
  if (diag.category === 'previous_response_not_found') {
    return wrap(numericStatus === 404 ? 404 : 400, {
      type: 'invalid_request_error',
      code: 'previous_response_not_found',
      message: 'The referenced previous response was not found on the selected upstream',
      param: 'previous_response_id'
    });
  }
  if (diag.category === 'context_length_exceeded') {
    return wrap(400, {
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      message: 'The request exceeds the upstream context length limit',
      param: null
    });
  }
  if (diag.category === 'content_policy_violation' || diag.category === 'invalid_prompt') {
    return wrap(400, {
      type: 'invalid_request_error',
      code: diag.category,
      message: 'The request was rejected by upstream content policy',
      param: null
    });
  }
  if (numericStatus === 400 || numericStatus === 422) {
    if (diag.category === 'instructions_required') {
      return wrap(numericStatus, {
        type: 'invalid_request_error',
        code: 'missing_required_parameter',
        message: 'upstream rejected parameter instructions (missing_required_parameter)',
        param: 'instructions'
      });
    }
    if (diag.category === 'tool_call_mismatch') {
      return wrap(numericStatus, {
        type: 'invalid_request_error',
        code: 'tool_call_mismatch',
        message: 'The request contains mismatched or missing tool call outputs',
        param: null
      });
    }
    if (diag.category === 'encrypted_content_invalid') {
      return wrap(numericStatus, {
        type: 'invalid_request_error',
        code: 'encrypted_content_invalid',
        message: 'The request contains invalid or expired encrypted reasoning content',
        param: null
      });
    }
    if (isSchemaCategory(diag.category)) {
      const param = diag.param ? mapChatParam(diag.param, path) : null;
      return wrap(numericStatus, {
        type: 'invalid_request_error',
        code: 'invalid_schema',
        message: `upstream rejected${param ? ` parameter ${param}` : ' the request'} (invalid_schema)`,
        param
      });
    }
    if (allowGenericBadRequest) {
      return wrap(numericStatus, {
        type: 'invalid_request_error',
        code: 'upstream_request_rejected',
        message: 'Upstream rejected the request',
        param: null
      });
    }
  }
  if (numericStatus === 404 && allowGenericBadRequest) {
    return wrap(404, {
      type: 'invalid_request_error',
      code: 'not_found',
      message: 'The requested resource was not found on the selected upstream',
      param: null
    });
  }
  return null;
}

function readRefusalMessage(message) {
  if (typeof message !== 'string' || Buffer.byteLength(message) > 2_048) return null;
  if (message.startsWith('Unsupported parameter: ')) {
    const param = message.slice('Unsupported parameter: '.length);
    return validValidationParam(param) ? { code: 'unsupported_parameter', param } : null;
  }
  const bracket = message.match(/^\[[A-Za-z_][A-Za-z0-9_]{0,63}\] \[(.{1,200}?)\] \[([a-z_]{1,64})\] /);
  if (bracket) {
    const code = { invalid_enum_value: 'invalid_value', invalid_type: 'invalid_type', unknown_parameter: 'unknown_parameter', missing_required_parameter: 'missing_required_parameter', string_above_max_length: 'string_above_max_length' }[bracket[2]];
    return code && validValidationParam(bracket[1]) ? { code, param: bracket[1] } : null;
  }
  const inner = message.startsWith('Invalid response.create payload: ')
    ? message.slice('Invalid response.create payload: '.length)
    : message;
  if (inner.startsWith("Invalid value: '")) return { code: 'invalid_value', param: null };
  if (inner.startsWith("Unsupported value: '")) return { code: 'unsupported_value', param: null };
  if (/^Invalid schema for (?:function|response_format)\b/i.test(inner)) return { code: 'invalid_schema', param: null };
  if (/^(?:Invalid JSON\b|We could not parse the JSON body\b)/i.test(inner)) return { code: 'invalid_json', param: null };
  for (const [pattern, code] of [
    [/^Invalid type for '([^']{1,200})': /, 'invalid_type'],
    [/^Invalid value for '([^']{1,200})': /, 'invalid_value'],
    [/^Missing required parameter: '([^']{1,200})'\.?$/, 'missing_required_parameter'],
    [/^Unknown parameter: '([^']{1,200})'\.?$/, 'unknown_parameter'],
    [/^Invalid '([^']{1,200})': string too long\. /, 'string_above_max_length']
  ]) {
    const match = inner.match(pattern);
    if (match && validValidationParam(match[1])) return { code, param: match[1] };
  }
  return null;
}

function mapChatParam(param, path) {
  if (path !== '/v1/chat/completions') return param;
  if (/^input(?:[.[]|$)/.test(param)) return 'messages';
  return { 'reasoning.effort': 'reasoning_effort', max_output_tokens: 'max_completion_tokens', 'text.verbosity': 'verbosity', 'text.format': 'response_format' }[param] || param;
}

function supportedValues(message) {
  if (typeof message !== 'string' || Buffer.byteLength(message) > 2_048) return null;
  const marker = 'Supported values are: ';
  if (message.split(marker).length !== 2) return null;
  const values = message.match(/Supported values are: ('[A-Za-z0-9_.-]{1,32}'(?:(?:, and |, | and )'[A-Za-z0-9_.-]{1,32}')*)\.?$/)?.[1]
    ?.match(/'([^']+)'/g)?.map((value) => value.slice(1, -1)) || [];
  const quotedBefore = new Set((message.slice(0, message.indexOf(marker)).match(/'([^']+)'/g) || []).map((value) => value.slice(1, -1)));
  const unique = [...new Set(values.filter((value) => !quotedBefore.has(value)))];
  return unique.length && unique.length <= 12 ? unique : null;
}

function isSchemaCategory(category) {
  return category === 'invalid_schema'
    || category.startsWith('invalid_schema:')
    || category === 'invalid_function_schema'
    || category.startsWith('invalid_function_schema:')
    || category === 'invalid_response_format_schema'
    || category.startsWith('invalid_response_format_schema:');
}

function schemaFailureReason(text) {
  if (/\breserved\b.*\bschema\b|\bconfigured schema\b/i.test(text)) return 'reserved_schema';
  if (/array schema missing items|\bmissing items\b|\bitems\b.*required/i.test(text)) return 'missing_items';
  if (/\bmissing\b.*\bproperties\b|\bproperties\b.*required/i.test(text)) return 'missing_properties';
  if (/\badditionalProperties\b/i.test(text)) return 'additional_properties';
  if (/\brequired\b.*(?:propert|supply|missing|include|extra|must)|(?:propert|missing).*\brequired\b/i.test(text)) return 'required_mismatch';
  if (/\b(?:oneOf|anyOf|allOf)\b.*(?:not permitted|not supported|top[- ]level|root)|(?:top[- ]level|root).*\b(?:oneOf|anyOf|allOf)\b/i.test(text)) return 'top_level_combinator';
  if (/\b(?:oneOf|anyOf|allOf)\b/i.test(text)) return 'combinator';
  if (/\$ref|reference|pointer|\$defs|\bdefinitions\b/i.test(text)) return 'ref';
  if (/\benum\b/i.test(text)) return 'enum';
  if (/\btype\b.*(?:must be|missing|invalid|unsupported|expected|array|object|string)|missing.*\btype\b/i.test(text)) return 'type';
  if (/\bformat\b|unsupported keyword|not supported|not permitted/i.test(text)) return 'unsupported_keyword';
  if (/too (?:deep|large|complex|many)|nesting|depth|limit/i.test(text)) return 'complexity_limit';
  return null;
}
