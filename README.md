<div align="center">

<img src="docs/images/logo.webp" width="108" alt="web-image-bridge">

# web-image-bridge

**通过 MCP，为你的 Agent 补齐图片和视频生成能力。**

在当前对话里说出需求，Agent 就能自动判断要生成图片还是视频，并调用 ChatGPT、Gemini、Google Flow 或 Muse。

无需 API Key，生成的素材可自动保存到项目工作区。

[使用方法](#使用方法) · [一键安装](#一键安装) · [手动配置 MCP](docs/reference.md#手动接入-mcp-客户端) · [常见问题](docs/reference.md#常见问题)

</div>

## 使用方法

**先生成一张图**

> 画一幅水彩插画。橘猫坐在窗台上看雨，身旁有一盆绿植和一杯热茶。

**在同一对话里让这张图动起来**

> 把刚才的图做成视频。橘猫轻轻摇着尾巴，雨滴沿着玻璃滑落，镜头保持静止。

<p align="center">
  <img src="docs/images/cat.webp" width="39%" alt="水彩画中的橘猫坐在窗边看雨">
  <img src="docs/images/cat-moves.webp" width="39%" alt="以左图为参考生成的视频片段">
</p>

默认按设置选择平台，也可以直接指定，比如「用 Google Flow 画一张 2K 海报，再用 Gemini 把它做成视频」。

| MCP 工具 | 功能 | 支持的平台 |
|---|---|---|
| `generate_web_image` | 生成、修改图片 | ChatGPT、Gemini、Google Flow、Muse |
| `generate_web_video` | 根据文字或图片生成视频 | Google Flow、Muse、Gemini |
| `generate_web_video` | 修改或续写已有视频 | Muse、Gemini |

**Google Flow 生图不扣积分，生成视频会扣积分。** 登录 Flow 后，自动模式优先用它生成视频，默认每次上限为 30 积分。可以先问「用 Flow 做这段视频要多少积分？只查报价，不要提交」。[查看积分与渠道设置](docs/reference.md#google-flow)

## 一键安装

适用于 **Windows 10 / 11**，需安装 Edge、Chrome 或 Brave。打开 PowerShell 或命令提示符，粘贴以下命令并回车。

```powershell
cmd /c "cd /d %USERPROFILE% & (where git >nul 2>nul || winget install -e --id Git.Git --source winget) & set PATH=%PATH%;%ProgramFiles%\Git\cmd& (if exist web-image-bridge\.git (git -C web-image-bridge pull --ff-only) else git clone https://github.com/Skinbear/web-image-bridge.git) & web-image-bridge\install.bat install"
```

也可在 [Releases](https://github.com/Skinbear/web-image-bridge/releases/latest) 下载 `web-image-bridge-版本号.zip`，解压后双击 `install.bat`，选择「一键安装」。

安装程序会为检测到的客户端自动配置 MCP，支持 ChatGPT 桌面版（Codex 本地会话）、Antigravity、Kimi Code、Claude 桌面版、Claude Code 和 DeepSeek Harness。其他支持本地 MCP 的客户端可[手动接入](docs/reference.md#手动接入-mcp-客户端)。

ChatGPT 桌面版、Antigravity App 和 DeepSeek Harness 会自动接入[生图工作室侧栏](docs/reference.md#生图工作室)。Claude 桌面版可按提示固定页面。没有侧栏的客户端仍可在对话中生成图片和视频。

1. 选择生成平台。要体验图生视频，可选 Google Flow、Muse 或 Gemini。
2. 在弹出的浏览器中登录，**完成后关闭登录窗口**。
3. 重启客户端，新建对话，试试上面的[示例](#使用方法)。

在对话里说「把生成的素材保存到当前项目的 `assets` 目录」即可指定保存位置。默认保存到「图片」下的 `web-image-bridge` 文件夹，Flow 视频保存在「视频」下的同名文件夹。

## 可选工具

<details>
<summary>生图工作室 · 查看四个渠道和工作台截图</summary>

在桌面的「web-image-bridge 管理菜单」中选择「打开生图工作室」。对话中生成的图片和视频会自动出现在素材库里。

在「设置 → 渠道管理」分别启用图片和视频，为 ChatGPT、Gemini 和 Google Flow 选择默认生图模型。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/channels-dark.webp">
  <img src="docs/images/channels-light.webp" width="100%" alt="ChatGPT、Gemini、Google Flow 和 Muse 的渠道开关、默认模型与 Flow 积分提示">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/studio-dark.webp">
  <img src="docs/images/studio-light.webp" width="100%" alt="图片工作台中选择 Google Flow 的 Nano Banana 模型生成水彩插画">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/flow-video-dark.webp">
  <img src="docs/images/flow-video-light.webp" width="100%" alt="Google Flow 视频工作台中的参考图、模型、时长和积分上限">
</picture>

截图使用示例数据，模型和积分以实际页面为准。

</details>

<details>
<summary>命令行示例（在安装目录运行）</summary>

```powershell
node dist\cli.js gen -p "一只坐在窗边看雨的橘猫，水彩插画"
node dist\cli.js video -P gemini -p "红色纸船漂在清晨的湖面上，镜头缓慢推近"
```

</details>

[详细说明](docs/reference.md) · [管理菜单](docs/reference.md#管理菜单) · [命令行参数](docs/reference.md#命令行) · [反馈问题](https://github.com/Skinbear/web-image-bridge/issues) · [MIT 许可](LICENSE)

> [!IMPORTANT]
> 本项目与 OpenAI、Google、Meta 无关。自动操作网页可能导致账号受限，请遵守各平台的使用规则。请勿分享包含登录资料的 `%USERPROFILE%\.web-image-bridge` 目录。
