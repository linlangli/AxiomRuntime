# 在 Codex 里用 Claude，AxiomRuntime 这次打通了什么？

假设 Codex 正在帮你排查一个间歇性失败的测试。它已经读过相关代码，复现了错误，你想让 Claude 也看一眼。换个窗口只要一秒，把另一个窗口补到相同的进度却要好几分钟。你得打开同一个项目，贴上报错，再解释一遍刚才已经排除了哪些原因。

我希望能**打开 Codex 的模型菜单，选 Claude，然后接着问。** 在 macOS 上，AxiomRuntime v0.0.8 已经能这样用。除了桌面上的这个菜单，这段时间还补齐了本地 Web 控制台，以及从 Telegram 调用 Codex 改图、收图的流程。

如果你第一次听说 AxiomRuntime，可以把它理解成装在自己电脑上的一层运行环境。你继续用 OpenAI 的 Codex 或 Anthropic 的 Claude Code 做事，AxiomRuntime 负责把它们接到你选择的模型服务商（Provider），并把能够观测到的调用和用量记下来。第一次安装、给两个 CLI 配置服务商、同时开多个终端的用法，都可以从上一篇读起。[上一篇公众号文章](https://mp.weixin.qq.com/s/DEFnMfr6nE31AwljjcZ8pQ)

## 为什么我想保留官方 Agent

很多支持多家 Provider 的独立 Agent，给用户的是一个新客户端。对想试模型的人，这条路很直接。可一旦你真的让 Agent 改项目，影响体验的还有后半程。模型提出要运行测试，谁来执行命令？哪些文件能写？遇到需要批准的操作，在哪里确认？工具执行到一半报错，结果怎么交回模型？

我愿意把这些环节交给 Codex 和 Claude Code。它们是各自官方团队长期维护的客户端，里面有我已经用熟的工具、权限提示和项目工作方式。自己再写一个 Agent，就得自己把这些细节逐个做对。**我想保留的是官方 Agent 执行任务的能力，同时拿回每一轮用哪家服务商、哪个模型的选择权。**

举个具体的例子。同样一个 Sonnet 模型，在 Codex 里选它，读文件、跑命令和展示修改的仍然是 Codex。打开另一个终端，用 `ai use claude Studio` 启动 Claude Code，就能用 Claude Code 的工具和权限流程访问自己的服务商。这里的 `Studio` 是你给服务商起的名字。这两个入口各有自己的会话。

![桌面网关流程图。Codex App 把本轮请求发给本机 AxiomRuntime 网关，网关按当前选择转给 OpenAI 或已接入的第三方服务商。](images/01-desktop-routing.png)

## 同一个 Codex 窗口，换 Claude 来读这段报错

回到开头的测试。在启用了网关的新对话里，先用官方模型复现问题，再从 Codex 菜单选一个已验证的 Claude，接着追问“结合刚才的测试输出，哪个条件最可能触发失败？先指给我看，别急着改。”这轮所需的对话和工具结果会随请求发给你选的服务商，下一轮还可以切回官方模型。

要让 Claude 出现在这个菜单里，需要在 Mac 上做一次配置。

1. 先添加自己的 Provider。npm 全局安装的用户可以运行随包脚本 `bash "$(npm root -g)/@offerpilot/axiomruntime/scripts/setup-codex-desktop-tls.command"`，核对指纹后信任本机 HTTPS 证书。
2. 打开 `ai web`，进入「本地配置 → 服务配置 → Codex 桌面端统一网关」，开启网关，勾选想接入的 Provider。
3. 在「Claude 模型验证」中选服务商和模型。刷新目录只获取清单，点击验证才发送固定的测试请求，可能消耗少量额度。验证通过后，完全退出并重新打开 Codex，新建对话即可选用。

![Web 实拍。Claude 模型验证区选中了示例服务商 Studio 和一个尚未验证的 Sonnet 模型。](images/02-model-verification.png)

*验证之前就能看到模型名。能否进桌面菜单，要看这家服务商的实际接口能不能处理请求和工具调用。下文 Web 截图也取自 v0.0.8，服务商、邮箱和用量均为演示数据。*

用这个功能时，我会留意两件事。第一，切到第三方前，要确认这轮代码、对话和工具结果可以发给它。第二，经过验证的 Claude 路径支持流式文本、标准函数工具和本地图片附件，Codex 的专有工具仍有自己的适用范围。下面讲到的内置生图，就用 ChatGPT 登录的 Codex 来做。

## 上篇还在等的 `ai web`，现在能解决两个日常问题

**第一个问题是，“我现在到底在用哪套配置？”** 进入「本地配置 → 工具配置」，左边是 Claude Code 读到的用户设置，右边是 Codex 的登录方式和模型。同一个系统用户、同一个 Codex 配置目录下，App 和 CLI 共用这份配置，所以这里只需要看一栏。

![Web 实拍。左侧显示 Claude Code 的 Provider、默认模型和权限模式，右侧显示 Codex 的 ChatGPT 账号、模型、推理强度、沙箱和审批策略。](images/03-local-settings.png)

比如，你可以让 Claude Code 的默认模型用 Sonnet，同时让 Codex 继续使用 ChatGPT 账号，把推理强度设为 `high`。左边的 Haiku、Sonnet、Opus 三项分别决定对应别名指向哪个模型。换服务商时，页面会尝试读取它的模型目录。想只在一个终端里临时试用，仍可以用 `ai use`。想把选择留给下次启动，再在 Web 里确认保存。

**第二个问题是，“今天这些 Token 到底是哪里用掉的？”** 打开「用量统计」先看今天，再切到最近 7 天看趋势。下面这张图里，周日升高的是橙色那条线。对照图例就能找到对应账号，再去查那天的明细。

![Web 实拍。用量统计页选择最近 7 天，三条曲线分别显示两家演示服务商与一个 ChatGPT 演示账号的 Token 趋势。](images/04-web-usage.png)

在「日志流水」里选中这个账号，可以逐条看输入、输出和总 Token。同一个账号下，经过 `ai use codex chatgpt` 启动的 CLI 和使用该登录的 Telegram Bot 有各自的来源标记。要分析整周的数据，可以按条件导出 CSV 或 JSON，导出保留完整数值。

![Web 实拍。流水按同一演示账号筛选，Telegram 和 Codex CLI 的记录分别标明来源，并列出输入、输出和总 Token。](images/05-usage-ledger.png)

这里有个读数细节。Codex 桌面端的本机会话也能纳入统计。会话里的账号标识能与登录凭证对上，才把用量归到账号名下。老记录缺了这条线索，就会保留“ChatGPT（账户未知）”。今天切换账号，不会把昨天的用量一起挪过来。如果关心的是这次任务有没有跑完、在哪一步出错，去「运行记录 → 调用记录」看回合结果。

## 手机上的参考图，交给电脑里的 Codex 改

Telegram 远程调用在上篇就有了。这次补上的是另一半：你从手机发去的图片可以成为编辑输入，生成的图片也会回到同一个聊天。

![Telegram 改图流程图。从手机发参考图和修改要求，本机以 ChatGPT 登录的 Codex CLI 调用内置生图工具，Bot 将本轮生成的图片发回原聊天。](images/06-telegram-image.png)

第一次用，在运行 Bot 的电脑上执行 `ai use codex chatgpt`。已经登录就复用账号，需要登录时会打开官方登录流程。然后到 Web 的「本地配置 → 消息接入」，把 Bot 的引擎设为 Codex、登录方式选「ChatGPT 账号」，保存并重启 Bot。让 Bot 和 Web 使用同一个系统用户和 Codex 配置目录，就能复用登录并关联用量。

现在可以从手机发一张产品照片，图片说明可以写“保留杯身的字和把手，把桌面换成浅灰色，右边留一半空白给标题。”一张图可以把要求写在说明里，多张参考图就等 Bot 确认收齐后再发要求。Codex 调用内置生图工具，Bot 把成品发回来。

平时写代码也有几个顺手的变化。发 `/model` 可以选模型，再选它支持的推理档位。给 Bot 配好有效的项目目录后，`/start` 会直接使用该目录、跳过自动 `/init`，适合和桌面端共用项目。普通 Codex 请求按**空闲时间**计时，CLI 有输出或工具进度就重新计时，连续 15 分钟没有动静才停止。

## 从哪个入口开始

如果你已经在用 Codex，最省事的第一步是用 ChatGPT 账号从终端发起一轮任务，然后去 Web 里找到属于它的那条记录。第一次安装需要 Node.js 22.19 或更高版本。

```bash
npm install -g @offerpilot/axiomruntime@0.0.8
ai setup --skip-provider
ai use codex chatgpt
```

完成一次对话后，在另一个终端运行 `ai web`。如果你手上已经有第三方服务商，再用 `ai add` 加进去，试试桌面菜单里的第二条路。这也是我为什么一直沿着这条路做 AxiomRuntime。下次要换模型时，我希望只花时间考虑一件事——这道题，想让谁再看一眼？

项目链接 · [GitHub 仓库](https://github.com/linlangli/AxiomRuntime) · [v0.0.8 发布说明](https://github.com/linlangli/AxiomRuntime/releases/tag/v0.0.8) · [对应版本使用手册](https://github.com/linlangli/AxiomRuntime/blob/v0.0.8/docs/usage.md)
