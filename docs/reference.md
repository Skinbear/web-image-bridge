# 详细说明

安装和日常使用看 [README](../README.md) 就够了。这里是完整的选项、规则、错误码和常见问题。

## 生图工作室

不用记命令，在页面里就能生图、找图、改设置。

| 页面 | 作用 |
|---|---|
| 图片工作台 | 选渠道、模型、推理强度、画面比例和张数，写提示词或上传参考图。可逐张取消、查看或重试 |
| 素材库 | 所有生成和导入的图片。可以搜索、打标签、收藏、批量管理，也可以直接拿来当参考图 |
| 收藏 | 查看收藏的图片，编辑、复用收藏的提示词 |
| 设置 | 登录或退出 ChatGPT / Gemini，管理渠道、额度、自动切换、AI 对话润色、等待时间和图片保存位置，检查和安装新版本 |

一次选 **2～4 张**，工作台会并行生成。同批图片共用一条历史记录，每张在画布上各有一个按画面比例显示的动画占位。哪张先完成就可以先点开看。取消只停止本地等待，网页已经接受的任务仍可能消耗额度。

选择具体渠道后，可分别设置**模型**和**推理强度**。点模型旁的刷新按钮可以读取当前账号的网页菜单。「跟随网页」会沿用当前网页选择。ChatGPT 的五档按网页滑块从左到右排列，Gemini 可选低、中、高。网页不支持所选项时，工作台会在提交前提示重选。自动切换渠道时，备用渠道沿用自己的网页设置。

**只登录 ChatGPT 时，工作室不会自动连接 Gemini。** 两个平台共用一个专用浏览器。选择「使用 Google 继续」可能让这个浏览器也登录 Google。自 0.5.6 起，工具只在你选择登录 Gemini 或「两个都登录」后，才会在这个浏览器里检查 Gemini、读取模型或用它生图。仅启用渠道、检查状态或打开自动切换都不会建立连接。

旧版没有记录你是否主动选择了 Gemini。升级后，想继续用它，请在「设置 → 图片渠道 → Gemini」点一次「登录」，确认网页上的 Google 账号并关闭登录窗口。也可运行 `node dist/cli.js login -P gemini`。这个选择按专用浏览器资料保存在本机，重新登录 ChatGPT 会保留已有的 Gemini 连接。尚未连接时，工作室显示「未连接」，命令行和 MCP 沿用 `logged_out`。

「设置」里的**退出登录**清除工作室专用浏览器中对应渠道的登录 Cookie。退出 Gemini 会断开连接，同时退出该专用浏览器里的 Google 账号。日常浏览器、另一个渠道、已保存的图片和设置不受影响。外部 `BROWSER_CDP_URL` 和自定义第三方站点自行管理登录状态。

三个地方都能打开，内容是同一份：

| 位置 | 怎么做 |
|---|---|
| 浏览器 | 菜单 →「打开生图工作室」 |
| DeepSeek Harness 左侧栏 | 安装时自动装好插件，重启后左侧栏出现「生图工作室」。渠道设置也在「插件」页里 |
| Claude 桌面版左侧栏 | 安装时自动写好配置，最后会问你要不要放到侧栏：选「是」后在打开的 Claude 里按回车。也可以随时在 Code 页新建会话，说「把生图工作室放到侧栏」 |

- Claude 的插件不能在左侧栏加入口，所以那里用的是一个固定在侧栏的**私有页面**，只有你自己能打开。它只调用你电脑上的 web-image-bridge，图片和提示词不会存进页面。第一次生图或改动内容时，Claude 会问是否允许，勾选「不再询问」后就不会再弹出。
- 有新版本时，页面顶部会出现提示，点「更新」就会自动下载、编译并换上新版本，不影响登录、设置和图片。有图片正在生成时不能更新。「设置」→「版本更新」里也可以手动检查。
- 更新程序后，请重启 DeepSeek Harness 和 Claude 桌面版。在 Claude 的 Code 页新建会话，说「更新侧栏里的生图工作室」来更新已固定的私有页面。
- 渠道用的是你自己的网页账号，不支持填写 API Key，也不能生成视频。
- AI 对话和命令行生成的图片也会出现在素材库里。第一次打开时，会把图片保存位置里已有的图片加进来。
- 素材库只记录图片在哪里，不会搬动文件。导入的图片会复制到保存位置的 `imported` 文件夹。删除时，文件移到系统回收站；也可以只从素材库移除，保留文件。

## 管理菜单

再次双击 `install.bat`（或桌面上的「web-image-bridge 管理菜单」）。它会自动检测是否已安装，并显示对应的选项：

| 菜单 | 作用 |
|---|---|
| 打开生图工作室 | 在浏览器里打开素材库、图片工作台和设置 |
| 生成图片 | 输入一句话直接生图 |
| 登录账号 | 选择登录 ChatGPT、Gemini 或两个；只选一个时，以后优先用它 |
| 提示词润色 | 开启或关闭，只对 AI 对话有效 |
| 接入 AI 客户端 | 自动写入 Claude 桌面版、Claude Code、DeepSeek Harness 的配置（改动前会备份），并给 DeepSeek Harness 装上侧栏插件。插件被停用或安装目录移动过时会修好。客户端正在运行时，会问要不要现在重启 |
| 检查登录状态 | 看两个平台是否还登录着、有没有在额度冷却 |
| 更新到最新版 | 下载最新代码并重新编译，保留登录和设置 |
| 重新安装 / 修复 | 出问题时先试这个 |
| 卸载 | 从所有客户端里移除（包括侧栏插件），删除配置备份、Skill、日志、快捷方式、依赖和编译文件。选「全部清除」还会删除登录状态、设置、素材库记录和收藏的提示词，选「保留」则留下这些。未改动的安装目录连同源码移入回收站，已生成的图片保留 |

也可以用命令预先指定安装选项。

```powershell
.\install.bat install --login all --polish on --connect claude,dsh --no-shortcut
.\install.bat uninstall --yes
.\install.bat uninstall --yes --keep-data
```

`--login` 可选 `chatgpt`、`gemini`、`all`、`none`。`--polish` 可选 `on`、`off`。`--connect` 可用逗号分隔 `claude`、`claude-code`、`dsh`，跳过接入时单独传 `none`。不写时会接入检测到的全部客户端，并开启润色。安装可以重复运行，已有的登录和设置不变。显式命令失败或指定客户端未找到时返回非零退出码。选了登录仍需手动操作浏览器。`uninstall` 默认全部清除，加 `--keep-data` 保留登录状态、设置和素材库记录，加 `--yes` 不再询问。

菜单直接改写已有配置文件前会在同目录保存 `.wib-backup`，配置相同时重复接入不会覆盖备份。卸载时会从当前配置中移除本工具，保留其他设置。断开成功后会清理对应的配置和 Skill 备份，移除空的 Skill 目录。配置无法解析时会保留原文件和备份并提示原因。

0.5.6 及更早版本卸载后若仍有备份，用新版菜单选择「卸载（清理残留）」即可，无需重新安装。如果设置的图片目录位于待清理的依赖、编译文件或程序数据目录内，卸载会保留对应目录并显示路径。

从 0.5.7 起，卸载完成前会核对安装目录和发布版的文件清单及内容。原版 ZIP 解压目录或官方仓库的干净主分支会移入回收站。目录中有其他文件、改动过的源码、未推送的提交、其他本地分支或暂存的 Git 工作时，会保留该目录并显示路径。回收站不可用或目录被占用时，不会改用永久删除。命令行卸载时请从安装目录外运行。

Claude Code 首次接入调用 `claude mcp add`，重新接入时保留现有本地 stdio 条目的 `env` 等设置。DeepSeek Harness 的手动条目和改过的安装标记块请自行维护。侧栏插件用 DeepSeek Harness 自带的 `dsh plugin` 命令安装，不需要它在 PATH 里。刚装好、还没打开过的 DeepSeek Harness 要先打开一次，安装程序会代为打开并等待。

Claude 左侧栏里的页面由 Claude 保存，卸载程序删不掉它。可以让 Claude 取消固定并删除，卸载时会问你要不要这样做。

安装、修复和更新会先在临时目录编译。编译失败或缺少 CLI、MCP 入口时保留旧 `dist`。已经更新的源码和依赖不会自动回滚，再更新一次就会接着完成。更新过程记录在 `%USERPROFILE%\.web-image-bridge\logs\update.log`（从工作室更新时）。

## 提示词润色

只对 AI 对话有效：你在 Claude、DeepSeek Harness 等客户端里说一句话，由正在和你对话的 AI 先扩写，再把成品发给 ChatGPT / Gemini 网页。网页不会收到「请润色」之类的要求。

开启后，AI 会补全主体、场景、构图、光线、材质和风格，你明确写出的要求会保留。带参考图时，只会把修改要求说清楚，并写明没提到的部分保持不变。

关闭后，AI 会被告知不要自己扩写，你的原话会一字不改地发出去。

图片工作台、菜单里的「生成图片」和命令行没有润色，总是原样发送你写的提示词。程序只在后面附上画面比例；用 ChatGPT 时再加一行说明，请它不要沿用其他聊天里的画面。ChatGPT 开着记忆时会把以前画过的角色、服装带进新图，几张图就会越来越像。

设置改动立即生效。对话里也可以直接说「这次用我的原话」或「帮我润色一下」。

## 隐私与安全

| 内容 | 位置 |
|---|---|
| 登录状态（独立的浏览器资料，不碰你日常用的浏览器） | `%USERPROFILE%\.web-image-bridge\profiles` |
| 设置、日志、额度冷却记录 | `%USERPROFILE%\.web-image-bridge` |
| 素材库清单、生成记录（含提示词）、收藏的提示词、缩略图 | `%USERPROFILE%\.web-image-bridge\studio` |
| 出错时的网页截图和页面内容 | `%USERPROFILE%\.web-image-bridge\debug` |

- **不要把 `.web-image-bridge` 文件夹发给任何人。** `profiles` 相当于你的登录状态，`debug` 里可能有邮箱和聊天标题。提 Issue 时只贴错误文字，截图先打码。
- 生图时提示词和参考图会发送给使用的平台。自动切换可能将同一份内容发给两个平台。只允许发给某个平台时，请指定平台并加 `--no-fallback`，MCP 调用传 `allow_fallback: false`。
- 保存的图片优先取自网站下载按钮、原图链接或网络响应。仅在这些方式都不可用时才会尝试截取图片元素。截图可能低于原始分辨率。
- 后台浏览器运行时会在本机（`127.0.0.1`）开一个随机调试端口，外网连不上，但本机上的其他程序理论上可以访问。空闲 5 分钟后自动关闭。
- 打开工作室时，本机会运行一个只监听 `127.0.0.1` 的小服务，每次请求都要带随机口令，别的网页和电脑用不了它。10 分钟没人用就自动退出。
- 使用工作室或管理菜单时，最多每 12 小时到 GitHub 查看一次有没有新版本：下载公开的程序压缩包（用 git 安装时是 `git fetch`）并比较版本号，不发送任何你的内容。设置 `WIB_UPDATE_CHECK=0` 可以关闭。点了「更新」才会安装。
- Edge 可能会用 Windows 账户自动登录这个独立资料。用不到它，可以在登录窗口的「设置 → 个人资料」里退出。

## 使用须知

本项目与 OpenAI、Google 无关。它自动操作的是你本人的网页会话，这类自动化可能不符合平台的服务条款，账号有被限制的风险，请自行判断并只用于个人用途。工具不会绕过额度限制，也不会自动处理人机验证。

## 命令行

下面的命令都在安装目录里运行。

```powershell
node dist\cli.js gen -p "一只戴着墨镜的橘猫在海边冲浪，插画风"
node dist\cli.js gen -P gemini -p "雨夜霓虹街头的橘猫，电影感" --ar 16:9
node dist\cli.js gen -p "把这张照片改成水彩风格" -r D:\pics\me.jpg -o D:\out -f watercolor
```

| 命令 | 作用 |
|---|---|
| `login [-P chatgpt\|gemini\|all]` | 打开浏览器手动登录或完成人机验证，关闭窗口即保存 |
| `status [--check] [-P chatgpt\|gemini\|all] [--json]` | 查看浏览器、目录和运行中的任务。加 `--check` 检查登录状态，加 `-P` 可只检查指定平台 |
| `studio` | 在浏览器里打开生图工作室 |
| `gen -p "提示词" [选项]` | 生图或改图 |
| `config [-P auto\|chatgpt\|gemini] [--polish on\|off]` | 查看或修改默认设置 |
| `inspect -P <平台> [--url URL]` | 选择器命中报告、截图和精简 DOM（网站改版时用） |
| `stop` | 立即关闭后台浏览器和工作室服务（会中断正在跑的任务） |

`gen` 选项：

| 参数 | 说明 |
|---|---|
| `-P, --provider` | `auto`（默认）、`chatgpt`、`gemini` |
| `--no-fallback` | 只用首选或指定的平台，不自动切换 |
| `-r, --ref` | 本地参考图，可重复。会预先检查可读性和文件头。内置配置下，上传预览不全会停止提交 |
| `--ar` | 宽高均为 1 到 99 的整数，如 `1:1`、`16:9`、`9:16`、`4:3` |
| `-o, --out` / `-f, --filename` | 输出目录 / 文件名（不带后缀，重名自动编号） |
| `-m, --mode` | ChatGPT：`instant` / `thinking`；Gemini：模型菜单里的选项文字（尽力而为） |
| `-t, --timeout` | 每个平台等待出图的毫秒数，正整数。内置配置为 240000，排队、登录检查、上传和下载另计 |
| `--json` | 以 JSON 输出，`images` 包含各文件的路径、宽高和字节数，无法识别的尺寸返回 `null`。`markdown` 是现成的图片写法，原样贴进支持本地图片的对话就能显示 |

## 自动切换规则

| 情况 | 行为 |
|---|---|
| 不指定平台 | 按配置顺序选择，默认 ChatGPT 优先 |
| 未登录 / 额度用完 / 人机验证 | 立即换另一个平台，结果里用 `fallbackReason` 注明 |
| 刚刚用完额度的平台 | 自动模式下默认 20 分钟内排到后面。若另一个平台也遇到允许切换的错误，仍会尝试。两个都在冷却时按原顺序尝试 |
| 指定平台或禁止切换 | 指定平台时优先尝试它，不受冷却排序影响。禁止切换时只试首选平台 |
| 在工作室里停用了某个渠道 | 工作台会提示旧草稿重新选择，自动模式和自动切换都会跳过它。仍可在 CLI 或 MCP 的 `generate_web_image` 中明确指定该渠道 |
| 超时、内容被拒、下载失败 | **不切换**，直接报错（图可能已经生成，换平台会重复消耗额度） |

工作台同批最多并行生成 4 张。ChatGPT 会先后提交并确认各自的新会话，随后并行绘制和下载。找不到新会话时返回 `TIMEOUT`，避免把旧图库图片当成结果。同一平台的不同批次和独立 CLI、MCP 请求仍会排队，不同平台可同时运行。设置 `WIB_SERIAL=1` 会强制串行。

某个平台成功出图后会清除它自己的冷却记录。网站提供的恢复时间仅供参考。

## 手动接入 MCP 客户端

菜单会自动处理 Claude 桌面版、Claude Code 和 DeepSeek Harness。其他客户端（Cursor、Cherry Studio 等）把下面这段加进它的 MCP 配置，路径换成你的安装目录：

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
- 生图需要 30 秒～4 分钟，客户端的工具超时要足够长。DeepSeek Harness 默认只有 60 秒，手动配置请参考 [templates/dsh_cordis.patch.yml](../templates/dsh_cordis.patch.yml)。
- [templates/SKILL.md](../templates/SKILL.md) 是给 AI 看的使用说明，可以作为 Skill 添加。
- DeepSeek Harness 的侧栏插件会自动装好。自动安装失败时可以手动装：「插件」→「添加插件」，填入安装目录里 `dsh-plugin` 文件夹的完整路径。

| 工具 | 参数 |
|---|---|
| `generate_web_image` | `prompt`、`provider`、`allow_fallback`、`reference_images`、`aspect_ratio`、`output_dir`、`filename`、`mode`、`timeout_ms`、`return_preview` |
| `check_web_image_auth` | `provider`：`chatgpt`、`gemini`、`all` |
| `query_web_image_studio` | 通过 `op`、`params` 读取工作室。用 `list_models` 和 `{provider}` 读取网页模型列表，`check_update` 检查新版本 |
| `update_web_image_studio` | 通过 `op`、`params` 操作工作室。`generate` 支持 `count`、`mode` 和 `reasoning`。`logout` 需要指定 `provider`，`update` 更新本程序 |

`generate_web_image` 接受最多 8000 个字符的非空提示词和最多 10 张参考图。路径请用绝对路径。`timeout_ms` 范围为 30000～900000。结果包含文件路径、实际使用的平台、耗时和图片尺寸。默认只返回 JSON，`return_preview: true` 时会尝试附带第一张图的 JPEG 缩略图。

## 环境变量

| 变量 | 作用 |
|---|---|
| `WEB_IMAGE_OUTPUT_DIR` | 默认输出目录 |
| `PROMPT_POLISH` | `1` / `0`，优先于菜单里的设置 |
| `DEFAULT_PROVIDER_ORDER` | 平台顺序，如 `gemini,chatgpt`，优先于菜单里的设置 |
| `DISABLED_PROVIDERS` | 自动模式不使用的平台，如 `gemini`，优先于工作室里的设置 |
| `QUOTA_COOLDOWN_MINUTES` | 自动模式下调低该平台优先级的分钟数，默认 20，`0` 关闭 |
| `PROXY_SERVER` | 如 `http://127.0.0.1:7890`；不设置时使用系统代理 |
| `BROWSER_PATH` / `BROWSER_CHANNEL` | 指定浏览器程序路径，或指定 `msedge`、`chrome`、`brave`。Beta、Dev 等其他版本请用程序路径 |
| `BROWSER_VISIBILITY` | `headless`（默认）、`offscreen`、`minimized`、`visible` |
| `CHATGPT_VISIBILITY` / `GEMINI_VISIBILITY` | 只对某个平台设置显示模式 |
| `SHOW_BROWSER` | `1` 时显示浏览器窗口（调试用） |
| `BROWSER_CDP_URL` | 连接你自己开启了远程调试的浏览器。请使用专用资料并在那个浏览器里手动登录。状态输出隐藏 URL 中的凭据、路径和查询参数 |
| `BROWSER_IDLE_MS` | 空闲多久后关闭后台浏览器，默认 300000 |
| `WIB_SERIAL` | `1` 时所有任务严格排队 |
| `WIB_SELECTORS` | 自定义选择器 JSON 文件。按平台校验字段、超时和正则表达式。MCP 客户端重启后加载修改 |
| `WIB_UPDATE_URL` | 检查和安装新版本使用的 ZIP 地址（镜像或自己的 fork），用 git 安装时无效 |
| `WIB_UPDATE_CHECK` | `0` 时不自动检查新版本，仍可手动检查 |
| `WIB_DEBUG` / `LOG_LEVEL` | `1` 时成功也保存调试文件 / `debug` `info` `warn` `error` |

## 错误码

| 错误码 | 含义与处理 |
|---|---|
| `AUTH_REQUIRED` / `ALL_AUTH_REQUIRED` | 未登录或登录过期：菜单 →「登录账号」 |
| `CAPTCHA_REQUIRED` | 需要人机验证：菜单 →「登录账号」，在窗口里手动完成 |
| `QUOTA_EXCEEDED` / `ALL_QUOTAS_EXCEEDED` | 额度用完，按提示的时间再试 |
| `ALL_PROVIDERS_UNAVAILABLE` | 两个平台都不可用，查看逐个平台列出的原因，可能都需要人机验证 |
| `REFUSED` | 平台拒绝了提示词（内容政策） |
| `TIMEOUT` | 等待超时；图可能仍在生成，先到网页历史里看看 |
| `PAGE_NOT_READY` | 网页加载太慢，模型选择按钮没有出现；再试一次，仍失败时检查网络或代理 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` / `UPLOAD_FAILED` | 找不到输入框、提交失败、参考图上传失败，多半是网站改版 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 没找到图片或保存失败。先检查输出目录与网页对话记录，避免重复生成 |
| `BROWSER_BUSY` | 登录窗口占用资料、浏览器关闭超时或运行中的任务需要不同显示模式。关闭登录窗口或等其他任务完成后再试 |
| `BROWSER_NOT_FOUND` | 没有找到 Edge / Chrome / Brave |
| `INTERRUPTED` | 工作室服务中途退出，任务没有完成。先到网页历史里看看，再决定是否重试 |
| `INVALID_INPUT` / `INTERNAL_ERROR` | 参数有误 / 其他异常 |

## 常见问题

| 现象 | 处理 |
|---|---|
| 依赖下载失败 | 会自动改用国内镜像重试；仍失败时检查网络或代理，再选「重新安装 / 修复」 |
| 登录后仍显示未登录 | 确认登录完成后关掉了**整个**浏览器窗口，再检查一次 |
| 客户端里看不到工具 | 完全退出并重启客户端（Claude 要从右下角托盘图标退出） |
| Claude 侧栏的页面显示「还没有连上生图工作室」 | 选「接入 AI 客户端」接入 Claude 桌面版，完全退出 Claude 再打开 |
| 检查更新时提示「下载地址打不开」 | 仓库没有公开，或 GitHub 暂时访问不了。网络不通时设置代理，或用 `WIB_UPDATE_URL` 换成镜像地址 |
| 更新提示「安装文件夹里有改动过的文件」 | 用 git 安装时才会出现。先提交或撤销自己的改动，再更新 |
| 关闭了润色，AI 还是自己改写提示词 | 多半是这个客户端没有接入生图工具。只装 DeepSeek Harness 的侧栏插件时，对话里的 AI 没有工具可用，会自己找命令行来跑。选「接入 AI 客户端」，再重启客户端 |
| DeepSeek Harness 对话里显示「图片无法预览」 | 图片已经保存，是 AI 写错了路径（盘符前多了 `/`）。接入后 AI 会直接使用结果里的 `markdown` |
| 几张图几乎一样 | 换个说法，或写清楚想要的不同之处。同一段提示词、同一张参考图画出来本来就很像 |
| DeepSeek Harness 左侧栏没有「生图工作室」 | 完全退出 DeepSeek Harness 再打开；仍没有时，再选一次「接入 AI 客户端」，它会检查并修好插件 |
| 浏览器里的工作室显示「这个页面已经过期」 | 从菜单重新打开。页面地址只能用一次，不能收藏成书签 |
| 安装时提示 `destination path '$HOME\web-image-bridge;' already exists` | 旧版的安装命令只能在 PowerShell 里用，在「命令提示符」里会建出一个名字不对的文件夹。换用现在 [README](../README.md#一键部署) 里的命令，两种终端都能用，它会清理那个文件夹 |
| 移动了安装文件夹 | 在新位置运行 `install.bat`，选「重新安装 / 修复」 |
| 客户端提示工具超时 | 图片通常仍会保存，先看输出目录再重试 |
| 一直用 Gemini 而不是 ChatGPT | 看结果里的 `fallbackReason`；想立即重试用 `-P chatgpt` |
| 某个平台反复要求人机验证 | 先手动登录一次；仍出现时设置 `CHATGPT_VISIBILITY=offscreen`（或 `GEMINI_…`） |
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

`npm test` 使用模拟对象和临时文件。`smoke:mcp` 验证标准输入输出协议和参数校验。`smoke:browser` 需要已安装的 Chromium 系浏览器，在临时独立资料中访问本地模拟页面，验证并发、自动切换、下载、缩略图、工作室、按钮的加载动画和关停。它不会向真实平台提交生成请求。要检查实际账号登录状态，单独运行 `npm run smoke:mcp -- --auth`。

发布时先更新版本号，把新增文件加入 Git，再运行 `node scripts/stamp-release.mjs` 并一并提交 `scripts/release.sha256`。脚本按 Git 跟踪的文件计算发布目录摘要。卸载时如有文件新增、缺少或内容变化，整个源码目录都会保留。

macOS 可以在克隆后运行 `node scripts/setup.mjs` 使用同一个菜单，尚未实测。代码结构和约定见 [AGENTS.md](../AGENTS.md)。
