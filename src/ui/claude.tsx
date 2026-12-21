/** dist/ui/claude.html: the page as an artifact in the Claude desktop app. */
import { claudeHost } from './claude-host.js';
import { showLoading, showMessage, showStudio } from './shell.js';

const el = document.getElementById('web-image-studio')!;
// Claude may take a while to answer.
showLoading(el, '正在连接…');
void claudeHost().then((host) => {
  if (host) showStudio(el, host);
  else {
    showMessage(el, '请在 Claude 桌面版里打开', [
      '这个页面要连接你电脑上的 web-image-bridge，网页版和手机版的 Claude 连不上它。',
      '在装有 web-image-bridge 的电脑上打开 Claude 桌面版，再从左侧栏进入。',
    ]);
  }
});
