import OpenAI from 'openai';
import type { Config } from '../config.js';

/**
 * OpenAI-compatible chat client (Groq by default, Ollama with `--offline`). The LLM only ever writes
 * prose for the memo; a failure never blocks a command (callers fall back to a template).
 */
export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
/** Chosen from Groq's `GET /models` (Nov 26): largest general model, JSON mode supported. */
export const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
export const OLLAMA_BASE_URL = 'http://localhost:11434/v1';
export const OLLAMA_DEFAULT_MODEL = 'qwen2.5-coder:7b';

export const LLM_TIMEOUT_MS = 20_000;
/** A local Ollama on CPU needs ~35 s for a memo (qwen2.5-coder:7b), so Ollama gets a longer default. */
export const OLLAMA_TIMEOUT_MS = 120_000;
export const LLM_RETRIES = 1;
export const LLM_TEMPERATURE = 0.2;

export interface LlmSettings {
  provider: 'groq' | 'ollama' | 'custom';
  baseURL: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
}

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

/** What the memo needs from an LLM; tests inject fakes. Returns the raw text of the reply. */
export interface LlmClient {
  readonly label: string;
  complete(messages: ChatMessage[], opts?: { json?: boolean }): Promise<string>;
}

export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

type LlmEnv = Partial<
  Pick<Config, 'GROQ_API_KEY' | 'LLM_BASE_URL' | 'LLM_MODEL' | 'LLM_TIMEOUT_MS'>
>;

/**
 * `offline` → local Ollama (ignores LLM_* vars). Otherwise LLM_BASE_URL (default Groq) + LLM_MODEL.
 * Groq without GROQ_API_KEY → LlmUnavailableError (the caller uses the template memo).
 */
export function resolveLlmSettings(env: LlmEnv, opts: { offline?: boolean } = {}): LlmSettings {
  if (opts.offline)
    return {
      provider: 'ollama',
      baseURL: OLLAMA_BASE_URL,
      model: OLLAMA_DEFAULT_MODEL,
      apiKey: 'ollama',
      timeoutMs: env.LLM_TIMEOUT_MS ?? OLLAMA_TIMEOUT_MS,
    };
  const baseURL = (env.LLM_BASE_URL ?? GROQ_BASE_URL).replace(/\/+$/, '');
  const isGroq = baseURL === GROQ_BASE_URL;
  const isOllama = /:11434(\/|$)/.test(baseURL);
  if (isGroq && !env.GROQ_API_KEY)
    throw new LlmUnavailableError('GROQ_API_KEY is not set (use --offline for a local Ollama)');
  return {
    provider: isGroq ? 'groq' : isOllama ? 'ollama' : 'custom',
    baseURL,
    model: env.LLM_MODEL ?? (isOllama ? OLLAMA_DEFAULT_MODEL : GROQ_DEFAULT_MODEL),
    apiKey: env.GROQ_API_KEY ?? 'none',
    timeoutMs: env.LLM_TIMEOUT_MS ?? (isOllama ? OLLAMA_TIMEOUT_MS : LLM_TIMEOUT_MS),
  };
}

/** 20 s timeout (120 s for Ollama; LLM_TIMEOUT_MS overrides), 1 retry, temperature 0.2. */
export function createLlmClient(s: LlmSettings): LlmClient {
  const sdk = new OpenAI({
    baseURL: s.baseURL,
    apiKey: s.apiKey,
    timeout: s.timeoutMs,
    maxRetries: LLM_RETRIES,
  });
  return {
    label: `${s.model} via ${s.provider}`,
    async complete(messages, opts = {}) {
      const res = await sdk.chat.completions.create({
        model: s.model,
        messages,
        temperature: LLM_TEMPERATURE,
        ...(opts.json && { response_format: { type: 'json_object' as const } }),
      });
      const text = res.choices[0]?.message?.content;
      if (!text) throw new Error('empty reply');
      return text;
    },
  };
}
