import type { BaseProvider } from './base.js';
import type { ProviderName } from './types.js';
import { ChatGPTProvider } from './chatgpt.js';
import { GeminiProvider } from './gemini.js';

const constructors = { gemini: GeminiProvider, chatgpt: ChatGPTProvider } satisfies Record<ProviderName, new () => BaseProvider>;

export function createProvider(name: ProviderName): BaseProvider {
  return new constructors[name]();
}
