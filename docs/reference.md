# 详细说明

安装和日常使用看 [README](../README.md) 就够了。这里是完整的选项、规则、错误码和常见问题。

## 生图工作室

不用记命令，在页面里就能生成图片和视频、找文件、改设置。

| 页面 | 作用 |
|---|---|
| 图片工作台 | 选渠道、模型、推理强度、画面比例和张数，写提示词或上传参考图。可逐张取消、查看或重试 |
| 视频工作台 | 选渠道，写提示词，也可以加图片或视频当参考，选比例、时长和数量。视频渠道有 Muse 和 Gemini。做好后直接播放，或者接着续写、修改 |
| 素材库 | 所有生成和导入的图片、视频。可以搜索、打标签、收藏、批量管理，也可以直接拿来当参考 |
| 收藏 | 查看收藏的图片和视频，编辑、复用收藏的提示词 |
| 设置 | 在「渠道管理」里登录、开关图片和视频、选择各渠道的默认生图模型。在「生成设置」里选默认渠道、自动切换、AI 对话润色、等待时间和保存位置。也可以检查和安装新版本 |

两个工作台各自保留提示词、参考文件和历史记录。在图片上点「用这张图生成视频」，就会带着它转到视频工作台。在提示词框里按 `Ctrl + Enter`（Mac 上按 `⌘ + Enter`）可开始生成。图片的自定义比例填两个 1～99 的整数，例如 `21:10`。

一次选 **2～4 张图片或 2～4 段视频**，工作台默认并行生成。同一批共用一条历史记录，画布显示当前阶段和成功数量。先完成的可以先点开看。取消只停止本地等待，网页已经接受的任务仍可能消耗额度。清空历史只清除当前列出且整批已结束的任务，素材仍在库中。

多选参考文件时，工作台按点击顺序排列，方便在提示词里写「第一张」「第二张」。页面允许本地存储时，刷新后会恢复草稿并重新核对参考文件。原文件已移走或已从素材库移除时，请移除失效的参考或重新选择。

在**设置 → 渠道管理**里为 ChatGPT 和 Gemini 分别选一个默认生图模型，点击「保存设置」。点模型旁的刷新按钮可读取当前账号的网页菜单。「跟随网页」沿用网页当前选择。Muse 和视频渠道没有模型菜单。渠道超过 4 个时，可以按图片或视频筛选，在列表内滚动查看。

工作室、AI 对话和命令行在没有指定模型时使用相应渠道的默认值。工作台里临时改选只影响当前草稿。自动换渠道时使用备用渠道自己的默认模型，推理强度跟随它的网页设置。

选择具体生图渠道后，还可以设置**推理强度**。ChatGPT 的五档按网页滑块从左到右排列，Gemini 可选低、中、高。网页不支持所选项时，工作台会在提交前提示重选。

**每个渠道使用自己的专用浏览器。** 登录资料分开保存，互相看不到：用 Google 账号登录 ChatGPT 不会登录 Gemini，两边也可以用不同的 Google 账号。一个渠道正在登录、退出或生成时，其他渠道照常使用。后台浏览器用到时才启动，空闲 5 分钟后自动关闭。空闲的 Edge 每个约占 180 MB 内存。

0.9 及更早的版本让所有渠道共用一个专用浏览器。升级后，原来的资料归 ChatGPT，不用重新登录。**之前登录过 Gemini 或 Muse 的，需要重新登录一次**：在「设置」里点它的「登录」，或运行 `node dist/cli.js login -P gemini`。

「设置」里的**退出登录**只清除这个渠道专用浏览器里的 Cookie，登录时用到的 Google 或 Meta 账号也一起退出。日常浏览器、其他渠道、已保存的文件和设置不受影响。工作室里这个渠道还有任务在运行时不能退出；对话或命令行正在用它时，会等它们完成再退出。通过 `BROWSER_CDP_URL` 接入自己的浏览器时，所有渠道共用那一个浏览器，请在里面自行登录和退出。

三个地方都能打开，内容是同一份：

| 位置 | 怎么做 |
|---|---|
| 浏览器 | 菜单 →「打开生图工作室」 |
| DeepSeek Harness 左侧栏 | 安装时自动装好插件，重启后左侧栏出现「生图工作室」。渠道设置也在「插件」页里 |
| Claude 桌面版左侧栏 | 安装时自动写好配置，最后会问你要不要放到侧栏：选「是」后在打开的 Claude 里按回车。也可以随时在 Code 页新建会话，说「把生图工作室放到侧栏」 |

- Claude 侧栏使用固定的**私有页面**，只有你自己能打开。页面通过 MCP 访问你电脑上的 web-image-bridge。生成的文件保存在本机，页面可能在本地存储中保留草稿、参考文件路径和提示词。第一次生成或改动内容时，Claude 会询问是否允许。
- 有新版本时，页面顶部会出现提示，点「更新」就会自动下载、编译并换上新版本，不影响登录、设置和已生成的文件。有图片或视频正在生成时不能更新。「设置」→「版本更新」里也可以手动检查。
- 更新程序后，请重启 DeepSeek Harness 和 Claude 桌面版。在 Claude 的 Code 页新建会话，说「更新侧栏里的生图工作室」来更新已固定的私有页面。
- 渠道用的是你自己的网页账号，不支持填写 API Key。
- AI 对话和命令行生成的图片、视频也会出现在素材库里。第一次打开时，会把保存位置里已有的图片和视频加进来。
- 素材库可以分别筛选图片和视频。多选时「全选」只选已加载的文件，一次最多操作 500 个。新导入的文件会复制到保存位置的 `imported` 文件夹，内容和库中已有文件完全相同时直接沿用原记录。删除时可将文件移到系统回收站，也可以只移除记录。
- 如果文件已保存但没有出现在素材库里，检查保存位置，然后点「扫描文件夹」。WebM 可在素材库收录和播放，用作视频参考时请改用 MP4 或 MOV。

## 视频

视频由 [Muse](https://muse.ai/) 或 [Gemini](https://gemini.google.com/videos) 生成，登录其中一个就能用，结果是带声音的 720p MP4。不指定渠道时，用「设置」里选的**视频默认渠道**。它一开始是「自动」：登录过 Muse 就用 Muse，否则用 Gemini。

| 项目 | Muse | Gemini |
|---|---|---|
| 账号 | Muse 账号 | Google 账号。按 [Google 的说明](https://support.google.com/gemini/answer/16126339)，个人账号要有 Google AI 会员，并年满 18 岁 |
| 能做什么 | 用文字生成视频，让图片动起来，续写或修改一段视频 | 相同。部分国家和地区不能用视频当参考 |
| 时长 | 4～30 秒。不指定时由 Muse 决定，一般约 10 秒 | 由 Gemini 决定，不能指定，一般约 10 秒 |
| 比例 | 默认 16:9，还可以选 9:16、1:1、4:3、3:4、21:9 | 默认 16:9，还可以选 9:16。有参考视频时跟随它 |
| 参考文件 | 最多 10 个，图片、MP4 或 MOV。图片不超过 25 MB，视频不超过 100 MB | 最多 5 张图片和 1 段视频（MP4 或 MOV） |
| 要等多久 | 一般 1～5 分钟，最多等 15 分钟 | 一般 2～3 分钟，忙的时候可能要十几分钟，最多等 20 分钟 |
| 模型 | 由 Muse 决定，不能选 | 由 Gemini 决定，不能选 |

- **图片和视频可以同时生成**，两样都用同一个渠道时也一样，互不等待。工作台同时最多做 4 张图片和 4 段视频。分开提交的视频会按顺序排队。
- **视频不会自动换渠道。** 失败时会告诉你原因，要不要换另一个渠道重做由你决定。Gemini 的图片和视频共用账号的[用量额度](https://support.google.com/gemini/answer/16275805)，视频用得更多。
- 想一直用同一个渠道做视频，在「设置」的「视频默认渠道」里选它，对工作台、AI 对话和命令行都有效。只想偶尔换一次，在工作台里选，或在命令行加 `-P gemini`。选了 Muse 但还没有登录它时，按「自动」处理。停用一个渠道后，它就不再是默认渠道。
- 在「设置 → 渠道管理」里，Gemini 和 Muse 各占一行，图片和视频共用登录。只想用某个渠道做视频，就关掉这一行的「图片」开关，保留「视频」并保存。
- 每次生成都会在网页账号里留下一个单独的聊天。本工具不会删除你的聊天，不需要的可以在网页里自己删。
- 渠道没有照做，比如拒绝或反问时，错误说明里会附上它的原话。Gemini 有时会回答「我是一个语言模型，帮不上忙」之类的话。内容没有问题时，过一会儿再试或换个说法，可能就会成功。在提示词里写时长不一定管用：实测要 4 秒，做出来是 10 秒。
- 浏览器和 DeepSeek Harness 里的工作室可以直接播放视频。Claude 侧栏里只显示一张截图，点播放会用电脑上的播放器打开，也不能在那里上传视频。

## Muse

[Muse](https://muse.ai/) 是 Meta 的 AI 助手，图片和视频都在聊天里生成。本工具用它生成视频，也把它当作第三个图片渠道。

**Muse 是可选的。** 不登录它，其他功能和以前完全一样。要用时，在菜单的「登录账号」里选 Muse，或者在「设置」的 Muse 卡片上点「登录」。第一次使用 Muse 的话，请先在网页里完成它的初次设置，看到聊天输入框后再关掉窗口。

## 管理菜单

再次双击 `install.bat`（或桌面上的「web-image-bridge 管理菜单」）。它会自动检测是否已安装，并显示对应的选项：

| 菜单 | 作用 |
|---|---|
| 打开生图工作室 | 在浏览器里打开两个工作台、素材库和设置 |
| 生成图片 / 生成视频 | 输入一句话直接生成。视频由 Muse 或 Gemini 生成 |
| 登录账号 | 选择登录 ChatGPT、Gemini、Muse 或全部。选全部时，每个平台的窗口依次打开，直接关掉就是跳过。只选 ChatGPT 或 Gemini 时，以后画图优先用它 |
| 提示词润色 | 开启或关闭，只对 AI 对话有效 |
| 接入 AI 客户端 | 检测 ChatGPT 桌面版（Codex）、Antigravity、Kimi Code、Claude 桌面版、Claude Code 和 DeepSeek Harness。接入前备份配置，同时安装或修复 DeepSeek Harness 侧栏插件。按提示重启客户端后生效 |
| 检查登录状态 | 看各平台是否还登录着、有没有在额度冷却 |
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
- `--login` 选择网页生成账号，可选 `chatgpt`、`gemini`、`muse`、`all`、`none`。登录需要手动操作浏览器。`--polish` 可选 `on`、`off`，初次安装默认开启。
- 可以重复安装，已有的登录和设置不变。显式命令失败或指定客户端未找到时返回非零退出码。`uninstall` 默认全部清除，加 `--keep-data` 保留登录状态、设置和素材库记录，加 `--yes` 不再询问。

菜单直接改写已有配置文件前会在同目录保存 `.wib-backup`，配置相同时重复接入不会覆盖备份。卸载时会从当前配置中移除本工具，保留其他设置。断开成功后会清理对应的配置和 Skill 备份，移除空的 Skill 目录。配置无法解析时会保留原文件和备份并提示原因。

0.5.6 及更早版本卸载后若仍有备份，用新版菜单选择「卸载（清理残留）」即可，无需重新安装。如果设置的保存位置在待清理的依赖、编译文件或程序数据目录内，卸载会保留对应目录并显示路径。

从 0.5.7 起，卸载完成前会核对安装目录和发布版的文件清单及内容。原版 ZIP 解压目录或官方仓库的干净主分支会移入回收站。目录中有其他文件、改动过的源码、未推送的提交、其他本地分支或暂存的 Git 工作时，会保留该目录并显示路径。回收站不可用或目录被占用时，不会改用永久删除。命令行卸载时请从安装目录外运行。

Claude Code 首次接入调用 `claude mcp add`，重新接入时保留现有本地 stdio 条目的 `env` 等设置。DeepSeek Harness 的手动条目和改过的安装标记块请自行维护。侧栏插件用 DeepSeek Harness 自带的 `dsh plugin` 命令安装，不需要它在 PATH 里。刚装好、还没打开过的 DeepSeek Harness 要先打开一次，安装程序会代为打开并等待。

Claude 左侧栏里的页面由 Claude 保存，卸载程序删不掉它。可以让 Claude 取消固定并删除，卸载时会问你要不要这样做。

安装、修复和更新会先在临时目录编译。编译失败或缺少 CLI、MCP 入口时保留旧 `dist`。已经更新的源码和依赖不会自动回滚，再更新一次就会接着完成。更新过程记录在 `%USERPROFILE%\.web-image-bridge\logs\update.log`（从工作室更新时）。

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
| 设置、日志、额度冷却记录 | `%USERPROFILE%\.web-image-bridge` |
| 素材库清单、生成记录（含提示词）、收藏的提示词、缩略图 | `%USERPROFILE%\.web-image-bridge\studio` |
| 出错时的网页截图和页面内容 | `%USERPROFILE%\.web-image-bridge\debug` |

- **不要把 `.web-image-bridge` 文件夹发给任何人。** `profiles` 相当于你的登录状态，`debug` 里可能有邮箱和聊天标题。提 Issue 时只贴错误文字，截图先打码。
- 提示词和参考文件会发送给使用的平台。自动切换可能将同一份内容发给多个平台。只允许发给某个平台时，请指定平台并加 `--no-fallback`，MCP 调用传 `allow_fallback: false`。
- 保存的图片优先取自网站下载按钮、原图链接或网络响应。仅在这些方式都不可用时才会尝试截取图片元素。截图可能低于原始分辨率。视频和 Muse 的图片总是保存原文件。
- 每个后台浏览器运行时会在本机（`127.0.0.1`）开一个随机调试端口，外网连不上，但本机上的其他程序理论上可以访问。空闲 5 分钟后自动关闭。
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
node dist\cli.js video -p "红色纸船漂在清晨的湖面上，镜头缓慢推近" -d 5
node dist\cli.js video -P gemini -p "让猫转过头来看镜头" -r D:\pics\cat.jpg --ar 9:16
```

| 命令 | 作用 |
|---|---|
| `login [-P chatgpt\|gemini\|muse\|all]` | 打开浏览器手动登录或完成人机验证，关闭窗口即保存。登录全部时，每个平台的窗口依次打开，不需要的直接关掉 |
| `status [--check] [-P chatgpt\|gemini\|muse\|all] [--json]` | 查看浏览器、目录和运行中的任务。加 `--check` 检查登录状态，加 `-P` 可只检查指定平台 |
| `studio` | 在浏览器里打开生图工作室 |
| `gen -p "提示词" [选项]` | 生图或改图 |
| `video -p "提示词" [选项]` | 用 Muse 或 Gemini 生成视频 |
| `config [-P auto\|chatgpt\|gemini\|muse] [--video-provider auto\|muse\|gemini] [--polish on\|off]` | 查看或修改默认设置：图片默认渠道、视频默认渠道和提示词润色 |
| `inspect -P <平台> [--video] [--url URL]` | 选择器命中报告、截图和精简 DOM（网站改版时用）。加 `--video` 检查生成视频的网页 |
| `stop` | 立即关闭所有后台浏览器和工作室服务（会中断正在跑的任务） |

`gen` 选项：

| 参数 | 说明 |
|---|---|
| `-P, --provider` | `auto`（默认）、`chatgpt`、`gemini`、`muse` |
| `--no-fallback` | 只用首选或指定的平台，不自动切换 |
| `-r, --ref` | 本地参考图，可重复。会预先检查可读性和文件头。内置配置下，上传预览不全会停止提交 |
| `--ar` | 宽高均为 1 到 99 的整数，如 `1:1`、`16:9`、`9:16`、`4:3` |
| `-o, --out` / `-f, --filename` | 输出目录 / 文件名（不带后缀，重名自动编号） |
| `-m, --mode` | ChatGPT 和 Gemini 网页菜单里的模型名称。ChatGPT 也接受 `instant` / `thinking`。命令行选不到时沿用网页默认值，Muse 没有可选的模型 |
| `-t, --timeout` | 每个平台等待出图的毫秒数，正整数。内置配置为 240000，排队、登录检查、上传和下载另计 |
| `--json` | 以 JSON 输出，`images` 包含各文件的路径、宽高和字节数，无法识别的尺寸返回 `null`。`markdown` 是现成的图片写法，原样贴进支持本地图片的对话就能显示 |

`video` 选项：

| 参数 | 说明 |
|---|---|
| `-P, --provider` | `auto`（默认，使用设置里的视频默认渠道；没有设置时，登录过 Muse 就用它，否则用 Gemini）、`muse`、`gemini` |
| `-r, --ref` | 本地参考图片，或 MP4 / MOV 视频，可重复。Gemini 最多用 5 张图片和 1 段视频 |
| `--ar` | 默认 `16:9`，还可以用 `9:16`、`1:1`、`4:3`、`3:4`、`21:9`。Gemini 只有 `16:9` 和 `9:16`，有参考视频时跟随它 |
| `-d, --duration` | 时长，4 到 30 秒的整数，只有 Muse 能指定。不写时由渠道决定 |
| `-t, --timeout` | 提交后等待视频的毫秒数，默认 Muse 900000、Gemini 1200000。排队、登录检查、上传和下载另计 |
| `-o`、`-f`、`--json` | 和 `gen` 相同。JSON 里的 `videos` 包含各文件的路径、宽高、时长和字节数，`markdown` 是打开文件的链接 |

## 自动切换规则

| 情况 | 行为 |
|---|---|
| 不指定平台 | 按配置顺序选择，默认 ChatGPT、Gemini、Muse |
| 没有登录过 Muse | 自动模式不会用到它。登录后才加入，排在最后。Muse 自己把你退出登录后，也会重新排除，直到你再次登录 |
| 未登录 / 额度用完 / 人机验证 | 立即换下一个平台，结果里用 `fallbackReason` 注明 |
| 刚刚用完额度的平台 | 自动模式下默认 20 分钟内排到后面。若其他平台也遇到允许切换的错误，仍会尝试。全部都在冷却时按原顺序尝试 |
| 指定平台或禁止切换 | 指定平台时优先尝试它，不受冷却排序影响。禁止切换时只试首选平台 |
| 在工作室里停用了某个渠道 | 哪里都不能用它：工作台会提示旧草稿重新选择，自动模式和自动切换会跳过它，CLI 和 MCP 点名它时返回 `INVALID_INPUT`。生图渠道和视频渠道都可以全部停用，这时要先启用一个才能生成 |
| 超时、内容被拒、下载失败 | **不切换**，直接报错（图可能已经生成，换平台会重复消耗额度） |
| 生成视频 | 使用指定的渠道，不指定时使用视频默认渠道。没有设置默认时，登录过 Muse 就用 Muse，否则用 Gemini。不切换，也不受图片的默认渠道、顺序和停用设置影响 |

工作台同批最多并行生成 4 张图片或 4 段视频。ChatGPT 会先后提交并确认各自的新会话，随后并行绘制和下载。找不到新会话时返回 `TIMEOUT`，避免把旧图库图片当成结果。同一平台的不同批次和独立 CLI、MCP 请求仍会排队，不同平台可同时运行，同一平台的图片和视频也可以同时运行。设置 `WIB_SERIAL=1` 会强制串行。

使用自己的浏览器（`BROWSER_CDP_URL`）时，工具无法判断你有没有登录过 Muse。要让它参与图片的自动模式，请在平台顺序里写上 `muse`，或把它设为图片默认渠道。视频在「自动」时用 Muse，想用 Gemini 就把它设为视频默认渠道。

某个平台成功出图后会清除它自己的冷却记录。网站提供的恢复时间仅供参考。

## 手动接入 MCP 客户端

安装菜单会为下列客户端写入本地 MCP 配置，并在对应目录的 `skills/web-image-bridge` 下安装使用说明。改完后重新打开客户端，新建会话。

| 客户端 | 默认配置文件 | 说明 |
|---|---|---|
| [ChatGPT 桌面版 / Codex](https://developers.openai.com/codex/mcp/) | `~/.codex/config.toml` | 供支持 Codex 的本地会话使用。优先使用 `CODEX_HOME`。已有其他 TOML 配置时，安装程序会用桌面版附带的 Codex 或 PATH 中的 Codex CLI 校验临时副本。无法校验时保留原文件 |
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
- 生图需要 30 秒～4 分钟，视频更久，客户端的工具超时要足够长。DeepSeek Harness 默认只有 60 秒，手动配置请参考 [templates/dsh_cordis.patch.yml](../templates/dsh_cordis.patch.yml)。
- [templates/SKILL.md](../templates/SKILL.md) 是给 AI 看的使用说明，可以作为 Skill 添加。
- DeepSeek Harness 的侧栏插件会自动装好。自动安装失败时可以手动装：「插件」→「添加插件」，填入安装目录里 `dsh-plugin` 文件夹的完整路径。

| 工具 | 参数 |
|---|---|
| `generate_web_image` | `prompt`、`provider`、`allow_fallback`、`reference_images`、`aspect_ratio`、`output_dir`、`filename`、`mode`、`timeout_ms`、`return_preview` |
| `generate_web_video` | `prompt`、`provider`（`auto`、`muse`、`gemini`）、`reference_files`、`aspect_ratio`、`duration_seconds`、`output_dir`、`filename`、`timeout_ms`、`return_preview` |
| `check_web_image_auth` | `provider`：`chatgpt`、`gemini`、`muse`、`all` |
| `query_web_image_studio` | 通过 `op`、`params` 读取工作室。用 `list_models` 和 `{provider}` 读取网页模型列表，`check_update` 检查新版本 |
| `update_web_image_studio` | 通过 `op`、`params` 操作工作室。`generate` 支持 `count`、`mode` 和 `reasoning`，传 `kind: "video"` 时生成视频，可加 `durationSec`（只有 Muse 能指定时长）。`logout` 需要指定 `provider`，`update` 更新本程序 |

保存单个渠道的默认生图模型时，用 `save_settings` 和 `params: {"imageModels":{"gemini":"Neon"}}`。模型名以 `list_models` 的结果为准。用 `{"imageModels":{"gemini":null}}` 恢复「跟随网页」，其他渠道保持原样。

`generate_web_image` 接受最多 8000 个字符的非空提示词和最多 10 张参考图。路径请用绝对路径。`timeout_ms` 范围为 30000～900000。结果包含文件路径、实际使用的平台、耗时和图片尺寸。默认只返回 JSON，`return_preview: true` 时会尝试附带第一张图的 JPEG 缩略图。

`generate_web_video` 每次调用最多等 3 分半钟。收到 `status: "running"` 时，在同一个 MCP 服务进程里用相同参数再调用，就能继续等待或取回已完成的结果。单独改变 `return_preview` 不会新建任务。收到 `done` 后再次调用会新建任务。如果客户端重启了 MCP 进程，请先查看素材库、保存目录或网页历史，避免重复生成。

`timeout_ms` 控制提交后等待视频的总时间，范围为 60000～1800000 毫秒，默认 Muse 900000、Gemini 1200000。继续等待同一段视频不会重置这个时间。预览图只在本次调用剩余时间内尝试返回。

## 环境变量

| 变量 | 作用 |
|---|---|
| `WEB_IMAGE_OUTPUT_DIR` | 默认输出目录 |
| `PROMPT_POLISH` | `1` / `0`，优先于菜单里的设置 |
| `DEFAULT_PROVIDER_ORDER` | 图片的平台顺序，如 `gemini,chatgpt,muse`，优先于菜单里的设置 |
| `DEFAULT_VIDEO_PROVIDER_ORDER` | 视频默认渠道，如 `gemini`，优先于工作室里的设置。写了多个时，用第一个已启用的，其中 Muse 还要登录过 |
| `DISABLED_PROVIDERS` | 停用的生图渠道，如 `gemini`，优先于工作室里的设置。点名也不能用 |
| `DISABLED_VIDEO_PROVIDERS` | 停用的视频渠道，如 `muse`，优先于工作室里的设置 |
| `QUOTA_COOLDOWN_MINUTES` | 自动模式下调低该平台优先级的分钟数，默认 20，`0` 关闭 |
| `PROXY_SERVER` | 如 `http://127.0.0.1:7890`；不设置时使用系统代理 |
| `BROWSER_PATH` / `BROWSER_CHANNEL` | 指定浏览器程序路径，或指定 `msedge`、`chrome`、`brave`。Beta、Dev 等其他版本请用程序路径 |
| `BROWSER_VISIBILITY` | `headless`（默认）、`offscreen`、`minimized`、`visible` |
| `CHATGPT_VISIBILITY` / `GEMINI_VISIBILITY` / `MUSE_VISIBILITY` | 只对某个平台设置显示模式 |
| `SHOW_BROWSER` | `1` 时显示浏览器窗口（调试用） |
| `BROWSER_CDP_URL` | 连接你自己开启了远程调试的浏览器，所有平台共用它。请使用专用资料并在那个浏览器里手动登录。状态输出隐藏 URL 中的凭据、路径和查询参数 |
| `BROWSER_IDLE_MS` | 空闲多久后关闭后台浏览器，默认 300000 |
| `WIB_SERIAL` | `1` 时所有任务严格排队 |
| `WIB_SELECTORS` | 自定义选择器 JSON 文件。按平台校验字段、超时和正则表达式。文件里没有 Muse 或 Gemini 的视频部分时，这部分使用内置配置。MCP 客户端重启后加载修改 |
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
| `REFUSED` | 平台拒绝了提示词（内容政策）。Gemini 做视频时偶尔会无故拒绝，内容没有问题可以过一会儿再试 |
| `TIMEOUT` | 等待超时。图片或视频可能仍在生成，先到网页历史里看看 |
| `PAGE_NOT_READY` | 网页加载太慢，模型选择按钮没有出现；再试一次，仍失败时检查网络或代理。生成视频时出现，也可能是这个 Google 账号还不能做视频，见[视频](#视频) |
| `UPLOAD_FAILED` | 参考文件没有传上去，多半是网页没有加载好（程序已经自动重放过）。提示词还没有发送，可以直接再试一次；一直失败可能是网站改版 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` | 找不到输入框、提交失败，多半是网站改版。Muse 找不到输入框时，先看它的初次设置有没有做完 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 没找到图片、视频或保存失败。先检查输出目录与网页对话记录，避免重复生成 |
| `BROWSER_BUSY` | 登录窗口占用资料、浏览器关闭超时或运行中的任务需要不同显示模式。关闭登录窗口或等其他任务完成后再试 |
| `BROWSER_NOT_FOUND` | 没有找到 Edge / Chrome / Brave |
| `INTERRUPTED` | 工作室服务中途退出，任务没有完成。先到网页历史里看看，再决定是否重试 |
| `INVALID_INPUT` / `INTERNAL_ERROR` | 参数有误，或点名了已停用的渠道 / 其他异常 |

## 常见问题

| 现象 | 处理 |
|---|---|
| 依赖下载失败 | 会自动改用国内镜像重试；仍失败时检查网络或代理，再选「重新安装 / 修复」 |
| 登录后仍显示未登录 | 确认登录完成后关掉了**整个**浏览器窗口，再检查一次 |
| 升级后 Gemini 或 Muse 变成未登录 | 现在每个渠道使用自己的浏览器，重新登录一次就会记住 |
| 客户端里看不到工具 | 完全退出并重启客户端（Claude 要从右下角托盘图标退出） |
| Claude 侧栏的页面显示「还没有连上生图工作室」 | 选「接入 AI 客户端」接入 Claude 桌面版，完全退出 Claude 再打开 |
| 检查更新时提示「下载地址打不开」 | 仓库没有公开，或 GitHub 暂时访问不了。网络不通时设置代理，或用 `WIB_UPDATE_URL` 换成镜像地址 |
| 更新提示「安装文件夹里有改动过的文件」 | 用 git 安装时才会出现。先提交或撤销自己的改动，再更新 |
| 关闭了润色，AI 还是自己改写提示词 | 多半是这个客户端没有接入生图工具。只装 DeepSeek Harness 的侧栏插件时，对话里的 AI 没有工具可用，会自己找命令行来跑。选「接入 AI 客户端」，再重启客户端 |
| DeepSeek Harness 对话里显示「图片无法预览」 | 图片已经保存，是 AI 写错了路径（盘符前多了 `/`）。接入后 AI 会直接使用结果里的 `markdown` |
| 几张图几乎一样 | 换个说法，或写清楚想要的不同之处。同一段提示词、同一张参考图画出来本来就很像 |
| DeepSeek Harness 左侧栏没有「生图工作室」 | 完全退出 DeepSeek Harness 再打开；仍没有时，再选一次「接入 AI 客户端」，它会检查并修好插件 |
| 浏览器里的工作室显示「这个页面已经过期」 | 从菜单重新打开。页面地址只能用一次，不能收藏成书签 |
| 安装时提示 `destination path '$HOME\web-image-bridge;' already exists` | 旧版命令在命令提示符中会创建名称错误的文件夹。改用 [README 中的一键安装命令](../README.md#一键安装)，可自动清理该文件夹。 |
| 移动了安装文件夹 | 在新位置运行 `install.bat`，选「重新安装 / 修复」 |
| 客户端提示工具超时 | 图片或视频通常仍会保存，先看输出目录再重试 |
| 视频等了几分钟还没好 | 一般要 1～5 分钟，同时做几段会更久，Gemini 忙的时候可能要十几分钟。可以先做别的，做好后会出现在素材库里 |
| 用 Gemini 做视频，回答「我是一个语言模型……」 | 它拒绝了这次请求。内容没有问题时，过一会儿再试，或换个说法。用视频当参考一直被拒时，可能是所在地区不支持，改用图片或 Muse |
| 对话里不能播放视频 | 聊天窗口一般放不了本地视频。点回复里的链接打开文件，或到工作室里播放 |
| 一直用 Gemini 而不是 ChatGPT | 看结果里的 `fallbackReason`；想立即重试用 `-P chatgpt` |
| 某个平台反复要求人机验证 | 先手动登录一次；仍出现时设置 `CHATGPT_VISIBILITY=offscreen`（或 `GEMINI_…`、`MUSE_…`） |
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

`npm test` 使用模拟对象和临时文件。`smoke:mcp` 验证标准输入输出协议和参数校验。`smoke:browser` 需要已安装的 Chromium 系浏览器，在临时独立资料中访问本地模拟页面，验证并发、自动切换、同时生成图片和视频、下载、缩略图、工作室、按钮的加载动画和关停。它不会向真实平台提交生成请求。要检查实际账号登录状态，单独运行 `npm run smoke:mcp -- --auth`。

发布时先更新版本号，把新增文件加入 Git，再运行 `node scripts/stamp-release.mjs` 并一并提交 `scripts/release.sha256`。脚本按 Git 跟踪的文件计算发布目录摘要。卸载时如有文件新增、缺少或内容变化，整个源码目录都会保留。

macOS 可以在克隆后运行 `node scripts/setup.mjs` 使用同一个菜单，尚未实测。代码结构和约定见 [AGENTS.md](../AGENTS.md)。
