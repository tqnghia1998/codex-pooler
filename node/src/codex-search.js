import { HttpError } from './http-ingress.js';
import { standaloneSearchSessionId } from './codex-compatibility.js';

export const CODEX_SEARCH_PATH = '/backend-api/codex/alpha/search';
const FIELDS = new Set(['id', 'model', 'input', 'commands', 'settings', 'max_output_tokens', 'reasoning']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function prepareCodexSearch(payload, scope) {
  const invalid = (param) => Object.assign(new HttpError(400, 'invalid_request', `Invalid standalone search ${param}`), { param });
  const id = typeof payload.id === 'string' && payload.id.trim() && standaloneSearchSessionId(scope, payload.id);
  if (!id) throw invalid('id');
  if (typeof payload.model !== 'string' || !payload.model.trim()) throw invalid('model');
  if (payload.input != null && typeof payload.input !== 'string' && !(Array.isArray(payload.input) && payload.input.every(object))) throw invalid('input');
  for (const field of ['commands', 'settings', 'reasoning']) {
    if (payload[field] != null && !object(payload[field])) throw invalid(field);
  }
  if (payload.max_output_tokens != null && (!Number.isSafeInteger(payload.max_output_tokens) || payload.max_output_tokens < 0)) throw invalid('max_output_tokens');
  if (Object.keys(payload).some((field) => !FIELDS.has(field))) throw new HttpError(400, 'unsupported_parameter', 'Unsupported standalone search parameter');
  return { ...payload, id };
}

export function validCodexSearchResult(result) {
  return object(result) && typeof result.output === 'string' && result.error == null
    && (result.encrypted_output == null || typeof result.encrypted_output === 'string')
    && (result.results == null || Array.isArray(result.results));
}
