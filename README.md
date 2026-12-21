# web-image-bridge

用你**自己的 ChatGPT / Gemini 账号**生图，不需要 API Key。
它在后台驱动你电脑上已登录的浏览器，把图片保存到本地。可以直接用菜单生图，也可以接入 Claude、DeepSeek Harness 等 AI 客户端，让 AI 帮你画。

- **一键部署**：双击 `install.bat`，跟着中文菜单走；安装、登录、更新、卸载都在里面
- **两个平台自动切换**：默认先用 ChatGPT，没登录、额度用完或要求人机验证时自动换 Gemini
- **提示词润色**：你只写一句话，由 ChatGPT / Gemini 先扩写成完整画面再出图，可随时开关
- **安静**：全程后台运行，不弹窗口、不抢焦点，只有登录时会打开浏览器
- **登录信息只留在你的电脑上**：密码只在官网页面里输入，工具不接触密码

## 快速开始（Windows 10 / 11）

需要：Edge 或 Chrome 浏览器，以及一个能在网页上生图的 ChatGPT 或 Google 账号。

1. **下载**：点 [下载 ZIP](https://github.com/Skinbear/web-image-bridge/archive/refs/heads/main.zip)（或页面右上角 **Code → Download ZIP**）。
2. **解压**：右键 ZIP →「全部解压缩」，放到一个以后不会删的位置，例如 `D:\web-image-bridge`。
3. **安装**：双击文件夹里的 `install.bat`，按提示选择：
   - 没有 Node.js 时，会先问你是否自动安装
   - 要不要开启提示词润色
   - 登录 ChatGPT、Gemini，还是两个都登录（推荐两个）
   - 要不要接入检测到的 AI 客户端
4. **登录**：在弹出的浏览器里正常登录，**完成后关掉浏览器窗口**，安装会自动继续。

完成后，在菜单里选「生成图片」，或在 Claude 里说「画一张戴墨镜的橘猫在海边冲浪」。
图片默认保存在 `图片\web-image-bridge` 文件夹。

> **双击后出现「Windows 已保护你的电脑」？** 这是因为脚本没有购买数字签名。`install.bat` 是纯文本，可以先用记事本打开检查；确认是从本仓库下载的，再点「更多信息 → 仍要运行」。

## 管理菜单

再次双击 `install.bat`（或桌面上的「web-image-bridge 管理菜单」）。它会自动检测是否已安装，并显示对应的选项：

| 菜单 | 作用 |
|---|---|
| 生成图片 | 输入一句话直接生图 |
| 登录账号 | 选择登录 ChatGPT、Gemini 或两个；只选一个时，以后优先用它 |
| 提示词润色 | 开启或关闭 |
| 接入 AI 客户端 | 自动写入 Claude 桌面版、Claude Code、DeepSeek Harness 的配置（改动前会备份） |
| 检查登录状态 | 看两个平台是否还登录着、有没有在额度冷却 |
| 更新到最新版 | 下载最新代码并重新编译，保留登录和设置 |
| 重新安装 / 修复 | 出问题时先试这个 |
| 卸载 | 断开客户端、删除依赖；可选同时删除登录状态，已生成的图片不会动 |

也可以跳过提问，直接用命令：

```powershell
.\install.bat install --login all --polish on --connect claude,dsh
.\install.bat uninstall
```

`--login` 可选 `chatgpt` `gemini` `all` `none`；`--polish` 可选 `on` `off`；`--connect` 可选 `claude` `claude-code` `dsh` `none`。

## 提示词润色

开启后，你的一句话会连同扩写要求一起发给 ChatGPT / Gemini，由它补全主体、场景、构图、光线、材质和风格，然后直接出图。你明确写出的要求会保留。带参考图时，只会把修改要求说清楚，没提到的部分要求保持不变。

单次生成可以临时覆盖：命令行用 `--polish` / `--no-polish`，MCP 工具用 `polish_prompt`。

## 隐私与安全

| 内容 | 位置 |
|---|---|
| 登录状态（独立的浏览器资料，不碰你日常用的浏览器） | `%USERPROFILE%\.web-image-bridge\profiles` |
| 设置、日志、额度冷却记录 | `%USERPROFILE%\.web-image-bridge` |
| 出错时的网页截图和页面内容 | `%USERPROFILE%\.web-image-bridge\debug` |

- **不要把 `.web-image-bridge` 文件夹发给任何人。** `profiles` 相当于你的登录状态，`debug` 里可能有邮箱和聊天标题。提 Issue 时只贴错误文字，截图先打码。
- 工具只访问 ChatGPT / Gemini 网页，没有自己的服务器，也不收集数据。提示词和参考图会发送给你使用的平台。
- 后台浏览器运行时会在本机（`127.0.0.1`）开一个随机调试端口，外网连不上，但本机上的其他程序理论上可以访问。空闲 5 分钟后自动关闭。
- Edge 可能会用 Windows 账户自动登录这个独立资料。用不到它，可以在登录窗口的「设置 → 个人资料」里退出。

## 使用须知

本项目与 OpenAI、Google 无关。它自动操作的是你本人的网页会话，这类自动化可能不符合平台的服务条款，账号有被限制的风险，请自行判断并只用于个人用途。工具不会绕过额度限制，也不会自动处理人机验证。

---

# 进阶使用

下面的命令都在安装目录里运行。

## 命令行

```powershell
node dist\cli.js gen -p "一只戴着墨镜的橘猫在海边冲浪，插画风"
node dist\cli.js gen -P gemini -p "雨夜霓虹街头的橘猫，电影感" --ar 16:9
node dist\cli.js gen -p "把这张照片改成水彩风格" -r D:\pics\me.jpg -o D:\out -f watercolor
```

| 命令 | 作用 |
|---|---|
| `login [-P chatgpt\|gemini\|all]` | 打开浏览器手动登录或完成人机验证，关闭窗口即保存 |
| `status [--check] [--json]` | 浏览器、目录、正在运行的任务；`--check` 额外检查登录状态 |
| `gen -p "提示词" [选项]` | 生图或改图 |
| `config [-P auto\|chatgpt\|gemini] [--polish on\|off]` | 查看或修改默认设置 |
| `inspect -P <平台> [--url URL]` | 选择器命中报告、截图和精简 DOM（网站改版时用） |
| `stop` | 立即关闭后台浏览器（会中断正在跑的任务） |

`gen` 选项：

| 参数 | 说明 |
|---|---|
| `-P, --provider` | `auto`（默认）、`chatgpt`、`gemini` |
| `--no-fallback` | 只用首选或指定的平台，不自动切换 |
| `--polish` / `--no-polish` | 这一次开启或关闭润色 |
| `-r, --ref` | 参考图，可重复 |
| `--ar` | 画幅，如 `1:1` `16:9` `9:16` `4:3` |
| `-o, --out` / `-f, --filename` | 输出目录 / 文件名（不带后缀，重名自动编号） |
| `-m, --mode` | ChatGPT：`instant` / `thinking`；Gemini：模型菜单里的选项文字（尽力而为） |
| `-t, --timeout` | 毫秒，默认 240000 |
| `--json` | 以 JSON 输出 |

## 自动切换规则

| 情况 | 行为 |
|---|---|
| 不指定平台 | 先用优先平台（默认 ChatGPT），不行再换另一个 |
| 未登录 / 额度用完 / 人机验证 | 立即换另一个平台，结果里用 `fallbackReason` 注明 |
| 刚刚用完额度的平台 | 20 分钟内直接跳过，成功出图后清除 |
| 超时、内容被拒、下载失败 | **不切换**，直接报错（图可能已经生成，换平台会重复消耗额度） |

不同平台的任务可以同时跑，同一平台自动排队。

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
- 生图需要 30 秒～4 分钟，客户端的工具超时要足够长。DeepSeek Harness 默认只有 60 秒，手动配置请参考 [templates/dsh_cordis.patch.yml](templates/dsh_cordis.patch.yml)。
- [templates/SKILL.md](templates/SKILL.md) 是给 AI 看的使用说明，可以作为 Skill 添加。

| 工具 | 参数 |
|---|---|
| `generate_web_image` | `prompt`、`provider`、`allow_fallback`、`polish_prompt`、`reference_images`、`aspect_ratio`、`output_dir`、`filename`、`mode`、`timeout_ms`、`return_preview` |
| `check_web_image_auth` | `provider`：`chatgpt`、`gemini`、`all` |

`generate_web_image` 返回文件路径、实际使用的平台、耗时和图片尺寸，默认不返回图片数据；`return_preview: true` 时附带一张小缩略图。

## 环境变量

| 变量 | 作用 |
|---|---|
| `WEB_IMAGE_OUTPUT_DIR` | 默认输出目录 |
| `PROMPT_POLISH` | `1` / `0`，优先于菜单里的设置 |
| `DEFAULT_PROVIDER_ORDER` | 平台顺序，如 `gemini,chatgpt`，优先于菜单里的设置 |
| `QUOTA_COOLDOWN_MINUTES` | 额度用完后跳过该平台的分钟数，默认 20，`0` 关闭 |
| `PROXY_SERVER` | 如 `http://127.0.0.1:7890`；不设置时使用系统代理 |
| `BROWSER_PATH` / `BROWSER_CHANNEL` | 指定浏览器程序 / `msedge`、`chrome` 等 |
| `BROWSER_VISIBILITY` | `headless`（默认）、`offscreen`、`minimized`、`visible` |
| `CHATGPT_VISIBILITY` / `GEMINI_VISIBILITY` | 只对某个平台设置显示模式 |
| `SHOW_BROWSER` | `1` 时显示浏览器窗口（调试用） |
| `BROWSER_CDP_URL` | 连接你自己开启了远程调试的浏览器 |
| `BROWSER_IDLE_MS` | 空闲多久后关闭后台浏览器，默认 300000 |
| `WIB_SERIAL` | `1` 时所有任务严格排队 |
| `WIB_SELECTORS` | 自定义选择器文件 |
| `WIB_UPDATE_URL` | 「更新」使用的 ZIP 地址（镜像或自己的 fork） |
| `WIB_DEBUG` / `LOG_LEVEL` | `1` 时成功也保存调试文件 / `debug` `info` `warn` `error` |

## 错误码

| 错误码 | 含义与处理 |
|---|---|
| `AUTH_REQUIRED` / `ALL_AUTH_REQUIRED` | 未登录或登录过期：菜单 →「登录账号」 |
| `CAPTCHA_REQUIRED` | 需要人机验证：菜单 →「登录账号」，在窗口里手动完成 |
| `QUOTA_EXCEEDED` / `ALL_QUOTAS_EXCEEDED` | 额度用完，按提示的时间再试 |
| `ALL_PROVIDERS_UNAVAILABLE` | 两个平台都不可用但原因不同，会逐个列出 |
| `REFUSED` | 平台拒绝了提示词（内容政策） |
| `TIMEOUT` | 等待超时；图可能仍在生成，先到网页历史里看看 |
| `PROMPT_NOT_FOUND` / `SUBMIT_FAILED` / `UPLOAD_FAILED` | 找不到输入框、提交失败、参考图上传失败，多半是网站改版 |
| `NO_IMAGES` / `DOWNLOAD_FAILED` | 没找到图片 / 找到但保存失败 |
| `BROWSER_BUSY` | 登录窗口还开着，关掉再试；仍不行运行 `node dist\cli.js stop` |
| `BROWSER_NOT_FOUND` | 没有找到 Edge / Chrome / Brave |
| `INVALID_INPUT` / `INTERNAL_ERROR` | 参数有误 / 其他异常 |

## 常见问题

| 现象 | 处理 |
|---|---|
| 依赖下载失败 | 会自动改用国内镜像重试；仍失败时检查网络或代理，再选「重新安装 / 修复」 |
| 登录后仍显示未登录 | 确认登录完成后关掉了**整个**浏览器窗口，再检查一次 |
| 客户端里看不到工具 | 完全退出并重启客户端（Claude 要从右下角托盘图标退出） |
| 移动了安装文件夹 | 在新位置运行 `install.bat`，重新「接入 AI 客户端」 |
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
npm test
npm run smoke:mcp
```

macOS 可以在克隆后运行 `node scripts/setup.mjs` 使用同一个菜单，但还没有实际测试过。代码结构和约定见 [CLAUDE.md](CLAUDE.md)。

## 许可

[MIT](LICENSE)
