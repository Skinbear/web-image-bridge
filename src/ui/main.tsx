/** dist/ui/studio.js: the page in the browser, and the module that the DeepSeek Harness plugin loads. */
import { httpHost } from './host.js';
import { showSettings, showStudio } from './shell.js';

/** The plugin's part inside DeepSeek Harness adds the access token (dsh-plugin/host.js). */
const dsh = () => httpHost('dsh', '/web-image-bridge', { 'x-wib': '1' });
export const mountStudio = (el: HTMLElement) => showStudio(el, dsh());
export const mountSettings = (el: HTMLElement, onOpen?: () => void) => showSettings(el, dsh(), onOpen);

const TOKEN = 'web-image-studio:token';

/** The address carries a one-time key. It becomes a token for this tab. */
async function openPage(el: HTMLElement): Promise<void> {
  const key = location.hash.slice(1);
  if (key) {
    history.replaceState(null, '', location.pathname);
    const res = await fetch('/session', { method: 'POST', body: key }).catch(() => null);
    if (res?.ok) sessionStorage.setItem(TOKEN, ((await res.json()) as { token: string }).token);
  }
  showStudio(el, httpHost('web', '', { authorization: `Bearer ${sessionStorage.getItem(TOKEN) ?? 'none'}` }));
}

const page = document.getElementById('web-image-studio');
if (page) void openPage(page);
