---
name: web-image-bridge
description: 用用户自己订阅并登录的 Gemini / ChatGPT 网页版生成或修改图片（web-image-bridge MCP：generate_web_image、check_web_image_auth），原图保存到本地；也用来打开「生图工作室」、在素材库里找图、把工作室放到 Claude 侧栏。当用户说 生图、画一张、出图、做海报、做 logo、配图、封面、插画、分镜、改图、换背景、换风格、生图工作室、素材库，或 create / draw / render / edit an image, poster, logo, illustration, cover 时使用。
---

# Web Image Bridge 生图工作流

`web-image-bridge` MCP Server 在用户本机的浏览器里驱动**已登录**的 Gemini（gemini.google.com/image）与
ChatGPT（chatgpt.com/images），把图片保存到本地磁盘，返回绝对路径。优先获取原图，必要时可能截取页面上的图片元素。消耗用户的网页账号额度。

## 工具

| 客户端 | 生图 | 检查登录 |
|---|---|---|
| Claude Desktop | `generate_web_image` | `check_web_image_auth` |
| DeepSeek Harness | `mcp__web-image-bridge__generate_web_image` | `mcp__web-image-bridge__check_web_image_auth` |

另外两个工具 `query_web_image_studio`（只读）和 `update_web_image_studio` 主要给「生图工作室」页面用，对话里怎么用见第 6 节。

`generate_web_image` 参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `provider` | | **默认省略**（= `auto`，自动选平台）；只有用户点名时才传 `chatgpt` \| `gemini` |
| `allow_fallback` | | 省略时按用户的设置（初始为开启）：首选平台未登录 / 无额度 / 要求人机验证时自动换另一个平台；用户说「只用某平台」时传 `false` |
| `prompt` | ✔ | 非空提示词，最多 8000 个字符，会原样发给网页。润色开启时是你扩写好的描述，关闭时是用户这次的原话，见第 2 节 |
| `output_dir` | | 保存目录，**绝对路径**；不传则用默认目录 |
| `filename` | | 有意义的文件名，不含后缀，多图自动加 `_2`、`_3` |
| `reference_images` | | 最多 10 张参考图的**本地绝对路径**，文件头须能识别为图片。只在用户要求改图或参考某张图时才传 |
| `aspect_ratio` | | `1:1`、`16:9`、`9:16`、`4:3`、`3:4` 等 |
| `mode` | | ChatGPT：`instant` / `thinking`；Gemini：模型菜单里的选项文字 |
| `timeout_ms` | | 单个平台等待出图的时间，默认 240000，可设 30000～900000 毫秒。排队、上传和下载另计 |
| `return_preview` | | `true` 时附带 ≤512px 缩略图（几十 KB）；默认只返回路径 |

成功时返回 JSON：`markdown`（现成的图片写法）、`actualProvider`（实际出图的平台，`provider` 同值）、`attemptedProviders`、`savedFiles`（绝对路径）、`durationMs`、`notes`、
`images`（宽、高、字节数，其中无法识别的尺寸为 `null`），发生过切换时还有 `fallbackReason`。默认后台运行。

## 1. 何时触发

- 用户要一张新图：插画、照片感图片、海报、logo、封面、头像、表情、分镜、产品图、概念图。
- 用户要改一张已有图片：换背景、换风格、加/删元素、扩图、修字（必须有本地文件路径）。
- 用户只是讨论图片、要提示词建议而没说要出图时，**不要**调用；先给提示词，问是否生成。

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

**默认省略 `provider`。** 自动路由按用户设置排序，初始默认 ChatGPT 优先。只有额度用完、未登录或需要人机验证才会换平台。自动模式会把近期用完额度的平台排在后面，必要时仍会尝试。指定平台后优先尝试该平台。不要为了选平台先调用 `check_web_image_auth`，也不要按题材自行指定平台。

切换时提示词和参考图会发往另一个平台。用户限制接收方时，请指定平台并传 `allow_fallback: false`。

| 用户说法 | `provider` | `allow_fallback` |
|---|---|---|
| 没提平台 | 省略 | 省略 |
| 「用 Gemini / Nano Banana」 | `gemini` | 省略 |
| 「用 ChatGPT / GPT」 | `chatgpt` | 省略 |
| 「只用 X，不要换」 | 对应平台 | `false` |
| 「两个平台各出一版」 | 分别调用两次，各传一个 | `false` |

同一平台的多次调用会自动排队，不同平台可以同时进行。

**切换后要告知用户**：结果里有 `fallbackReason` 时，在回复里顺带说一句，例如「ChatGPT 当前额度已用完，这张是自动切换到 Gemini 生成的」。

## 4. 调用规范

- 用户提到保存位置或当前项目时，传 `output_dir`（绝对路径）；给一个有意义的 `filename`，例如 `cat-neon-rain`、`coffee-logo-v2`。
- 修改已有图片：把原图的本地绝对路径放进 `reference_images`，提示词写清「保留什么、改什么」，例如「保留人物的脸和服装，把背景换成夜晚的城市天际线」。
- 每次调用 30 秒～4 分钟。等待结果，**不要**因为慢而重复发起同一请求。
- 完成后把结果里的 `markdown` **原样**放进回复，图片就会直接显示；再写上保存的绝对路径（以及尺寸）。不要自己拼图片地址：盘符前加 `/`（`/D:/…`）或用反斜杠都会显示「图片无法预览」。
- 只有客户端显示不了本地图片时才用 `return_preview: true`。
- 调用前不必每次 `check_web_image_auth`；只在第一次使用、或上次报登录相关错误后检查。
- 用户用 Google 登录 ChatGPT 时，专用浏览器不会据此连接 Gemini。0.5.6 起首次使用 Gemini（包括从旧版升级后）需要用户在工作室点 Gemini 的「登录」或执行 `login -P gemini`。未连接时返回 `logged_out`。

## 5. 异常恢复

错误以 `[错误码] 中文原因` 开头，并附「恢复方法」和调试目录。按下表处理：

| 错误码 | 处理 |
|---|---|
| `ALL_QUOTAS_EXCEEDED` | **停止重试**，也不要换平台再试。把两个账号的额度状态和恢复时间直接转告用户，等用户决定何时再来。 |
| `ALL_AUTH_REQUIRED` | **停止重试。** 两个平台都没登录：把错误里的 `login` 命令原样交给用户，至少登录一个。 |
| `ALL_PROVIDERS_UNAVAILABLE` | **停止重试。** 转告各平台状态和对应的 `login` 命令。两个平台也可能都需要人机验证。 |
| `QUOTA_EXCEEDED` | 只在 `allow_fallback: false` 时出现。**不要重试**；告诉用户额度已用完和恢复时间，问是否改用另一个平台。 |
| `AUTH_REQUIRED` | **停止重试。** 把错误里的 `login` 命令原样交给用户，请用户在终端运行，在弹出的窗口中手动登录后关闭窗口，再告诉你继续。绝不索要密码。 |
| `CAPTCHA_REQUIRED` | **停止重试。** 同上：请用户运行 `login` 命令，在窗口中手动完成人机验证后关闭窗口。不要尝试自动处理验证。 |
| `TIMEOUT` | 网站可能仍在生成。先请用户看一下输出目录，再决定是否重试（可加大 `timeout_ms`）。 |
| `PAGE_NOT_READY` | 网页没加载完，重试一次；仍失败就告诉用户检查网络或代理。 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` | 重试一次；仍失败就把恢复方法转告用户（可能网站改版）。 |
| `UPLOAD_FAILED` | 检查参考图路径；把错误里的可见窗口命令转告用户。 |
| `REFUSED` | 说明被拒原因，提供符合政策的改写方案；不要试图绕过平台政策。 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 先检查输出目录和网页对话记录，避免重复生成。保存失败时可从对话记录手动下载。 |
| `BROWSER_BUSY` | 关闭登录窗口或等待其他任务、浏览器关停完成后再试。主动执行 `stop` 会中断其他任务。 |
| `BROWSER_NOT_FOUND` | 检查 Edge、Chrome 或 Brave 的安装位置和 `BROWSER_PATH`。 |
| `INVALID_INPUT` | 修正参数（路径必须是存在的绝对路径）后重试。 |
| `INTERNAL_ERROR` | 重试一次；仍失败就把恢复方法里的 `status --check` 命令转告用户。 |

客户端提示调用超时时，生图通常仍在后台完成并保存到输出目录；先检查目录，避免重复生成。

## 6. 生图工作室

用户本机的「生图工作室」有图片工作台、素材库、收藏和设置。工作台可选模型与推理强度，同批最多并行生成 4 张。对话里生图仍然用 `generate_web_image`，结果会自动出现在素材库里。

| 用户说法 | 做法 |
|---|---|
| 「打开生图工作室」「打开素材库」 | `update_web_image_studio`：`op: "open"`，`params: {"target": "studio"}`，会在浏览器里打开 |
| 「找一下之前那张海报」「用上次的猫接着改」 | `query_web_image_studio`：`op: "list_images"`，`params: {"query": "猫"}`；把返回的 `path` 放进 `reference_images` |
| 「把这几张收藏」「打上标签」 | `update_web_image_studio`：`op: "update_images"`，`params: {"ids": ["…"], "favorite": true}` 或 `{"ids": ["…"], "addTags": ["海报"]}` |
| 「有没有新版本」「更新生图工具」 | 先用 `query_web_image_studio`：`op: "check_update"`。有新版本且用户要更新时，用 `update_web_image_studio`：`op: "update"`，再用 `op: "state"` 看 `update` 里的进度（`step` 进行中、`done` 完成、`failed` 失败原因）。完成后提醒用户重启客户端 |
| 「以后默认用 Gemini」「关掉润色」 | `update_web_image_studio`：`op: "save_settings"`，`params: {"preferredProvider": "gemini"}` 或 `{"promptPolish": false}` |
| 「查看 Gemini 可用模型」 | 调用 `query_web_image_studio`，传 `op: "list_models"` 和 `params: {"provider": "gemini"}` |
| 「退出工作室的 ChatGPT 登录」 | 仅在明确要求退出指定渠道时调用 `update_web_image_studio`，传 `op: "logout"` 和 `params: {"provider": "chatgpt"}`。退出 Gemini 会同时退出工作室专用浏览器里的 Google 账号 |
| 「把生图工作室放到侧栏」「更新侧栏里的生图工作室」 | Claude 桌面版：按下面的步骤做。DeepSeek Harness：请用户在安装菜单里选「接入 AI 客户端」 |

删除图片（`delete_images`）会把文件移到回收站，必须先征得用户同意。

**放到 Claude 侧栏**（需要 Claude 桌面版 Code 页里的 artifact 工具；没有这些工具时，请用户到 Code 页新建会话再说一次）：

1. 使用安装目录里的 `dist/ui/claude.html`，完整路径写在 web-image-bridge 的 MCP 说明里。原样使用，不要改写，也不要另做一个页面。
2. 从这个文件创建用户的私有页面，标题「生图工作室」。已经有这个页面时更新它，不要再建一个。
3. 给页面声明 `mcp` 能力：`{"servers": [{"server": "host:web-image-bridge", "tools": ["query_web_image_studio", "update_web_image_studio"]}]}`。
4. 固定到侧栏，并告诉用户：第一次生图或改动内容时 Claude 会问是否允许；页面显示「还没有连上」时，完全退出 Claude 再打开。
