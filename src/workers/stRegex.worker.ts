import {
  applyRegexRule,
  StRegexError,
  type StRegexLimits,
  type StRegexRule,
  type StRegexWorkerErrorData,
  type StRegexWorkerRunRequest,
  type StRegexWorkerResponse,
} from '../utils/stRegex';

interface WorkerRunMessage extends Omit<StRegexWorkerRunRequest, 'limits'> {
  limits?: Partial<StRegexLimits>;
}

interface DedicatedRegexScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: StRegexWorkerResponse): void;
}

const scope = globalThis as unknown as DedicatedRegexScope;

function serializeError(error: unknown): StRegexWorkerErrorData {
  if (error instanceof StRegexError) {
    const data: StRegexWorkerErrorData = { code: error.code, message: error.message };
    if (error.field !== undefined) data.field = error.field;
    return data;
  }
  return {
    code: 'internal-error',
    message: error instanceof Error ? error.message : 'Unexpected worker failure',
  };
}

function isRunMessage(value: unknown): value is WorkerRunMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  return message.type === 'st-regex/run'
    && typeof message.id === 'number'
    && Number.isFinite(message.id)
    && typeof message.text === 'string'
    && typeof message.rule === 'object'
    && message.rule !== null;
}

scope.onmessage = (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (!isRunMessage(message)) return;
  try {
    const result = applyRegexRule(message.text, message.rule, message.limits, { macroValues: message.macroValues });
    scope.postMessage({ type: 'st-regex/result', id: message.id, result });
  } catch (error) {
    scope.postMessage({ type: 'st-regex/error', id: message.id, error: serializeError(error) });
  }
};
