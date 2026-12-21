import type { BaseProvider, ProviderName } from './base.js';
import { ChatGPTProvider } from './chatgpt.js';
import { GeminiProvider } from './gemini.js';

export const PROVIDERS: ProviderName[] = ['gemini', 'chatgpt'];

export function isProviderName(v: string): v is ProviderName {
  return (PROVIDERS as string[]).includes(v);
}

export function createProvider(name: ProviderName): BaseProvider {
  return name === 'gemini' ? new GeminiProvider() : new ChatGPTProvider();
}
