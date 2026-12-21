---
name: web-image-bridge
description: 用用户自己订阅并登录的 Gemini / ChatGPT 网页版生成或修改图片（web-image-bridge MCP：generate_web_image、check_web_image_auth），原图保存到本地。当用户说 生图、画一张、出图、做海报、做 logo、配图、封面、插画、分镜、改图、换背景、换风格，或 create / draw / render / edit an image, poster, logo, illustration, cover 时使用。
---

# Web Image Bridge 生图工作流

`web-image-bridge` MCP Server 在用户本机的浏览器里驱动**已登录**的 Gemini（gemini.google.com/image）与
ChatGPT（chatgpt.com/images），把原图保存到本地磁盘，返回绝对路径。用的是用户自己的订阅额度，不是 API。

## 工具

| 客户端 | 生图 | 检查登录 |
|---|---|---|
| Claude Desktop | `generate_web_image` | `check_web_image_auth` |
| DeepSeek Harness | `mcp__web-image-bridge__generate_web_image` | `mcp__web-image-bridge__check_web_image_auth` |

`generate_web_image` 参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `provider` | | **默认省略**（= `auto`，自动选平台）；只有用户点名时才传 `chatgpt` \| `gemini` |
| `allow_fallback` | | 默认 `true`：首选平台未登录 / 无额度 / 要求人机验证时自动换另一个平台；用户说「只用某平台」时传 `false` |
| `prompt` | ✔ | 润色后的完整提示词 |
| `output_dir` | | 保存目录，**绝对路径**；不传则用默认目录 |
| `filename` | | 有意义的文件名，不含后缀，多图自动加 `_2`、`_3` |
| `reference_images` | | 参考图 / 待修改图片的**本地绝对路径**数组 |
| `aspect_ratio` | | `1:1`、`16:9`、`9:16`、`4:3`、`3:4` 等 |
| `mode` | | ChatGPT：`instant` / `thinking`；Gemini：模型菜单里的选项文字 |
| `timeout_ms` | | 默认 240000；复杂图可给 360000 |
| `polish_prompt` | | 是否让网页模型先扩写提示词；省略则按用户在部署菜单里的设置。你已按第 2 节扩写过时传 `false` |
| `return_preview` | | `true` 时附带 ≤512px 缩略图（几十 KB）；默认只返回路径 |

成功时返回 JSON：`actualProvider`（实际出图的平台，`provider` 同值）、`attemptedProviders`、`savedFiles`（绝对路径）、`durationMs`、`notes`、
`images`（宽、高、字节数）；发生过切换时还有 `fallbackReason`。全程后台运行，不会弹出浏览器窗口。

## 1. 何时触发

- 用户要一张新图：插画、照片感图片、海报、logo、封面、头像、表情、分镜、产品图、概念图。
- 用户要改一张已有图片：换背景、换风格、加/删元素、扩图、修字（必须有本地文件路径）。
- 用户只是讨论图片、要提示词建议而没说要出图时，**不要**调用；先给提示词，问是否生成。

## 2. 提示词润色

先看 `generate_web_image` 工具说明里的「提示词润色」状态：

- 写着**已关闭**：跳过本节，把用户的原话直接作为 `prompt`（用户当面要求润色时除外）。
- 写着**已开启**，或没有写：按本节扩写，并传 `polish_prompt: false`，避免网页再扩写一次。

把用户简短的想法扩写成具体、可视化的描述，按这个顺序组织（用户的语言即可，中文可直接用）：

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

**默认不要选平台：直接省略 `provider`。** 自动路由会优先用 ChatGPT；只登录了一个账号就用那个；当前平台额度用完、未登录或
出现人机验证时，自动换另一个平台重新生成。不要为了选平台先调用 `check_web_image_auth`，也不要按题材自行指定平台。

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
- 完成后向用户汇报保存的绝对路径（以及尺寸）；只有用户想直接看图时才用 `return_preview: true`。
- 调用前不必每次 `check_web_image_auth`；只在第一次使用、或上次报登录相关错误后检查。

## 5. 异常恢复

错误以 `[错误码] 中文原因` 开头，并附「恢复方法」和调试目录。按下表处理：

| 错误码 | 处理 |
|---|---|
| `ALL_QUOTAS_EXCEEDED` | **停止重试**，也不要换平台再试。把两个账号的额度状态和恢复时间直接转告用户，等用户决定何时再来。 |
| `ALL_AUTH_REQUIRED` | **停止重试。** 两个平台都没登录：把错误里的 `login` 命令原样交给用户，至少登录一个。 |
| `ALL_PROVIDERS_UNAVAILABLE` | **停止重试。** 两个平台各有原因（如一个无额度、一个未登录）：把「各平台状态」转告用户，并给出其中的 `login` 命令。 |
| `QUOTA_EXCEEDED` | 只在 `allow_fallback: false` 时出现。**不要重试**；告诉用户额度已用完和恢复时间，问是否改用另一个平台。 |
| `AUTH_REQUIRED` | **停止重试。** 把错误里的 `login` 命令原样交给用户，请用户在终端运行，在弹出的窗口中手动登录后关闭窗口，再告诉你继续。绝不索要密码。 |
| `CAPTCHA_REQUIRED` | **停止重试。** 同上：请用户运行 `login` 命令，在窗口中手动完成人机验证后关闭窗口。不要尝试自动处理验证。 |
| `TIMEOUT` | 网站可能仍在生成。先请用户看一下输出目录，再决定是否重试（可加大 `timeout_ms`）。 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` | 重试一次；仍失败就把恢复方法转告用户（可能网站改版）。 |
| `UPLOAD_FAILED` | 检查参考图路径；把错误里的可见窗口命令转告用户。 |
| `REFUSED` | 说明被拒原因，提供符合政策的改写方案；不要试图绕过平台政策。 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 重试一次，或换另一个平台。 |
| `BROWSER_BUSY` | 请用户关闭 web-image-bridge 的登录窗口后重试。 |
| `INVALID_INPUT` | 修正参数（路径必须是存在的绝对路径）后重试。 |
| `INTERNAL_ERROR` | 重试一次；仍失败就把恢复方法里的 `status --check` 命令转告用户。 |

客户端提示调用超时时，生图通常仍在后台完成并保存到输出目录；先检查目录，避免重复生成。
