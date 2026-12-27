import { HttpError } from './http-ingress.js';
import { isEncodedImage } from './image-result.js';

export const NATIVE_IMAGE_EDITS_PATH = '/backend-api/codex/images/edits';
export const IMAGE_EDIT_UPLOAD_LIMIT = 50 * 1024 * 1024;
const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid(status, code, message, param) {
  throw Object.assign(new HttpError(status, code, message), { param });
}

export function isImageEditJson(contentType) {
  return /^application\/json\s*(?:;|$)/i.test(contentType || '');
}

export function validateNativeImageEdit(payload) {
  if (!object(payload)) invalid(400, 'invalid_request', 'Image edit body must be a JSON object', null);
  if (typeof payload.prompt !== 'string' || !payload.prompt.trim()) invalid(400, 'invalid_request', 'prompt is required', 'prompt');
  for (const field of ['image', 'image[]', 'mask', 'mask_url', 'file_id']) {
    if (Object.hasOwn(payload, field)) invalid(400, 'unsupported_parameter', `${field} is not supported for inline edits`, field);
  }
  const { images } = payload;
  if (!Array.isArray(images) || images.length < 1 || images.length > 16) {
    invalid(400, 'invalid_request', 'images must contain 1 to 16 inline images', 'images');
  }
  let total = 0;
  const parts = images.map((image, index) => {
    if (!object(image) || Object.keys(image).length !== 1 || typeof image.image_url !== 'string') {
      invalid(400, 'invalid_request', 'Each image must contain only an inline image_url', `images[${index}]`);
    }
    const param = `images[${index}].image_url`;
    const match = DATA_URL.exec(image.image_url);
    const encoded = match && image.image_url.slice(match[0].length);
    if (!encoded || encoded.length % 4 !== 0) invalid(400, 'invalid_request', 'Expected a base64 PNG, JPEG or WebP data URL', param);
    total += encoded.length / 4 * 3 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
    if (total > IMAGE_EDIT_UPLOAD_LIMIT) invalid(413, 'request_too_large', 'Decoded images must total at most 50 MiB', 'images');
    return { mime: match[1], encoded, param };
  });
  for (const { mime, encoded, param } of parts) {
    if (!isEncodedImage(encoded, mime)) invalid(400, 'invalid_request', 'Expected a base64 PNG, JPEG or WebP data URL', param);
  }
}
