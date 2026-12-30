<h1 align="center">同花顺持仓插件</h1>

<p align="center">
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/v/dsh-ths-holdings?style=flat-square" alt="npm version"></a>
  <a href="https://github.com/PM25000/dsh-ths-holdings"><img src="https://img.shields.io/github/stars/PM25000/dsh-ths-holdings?style=flat-square" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/dt/dsh-ths-holdings?style=flat-square" alt="npm 累计下载量"></a>
  <img src="https://img.shields.io/badge/license-MIT-ff1493?style=flat-square" alt="MIT">
</p>

中文 · [English](README.en.md) ｜ [安装](#安装与升级) · [查持仓](#聊天查询持仓) · [定时报告](#定时报告)

**让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）读取你的[同花顺投资账本](https://tzzb.10jqka.com.cn)，按设定时间自动生成复盘报告。**

- 📊 **悬浮卡片**　同屏看盈亏和上证指数。
- 💬 **查持仓**　直接在对话里问，无需截图。
- ⏰ **定时报告**　可联网汇总持仓相关新闻。
- 🔒 **只读账本**　仅查持仓，不执行交易。

![悬浮卡片显示今日盈亏和分时图，随后演示对话查询持仓和定时复盘](assets/holdings-demo.gif)

*演示使用模拟账本。分时图仅限 Cookie 模式，对话和定时任务为示例。*

如果插件帮你省去了每天截图的步骤，欢迎[在 GitHub 上点个 Star](https://github.com/PM25000/dsh-ths-holdings)。[反馈问题](https://github.com/PM25000/dsh-ths-holdings/issues)时，请隐去账号、凭据和持仓数据。

> [!IMPORTANT]
> 同花顺接口已变更，插件最低需 **0.4.0**。**DSH 0.2 系列**请用 [0.4.0](#版本兼容性)，仅限受信环境，切勿向公网开放。

## 安装与升级

**快速安装 · DSH 0.3 系列（从 0.3.0-rc.1 起）**

1. **安装并启用**　桌面端打开「插件 → 添加插件」，输入 `dsh-ths-holdings@0.5.1`，确认信任后点击「安装」和「立即启用」。网页端使用下方命令，两个端需分别安装。
2. **登录并选账本**　打开悬浮卡片 ⚙，点击「自动获取 Cookie」并登录同花顺。也可选择[官方 MCP 授权](#登录与账本)。
3. **试着提问**　启用「持仓报告 Skill」，在聊天中发送「查询我的同花顺投资账本持仓」。

**网页端**安装命令（在运行 DSH 的电脑上执行）

```sh
dsh plugin --profile web add dsh-ths-holdings@0.5.1
```

如果 npm 尚未提供 0.5.1，可先将上述包名中的版本改为 `0.5.0`。已有用户请看[版本兼容性与升级步骤](#版本兼容性)。

## 使用

插件详情页的 **持仓报告 Skill** 和 **同花顺持仓插件**（悬浮卡片）可独立启停，共用登录状态和账本选择。点击卡片 **⚙** 打开设置。仅启用 Skill 或隐藏卡片时，请前往 **设置 → 同花顺持仓 → 登录与账本**。

### 登录与账本

- **Cookie 登录（推荐）** — 支持卡片分时图和报告中的个股日盈亏。点击 **自动获取 Cookie**，在弹出的 Edge 或 Chrome 窗口中登录投资账本。登录成功后，插件自动保存 Cookie 并关闭窗口。若已连接官方 MCP，请先点击 **切回 Cookie**。
- **官方 MCP（可选）** — 无需获取 Cookie。点击 **连接同花顺官方 MCP（没有分时图）**，再点击 **打开同花顺授权页** 完成授权。可查询持仓、账本整体日盈亏和上证指数，暂不支持分时图和个股日盈亏。

只有一个账本时自动选用，有多个时请在 **选择账本** 中指定一个。两种数据源分别记住上次选择的账本。切回 Cookie 会保留 MCP 授权，切换后请核对账本。

**远程使用网页端时**，自动获取 Cookie 需要运行 DSH 的电脑能显示浏览器窗口。若使用官方 MCP，请在该电脑上打开授权页。授权完成后，浏览器会访问本机的 `127.0.0.1`，在另一台设备上操作可能无法完成授权。

<details>
<summary>手动粘贴 Cookie（可选）</summary>

1. 打开 [https://tzzb.10jqka.com.cn](https://tzzb.10jqka.com.cn) 并登录。
2. **用鼠标点击浏览器右上角菜单 → 更多工具 → 开发者工具**（Edge 为 `…`，Chrome 为 `⋮`）。本页按 F12 可能无反应，请从浏览器菜单打开。
3. **保持开发者工具打开**，切换到 **网络 / Network**，然后刷新投资账本页面，让工具记录请求。
4. 在请求列表中选择发往 **`tzzb.10jqka.com.cn`** 的页面或账本接口请求，展开 **标头 / Headers → 请求标头 / Request Headers**，找到 **Cookie**，复制它的完整值。只复制 `name=value; name2=value2` 这部分，不要带 `Cookie:` 前缀，也不要复制响应中的 `Set-Cookie`。
5. 回到 DSH，打开卡片的 **⚙**，切回 Cookie 后展开 **手动粘贴 Cookie**，粘贴后点击 **保存 Cookie**。
6. 使用 Cookie 数据源时，可在连接区查看校验结果。

如果无法复制 Cookie，请改用 **自动获取 Cookie**。

</details>

### 卡片设置

- 在卡片 **⚙** 中点击 **立即更新数据** 刷新盈亏和指数。勾选 **显示金额（¥）** 可同时查看百分比和金额。
- 沿右侧边缘上下拖动标题栏，卡片会记住位置。
- 在 **设置 → 同花顺持仓** 中可调整刷新间隔（默认 60000 毫秒，即 60 秒）或隐藏卡片。隐藏后停止自动刷新，已启用的 Skill 仍可使用。

> 💡 插件读取投资账本中已同步的数据。交易后若持仓未更新，请在同花顺投资账本 App 中重新上传，再刷新卡片。

<details>
<summary>查看账本上传教程</summary>

![上传数据教程](assets/update.png)

</details>

<details>
<summary>查看 Cookie 模式下的卡片截图</summary>

### 截图

![Cookie 模式下的今日盈亏、当日分时图和上证指数](assets/screenshot.png)

*图为 Cookie 模式。官方 MCP 提供日度盈亏，不显示分时图。*

</details>

## 聊天查询持仓

启用 **持仓报告 Skill** 并登录后，无需逐只添加股票。试试这条消息。

> 查询我的同花顺投资账本持仓。

默认使用当前选择的账本。也可以指定名称，例如“查询同花顺投资账本中‘长期投资’的持仓”。无需单独安装 Skill、部署 MCP 服务或手动填写账本 ID。

报告默认包含资产概览、持仓明细和主要持仓分布，并分别标注查询时间和账本上传时间。**官方 MCP 仅提供账本整体日盈亏**。如需个股日盈亏，请使用 Cookie 模式。缺失数据会注明，不按零计算。

## 定时报告

请启用 DSH 的定时任务功能（Schedule），并保持 DSH 运行。可以在聊天中发送下面的请求。

> 每个工作日北京时间 16:30，查询我的同花顺投资账本持仓，生成持仓和盈亏报告。固定使用当前选择的账本。

如果 DSH 已启用联网搜索，还可以要求附上相关新闻。

> 每个工作日北京时间 9:00，查询当前选定账本的持仓，并汇总与这些持仓相关的重要新闻。

创建后请让助手确认账本名称和下次运行时间。切换数据源后，请核对定时任务绑定的账本。工作日规则不会自动排除交易所节假日。

## 隐私与数据安全

- 插件只读同花顺投资账本，不执行交易。使用聊天或定时报告时，持仓明细可能进入 DSH 的模型上下文。联网搜索可能会用持仓证券名称检索新闻。
- 只在登录页面或插件设置中输入凭据。不要把 Cookie、令牌或授权码发到聊天、定时任务或公开 Issue。反馈时请遮挡账号和持仓数据。
- 选择 **退出并清除 Cookie** 或 **清除本机 MCP 授权** 并确认，只清除当前数据源的本机凭据和账本选择。同花顺端的授权不受影响。

## 已知限制

- 持仓报告目前支持人民币沪深股票及 ETF 普通账本，暂不支持融资融券、空头、B 股及其他市场。

## 版本兼容性

<details>
<summary>查看版本对照、Node.js 要求和升级步骤</summary>

| DSH 版本 | 插件版本 | 验证范围 |
| --- | --- | --- |
| 0.3.0-rc.1 起的 0.3 系列 | 0.5.1 | 0.3.0-rc.1、rc.2、rc.3 通过打包安装测试 |
| 0.2 系列 | 保留 0.4.0 | 旧版已验证 0.2.1-rc.2、0.2.2-rc.5 |

运行插件 0.5.1 时，如果需要自行安装 Node.js，请使用满足 `^24.22.3 || >=26.13.1` 的版本。不要使用兼容性豁免在旧版 DSH 上强行启用插件 0.5.1。

- **DSH 0.3 系列**　桌面端在「插件 → 同花顺持仓插件」选择「更新到 0.5.1」。网页端重新执行[安装命令](#安装与升级)。0.5.1 的 HTTP 接口仅允许已通过 DSH 身份验证的所有者访问。
- **DSH 0.2 系列**　请保留 0.4.0。此版本未接入 DSH 的 HTTP 路由准入。桌面端选择「更新到 0.4.0」。若没有此选项，请卸载旧插件，在「添加插件」输入 `dsh-ths-holdings@0.4.0`。网页端执行 `dsh plugin --profile web add dsh-ths-holdings@0.4.0`。

通过包名安装后，若插件详情页有 **版本** 区域，可点击 **重新检查** 查找更新。详见 [DSH 插件更新说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/client/ui-plugin-manager/README.zh.md#更新组合包)。

升级后请完全退出并重启 DSH，网页端请重启 `dsh web` 并刷新页面。核对同花顺账号与账本后，可在卡片设置中点击「立即更新数据」。

</details>

## FAQ / 故障排查

<details>
<summary>安装、升级与访问权限</summary>

**升级 DSH 后提示插件无法同步或出现 `ReactCurrentOwner`**

按[版本对照表](#版本兼容性)安装对应插件，重启 DSH 并刷新页面。

**插件接口返回 401 或 403**

收到 401 时请重新连接 DSH。收到 403 时请确认使用的是 DSH 所有者会话，并从同一 DSH 页面操作。恢复访问后，如果卡片仍提示登录，再检查同花顺账号。

</details>

<details>
<summary>登录与账本选择</summary>

**提示「请配置 Cookie」，必须手动复制吗？**

不用。打开卡片 ⚙，点击 **自动获取 Cookie** 并登录。若不想使用 Cookie，也可连接官方 MCP。

**卡片提示「请更新 Cookie」，或设置中显示「Cookie 无效」**

打开卡片 **⚙**，点击 **自动获取 Cookie** 或 **重新自动获取 Cookie**，在弹出的浏览器中重新登录。登录后核对所选账本。

**卡片提示「请授权 MCP」，或设置中显示「需重新授权」**

打开卡片 **⚙**，点击 **检查官方 MCP 授权**。如果出现 **打开同花顺授权页**，请在运行 DSH 的电脑上打开链接并完成授权。

**为什么没有分时图，也找不到 Cookie 输入框？**

官方 MCP 提供日度数据。点击 **切回 Cookie**，再选择 **自动获取 Cookie** 或展开 **手动粘贴 Cookie**。

**自动获取 Cookie 时已登录，窗口还没关闭**

回到插件点击 **我已登录，继续 →**。如果仍未完成，请取消后重试。

**显示「正在恢复登录…」或「暂时无法验证」**

「正在恢复登录…」时请等待自动恢复。如果显示「暂时无法验证」，稍后点击 **选择账本** 旁的 **↻** 重新检查登录状态并刷新账本列表。

**账本列表为空，或切换后显示了其他账本**

确认当前数据源和登录账号，点 **↻** 刷新列表，再选择目标账本。MCP 和 Cookie 分别保存选择。

</details>

<details>
<summary>持仓同步、盈亏与卡片显示</summary>

**持仓和盈亏一直不更新**

同花顺接口变更后，早于 0.4.0 的插件无法可靠获取数据。请根据[版本兼容性](#版本兼容性)选择版本，重启 DSH 后核对登录状态和账本。

**卡片显示「上次」或 `--`**

盈亏和指数分别刷新。「上次」表示沿用当天上一次有效读数，`--` 表示暂无可用数据。打开卡片 **⚙**，点击 **立即更新数据** 可重新查询两项。

**在哪里看更新时间和完整提示？**

卡片左下角显示盈亏更新时间和状态。官方 MCP 显示行情日期，将鼠标悬停在日期上可查看查询时间。提示被截断时，悬停在提示上可查看全文。

**交易后持仓没变**

在同花顺投资账本 App 中重新上传数据，再刷新卡片。如报告提供账本上传时间，可用它核对同步进度。

</details>

<details>
<summary>聊天查询与报告</summary>

**助手无法查询持仓**

在插件详情页启用 **持仓报告 Skill**，再到 **设置 → 同花顺持仓 → 登录与账本** 检查登录状态和账本选择。

**卡片有数值，为什么报告仍然失败？**

卡片可能显示上次读数。报告只使用本次查询结果，请根据报告中的错误提示处理后重试。

**为什么只有账本今日盈亏，没有个股日盈亏？**

插件在 MCP 模式下只显示账本整体的日盈亏。需要个股明细时可切回 Cookie 再查询。

</details>

<details>
<summary>关闭 Star 提示</summary>

**怎样关闭 GitHub Star 提示？**

点击提示旁的 × 即可。从 0.5.1 起，首次成功读取盈亏满 7 天且至少有 3 天成功读取后，展开的卡片会提示一次。提示状态保存在本机，清除站点数据或换设备会重置。设置页也有项目和反馈链接。

</details>

## Star History

[![Star History Chart for PM25000/dsh-ths-holdings](https://api.star-history.com/svg?repos=PM25000/dsh-ths-holdings&type=Date)](https://www.star-history.com/?repos=PM25000%2Fdsh-ths-holdings&type=date)

## npm 累计下载量

图中累计的是 npm 包下载次数。同一用户重复安装、升级和自动化任务都可能产生下载记录，不能据此推算独立用户数或活跃用户数。

[![dsh-ths-holdings 的 npm 累计下载量](https://raw.githubusercontent.com/PM25000/dsh-ths-holdings/master/assets/npm-download-history.svg)](https://www.npmjs.com/package/dsh-ths-holdings)

## License

[MIT](LICENSE)
