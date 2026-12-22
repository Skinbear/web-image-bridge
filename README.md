<div align="center">

<img src="docs/images/hero.webp" width="100%" alt="web-image-bridge：用你自己的 ChatGPT / Gemini 账号生图">

<br>

![Windows 10 / 11](https://img.shields.io/badge/Windows-10%20%2F%2011-3264d6?style=for-the-badge)
![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-3c9a74?style=for-the-badge&logo=nodedotjs&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio-f2913d?style=for-the-badge&logo=modelcontextprotocol&logoColor=white)
[![MIT](https://img.shields.io/badge/License-MIT-5a4470?style=for-the-badge)](LICENSE)

**[介绍](#介绍)** · **[一键部署](#一键部署)** · **[使用方法](#使用方法)** · **[详细说明](docs/reference.md)**

</div>

## 介绍

你在网页上能用 ChatGPT 或 Gemini 画图，就能用它。web-image-bridge 在后台操作你电脑上已登录的浏览器，替你输入提示词、等待出图，再把图片存到本地。不用 API Key，用的就是你账号自带的生图额度。

```mermaid
flowchart LR
    A["AI 对话<br/>Claude · DeepSeek Harness"] --> W
    B["生图工作室<br/>本地网页"] --> W
    C["命令行"] --> W
    W(["web-image-bridge<br/>在你的电脑上运行"]) --> G["ChatGPT 网页"]
    W --> M["Gemini 网页"]
    G --> P[("图片文件夹")]
    M --> P
```

<table>
<tr>
<td width="50%" valign="top">

**在对话里画图**<br>
对 Claude 或 DeepSeek Harness 说「画一张……」，AI 会替你生图，并告诉你图片存在哪里。

</td>
<td width="50%" valign="top">

**可视化工作室**<br>
选模型、比例和张数，一次最多 4 张。所有图片自动进素材库。

</td>
</tr>
<tr>
<td valign="top">

**两个平台自动切换**<br>
先用 ChatGPT。没登录、额度用完或要人机验证时，自动换 Gemini。

</td>
<td valign="top">

**提示词润色**<br>
你说一句话，由对话里的 AI 补全构图、光线和风格。可以随时关掉。

</td>
</tr>
<tr>
<td valign="top">

**安静地在后台运行**<br>
生图时不弹窗口，你可以继续做别的事。

</td>
<td valign="top">

**登录信息留在本机**<br>
密码只在官网页面里输入。用的是独立的浏览器资料，不碰你日常的浏览器。

</td>
</tr>
</table>

## 一键部署

打开 PowerShell（按 <kbd>Win</kbd> + <kbd>X</kbd>，选「终端」或「Windows PowerShell」），粘贴这一行，回车：

```powershell
git clone https://github.com/Skinbear/web-image-bridge.git "$HOME\web-image-bridge"; & "$HOME\web-image-bridge\install.bat" install
```

不用手动下载和解压。接下来按中文提示走完五步：

| 步骤 | 会发生什么 |
|:---:|---|
| **1** | 检查环境。没有 Node.js 时，会先问你要不要自动安装 |
| **2** | 安装依赖并编译 |
| **3** | 选择要不要开启提示词润色 |
| **4** | 弹出浏览器，登录 ChatGPT、Gemini 或两个都登录。**登录完把浏览器窗口关掉**，安装会自动继续 |
| **5** | 接入检测到的 AI 客户端，并在桌面放一个「管理菜单」快捷方式 |

> [!NOTE]
> 需要 [Git](https://git-scm.com)，Edge、Chrome 或 Brave 浏览器，以及一个能在网页上生图的 ChatGPT 或 Google 账号。

<details>
<summary><b>提示「无法识别 git」</b></summary>
<br>

先运行下面这行装上 Git，然后**关掉终端重新打开**，再运行上面的部署命令。

```powershell
winget install --id Git.Git -e --source winget
```

</details>

<details>
<summary><b>想装到别的位置</b></summary>
<br>

把命令里的两处 `$HOME\web-image-bridge` 都换成你要的路径，例如 `D:\web-image-bridge`。以后要移动文件夹的话，移动后重新运行里面的 `install.bat`，再接入一次 AI 客户端。

</details>

<details>
<summary><b>不想用命令，下载 ZIP 安装</b></summary>
<br>

1. [下载 ZIP](https://github.com/Skinbear/web-image-bridge/archive/refs/heads/main.zip)，右键「全部解压缩」，放到一个以后不会删的位置。
2. 双击文件夹里的 `install.bat`，选「一键安装」。

出现「Windows 已保护你的电脑」，是因为脚本没有购买数字签名。`install.bat` 是纯文本，可以先用记事本打开看看，再点「更多信息 → 仍要运行」。

</details>

## 使用方法

### 在 AI 对话里

先重启客户端（Claude 要从右下角托盘图标完全退出），然后直接说：

> 画一张戴墨镜的橘猫在海边冲浪，插画风

> 用 Gemini 画一张雨夜霓虹街头，16:9

> 把 D:\pics\me.jpg 改成水彩风格

一张图大约需要 30 秒到 4 分钟。图片默认保存在 `图片\web-image-bridge`。

### 在生图工作室里

双击桌面上的「web-image-bridge 管理菜单」，选「打开生图工作室」。

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/workbench-dark.webp">
  <img src="docs/images/workbench-light.webp" width="100%" alt="图片工作台：左边是历史记录，中间是一批四张图片，右边是提示词、渠道、模型、比例和数量">
</picture>
</p>

写提示词，选渠道、模型、比例和张数，点「开始生成」。也可以上传图片当参考图，在原图上修改。

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/library-dark.webp">
  <img src="docs/images/library-light.webp" width="100%" alt="素材库：图片网格、搜索、标签和右侧的图片详情">
</picture>
</p>

对话、工作室和命令行生成的图片都会进素材库。可以搜索、打标签、收藏，或者直接沿用以前的提示词。

<sub>横幅和界面里的图片都是用本工具通过 Gemini 生成的，名称和历史记录是为截图准备的示例。</sub>

工作室也能放进左侧栏：

- **DeepSeek Harness**：接入客户端时会装好插件，重启后左侧栏出现「生图工作室」。
- **Claude 桌面版**：在 Code 页新建会话，说「把生图工作室放到侧栏」。

### 在命令行里

在安装目录里运行：

```powershell
node dist\cli.js gen -p "一只戴着墨镜的橘猫在海边冲浪，插画风"
node dist\cli.js gen -P gemini -p "雨夜霓虹街头的橘猫，电影感" --ar 16:9
node dist\cli.js gen -p "把这张照片改成水彩风格" -r D:\pics\me.jpg
```

### 日常管理

登录过期、更新、卸载，都在桌面的「管理菜单」里（或双击安装目录里的 `install.bat`）：

| 菜单 | 什么时候用 |
|---|---|
| 登录账号 | 提示未登录，或者需要人机验证 |
| 提示词润色 | 开启或关闭 |
| 接入 AI 客户端 | 装了新的客户端，或者对话里找不到生图工具 |
| 检查登录状态 | 看两个平台能不能用，额度有没有用完 |
| 更新到最新版 | 登录、设置和图片都会保留 |
| 重新安装 / 修复 | 出问题时先试这个 |
| 卸载 | 断开客户端，清理本工具的配置备份、Skill、依赖和编译文件。未改动的安装目录连同源码一起移入回收站，保留已生成的图片 |

Cursor、Cherry Studio 等其他 MCP 客户端、全部命令参数、环境变量、错误码和常见问题，见 **[详细说明](docs/reference.md)**。

> [!IMPORTANT]
> 本项目与 OpenAI、Google 无关。它自动操作的是你本人的网页会话，可能不符合平台的服务条款，账号有被限制的风险，请自行判断，只用于个人用途。
>
> 不要把 `%USERPROFILE%\.web-image-bridge` 文件夹发给任何人，里面有你的登录状态。

<div align="center">
<br>

<img src="docs/images/logo.svg" width="72" alt="web-image-bridge 的标志：一只熊抱着一幅画">

[MIT 许可](LICENSE) · [详细说明](docs/reference.md) · [反馈问题](https://github.com/Skinbear/web-image-bridge/issues)

</div>
