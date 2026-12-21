import type { CDPSession } from 'playwright-core';

/** One-shot CDP commands must detach even when the page disappears mid-command. */
export async function withCdp<T>(opening: Promise<CDPSession>, fn: (session: CDPSession) => Promise<T>): Promise<T> {
  const session = await opening;
  try {
    return await fn(session);
  } finally {
    await session.detach().catch(() => undefined);
  }
}
