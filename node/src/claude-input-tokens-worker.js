import { parentPort } from 'node:worker_threads';
import { countTokens as countO200kTokens } from 'gpt-tokenizer';

parentPort?.on('message', ({ id, text }) => {
  try {
    parentPort.postMessage({ id, tokens: countO200kTokens(text) });
  } catch (error) {
    parentPort.postMessage({ id, error: error?.message || 'token count failed' });
  }
});
