<div align="center">

<img src="docs/images/logo.webp" width="90" alt="">

# web-image-bridge

**通过 MCP，为你的 Agent 补齐图片和视频生成能力。**

在当前对话里说出需求，Agent 就能自动判断要生成图片还是视频，并调用 ChatGPT、Gemini 或 Muse。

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

默认按设置选择平台，也可以直接指定，比如「用 ChatGPT 画一张海报，再用 Gemini 把它做成视频」。

| MCP 工具 | 功能 | 支持的平台 |
|---|---|---|
| `generate_web_image` | 生成、修改图片 | ChatGPT、Gemini、Muse |
| `generate_web_video` | 文生视频、图生视频、续写视频 | Gemini、Muse |

## 一键安装

适用于 **Windows 10 / 11**，需安装 Edge、Chrome 或 Brave。打开 PowerShell 或命令提示符，粘贴以下命令并回车。

```powershell
cmd /c "cd /d %USERPROFILE% & (where git >nul 2>nul || winget install -e --id Git.Git --source winget) & set PATH=%PATH%;%ProgramFiles%\Git\cmd& (if exist web-image-bridge\.git (git -C web-image-bridge pull --ff-only) else git clone https://github.com/Skinbear/web-image-bridge.git) & web-image-bridge\install.bat install"
```

也可[下载 ZIP](https://github.com/Skinbear/web-image-bridge/archive/refs/heads/main.zip)，解压后双击 `install.bat`，选择「一键安装」。

安装程序会为检测到的客户端自动配置 MCP，支持 ChatGPT 桌面版（Codex 本地会话）、Antigravity、Kimi Code、Claude 桌面版、Claude Code 和 DeepSeek Harness。其他支持本地 MCP 的客户端可[手动接入](docs/reference.md#手动接入-mcp-客户端)。

1. 选择生成平台。要体验上面的图生视频示例，可选 Gemini 或 Muse。
2. 在弹出的浏览器中登录，**完成后关闭登录窗口**。
3. 重启客户端，新建对话，试试上面的[示例](#使用方法)。

文件默认保存在「图片」下的 `web-image-bridge` 文件夹。也可以在对话中指定保存位置，例如「把生成的图片放到当前项目的 `assets` 目录」。

## 可选工具

<details>
<summary>生图工作室 · 查看素材、管理渠道和设置默认模型</summary>

在桌面的「web-image-bridge 管理菜单」中选择「打开生图工作室」。对话中生成的图片和视频会自动出现在素材库里。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/studio-dark.webp">
  <img src="docs/images/studio-light.webp" width="100%" alt="图片工作台的画布、提示词、渠道、模型和画面比例">
</picture>

- 在「设置 → 生成设置 → 保存位置」填入项目目录的完整路径并保存。
- 在「设置 → 渠道管理」分别启用图片和视频，为 ChatGPT 和 Gemini 选择默认生图模型。截图中的模型仅为示例。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/channels-dark.webp">
  <img src="docs/images/channels-light.webp" width="100%" alt="每个渠道一行，分别设置图片、视频和默认生图模型">
</picture>

DeepSeek Harness 和 Claude 桌面版也支持[从侧栏打开工作室](docs/reference.md#生图工作室)。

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
