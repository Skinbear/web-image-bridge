# 详细说明

安装和日常使用看 [README](../README.md) 就够了。这里是完整的选项、规则、错误码和常见问题。

## 生图工作室

不用记命令，在页面里就能生成图片和视频、找文件、改设置。

| 页面 | 作用 |
|---|---|
| 图片工作台 | 选渠道、模型、推理强度、画面比例和张数，写提示词或上传参考图。可逐张取消、查看或重试 |
| 视频工作台 | 选渠道，写提示词，也可以加图片或视频当参考，选比例、时长和数量。视频渠道有 Flow、Muse 和 Gemini，要用积分的渠道会写明。做好后直接播放，或者接着续写、修改 |
| 素材库 | 所有生成和导入的图片、视频。可以搜索、打标签、收藏、批量管理，也可以直接拿来当参考 |
| 收藏 | 查看收藏的图片和视频，编辑、复用收藏的提示词 |
| 设置 | 在「渠道管理」里登录、开关图片和视频、选择各渠道的默认生图模型。在「生成设置」里选默认渠道、自动切换、AI 对话润色、等待时间和保存位置。也可以检查和安装新版本 |

两个工作台各自保留提示词、参考文件和历史记录。在图片上点「用这张图生成视频」，就会带着它转到视频工作台。在提示词框里按 `Ctrl + Enter`（Mac 上按 `⌘ + Enter`）可开始生成。图片的自定义比例填两个 1～99 的整数，例如 `21:10`。

一次选 **2～4 张图片或 2～4 段视频**，工作台默认并行生成。同一批共用一条历史记录，画布显示当前阶段和成功数量。先完成的可以先点开看。取消只停止本地等待，网页已经接受的任务仍可能消耗额度，已经提交的 Flow 视频会用掉积分，所以取消前会先问一次。清空历史只清除当前列出且整批已结束的任务，素材仍在库中。

多选参考文件时，工作台按点击顺序排列，方便在提示词里写「第一张」「第二张」。页面允许本地存储时，刷新后会恢复草稿并重新核对参考文件。原文件已移走或已从素材库移除时，请移除失效的参考或重新选择。

在**设置 → 渠道管理**中分别为 ChatGPT、Gemini 和 Flow 选择默认生图模型，点击「保存设置」。ChatGPT 和 Gemini 可刷新网页菜单，也可以选择「跟随网页」。Flow 提供 Nano Banana 系列选项，实际可用性以网页为准。Muse 自动选择模型。渠道超过 4 个时，可在列表内滚动并按图片或视频筛选。

工作室、AI 对话和命令行在没有指定模型时使用相应渠道的默认值。工作台里临时改选只影响当前草稿。自动换渠道时使用备用渠道自己的默认模型，推理强度跟随它的网页设置。

选择 ChatGPT 或 Gemini 生图时，还可以设置**推理强度**。ChatGPT 的五档按网页滑块从左到右排列，Gemini 可选低、中、高。网页不支持所选项时，工作台会在提交前提示重选。

**每个渠道使用自己的专用浏览器。** 登录资料分开保存，互相看不到：用 Google 账号登录 ChatGPT 不会登录 Gemini 和 Flow，几边也可以用不同的 Google 账号。一个渠道正在登录、退出或生成时，其他渠道照常使用。后台浏览器用到时才启动，空闲 5 分钟（Flow 是 2 分钟）后自动关闭。空闲的 Edge 每个约占 180 MB 内存。

0.9 及更早的版本让所有渠道共用一个专用浏览器。升级后，原来的资料归 ChatGPT，不用重新登录。**之前登录过 Gemini 或 Muse 的，需要重新登录一次**：在「设置」里点它的「登录」，或运行 `node dist/cli.js login -P gemini`。

「设置」里的**退出登录**只清除这个渠道专用浏览器里的 Cookie，登录时用到的 Google 或 Meta 账号也一起退出。日常浏览器、其他渠道、已保存的文件和设置不受影响。工作室里这个渠道还有任务在运行时不能退出；对话或命令行正在用它时，会等它们完成再退出。通过 `BROWSER_CDP_URL` 接入自己的浏览器时，所有渠道共用那一个浏览器，请在里面自行登录和退出。

安装后重启客户端。以下入口共用同一份素材库和设置。

| 位置 | 怎么做 |
|---|---|
| 浏览器 | 菜单 →「打开生图工作室」 |
| [ChatGPT 桌面版](https://developers.openai.com/plugins/build/extensions) | 在主侧栏或本地会话面板打开「生图工作室」 |
| [Antigravity App](https://antigravity.google/docs/mcp-apps/) | 从左侧「插件」打开，或在会话侧栏点「+」→「生图工作室」 |
| DeepSeek Harness 左侧栏 | 安装时自动装好插件，重启后左侧栏出现「生图工作室」。渠道设置也在「插件」页里 |
| Claude 桌面版左侧栏 | 安装时自动写好配置，最后会问你要不要放到侧栏：选「是」后在打开的 Claude 里按回车。也可以随时在 Code 页新建会话，说「把生图工作室放到侧栏」 |

- Claude 侧栏使用固定的**私有页面**，只有你自己能打开。页面通过 MCP 访问你电脑上的 web-image-bridge。生成的文件保存在本机，页面可能在本地存储中保留草稿、参考文件路径和提示词。第一次生成或改动内容时，Claude 会询问是否允许。
- 有新版本时，页面顶部会出现提示，点「更新」就会自动下载、编译并换上新版本，不影响登录、设置和已生成的文件。有图片或视频正在生成时不能更新。「设置」→「版本更新」里也可以手动检查。
- 更新程序后，请重启已接入的客户端。Claude 已固定的私有页面需要在 Code 页新建会话，说「更新侧栏里的生图工作室」。
- 渠道用的是你自己的网页账号，不支持填写 API Key。
- AI 对话和命令行生成的图片、视频也会出现在素材库里。第一次打开时，会把保存位置里已有的图片和视频加进来。
- 素材库可以分别筛选图片和视频。多选时「全选」只选已加载的文件，一次最多操作 500 个。新导入的文件会复制到保存位置的 `imported` 文件夹，内容和库中已有文件完全相同时直接沿用原记录。删除时可将文件移到系统回收站，也可以只移除记录。
- 如果文件已保存但没有出现在素材库里，检查保存位置，然后点「扫描文件夹」。WebM 可在素材库收录和播放，用作视频参考时请改用 MP4 或 MOV。

## 视频

视频由 [Flow](https://flow.google.com/)、[Muse](https://muse.ai/) 或 [Gemini](https://gemini.google.com/videos) 生成，登录其中一个就能用，结果是带声音的 MP4。不指定渠道时，用「设置」里选的**视频默认渠道**。它一开始是「自动」：按 Flow、Muse、Gemini 的顺序，用第一个登录过的。

**只有 Flow 的视频要用积分**，每段都会从你的 Google 账号里扣，规则见 [Google Flow](#google-flow)。不想用积分时，把视频默认渠道改成 Muse 或 Gemini，或者在「设置 → 渠道管理」关闭 Flow 的视频开关。

| 项目 | Flow | Muse | Gemini |
|---|---|---|---|
| 账号 | Google 账号。没有 Google AI 会员时，[每天有 50 积分](https://support.google.com/flow/answer/16526234)，高峰时段可能不能用 | Muse 账号 | Google 账号。按 [Google 的说明](https://support.google.com/gemini/answer/16126339)，个人账号要有 Google AI 会员，并年满 18 岁 |
| 费用 | **用积分**，360p 每秒 1 积分起 | 用账号的额度，不用积分 | 用账号的额度，不用积分 |
| 能做什么 | 用文字生成视频，让图片动起来，指定首帧和尾帧，让参考图里的人和物出现在视频里 | 用文字生成视频，让图片动起来，续写或修改一段视频 | 和 Muse 相同。部分国家和地区不能用视频当参考 |
| 时长 | 3～15 秒，默认 8 秒。超过 10 秒要有会员 | 4～30 秒。不指定时由 Muse 决定，一般约 10 秒 | 由 Gemini 决定，不能指定，一般约 10 秒 |
| 比例 | 默认 16:9，还可以选 9:16 | 默认 16:9，还可以选 9:16、1:1、4:3、3:4、21:9 | 默认 16:9，还可以选 9:16。有参考视频时跟随它 |
| 清晰度 | 默认 720p，还可以选 360p、1080p、4K | 720p | 720p |
| 参考文件 | 最多 10 张图片，每张不超过 20 MB。不能用视频 | 最多 10 个，图片、MP4 或 MOV。图片不超过 25 MB，视频不超过 100 MB | 最多 5 张图片和 1 段视频（MP4 或 MOV） |
| 要等多久 | 一般 1～5 分钟，最多等 15 分钟 | 一般 1～5 分钟，最多等 15 分钟 | 一般 2～3 分钟，忙的时候可能要十几分钟，最多等 20 分钟 |
| 模型 | 默认按清晰度和时长选择。指定 Flow 后，工作台、AI 对话和命令行均可选模型 | 由 Muse 决定，不能选 | 由 Gemini 决定，不能选 |

- **图片和视频可以同时生成**，两样都用同一个渠道时也一样，互不等待。工作台同时最多做 4 张图片和 4 段视频。分开提交的视频会按顺序排队。Flow 总是一段一段地做。
- **视频一般不会自动换渠道。** 失败时会告诉你原因，要不要换另一个渠道重做由你决定。只有一种例外：Flow 因为没登录、额度用完、要人机验证、高峰时段或地区限制做不了，而且**明确没有扣积分**时，会改用登录过的 Muse 或 Gemini，并在结果里说明。不会反过来自动换到要用积分的 Flow。Gemini 的图片和视频共用账号的[用量额度](https://support.google.com/gemini/answer/16275805)，视频用得更多。
- 想一直用同一个渠道做视频，在「设置」的「视频默认渠道」里选它，对工作台、AI 对话和命令行都有效。只想偶尔换一次，在工作台里选，或在命令行加 `-P gemini`。选了 Flow 或 Muse 但还没有登录它时，按「自动」处理。停用一个渠道后，它就不再是默认渠道。
- 在「设置 → 渠道管理」中，Flow、Gemini 和 Muse 各占一行，图片和视频共用登录。只想用某个渠道做视频时，关掉这一行的图片开关，保留视频开关并保存。
- Flow 的视频默认保存在 `视频\web-image-bridge`，Muse 和 Gemini 的和图片放在一起。设置 `WEB_VIDEO_OUTPUT_DIR` 后，所有渠道的视频都存到那里。
- Muse 和 Gemini 每次生成都会在网页账号里留下一个单独的聊天，Flow 的结果留在它的项目里。本工具不会删除这些内容，不需要的可以在网页里自己删。
- 渠道没有照做，比如拒绝或反问时，错误说明里会附上它的原话。Gemini 有时会回答「我是一个语言模型，帮不上忙」之类的话。内容没有问题时，过一会儿再试或换个说法，可能就会成功。用 Gemini 时，在提示词里写时长不一定管用：实测要 4 秒，做出来是 10 秒。
- 浏览器和 DeepSeek Harness 支持上传和直接播放视频。ChatGPT、Antigravity 和 Claude 侧栏显示视频预览图，点播放会打开本机播放器。需要上传视频时，在「设置」中点「在浏览器里打开」。

## Google Flow

[Flow](https://flow.google.com/) 是 Google 的图片和视频工具，所有内容都放在「项目」里。本工具用它生成图片（**不用积分**）和视频（**用积分**）。

**Flow 是可选的。** 不登录它，其他功能和以前完全一样。登录后，它是第三个图片渠道，也是「自动」时最先用的视频渠道。

### 第一次使用

在「设置 → 渠道管理」找到 Flow 并点击「登录」，或运行 `node dist\cli.js login -P flow`，然后在弹出的窗口中完成以下步骤。

1. 登录**一个** Google 账号，点右上角的头像，看一下剩余积分。
2. 新建一个项目，命名为 `web-image-bridge`。以后的图片和视频都放在里面。没有建的话，第一次用时会自动建一个。
3. 在项目的输入框里关掉 Agent，使用手动模式，然后关掉窗口。

以后可以用 `node dist\cli.js status --check -P flow` 查看登录、常驻项目和剩余积分。常驻项目按这个顺序找：单次指定的地址、环境变量 `FLOW_PROJECT_URL`、上次用过的项目、名字是 `web-image-bridge` 的项目，都没有时才新建。换过 Google 账号后重新登录一次，就会重新查找。

### 图片：不用积分

提交前会看网页上的报价，不是 0 就不提交。日常生图不用指定 Flow，下面这些只有它能做到：

| 想要什么 | 命令行（加上 `-P flow`） | AI 对话 |
|---|---|---|
| 2K 原图 | `--resolution 2k` | 「用 Flow 画，要 2K」 |
| 一次 2～4 张 | `--count 4` | 「用 Flow 一次出 4 张」 |
| 11～14 张参考图 | 重复写 `-r` | 直接给出图片路径 |
| 更多比例 | `--ar`，还可以用 `21:9`、`3:2`、`2:3`、`4:5`、`5:4`、`4:1`、`1:4`、`8:1`、`1:8` | 「做一张 4:1 的横幅」 |
| 指定图片模型 | `--model`，可选 `nano-banana-3`（初始默认）、`nano-banana-2.1`、`nano-banana-2-lite` | 「用 Nano Banana 2.1」 |

账号里没有的模型会报 `FEATURE_UNAVAILABLE`。选 `4k` 或 `8k` 时，只下载网页免费提供的最大尺寸，并在结果里说明。

### 视频：用积分

在视频工作台指定 Flow 后，可选「自动选择」、Veo 3.1 Lite 或 Omni Flash 1.2。时长选项随模型和参考文件变化。工作台显示每段积分上限和上次查到的余额，实际报价以提交前的检查为准。

提交前会读网页上的实时报价，**超过上限（默认每次 30 积分）或者读不到报价，就不提交，也不扣积分**。下面是 2026 年 12 月的价格，以网页为准：

| 想要什么 | 怎么设置 | 积分 |
|---|---|---|
| 看效果的草稿 | `--resolution 360p`，自动用 Omni Flash 1.2 | 每秒 1 积分，4 秒是 4 积分 |
| 720p，8 秒 | 默认设置，优先用 Veo 3.1 Lite | 一段 10 积分 |
| 720p，其他时长 | `-d 5`，用 Omni Flash 1.2 | 每秒 3 积分 |
| 1080p | `--resolution 1080p` | 和 720p 相同，做好后免费放大，要多等一会儿 |
| 4K | `--resolution 4k` | 要 Google AI Ultra 会员，另外扣积分 |

- 4 秒和 6 秒的 720p 也优先用 Veo 3.1 Lite（一段 10 积分）。有的账号里它只能做 8 秒，这时改用 Omni Flash 1.2，按秒计算。
- 360p 的视频可以在网页的项目里免费放大到 720p，不能到 1080p。要 1080p 就一开始选它。
- **先查价再决定**：命令行加 `--dry-run`，或在对话里说「先看看要多少积分」。只读报价，不提交。
- **限制花费**：环境变量 `FLOW_MAX_CREDITS_PER_CALL` 是单次上限，填 `0` 就只做不用积分的事。`FLOW_ALLOW_VIDEO_SPEND=false` 完全不允许付费视频。命令行的 `--max-credits` 和对话里的 `max_credits` 只能把这一次的上限调得更低。这些设置不允许付费视频时，「自动」不会用 Flow 做视频。
- **扣过积分的视频绝不会自动重做。** 每段视频都有记录。命令、客户端或电脑中途关掉，它也会在云端继续做，之后可以用 `video-status`、对话里的 `get_media_task` 或工作台上的「取回视频」拿回来，不会重新提交。
- **取消只是停止等待**，已经提交的视频会继续生成，积分不会退回。生成失败或被安全过滤时，按 [Google 的说明](https://support.google.com/flow/answer/16353333)，积分会在 1 小时内自动退回。
- 保存的是网页下载菜单里的完整文件，视频和图片里的 SynthID 水印原样保留。

### 被当成异常活动时

Flow 报告异常活动时，当次错误是 `RECAPTCHA_UNUSUAL_ACTIVITY`。本机会暂停向 Flow 提交图片和视频，后续被拦下的任务显示 `FLOW_PAUSED`。它们没有发出生成请求，也不会自动换渠道。查价也会暂停，因为查价时可能要上传参考图。已提交的视频仍可用「取回视频」、`video-status` 或 `get_media_task` 取回。

**暂停 1 分钟后自动恢复，不用操作。** 恢复后**不会重发旧任务**，也不会替你提交新任务，需要的请自己重新发起。

这 1 分钟只是本机的暂停。Google 什么时候放行由网站决定，不提交就无法知道，所以恢复后的新任务仍可能再次被拦下，本机会再暂停 1 分钟。反复被拦下时：

1. 停用一段时间。[Google 的帮助页](https://support.google.com/flow/answer/16353333?hl=en)建议等几分钟、关闭 VPN 或代理。也请检查可能修改网页的扩展。
2. 手动打开 [Flow](https://flow.google.com/) 确认网页已恢复。需要用本工具的专用浏览器时，可在安装目录运行 `node dist\cli.js login -P flow`。已登录不代表可以提交。

暂停记录保存在本机的 `~/.web-image-bridge/flow-pause.json`，由命令行、MCP 和工作室共用。重启、检查登录和清除额度冷却都不会解除暂停。只有记录损坏时不会自动恢复：确认网页正常后，在「设置 → 渠道管理 → Flow」点「恢复提交」，或在安装目录运行 `node dist\cli.js flow-resume`。`node dist\cli.js status --json` 中的 `flow.pausedAt` 表示当前暂停，`flow.resumesAt` 是自动恢复的时间，`flow.recovery` 给出恢复步骤。

## Muse

[Muse](https://muse.ai/) 是 Meta 的 AI 助手，图片和视频都在聊天里生成。本工具用它生成视频，也把它当作最后一个图片渠道。

**Muse 是可选的。** 不登录它，其他功能和以前完全一样。要用时，在菜单的「登录账号」里选 Muse，或者在「设置」的 Muse 卡片上点「登录」。第一次使用 Muse 的话，请先在网页里完成它的初次设置，看到聊天输入框后再关掉窗口。

## 管理菜单

再次双击 `install.bat`（或桌面上的「web-image-bridge 管理菜单」）。它会自动检测是否已安装，并显示对应的选项：

| 菜单 | 作用 |
|---|---|
| 打开生图工作室 | 在浏览器里打开两个工作台、素材库和设置 |
| 生成图片 / 生成视频 | 输入一句话直接生成。视频由 Flow、Muse 或 Gemini 生成，用 Flow 时会先说明要用积分，同意后才开始 |
| 登录账号 | 选择登录 ChatGPT、Gemini、Flow、Muse 或全部。选全部时，每个平台的窗口依次打开，直接关掉就是跳过。只选 ChatGPT 或 Gemini 时，以后画图优先用它 |
| 提示词润色 | 开启或关闭，只对 AI 对话有效 |
| 接入 AI 客户端 | 检测客户端、备份配置，接入对话工具并为支持的桌面版安装或修复侧栏插件。重启客户端后生效 |
| 检查登录状态 | 看各平台是否还登录着、有没有在额度冷却，以及 Flow 的剩余积分 |
| 更新到最新版 | 下载最新代码并重新编译，保留登录和设置 |
| 重新安装 / 修复 | 出问题时先试这个 |
| 卸载 | 从所有客户端里移除（包括侧栏插件），删除配置备份、Skill、日志、快捷方式、依赖和编译文件。选「全部清除」还会删除登录状态、设置、素材库记录和收藏的提示词，选「保留」则留下这些。未改动的安装目录连同源码移入回收站，已生成的图片和视频保留 |

也可以用命令预先指定安装选项。

```powershell
.\install.bat install --login all --polish on --connect claude,dsh --no-shortcut
.\install.bat connect --connect chatgpt,antigravity,kimi-code
.\install.bat uninstall --yes
.\install.bat uninstall --yes --keep-data
```

- `--connect` 选择要接入的客户端，多个用逗号分隔。可选 `chatgpt`（也可写 `codex`）、`antigravity`、`kimi-code`（也可写 `kimi`）、`claude`、`claude-code`、`dsh`。一键安装时默认接入检测到的全部客户端，单独传 `none` 则跳过接入。
- `--login` 选择网页生成账号，可选 `chatgpt`、`gemini`、`flow`、`muse`、`all`、`none`。登录需要手动操作浏览器。`--polish` 可选 `on`、`off`，初次安装默认开启。
- 可以重复安装，已有的登录和设置不变。显式命令失败或指定客户端未找到时返回非零退出码。`uninstall` 默认全部清除，加 `--keep-data` 保留登录状态、设置和素材库记录，加 `--yes` 不再询问。

菜单直接改写已有配置文件前会在同目录保存 `.wib-backup`，配置相同时重复接入不会覆盖备份。卸载时会从当前配置中移除本工具，保留其他设置。断开成功后会清理对应的配置和 Skill 备份，移除空的 Skill 目录。配置无法解析时会保留原文件和备份并提示原因。

0.5.6 及更早版本卸载后若仍有备份，用新版菜单选择「卸载（清理残留）」即可，无需重新安装。如果设置的保存位置在待清理的依赖、编译文件或程序数据目录内，卸载会保留对应目录并显示路径。

从 0.5.7 起，卸载完成前会核对安装目录和发布版的文件清单及内容。原版 ZIP 解压目录或官方仓库的干净主分支会移入回收站。目录中有其他文件、改动过的源码、未推送的提交、其他本地分支或暂存的 Git 工作时，会保留该目录并显示路径。回收站不可用或目录被占用时，不会改用永久删除。命令行卸载时请从安装目录外运行。

ChatGPT 桌面版通过自带的 Codex 注册本地插件源 `web-image-bridge-local`。Antigravity App 的插件位于 `~/.gemini/config/plugins/web-image-bridge-studio`。两者都使用本机的 MCP 服务。安装和卸载会保留同名的手动插件及改过的插件文件。仅安装命令行工具、Antigravity IDE 或 Kimi Code 时，跳过侧栏，保留对话工具和 Skill。

Claude Code 首次接入调用 `claude mcp add`，重新接入时保留现有本地 stdio 条目的 `env` 等设置。DeepSeek Harness 的手动条目和改过的安装标记块请自行维护。侧栏插件用 DeepSeek Harness 自带的 `dsh plugin` 命令安装，不需要它在 PATH 里。刚装好、还没打开过的 DeepSeek Harness 要先打开一次，安装程序会代为打开并等待。

Claude 左侧栏里的页面由 Claude 保存，卸载程序删不掉它。可以让 Claude 取消固定并删除，卸载时会问你要不要这样做。

安装、修复和更新会先在临时目录编译。编译失败或缺少 CLI、MCP 入口时保留旧 `dist`。已经更新的源码和依赖不会自动回滚，再更新一次就会接着完成。从工作室更新时，日志保存在 `%USERPROFILE%\.web-image-bridge\logs\update.log`。

## 提示词润色

只对 AI 对话有效：你在 Claude、DeepSeek Harness 等客户端里说一句话，由正在和你对话的 AI 先扩写，再把成品发给网页。网页不会收到「请润色」之类的要求。

开启后，AI 会补全主体、场景、构图、光线、材质和风格，视频还会写清动作、镜头和声音，你明确写出的要求会保留。带参考文件时，只会把修改要求说清楚，并写明没提到的部分保持不变。

关闭后，AI 会被告知不要自己扩写，你的原话会一字不改地发出去。

工作台、菜单和命令行没有润色，总是原样发送你写的提示词。程序只在后面附上画面比例。用 Muse 时附上的是一行说明：要图片还是视频、多长、什么比例，因为它的图片和视频都在聊天里做。用 ChatGPT 时再加一行，请它不要沿用其他聊天里的画面。ChatGPT 开着记忆时会把以前画过的角色、服装带进新图，几张图就会越来越像。

设置改动立即生效。对话里也可以直接说「这次用我的原话」或「帮我润色一下」。

## 隐私与安全

| 内容 | 位置 |
|---|---|
| 登录状态（每个平台一份独立的浏览器资料，不碰你日常用的浏览器） | `%USERPROFILE%\.web-image-bridge\profiles` |
| 设置、日志、额度冷却记录，Flow 的常驻项目和上次看到的积分 | `%USERPROFILE%\.web-image-bridge` |
| Flow 的视频任务（含提示词、项目地址和积分） | `%USERPROFILE%\.web-image-bridge\jobs` |
| 素材库清单、生成记录（含提示词）、收藏的提示词、缩略图 | `%USERPROFILE%\.web-image-bridge\studio` |
| 出错时的网页截图和页面内容 | `%USERPROFILE%\.web-image-bridge\debug` |

- **不要把 `.web-image-bridge` 文件夹发给任何人。** `profiles` 相当于你的登录状态，`debug` 里可能有邮箱和聊天标题。提 Issue 时只贴错误文字，截图先打码。
- 提示词和参考文件会发送给使用的平台。图片自动切换时可能将同一份内容发给多个平台，Flow 没有扣积分就做不了的视频也会这样。只允许发给某个平台时，请指定平台并加 `--no-fallback`，MCP 调用传 `allow_fallback: false`。
- 保存的图片优先取自网站下载按钮、原图链接或网络响应。仅在这些方式都不可用时才会尝试截取图片元素。截图可能低于原始分辨率。没能存下原图时，对话、命令行和工作台都会说明。视频和 Muse 的图片总是保存原文件。Flow 的图片和视频里的 SynthID 水印原样保留。
- 每个后台浏览器运行时会在本机（`127.0.0.1`）开一个随机调试端口，外网连不上，但本机上的其他程序理论上可以访问。空闲 5 分钟（Flow 是 2 分钟）后自动关闭。
- 打开工作室时，本机会运行一个只监听 `127.0.0.1` 的小服务，每次请求都要带随机口令，别的网页和电脑用不了它。10 分钟没人用就自动退出。
- 使用工作室或管理菜单时，最多每 12 小时到 GitHub 查看一次有没有新版本：下载公开的程序压缩包（用 git 安装时是 `git fetch`）并比较版本号，不发送任何你的内容。设置 `WIB_UPDATE_CHECK=0` 可以关闭。点了「更新」才会安装。
- Edge 可能会用 Windows 账户自动登录这些独立资料。用不到它，可以在登录窗口的「设置 → 个人资料」里退出。

## 使用须知

本项目与 OpenAI、Google、Meta 无关。它自动操作的是你本人的网页会话，这类自动化可能不符合平台的服务条款，账号有被限制的风险，请自行判断并只用于个人用途。工具不会绕过额度限制，也不会自动处理人机验证。

## 命令行

下面的命令都在安装目录里运行。

```powershell
node dist\cli.js gen -p "一只戴着墨镜的橘猫在海边冲浪，插画风"
node dist\cli.js gen -P gemini -p "雨夜霓虹街头的橘猫，电影感" --ar 16:9
node dist\cli.js gen -p "把这张照片改成水彩风格" -r D:\pics\me.jpg -o D:\out -f watercolor
node dist\cli.js gen -P flow -p "山谷里的木屋，清晨薄雾" --resolution 2k --count 2
node dist\cli.js video -p "红色纸船漂在清晨的湖面上，镜头缓慢推近" -d 5
node dist\cli.js video -P gemini -p "让猫转过头来看镜头" -r D:\pics\cat.jpg --ar 9:16
node dist\cli.js video -P flow -p "红色纸船漂在湖面上" --resolution 360p -d 4 --dry-run
```

| 命令 | 作用 |
|---|---|
| `login [-P chatgpt\|gemini\|flow\|muse\|all]` | 打开浏览器手动登录或完成人机验证，关闭窗口即保存。登录全部时，每个平台的窗口依次打开，不需要的直接关掉 |
| `status [--check] [-P chatgpt\|gemini\|flow\|muse\|all] [--json]` | 查看浏览器、目录和运行中的任务。加 `--check` 检查登录状态，以及 Flow 的常驻项目和剩余积分，加 `-P` 可只检查指定平台 |
| `studio` | 在浏览器里打开生图工作室 |
| `flow-resume` | 提前解除 Flow 图片和视频的本机暂停，通常不需要：它 1 分钟后自动结束。只允许新任务 |
| `gen -p "提示词" [选项]` | 生图或改图 |
| `video -p "提示词" [选项]` | 用 Flow、Muse 或 Gemini 生成视频。用 Flow 时要用积分 |
| `video-status [--job 编号] [--no-wait] [--json]` | 取回 Flow 的视频，不会重新提交，也不会再扣积分。不写编号时列出最近 10 个任务 |
| `video-cancel --job 编号` | 停止等待 Flow 的视频。用掉的积分不会退回 |
| `config [-P auto\|chatgpt\|gemini\|flow\|muse] [--video-provider auto\|flow\|muse\|gemini] [--polish on\|off]` | 查看或修改默认设置：图片默认渠道、视频默认渠道和提示词润色 |
| `inspect -P <平台> [--video] [--url URL]` | 选择器命中报告、截图和精简 DOM（网站改版时用）。加 `--video` 检查生成视频的网页 |
| `inspect -P flow [--url 项目地址] [--watch]` | 保存 Flow 项目页的截图、精简 DOM 和控件清单。加 `--watch` 时窗口一直开着，你在里面打开的每个菜单也会保存 |
| `stop` | 立即关闭所有后台浏览器和工作室服务（会中断正在跑的任务） |

`gen` 选项：

| 参数 | 说明 |
|---|---|
| `-P, --provider` | `auto`（默认）、`chatgpt`、`gemini`、`flow`、`muse` |
| `--no-fallback` | 只用首选或指定的平台，不自动切换 |
| `-r, --ref` | 本地参考图，可重复，最多 10 张，Flow 最多 14 张。会预先检查可读性和文件头。内置配置下，上传预览不全会停止提交 |
| `--ar` | 宽高均为 1 到 99 的整数，如 `1:1`、`16:9`、`9:16`、`4:3`。Flow 只有网页上的 14 种，见[图片](#图片不用积分) |
| `-o, --out` / `-f, --filename` | 输出目录 / 文件名（不带后缀，重名自动编号） |
| `-m, --mode` | ChatGPT 和 Gemini 网页菜单里的模型名称。ChatGPT 也接受 `instant` / `thinking`。命令行选不到时沿用网页默认值。Flow 用 `--model`，Muse 没有可选的模型 |
| `--model`、`--resolution`、`--count` | 只有 Flow：图片模型、清晰度（`1k`、`2k`、`4k`、`8k`）和张数（1～4，默认 1） |
| `-t, --timeout` | 每个平台等待出图的毫秒数，正整数。内置配置为 240000，排队、登录检查、上传和下载另计 |
| `--json` | 以 JSON 输出，`images` 包含各文件的路径、宽高和字节数，无法识别的尺寸返回 `null`。`markdown` 是现成的图片写法，原样贴进支持本地图片的对话就能显示 |

`video` 选项：

| 参数 | 说明 |
|---|---|
| `-P, --provider` | `auto`（默认，使用设置里的视频默认渠道；没有设置时，按 Flow、Muse、Gemini 的顺序用第一个登录过的）、`flow`、`muse`、`gemini` |
| `-r, --ref` | 本地参考图片，或 MP4 / MOV 视频，可重复。Gemini 最多用 5 张图片和 1 段视频，Flow 只能用图片 |
| `--ar` | 默认 `16:9`，还可以用 `9:16`、`1:1`、`4:3`、`3:4`、`21:9`。Flow 和 Gemini 只有 `16:9` 和 `9:16`，Gemini 有参考视频时跟随它 |
| `-d, --duration` | 时长，整数。Flow 3 到 15 秒，默认 8；Muse 4 到 30 秒，不写时由它决定；Gemini 不能指定 |
| `-t, --timeout` | 提交后等待视频的毫秒数，默认 900000，Gemini 1200000。排队、登录检查、上传和下载另计 |
| `-o`、`-f`、`--json` | 和 `gen` 相同。JSON 里的 `videos` 包含各文件的路径、宽高、时长和字节数，`markdown` 是打开文件的链接 |

`video -P flow` 另有这些选项，写了 `-P flow` 才能用：

| 参数 | 说明 |
|---|---|
| `--dry-run` | 只查报价，不提交，不扣积分 |
| `--max-credits` | 这一次最多用多少积分。只能比 `FLOW_MAX_CREDITS_PER_CALL` 更低 |
| `--resolution` | `360p`、`720p`（默认）、`1080p`、`4k` |
| `--model` | `veo-3.1-lite` 或 `omni-flash-1.2`。不写时按清晰度和时长选合适的 |
| `--first-frame`、`--last-frame` | 首帧和尾帧图片。尾帧要和首帧一起用。只写一张 `-r` 时，它就是首帧 |
| `--ref-image` | 要出现在视频里的人和物，可重复。不能和首尾帧混用。写了几张 `-r` 时，它们也这样用 |
| `--mode` | `t2v`、`frames`、`ingredients`。一般不用写，按图片自动选择 |
| `--count` | 一次 1～4 段，默认 1，每段都要扣积分 |
| `--no-wait` | 提交后立刻返回，之后用 `video-status --job 编号` 取回 |
| `--project-url` | 放进哪个项目 |
| `--idempotency-key` | 同一个值绝不会生成第二段视频 |

## 自动切换规则

| 情况 | 行为 |
|---|---|
| 不指定平台 | 按配置顺序选择，默认 ChatGPT、Gemini、Flow、Muse |
| 没有登录过 Flow 或 Muse | 自动模式不会用到它。登录后才加入。它自己把你退出登录后，也会重新排除，直到你再次登录 |
| 未登录 / 额度用完 / 人机验证 | 立即换下一个平台，结果里用 `fallbackReason` 注明。Flow 的高峰时段限制和地区限制也一样 |
| 刚刚用完额度的平台 | 自动模式下默认 20 分钟内排到后面。若其他平台也遇到允许切换的错误，仍会尝试。全部都在冷却时按原顺序尝试。同一个平台的图片和视频分开计算 |
| 指定平台或禁止切换 | 指定平台时优先尝试它，不受冷却排序影响。禁止切换时只试首选平台 |
| 用了只有 Flow 才有的选项 | 只用 Flow，不换平台。没有指定 Flow 时返回 `INVALID_INPUT` |
| 在工作室里停用了某个渠道 | 哪里都不能用它：工作台会提示旧草稿重新选择，自动模式和自动切换会跳过它，CLI 和 MCP 点名它时返回 `INVALID_INPUT`。生图渠道和视频渠道都可以全部停用，这时要先启用一个才能生成 |
| 超时、内容被拒、下载失败 | **不切换**，直接报错（图可能已经生成，换平台会重复消耗额度） |
| Flow 报 `RECAPTCHA_UNUSUAL_ACTIVITY`、`FLOW_PAUSED`、`SELECTOR_DRIFT`、`INSUFFICIENT_CREDITS` 或 `CREDIT_CAP_EXCEEDED` | **不切换，也不重试**，直接停下 |
| 生成视频 | 使用指定的渠道，不指定时使用视频默认渠道。没有设置默认时，按 Flow、Muse、Gemini 的顺序用第一个登录过的。不受图片的默认渠道、顺序和停用设置影响 |
| Flow 做不了视频 | 只有未登录、额度用完、人机验证、高峰时段和地区限制，并且**明确没有扣积分**时，才换到登录过的 Muse 或 Gemini。点名用 Flow 时不换。已经扣了或可能扣了积分时，绝不换渠道重做 |

工作台同批最多并行生成 4 张图片或 4 段视频。ChatGPT 会先后提交并确认各自的新会话，随后并行绘制和下载。找不到新会话时返回 `TIMEOUT`，避免把旧图库图片当成结果。同一平台的不同批次和独立 CLI、MCP 请求仍会排队，不同平台可同时运行，同一平台的图片和视频也可以同时运行。设置 `WIB_SERIAL=1` 会强制串行。

使用自己的浏览器（`BROWSER_CDP_URL`）时，工具无法判断你有没有登录过 Flow 和 Muse。要让它们参与图片的自动模式，请在平台顺序里写上 `flow` 或 `muse`，或把其中一个设为图片默认渠道。视频在「自动」时用 Muse，想用 Flow 或 Gemini 就把它设为视频默认渠道。

某个平台成功出图后会清除它自己的冷却记录。网站提供的恢复时间仅供参考。

## 手动接入 MCP 客户端

安装菜单会为下列客户端写入本地 MCP 配置，并在对应目录的 `skills/web-image-bridge` 下安装使用说明。改完后重新打开客户端，新建会话。

| 客户端 | 默认配置文件 | 说明 |
|---|---|---|
| [ChatGPT 桌面版 / Codex](https://developers.openai.com/codex/mcp/) | `~/.codex/config.toml` | 供支持 Codex 的本地会话使用。优先使用 `CODEX_HOME`。已有其他 TOML 配置时，安装程序会先用桌面版附带的 Codex 或 PATH 中的 Codex CLI 校验临时副本。没有 Codex 命令，或者副本里的相对路径失效时，改由安装程序自己检查。内容不完整、已有同名配置或 Codex 不接受原文件时，保留原文件并说明原因 |
| [Antigravity](https://antigravity.google/docs/mcp/) | `~/.gemini/config/mcp_config.json` | 只有旧版配置时沿用 `~/.gemini/antigravity/mcp_config.json`。[Skill 目录说明](https://antigravity.google/docs/customization-discovery/) |
| [Kimi Code](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp) | `~/.kimi-code/mcp.json` | 优先使用 `KIMI_CODE_HOME`，只有旧版目录时沿用 `~/.kimi/mcp.json`。[Skill 目录说明](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/skills) |

菜单也支持 Claude 桌面版、Claude Code 和 DeepSeek Harness。其他兼容 `mcpServers` 的客户端可以手动加入以下配置，把路径换成你的安装目录。

```json
{
  "mcpServers": {
    "web-image-bridge": {
      "command": "node",
      "args": ["D:\\web-image-bridge\\dist\\mcp-server.js"]
    }
  }
}
```

- 提示 `spawn node ENOENT` 时，把 `node` 换成 `where.exe node` 查到的完整路径。
- 生图需要 30 秒～4 分钟，客户端的工具超时要足够长。客户端先放弃时，图片会继续画完并保存。只要它放弃时发出了 MCP 的取消通知，AI 用完全相同的参数再调用一次，就会接着等那一张，不会多画，画好后保留 10 分钟。视频一次调用最多等 45 秒，没做完就先返回，再由 AI 继续取。DeepSeek Harness 默认只有 60 秒，手动配置请参考 [templates/dsh_cordis.patch.yml](../templates/dsh_cordis.patch.yml)。
- [templates/SKILL.md](../templates/SKILL.md) 是给 AI 看的使用说明，可以作为 Skill 添加。
- DeepSeek Harness 的侧栏插件会自动装好。自动安装失败时可以手动装：「插件」→「添加插件」，填入安装目录里 `dsh-plugin` 文件夹的完整路径。

| 工具 | 参数 |
|---|---|
| `generate_web_image` | `prompt`、`provider`、`allow_fallback`、`reference_images`、`aspect_ratio`、`output_dir`、`filename`、`mode`、`timeout_ms`、`return_preview`。只有 Flow：`model`、`resolution`、`count` |
| `generate_web_video` | `prompt`、`provider`（`auto`、`flow`、`muse`、`gemini`）、`reference_files`、`aspect_ratio`、`duration_seconds`、`output_dir`、`filename`、`dry_run`、`max_credits`、`idempotency_key`、`wait_seconds`、`timeout_ms`、`return_preview`。只有 Flow：`resolution`、`model`、`mode`、`first_frame`、`last_frame`、`count`、`project_url` |
| `get_media_task` | 继续等待或取回视频，绝不会重新提交：`job_id`，或 Flow 的 `project_url`，都不传时列出最近 10 个 Flow 任务。另有 `wait_seconds`、`return_preview` |
| `cancel_media_task` | `job_id`。停止等待并关闭标签页，已经提交的 Flow 视频不会退回积分 |
| `check_web_image_auth`（`check_media_auth` 相同） | `provider`：`chatgpt`、`gemini`、`flow`、`muse`、`all`。登录了 Flow 时，返回常驻项目、剩余积分和单次上限 |
| `query_web_image_studio` | 通过 `op`、`params` 读取工作室。用 `list_models` 和 `{provider}` 读取生图模型。ChatGPT、Gemini 返回网页菜单，Flow 返回支持的模型 ID，Muse 返回空列表。`check_update` 检查新版本 |
| `update_web_image_studio` | 通过 `op`、`params` 操作工作室。`generate` 支持 `count`、`mode` 和 `reasoning`。指定 Flow 时用 `model` 选择图片或视频模型。传 `kind: "video"` 时生成视频，可加 `durationSec`（Flow 3～15，Muse 4～30）。Flow 的视频要用积分，只有指定 `provider: "flow"` 或加上 `paid: true` 时才会用它。`resume_job` 取回已经用过积分、还没收到的视频。`logout` 需要指定 `provider`，`update` 更新本程序 |

Flow 暂停提交时，用 `query_web_image_studio` 的 `state` 操作传入 `{"muse":true,"flow":true}`，在 `channels` 中查看 Flow 的 `pausedAt` 和 `resumesAt`（自动恢复的时间）。仅当用户已手动确认网页恢复并明确要求提前解除暂停时，才用 `update_web_image_studio` 的 `resume_flow` 操作，传入刚看到的 `pausedAt`。如果期间又出现拦截，旧的确认会失效。恢复不会重新提交任何任务。

使用 `save_settings` 和 `params: {"imageModels":{"flow":"nano-banana-2.1"}}` 可单独修改 Flow 的默认生图模型，其他渠道保持原样。模型名以 `list_models` 的结果为准。将对应值设为 `null` 时，ChatGPT 和 Gemini 恢复「跟随网页」，Flow 恢复 Nano Banana 3。

`generate_web_image` 接受最多 8000 个字符的非空提示词和最多 10 张参考图（Flow 14 张）。路径请用绝对路径。`timeout_ms` 范围为 30000～900000。结果包含文件路径、实际使用的平台、耗时和图片尺寸。没能存下原图时，`warning` 说明存的是什么。默认只返回 JSON，`return_preview: true` 时会尝试附带第一张图的 JPEG 缩略图。

`generate_web_video` 每次调用最多等 `wait_seconds` 秒，默认 35，上限 45。没做完时返回 `status: "running"`、`job_id`、`charged` 和 `project_url`，视频会继续生成，用 `get_media_task` 继续等待或取回。没收到 `done` 之前，用相同参数再次调用 `generate_web_video` 也只会等同一段视频。收到 `done` 后再次调用会新建任务，传了相同的 `idempotency_key` 时除外。Flow 的任务在客户端重启后仍然有效。Muse 和 Gemini 的不行，重启后请先查看素材库、保存目录或网页历史，避免重复生成。

`charged` 说明积分扣了没有：`no` 没有扣，`yes` 已经扣，`maybe` 可能已经扣。是 `yes` 或 `maybe` 时不要重新提交，用 `get_media_task` 取回。`dry_run: true` 只返回报价，`status` 是 `dry_run`。

`timeout_ms` 控制提交后等待视频的总时间，范围为 60000～1800000 毫秒，默认 900000，Gemini 1200000。继续等待同一段视频不会重置这个时间。预览图只在本次调用剩余时间内尝试返回。

## 环境变量

| 变量 | 作用 |
|---|---|
| `WEB_IMAGE_OUTPUT_DIR` | 图片的默认保存位置，也用于 Muse 和 Gemini 的视频 |
| `WEB_VIDEO_OUTPUT_DIR` | 所有渠道的视频保存位置。不设置时，Flow 的视频在 `视频\web-image-bridge`，Muse 和 Gemini 的和图片放在一起 |
| `PROMPT_POLISH` | `1` / `0`，优先于菜单里的设置 |
| `DEFAULT_IMAGE_PROVIDER_ORDER` | 图片的平台顺序，如 `gemini,chatgpt,flow,muse`，优先于菜单里的设置。旧名字 `DEFAULT_PROVIDER_ORDER` 仍然有效 |
| `DEFAULT_VIDEO_PROVIDER_ORDER` | 视频的渠道顺序，如 `flow,muse`，优先于工作室里的设置。用第一个已启用的，其中 Flow 和 Muse 还要登录过。后面的只在 Flow 没有扣积分就做不了时接替，见[自动切换规则](#自动切换规则) |
| `DISABLED_PROVIDERS` | 停用的生图渠道，如 `gemini`，优先于工作室里的设置。点名也不能用 |
| `DISABLED_VIDEO_PROVIDERS` | 停用的视频渠道，如 `muse`，优先于工作室里的设置 |
| `FLOW_MAX_CREDITS_PER_CALL` | 在 Flow 生成一次视频最多用多少积分，默认 30。`0` 时只做不用积分的事 |
| `FLOW_ALLOW_VIDEO_SPEND` | `false` 时不允许要用积分的视频，默认 `true` |
| `FLOW_PROJECT_URL` | Flow 的常驻项目，如 `https://flow.google.com/project/<项目 ID>`。不设置时自动查找，见 [Google Flow](#google-flow) |
| `QUOTA_COOLDOWN_MINUTES` | 自动模式下调低该平台优先级的分钟数，默认 20，`0` 关闭 |
| `PROXY_SERVER` | 如 `http://127.0.0.1:7890`；不设置时使用系统代理 |
| `BROWSER_PATH` / `BROWSER_CHANNEL` | 指定浏览器程序路径，或指定 `msedge`、`chrome`、`brave`。Beta、Dev 等其他版本请用程序路径 |
| `BROWSER_VISIBILITY` | `headless`（默认）、`offscreen`、`minimized`、`visible` |
| `CHATGPT_VISIBILITY` / `GEMINI_VISIBILITY` / `FLOW_VISIBILITY` / `MUSE_VISIBILITY` | 只对某个平台设置显示模式。更改显示模式不会解除 Flow 的提交暂停 |
| `SHOW_BROWSER` | `1` 时显示浏览器窗口（调试用） |
| `BROWSER_CDP_URL` | 连接你自己开启了远程调试的浏览器，所有平台共用它。请使用专用资料并在那个浏览器里手动登录。状态输出隐藏 URL 中的凭据、路径和查询参数 |
| `BROWSER_IDLE_CLOSE_MS` | 空闲多少毫秒后关闭后台浏览器，默认 300000，Flow 是 120000。旧名字 `BROWSER_IDLE_MS` 仍然有效 |
| `WIB_SERIAL` | `1` 时所有任务严格排队 |
| `WIB_SELECTORS` | 自定义选择器 JSON 文件。按平台校验字段、超时和正则表达式。文件里没有 Flow、Muse 或 Gemini 的视频部分时，这部分使用内置配置。MCP 客户端重启后加载修改 |
| `WIB_UPDATE_URL` | 检查和安装新版本使用的 ZIP 地址（镜像或自己的 fork），用 git 安装时无效 |
| `WIB_UPDATE_CHECK` | `0` 时不自动检查新版本，仍可手动检查 |
| `WIB_DEBUG` / `LOG_LEVEL` | `1` 时成功也保存调试文件 / `debug` `info` `warn` `error` |

## 错误码

| 错误码 | 含义与处理 |
|---|---|
| `AUTH_REQUIRED` / `ALL_AUTH_REQUIRED` | 未登录或登录过期：菜单 →「登录账号」 |
| `RESTART_REQUIRED` | 更新后客户端还没有重启，旧程序读不到登录：完全退出客户端再打开（Claude 要从右下角托盘图标退出），不用重新登录 |
| `CAPTCHA_REQUIRED` | 需要人机验证：菜单 →「登录账号」，在窗口里手动完成 |
| `QUOTA_EXCEEDED` / `ALL_QUOTAS_EXCEEDED` | 额度用完，按提示的时间再试 |
| `ALL_PROVIDERS_UNAVAILABLE` | 所有平台都不可用，查看逐个平台列出的原因，可能都需要人机验证 |
| `CREDIT_CAP_EXCEEDED` | Flow 的报价超过上限，或者读不到报价。没有提交，也没有扣积分。换更短的时长或更低的清晰度，或调大 `FLOW_MAX_CREDITS_PER_CALL` |
| `INSUFFICIENT_CREDITS` | Flow 账号的剩余积分不够，没有提交 |
| `RECAPTCHA_UNUSUAL_ACTIVITY` | Google 把操作当成了异常活动。**不要重试**，见[被当成异常活动时](#被当成异常活动时) |
| `FLOW_PAUSED` | 因先前的异常活动提示，本机停止了这次任务，没有发出生成请求。1 分钟后自动恢复，见[被当成异常活动时](#被当成异常活动时) |
| `PEAK_HOURS_RESTRICTED` | 高峰时段（大约 UTC 14 点到 17 点），Flow 不让没有会员的账号使用 |
| `REGION_UNSUPPORTED` | Flow 在你现在的地区不能用。检查代理的出口地区和 Google 账号所属的地区 |
| `AGENT_UI_UNSUPPORTED` | 这个 Flow 项目只有 Agent 界面，没有手动选择模型的控件。在输入框里关掉 Agent，或换一个项目 |
| `SELECTOR_DRIFT` | Flow 网页上缺少要用的控件，多半是网站改版。没有提交，不要重试，先更新本工具 |
| `FEATURE_UNAVAILABLE` | 账号没有所选的模型或功能，或者打不开视频所在的项目。换一个设置，或换回提交时用的 Google 账号 |
| `REFUSED` | 平台拒绝了提示词（内容政策）。Gemini 做视频时偶尔会无故拒绝，内容没有问题可以过一会儿再试 |
| `TIMEOUT` | 等待超时。图片或视频可能仍在生成，先到网页历史里看看。Flow 的视频用 `video-status` 取回，不要重新提交 |
| `PAGE_NOT_READY` | 网页加载太慢，模型选择按钮没有出现；再试一次，仍失败时检查网络或代理。生成视频时出现，也可能是这个 Google 账号还不能做视频，见[视频](#视频) |
| `UPLOAD_FAILED` | 参考文件没有传上去，多半是网页没有加载好（程序已经自动重放过）。提示词还没有发送，可以直接再试一次；一直失败可能是网站改版 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` | 找不到输入框，或网页没有收下提示词：网络太慢、有弹窗挡住，或网站改版。Muse 找不到输入框时，先看它的初次设置有没有做完 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 没找到图片、视频或保存失败。先检查输出目录与网页对话记录，避免重复生成。Flow 的视频保存失败时用 `video-status` 再取一次。Flow 的视频报 `NO_IMAGES` 时已确定没有生成，不用再取 |
| `BROWSER_BUSY` | 登录窗口占用资料、浏览器关闭超时或运行中的任务需要不同显示模式。关闭登录窗口或等其他任务完成后再试 |
| `BROWSER_NOT_FOUND` | 没有找到 Edge / Chrome / Brave |
| `INTERRUPTED` | 工作室服务中途退出，任务没有完成。先到网页历史里看看，再决定是否重试。Flow 的视频显示它时，说明还没有提交，也没有扣积分 |
| `INVALID_INPUT` / `INTERNAL_ERROR` | 参数有误，或点名了已停用的渠道 / 其他异常 |

## 常见问题

| 现象 | 处理 |
|---|---|
| 依赖下载失败 | 会自动改用国内镜像重试；仍失败时检查网络或代理，再选「重新安装 / 修复」 |
| 登录后仍显示未登录 | 确认登录完成后关掉了**整个**浏览器窗口，再检查一次 |
| 不想让 AI 用掉 Flow 的积分 | 在「设置 → 渠道管理」关闭 Flow 的视频开关，或把视频默认渠道改成 Muse 或 Gemini。也可以设置 `FLOW_ALLOW_VIDEO_SPEND=false`。图片不受影响 |
| Flow 的视频扣了积分，但没有保存下来 | 不要重新生成。运行 `video-status` 找到编号，再运行 `video-status --job 编号`，或在工作台点「取回视频」。网页的项目里也能看到它 |
| Flow 的视频取不回来，网页的项目里也没有 | 它在生成途中失败了，而 Flow 重新打开项目后不再显示失败的卡片。用 `video-status --job 编号` 再取一次：提交满 15 分钟后，程序会重新打开项目核对，确认没有就结束这个任务，并报 `NO_IMAGES`。之后可以重新生成。按 Google 的说明，生成失败时积分会自动退回，可在网页右上角的账号面板查看 |
| 接入 ChatGPT / Codex 失败 | 按提示里的原因处理。「手动添加」：先删除 `config.toml` 里的 `[mcp_servers.web-image-bridge]` 这一段。「内容不完整」：检查引号和括号。「Codex 不接受」：先修好 Codex 指出的那一项，它不修好时 Codex 自己也打不开。然后重新选「接入 AI 客户端」 |
| 升级后 Gemini 或 Muse 变成未登录 | 现在每个渠道使用自己的浏览器，重新登录一次就会记住 |
| 客户端里看不到工具 | 完全退出并重启客户端（Claude 要从右下角托盘图标退出） |
| Claude 侧栏的页面显示「还没有连上生图工作室」 | 选「接入 AI 客户端」接入 Claude 桌面版，完全退出 Claude 再打开 |
| ChatGPT 或 Antigravity 没有工作室入口 | 确认使用支持 MCP Apps 的桌面版。运行「接入 AI 客户端」后完全退出并重启，检查「生图工作室」插件是否已启用。仅手动添加对话 MCP 不会安装侧栏 |
| 检查更新时提示「下载地址打不开」 | 仓库没有公开，或 GitHub 暂时访问不了。网络不通时设置代理，或用 `WIB_UPDATE_URL` 换成镜像地址 |
| 更新提示「安装文件夹里有改动过的文件」 | 用 git 安装时才会出现。先提交或撤销自己的改动，再更新 |
| 关闭了润色，AI 还是自己改写提示词 | 多半是这个客户端没有接入生图工具。只装 DeepSeek Harness 的侧栏插件时，对话里的 AI 没有工具可用，会自己找命令行来跑。选「接入 AI 客户端」，再重启客户端 |
| DeepSeek Harness 对话里显示「图片无法预览」 | 图片已经保存，是 AI 写错了路径（盘符前多了 `/`）。接入后 AI 会直接使用结果里的 `markdown` |
| 几张图几乎一样 | 换个说法，或写清楚想要的不同之处。同一段提示词、同一张参考图画出来本来就很像 |
| DeepSeek Harness 左侧栏没有「生图工作室」 | 完全退出 DeepSeek Harness 再打开；仍没有时，再选一次「接入 AI 客户端」，它会检查并修好插件 |
| 浏览器里的工作室显示「这个页面已经过期」 | 从菜单重新打开。页面地址只能用一次，不能收藏成书签 |
| 安装时提示 `destination path '$HOME\web-image-bridge;' already exists` | 旧版命令在命令提示符中会创建名称错误的文件夹。改用 [README 中的一键安装命令](../README.md#一键安装)，可自动清理该文件夹。 |
| 一键安装时 `irm` 报错、一直没有反应，或被安全软件拦截 | 多半是当前网络打不开 `raw.githubusercontent.com`，设置代理后重试。仍不行或被拦截时，改用 [README](../README.md#一键安装) 里折叠的 `cmd` 命令，它不下载脚本 |
| 移动了安装文件夹 | 在新位置运行 `install.bat`，选「重新安装 / 修复」 |
| 客户端提示工具超时 | 图片或视频通常仍会保存，先看素材库或输出目录。要图片时也可以让 AI 用相同的参数再试一次，一般会接着等原来那张 |
| 视频等了几分钟还没好 | 一般要 1～5 分钟，同时做几段会更久，Gemini 忙的时候可能要十几分钟。可以先做别的，做好后会出现在素材库里 |
| 用 Gemini 做视频，回答「我是一个语言模型……」 | 它拒绝了这次请求。内容没有问题时，过一会儿再试，或换个说法。用视频当参考一直被拒时，可能是所在地区不支持，改用图片或 Muse |
| 对话里不能播放视频 | 聊天窗口一般放不了本地视频。点回复里的链接打开文件，或到工作室里播放 |
| 一直用 Gemini 而不是 ChatGPT | 看结果里的 `fallbackReason`；想立即重试用 `-P chatgpt` |
| 某个平台反复要求人机验证 | 先手动登录一次；仍出现时设置 `CHATGPT_VISIBILITY=offscreen`（或 `GEMINI_…`、`FLOW_…`、`MUSE_…`） |
| 网站改版后不能用 | 先更新；仍不行可运行 `inspect`，按报告修改 `config/selectors.json` |

## 开发

```powershell
git clone https://github.com/Skinbear/web-image-bridge.git
cd web-image-bridge
npm install
npm run build
npm run typecheck
npm test
npm run smoke:mcp
npm run smoke:browser
```

`npm test` 使用模拟对象和临时文件。`smoke:mcp` 验证标准输入输出协议和参数校验。`smoke:browser` 需要已安装的 Chromium 系浏览器，在临时独立资料中访问本地模拟页面，验证并发、自动切换、同时生成图片和视频、Flow 的报价和积分规则、下载、缩略图、工作室、按钮的加载动画和关停。它不会向真实平台提交生成请求。要检查实际账号登录状态，单独运行 `npm run smoke:mcp -- --auth`。

构建后运行 `node --test test/studio-screenshots.mjs`，可用示例数据和当前渠道列表生成 README 的明暗两套截图。检查 `output/studio-shots` 下的文件后，再复制到 `docs/images`。

### 发布版本

用户安装和更新的都是 `main` 分支上的源码，在自己的电脑上编译。推送到 `main` 就是发布，不使用 GitHub Releases 和 Actions。

1. 同步更新 `package.json`、`package-lock.json` 和 `dsh-plugin/package.json` 的版本号。版本号变大，已安装的用户才会收到更新提示。
2. 运行 `npm run typecheck`、`npm test`，构建后运行 `npm run smoke:mcp` 和 `npm run smoke:browser`。`npm test` 和 `npm run smoke:browser` 要先后运行：同时跑会让电脑太忙，看时间的测试会失败。
3. 把新增文件加入 Git，运行 `node scripts/stamp-release.mjs`，一并提交 `scripts/release.sha256`，然后推送。

macOS 可以在克隆后运行 `node scripts/setup.mjs` 使用同一个菜单，尚未实测。代码结构和约定见 [AGENTS.md](../AGENTS.md)。
