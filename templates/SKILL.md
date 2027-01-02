---
name: web-image-bridge
description: 用用户自己登录的 ChatGPT / Gemini / Flow / Muse 网页版生成或修改图片，用 Flow、Muse 或 Gemini 生成视频（web-image-bridge MCP：generate_web_image、generate_web_video、get_media_task、check_web_image_auth），文件保存到本地；也用来打开「生图工作室」、在素材库里找图、把工作室放到 Claude 侧栏。当用户说 生图、画一张、出图、做海报、做 logo、配图、封面、插画、分镜、改图、换背景、换风格、生成视频、做一段视频、让图片动起来、续写视频、生图工作室、素材库，或 create / draw / render / edit an image, poster, logo, illustration, cover、generate / animate / extend a video 时使用。
---

# Web Image Bridge 图片和视频工作流

`web-image-bridge` MCP Server 在用户本机的浏览器里驱动**已登录**的 ChatGPT（chatgpt.com/images）、Gemini（gemini.google.com/image）、
Flow（flow.google.com）和 Muse（muse.ai），把图片和视频保存到本地磁盘，返回绝对路径。优先获取原图，必要时可能截取页面上的图片元素。
消耗用户的网页账号额度。图片都不用积分，**只有 Flow 的视频会用掉 Google 账号的积分**，先读第 5 节再调用。

## 工具

| 工具 | 用途 |
|---|---|
| `generate_web_image` | 生成或修改图片 |
| `generate_web_video` | 生成视频，见第 5 节 |
| `get_media_task` | 继续等待或取回视频，不会重新提交，也不会再扣积分 |
| `cancel_media_task` | 停止等待视频 |
| `check_web_image_auth`（`check_media_auth` 相同） | 检查登录，登录了 Flow 时还有剩余积分 |
| `query_web_image_studio`（只读）、`update_web_image_studio` | 主要给「生图工作室」页面用，对话里怎么用见第 7 节 |

在 ChatGPT 桌面版的 Codex 本地会话、Antigravity、Kimi Code 和 Claude Code 中，查找 `web-image-bridge` 服务提供的同名工具。客户端可能会添加前缀，请按实际工具列表里的名称调用。

在 DeepSeek Harness 里，工具名前面多了 `mcp__web-image-bridge__`，例如 `mcp__web-image-bridge__generate_web_image`。

`generate_web_image` 参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `provider` | | **默认省略**（= `auto`，自动选平台）；只有用户点名，或用户明确要求只有 Flow 才能做的事时，才传 `chatgpt` \| `gemini` \| `flow` \| `muse`，见第 3 节 |
| `allow_fallback` | | 省略时按用户的设置（初始为开启）：首选平台未登录 / 无额度 / 要求人机验证时自动换下一个平台；用户说「只用某平台」时传 `false` |
| `prompt` | ✔ | 非空提示词，最多 8000 个字符，会原样发给网页。润色开启时是你扩写好的描述，关闭时是用户这次的原话，见第 2 节 |
| `output_dir` | | 保存目录，**绝对路径**；不传则用默认目录 |
| `filename` | | 有意义的文件名，不含后缀，多图自动加 `_2`、`_3` |
| `reference_images` | | 参考图的**本地绝对路径**，最多 10 张，Flow 最多 14 张。文件头须能识别为图片。只在用户要求改图或参考某张图时才传 |
| `aspect_ratio` | | `1:1`、`16:9`、`9:16`、`4:3`、`3:4` 等。Flow 另有 `21:9`、`3:2`、`2:3`、`4:5`、`5:4`、`4:1`、`1:4`、`8:1`、`1:8` |
| `mode` | | ChatGPT 或 Gemini 网页菜单里的模型名称。ChatGPT 也接受 `instant` / `thinking`。省略时使用渠道默认模型。Flow 用 `model`，Muse 没有可选的模型 |
| `model` | | 只有 Flow：`nano-banana-3`、`nano-banana-2.1`、`nano-banana-2-lite`。用户点名时才传。省略时使用 Flow 的默认生图模型，初始为 Nano Banana 3 |
| `resolution` | | 只有 Flow，用户明确要求时才传：`1k`（默认）、`2k`、`4k`、`8k`。`2k` 不用积分；`4k` 和 `8k` 没有免费档时，保存现有最大的，并在 `notes` 里说明 |
| `count` | | 只有 Flow：一次 1～4 张，默认 1。用户明确要多张时才传 |
| `timeout_ms` | | 单个平台等待出图的时间，默认 240000，可设 30000～900000 毫秒。排队、上传和下载另计 |
| `return_preview` | | `true` 时附带 ≤512px 缩略图（几十 KB）；默认只返回路径 |

成功时返回 JSON：`markdown`（现成的图片写法）、`actualProvider`（实际出图的平台，`provider` 同值）、`attemptedProviders`、`savedFiles`（绝对路径）、`durationMs`、`notes`、
`images`（宽、高、字节数，其中无法识别的尺寸为 `null`），发生过切换时还有 `fallbackReason`，没能存下原图时还有 `warning`（要转告用户）。默认后台运行。

## 1. 何时触发

- 用户要一张新图：插画、照片感图片、海报、logo、封面、头像、表情、分镜、产品图、概念图。
- 用户要改一张已有图片：换背景、换风格、加/删元素、扩图、修字（必须有本地文件路径）。
- 用户要视频：做一段短片、让图片动起来、续写或修改一段视频。用 `generate_web_video`，见第 5 节。没说要视频时一律生图。
- 用户只是讨论图片或视频、要提示词建议而没说要生成时，**不要**调用；先给提示词，问是否生成。

## 2. 提示词润色

润色由**你**来做，网页只会收到成品。先看 `generate_web_image` 工具说明里的「提示词润色」状态（用命令行时看 `status --json` 的 `promptRule`）：

- 写着**已关闭**：跳过本节。把用户这次的原话**一字不改**地作为 `prompt`，不扩写、不翻译、不补画风和细节。用户当面要求润色时除外。
- 写着**已开启**：按本节扩写，只把成品作为 `prompt`。不要把「请扩写」「请润色」这类要求写进去，网页会把它当成提示词。用户当面要求用原话时不扩写。
- 改图时只把修改要求说清楚，并写明没有提到的部分保持不变。

无论开关：每次都按用户**这次**的话来画。用户没有要求时，不要沿用以前的提示词，也不要拿以前的图当参考图，否则几张图会几乎一样。

已开启时，把用户简短的想法扩写成具体、可视化的描述，按这个顺序组织（用户的语言即可，中文可直接用）：

1. **主体**：是谁 / 什么，外观、数量、动作、表情、服装、材质。
2. **场景**：地点、时代、天气、季节、前景与背景元素。
3. **构图与镜头**：景别（特写 / 半身 / 全景）、视角（平视 / 俯拍 / 仰拍）、焦段与景深、主体位置。
4. **光线**：时间段、光源方向与质感（逆光、柔光、霓虹、体积光）、整体氛围。
5. **材质与细节**：表面质感、纹理、关键细节。
6. **风格**：媒介与流派（摄影、水彩、厚涂、3D 渲染、扁平插画、胶片质感），色彩倾向。
7. **画面文字**：需要出现的文字用引号**逐字**写出，并说明字体气质与位置。

规则：

- 保留用户的核心意图和所有明确要求，不擅自改主题；不添加用户没要的品牌标识、真实人物肖像或水印。
- 画幅用 `aspect_ratio` 参数传，不要只写在提示词里。
- 一次只描述一个画面；要多张不同画面就分多次调用。

示例：用户说「雨夜街头的橘猫」→

> 一只毛色橘白相间的短毛猫蹲坐在雨夜的老城区街道上，毛发被雨水微微打湿，抬头望向镜头；身后是湿漉漉的石板路和闪烁的红蓝霓虹招牌，
> 路面倒映出霓虹光斑；低机位平视，浅景深，背景虚化成光斑；冷暖对比的霓虹侧光与轻微体积雾；电影剧照质感，35mm 胶片颗粒，色调偏青橙。

配合 `aspect_ratio: "16:9"`。

## 3. 选择平台

**默认省略 `provider`。** 用哪个渠道由用户在工作室里决定，现在选的是哪个，写在 `generate_web_image` 和 `generate_web_video` 的说明里。用户没有指定时，图片按 ChatGPT、Gemini、Flow、Muse 的顺序（Flow 和 Muse 要用户登录过才会用到）。只有额度用完、未登录或需要人机验证等账号暂时不能用的情况才会换平台。自动模式会把近期用完额度的平台排在后面，必要时仍会尝试。指定平台后优先尝试该平台。不要为了选平台先调用 `check_web_image_auth`，也不要按题材自行指定平台。

**不要自己换渠道。** 某个渠道慢、超时或出错时，把情况告诉用户，先问用户要不要换。用户没有说以后都换时，下一次仍然省略 `provider`。

有些要求只有 Flow 能做到。**用户自己明确要求**时才传 `provider: "flow"`，同样不用积分；不要自己决定要 2K 或多张：

- 要 2K 原图：`resolution: "2k"`
- 一次出 2～4 张：`count`
- 参考图有 11～14 张
- `4:1`、`1:4`、`8:1`、`1:8` 这类特殊比例

切换时提示词和参考图会发往其他平台。用户限制接收方时，请指定平台并传 `allow_fallback: false`。

| 用户说法 | `provider` | `allow_fallback` |
|---|---|---|
| 没提平台 | 省略 | 省略 |
| 「用 Gemini / Nano Banana」 | `gemini` | 省略 |
| 「用 ChatGPT / GPT」 | `chatgpt` | 省略 |
| 「用 Flow」，或者用户明确要 2K、一次多张、10 张以上参考图、特殊比例 | `flow` | 省略 |
| 「用 Muse」 | `muse` | 省略 |
| 「只用 X，不要换」 | 对应平台 | `false` |
| 「每个平台各出一版」 | 每个平台调用一次 | `false` |

同一平台的多次调用会自动排队，不同平台可以同时进行。

**切换后要告知用户**：结果里有 `fallbackReason` 时，在回复里顺带说一句，例如「ChatGPT 当前额度已用完，这张是自动切换到 Gemini 生成的」。

## 4. 调用规范

- 用户提到保存位置或当前项目时，传 `output_dir`（绝对路径）；给一个有意义的 `filename`，例如 `cat-neon-rain`、`coffee-logo-v2`。
- 修改已有图片：把原图的本地绝对路径放进 `reference_images`，提示词写清「保留什么、改什么」，例如「保留人物的脸和服装，把背景换成夜晚的城市天际线」。
- 每次调用 30 秒～4 分钟。等待结果，**不要**因为慢而重复发起同一请求。唯一的例外：客户端自己等到超时，没有收到 `generate_web_image` 的任何结果。这时图片还在画，用**完全相同的参数**再调用一次，一般会接着等那一张，不会多画。收到 `[TIMEOUT]` 等错误时不算。
- 完成后把结果里的 `markdown` **原样**放进回复，图片就会直接显示；再写上保存的绝对路径（以及尺寸）。不要自己拼图片地址：盘符前加 `/`（`/D:/…`）或用反斜杠都会显示「图片无法预览」。
- 只有客户端显示不了本地图片时才用 `return_preview: true`。
- 调用前不必每次 `check_web_image_auth`；只在第一次使用、或上次报登录相关错误后检查。
- 每个平台使用自己的专用浏览器，登录互不影响：用 Google 登录 ChatGPT 不等于登录了 Gemini。从 0.9 或更早的版本升级后，之前登录过的 Gemini 和 Muse 需要用户重新登录一次，在工作室点「登录」或执行 `login -P gemini`。Flow 和 Muse 是可选的，没有登录不影响生图，不要主动要求用户登录它们。

## 5. 生成视频

只在用户要视频时调用 `generate_web_video`。视频由 Flow（flow.google.com）、Muse（muse.ai）或 Gemini（gemini.google.com/videos）生成，用户登录其中一个就能用。
省略 `provider` 时，使用用户设置的视频默认渠道；没有设置时，按 Flow、Muse、Gemini 的顺序用第一个登录过的。续写或修改一段视频时用 Muse 或 Gemini。

### 积分

只有 Flow 的视频会用掉 Google 账号的积分。下面是 2026 年 12 月的价格，提交前程序会读网页上的实时报价，超过上限（默认每次 30）就不提交。

| 想要什么 | 怎么传 | 积分 |
|---|---|---|
| 先看效果的草稿 | `resolution: "360p"`（自动用 `omni-flash-1.2`） | 每秒 1 积分，4 秒是 4 积分 |
| 720p 成片，4～8 秒 | 默认设置，时长传 4、6 或 8（优先用 `veo-3.1-lite`） | 一段 10 积分 |
| 720p，其他时长 | 只传 `duration_seconds`（自动用 `omni-flash-1.2`） | 每秒 3 积分 |
| 1080p | `resolution: "1080p"` | 和 720p 相同，做好后免费放大 |

- 有的账号里 `veo-3.1-lite` 只能做 8 秒，这时 4 秒和 6 秒的 720p 会改用 `omni-flash-1.2`，按秒计算。
- 360p 的草稿以后可以在网页的项目里免费放大到 720p，不能到 1080p。用户要 1080p 时，一开始就传 `resolution: "1080p"`。
- **不要自己把 `count` 调到 1 以上，也不要自己选 11～15 秒的时长**，用户明确要求时才用。`4k` 要 Google AI Ultra，并且另外扣积分，同样只在用户明确要求时才用。
- 要连续做多个镜头，或积分可能超过上限时，先传 `dry_run: true` 查报价（不提交，不扣积分），把每段和合计的积分告诉用户，**用户同意后再提交**。
- `max_credits` 只能把这一次的上限调得更低。要调高，请用户自己改环境变量 `FLOW_MAX_CREDITS_PER_CALL`，不要替用户改。
- 结果里的 `charged` 说明积分扣了没有：`no` 没有扣，`yes` 已经扣，`maybe` 可能已经扣。**是 `yes` 或 `maybe` 时，绝对不要再提交一次，也不要换渠道重做**，只能用 `get_media_task` 取回。
- 完成后顺带告诉用户用了多少积分（`estimatedCredits`）。

### 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `prompt` | ✔ | 和生图一样按第 2 节的润色状态来：已关闭时用用户的原话，已开启时用你扩写好的描述 |
| `provider` | | **默认省略**（= `auto`）；只有用户点名时才传 `flow` \| `muse` \| `gemini` |
| `reference_files` | | 图片、MP4 或 MOV 的**本地绝对路径**，最多 10 个。图片会动起来，视频会被续写或修改。Gemini 最多用 5 张图片和 1 段视频。Flow 只能用图片：一张当作首帧，多张是要出现在画面里的人和物 |
| `duration_seconds` | | 整数。Flow 3～15，默认 8；Muse 4～30，用户没说就省略；Gemini 不能指定，总是自己决定（约 10 秒） |
| `aspect_ratio` | | `16:9`（默认）、`9:16`、`1:1`、`4:3`、`3:4`、`21:9`。Flow 和 Gemini 只有 `16:9` 和 `9:16`，Gemini 有参考视频时跟随它 |
| `resolution` | | 只有 Flow：`360p`、`720p`（默认）、`1080p`、`4k` |
| `model` | | 只有 Flow：`omni-flash-1.2`、`veo-3.1-lite`。一般省略，会按清晰度和时长选合适的 |
| `first_frame` / `last_frame` | | 只有 Flow：首帧、尾帧图片的绝对路径。尾帧要和首帧一起用 |
| `mode` | | 只有 Flow，一般省略：`t2v` 只用文字，`frames` 首尾帧，`ingredients` 参考图里的人和物。只有一张参考图、又不想当首帧时，传 `ingredients` |
| `count` | | 只有 Flow：一次 1～4 个，默认 1，每个都要扣积分 |
| `dry_run` / `max_credits` | | 只查报价不提交 / 这一次最多用多少积分 |
| `idempotency_key` | | 同一个值绝不会生成第二个视频。批量做镜头时，给每个镜头起一个固定的名字，例如 `trailer-shot-3` |
| `project_url` | | 只有 Flow：放进哪个项目，省略则用常驻项目 |
| `wait_seconds` | | 这次调用最多等几秒，默认 35，上限 45 |
| `output_dir` / `filename` / `return_preview` | | 和生图一样，`return_preview` 附带的是一张截图 |
| `timeout_ms` | | 提交后等待视频的总毫秒数，默认 900000，Gemini 1200000，可设 60000～1800000。排队、上传和下载另计 |

### 用法

- 润色已开启时，除了画面，还要写清三件事：动作怎样发展、镜头怎样移动、有什么声音。一段视频只写一个连贯的镜头。
- 有参考文件时，只说清怎样动起来或怎样修改，并写明没有提到的部分保持不变。
- 时长和比例用参数传，不要写在提示词里。
- **收到 `status: "running"` 时**，立刻调用 `get_media_task`（`job_id` 原样填）继续等，直到 `done`。不要重新调用 `generate_web_video`，不要改用命令行，也不要让用户自己去等。
- Flow 的任务在客户端重启后也能取回：没有 `job_id` 时传 `project_url`，或者两个都不传，看最近 10 个任务。Muse 和 Gemini 的任务只在客户端重启前有效，重启后先检查素材库和输出目录，避免重复生成。
- 用户要求取消时用 `cancel_media_task`。已经提交的 Flow 视频会在云端继续生成，用掉的积分**不会因为取消而退回**，要告诉用户。
- `status` 是 `done` 时，把 `markdown`（打开文件的链接）**原样**放进回复，写上保存的绝对路径和时长。聊天里一般不能直接播放视频。结果里有 `notes` 时，把没有照办的要求（比如 Gemini 不能指定时长）告诉用户。
- 一般要 1～5 分钟，Gemini 忙的时候可能要十几分钟。多段视频分别调用，会自动排队。等视频时可以照常生图，两者互不影响。
- 报 `AUTH_REQUIRED` 时，把错误里的 `login` 命令交给用户，不要改成生图来代替。
- 只有一种情况会自动换渠道：Flow 因为未登录、额度用完、人机验证这类原因做不了，而且明确没有扣积分，这时改用登录过的 Muse 或 Gemini，结果里有 `fallbackReason`，要告诉用户。
- 其他失败都停下来，不要自己换渠道重做：把原因告诉用户，问要不要改用另一个渠道。

## 6. 异常恢复

错误以 `[错误码] 中文原因` 开头，并附「恢复方法」和调试目录。Flow 的视频还有一行「积分：…」，写着**已经扣除**或**可能已经扣除**时，不要重新提交。按下表处理：

| 错误码 | 处理 |
|---|---|
| `ALL_QUOTAS_EXCEEDED` | **停止重试**，也不要换平台再试。把各个账号的额度状态和恢复时间直接转告用户，等用户决定何时再来。 |
| `ALL_AUTH_REQUIRED` | **停止重试。** 所有平台都没登录：把错误里的 `login` 命令原样交给用户，至少登录一个。 |
| `ALL_PROVIDERS_UNAVAILABLE` | **停止重试。** 转告各平台状态和对应的 `login` 命令。也可能都需要人机验证。 |
| `RECAPTCHA_UNUSUAL_ACTIVITY` / `FLOW_PAUSED` | **停止向 Flow 提交图片和视频。** 前者是网页报告异常活动，后者是本机拦下了后续任务。不要重试、擅自提前恢复或把参考图转交其他渠道。已提交的视频仍可用 `get_media_task` 取回。告诉用户本机 1 分钟后自动恢复，不用操作。恢复不会重发旧任务，由用户决定是否重新发起，不要自己定时重试。再次被拦下时，请用户停用一段时间，检查 VPN、代理和扩展，并手动确认 Flow 网页正常。 |
| `CREDIT_CAP_EXCEEDED` | **不要重试。** 要用的积分超过上限，或者读不到报价，没有提交也没有扣积分。告诉用户要多少、上限是多少，建议缩短时长或改用 `360p`。上限只能由用户自己调高。 |
| `INSUFFICIENT_CREDITS` | **不要重试。** 账号的积分不够，没有提交。建议更省积分的设置，或问用户要不要改用 Muse、Gemini。 |
| `SELECTOR_DRIFT` / `AGENT_UI_UNSUPPORTED` | **不要重试。** Flow 的网页改版了，或者项目里只有 Agent 界面。把恢复方法里的命令转告用户。 |
| `PEAK_HOURS_RESTRICTED` / `REGION_UNSUPPORTED` / `FEATURE_UNAVAILABLE` | **不要重试。** Flow 在高峰时段不让没有会员的账号使用、所在地区不能用，或者账号没有所选的模型和功能。转告原因，问用户要不要换设置或渠道。 |
| `QUOTA_EXCEEDED` | 只在 `allow_fallback: false` 或生成视频时出现。**不要重试**；告诉用户额度已用完和恢复时间。问用户是否改用其他平台（生成视频时，是另一个视频渠道）。 |
| `AUTH_REQUIRED` | **停止重试。** 把错误里的 `login` 命令原样交给用户，请用户在终端运行，在弹出的窗口中手动登录后关闭窗口，再告诉你继续。绝不索要密码。 |
| `CAPTCHA_REQUIRED` | **停止重试。** 同上：请用户运行 `login` 命令，在窗口中手动完成人机验证后关闭窗口。不要尝试自动处理验证。 |
| `TIMEOUT` | 网站可能仍在生成。恢复方法里有 `get_media_task` 时，过一会儿用它取回，不要重新提交。没有时先请用户看一下输出目录，再决定是否重试（可加大 `timeout_ms`）。不要自己改用其他渠道。 |
| `PAGE_NOT_READY` | 网页没加载完，重试一次；仍失败就告诉用户检查网络或代理。用 Gemini 生成视频时出现，也可能是账号还不能做视频：按 Google 的说明，个人账号要有 Google AI 会员。 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` | 重试一次；仍失败就把恢复方法转告用户（可能网站改版）。 |
| `RESTART_REQUIRED` | **停止重试。** 生图工具更新后客户端还没有重启，读不到登录。请用户完全退出客户端再打开（Claude 要从右下角托盘图标退出），不要让用户重新登录。结果的 `fallbackReason` 里提到「还没有重启」时，也这样转告。 |
| `UPLOAD_FAILED` | 重试一次（提示词还没有发送，不会重复生成）。仍失败时检查参考文件的路径和大小（Muse 要求图片不超过 25 MB，视频不超过 100 MB）；把错误里的可见窗口命令转告用户。 |
| `REFUSED` | 说明被拒原因（用 Muse 或生成视频时，错误里有它的原话），提供符合政策的改写方案；不要试图绕过平台政策。Gemini 生成视频时偶尔会无故拒绝，内容没有问题时可以问用户要不要再试一次。用视频当参考时一直被拒，可能是所在地区还不支持，建议改用图片或 Muse。 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 恢复方法里有 `get_media_task` 时，用它再取一次，不要重新提交。Flow 的视频报 `NO_IMAGES` 且没有这一项时，视频已确定没有生成：把项目地址转告用户，由用户确认后决定要不要重做。其他情况先检查输出目录和网页对话记录，避免重复生成。Muse 用一句反问代替了结果时，把问题转告用户，把答案写进提示词再试。保存失败时可从对话记录手动下载。 |
| `BROWSER_BUSY` | 关闭登录窗口或等待其他任务、浏览器关停完成后再试。主动执行 `stop` 会中断其他任务。 |
| `BROWSER_NOT_FOUND` | 检查 Edge、Chrome 或 Brave 的安装位置和 `BROWSER_PATH`。 |
| `INVALID_INPUT` | 修正参数（路径必须是存在的绝对路径）后重试。提示渠道**已停用**时不要重试，也不要替用户启用。告诉用户到工作室的「设置 → 渠道管理」里打开对应的图片或视频开关并保存。生图时可以问用户要不要换一个已启用的渠道。 |
| `INTERNAL_ERROR` | 重试一次；仍失败就把恢复方法里的 `status --check` 命令转告用户。 |

客户端提示调用超时时，生成通常仍在后台完成并保存到输出目录。图片按第 4 节的例外再调用一次。视频先检查目录，避免重复生成。Flow 的视频用不带参数的 `get_media_task` 找到任务再取回。

## 7. 生图工作室

用户本机的「生图工作室」有图片工作台、视频工作台、素材库、收藏和设置。图片工作台支持 ChatGPT、Gemini 和 Flow 选择模型，前两者还可选推理强度。同批最多并行生成 4 张。视频工作台指定 Flow 时可选视频模型。对话里仍然用 `generate_web_image` 和 `generate_web_video`，结果会自动出现在素材库里。

| 用户说法 | 做法 |
|---|---|
| 「打开生图工作室」「打开素材库」 | `update_web_image_studio`：`op: "open"`，`params: {"target": "studio"}`，会在浏览器里打开 |
| 「找一下之前那张海报」「用上次的猫接着改」 | `query_web_image_studio`：`op: "list_images"`，`params: {"query": "猫"}`；把返回的 `path` 放进 `reference_images`（做视频时放进 `reference_files`） |
| 「找一下上次的视频」「播放刚才的视频」 | `query_web_image_studio`：`op: "list_images"`，`params: {"filter": "video"}`；要播放时再用 `update_web_image_studio`：`op: "open"`，`params: {"target": "player", "id": "…"}`，会用电脑上的播放器打开 |
| 「把这几张收藏」「打上标签」 | `update_web_image_studio`：`op: "update_images"`，`params: {"ids": ["…"], "favorite": true}` 或 `{"ids": ["…"], "addTags": ["海报"]}` |
| 「有没有新版本」「更新生图工具」 | 先用 `query_web_image_studio`：`op: "check_update"`。有新版本且用户要更新时，用 `update_web_image_studio`：`op: "update"`，再用 `op: "state"` 看 `update` 里的进度（`step` 进行中、`done` 完成、`failed` 失败原因）。完成后提醒用户重启客户端 |
| 「以后默认用 Gemini」「以后视频都用 Gemini」「关掉润色」 | `update_web_image_studio`：`op: "save_settings"`，`params: {"preferredProvider": "gemini"}`（图片）、`{"preferredVideoProvider": "gemini"}`（视频，可用 `flow`、`muse`、`gemini`）或 `{"promptPolish": false}`。两个默认渠道都可以用 `"auto"` 恢复自动 |
| 「以后用 Gemini 生图时默认用这个模型」 | 先用 `list_models` 核对名称。仅在用户要求更改默认值时调用 `update_web_image_studio`，传 `op: "save_settings"` 和 `params: {"imageModels":{"gemini":"模型名称"}}`。支持 `chatgpt`、`gemini` 和 `flow`。设为 `null` 时，前两者跟随网页，Flow 恢复 Nano Banana 3 |
| 「查看 Gemini 可用模型」 | 调用 `query_web_image_studio`，传 `op: "list_models"` 和 `params: {"provider": "gemini"}`。Flow 返回支持的图片模型 ID，Muse 没有可选的模型 |
| 「退出工作室的 ChatGPT 登录」 | 仅在明确要求退出指定渠道时调用 `update_web_image_studio`，传 `op: "logout"` 和 `params: {"provider": "chatgpt"}`。只退出这个渠道，其他渠道保持登录 |
| 「把生图工作室放到侧栏」「更新侧栏里的生图工作室」 | ChatGPT 桌面版、Antigravity App 和 DeepSeek Harness 在安装时自动接入。缺少入口时，运行「接入 AI 客户端」并重启。Claude 桌面版按下面的步骤固定。其他客户端可在浏览器打开工作室 |

删除图片或视频（`delete_images`）会把文件移到回收站，必须先征得用户同意。

**放到 Claude 侧栏**（需要 Claude 桌面版 Code 页里的 artifact 工具；没有这些工具时，请用户到 Code 页新建会话再说一次）：

1. 使用安装目录里的 `dist/ui/claude.html`，完整路径写在 web-image-bridge 的 MCP 说明里。原样使用，不要改写，也不要另做一个页面。
2. 从这个文件创建用户的私有页面，标题「生图工作室」。已经有这个页面时更新它，不要再建一个。
3. 给页面声明 `mcp` 能力：`{"servers": [{"server": "host:web-image-bridge", "tools": ["query_web_image_studio", "update_web_image_studio"]}]}`。
4. 固定到侧栏，并告诉用户：第一次生成或改动内容时 Claude 会问是否允许；页面显示「还没有连上」时，完全退出 Claude 再打开。
