import type { BaseProvider } from './base.js';
import type { ProviderName } from './types.js';
import { ChatGPTProvider } from './chatgpt.js';
import { GeminiProvider } from './gemini.js';
import { MuseProvider } from './muse.js';

const constructors = { gemini: GeminiProvider, chatgpt: ChatGPTProvider, muse: MuseProvider } satisfies Record<ProviderName, new () => BaseProvider>;

export function createProvider(name: ProviderName): BaseProvider {
  return new constructors[name]();
}
