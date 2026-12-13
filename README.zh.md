<h1 align="center">dsh-ths-holdings</h1>

<p align="center">
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/v/dsh-ths-holdings?style=flat-square" alt="npm version"></a>
  <a href="https://github.com/PM25000/dsh-ths-holdings"><img src="https://img.shields.io/github/stars/PM25000/dsh-ths-holdings?style=flat-square" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/license-MIT-ff1493?style=flat-square" alt="MIT">
</p>

[English](README.md) | 中文

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）桌面端与网页端上的**同花顺持仓插件**，提供**持仓盈亏悬浮卡片**和**持仓报告 Skill**。自动从[同花顺投资账本](https://tzzb.10jqka.com.cn)同步你的**真实持仓数据**——无需手动添加股票。卡片显示**今日盈亏**和**上证指数**，红涨绿跌。Cookie 模式还支持当日分时图。

与自选股盯盘工具不同，这个插件读取的是你的**真实持仓**，显示**真实盈亏**——百分比和金额都支持——默认每 60 秒自动刷新。

## 截图

![dsh-ths-holdings 卡片](assets/screenshot.png)

## 版本兼容性

插件 **0.3.2** 适配 DSH **0.2 系列**，已在 Desktop **0.2.0-rc.2** 验证加载与运行，无需版本兼容性豁免。DSH 0.1 系列请保留旧插件 **0.2.0**；本次适配不支持旧宿主。

**0.3.2** 支持卡片与持仓报告 Skill 独立启停，共用登录和账本选择；卡片原有设置完整保留，只启用 Skill 时也可在「设置 → 同花顺持仓」中完成配置。升级后请完全退出并重启 DSH。

## 安装

### 桌面端

1. 打开 DSH 桌面端，在左侧栏点击 **插件**。
2. 点击 **添加插件**，在包名输入框填写 `dsh-ths-holdings`。
3. 按提示确认信任该插件，点击 **安装**。
4. 安装完成后点击 **立即启用**，右下角出现悬浮卡片；如果提示需要重启，请完全退出桌面端后重新打开。

桌面端目前不支持插件自动更新。已安装旧版时，请先在插件页卸载，再安装新版。详见 [DSH 官方插件安装说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-plugin-manager/README.zh.md#安装一个组合包)。

### 网页端

在终端执行：

```sh
dsh plugin --profile web add dsh-ths-holdings
```

安装完成后**重启 `dsh web`** 并刷新 DSH 页面，右下角出现悬浮卡片。

桌面端和网页端分别管理各自的插件；请按使用的端选择安装方式。

## 使用

在插件详情页，“包含的组件”提供两个独立开关：

- **持仓报告 Skill**：用于普通聊天查询和定时报告。
- **同花顺持仓插件（卡片组件）**：用于显示悬浮卡片、盈亏与指数。

两个组件共用登录状态和账本选择。点击卡片上的 **⚙** 进行设置。仅启用 Skill 时，请前往 **设置 → 同花顺持仓 → 登录与账本**。

**官方 MCP（推荐）**

点击 **连接同花顺官方 MCP（没有分时图）**，按提示打开授权页并确认。卡片显示日度盈亏和上证指数。如需分时图，请使用 Cookie。

**自动获取 Cookie**

1. 在 Cookie 模式下点击 **自动获取 Cookie**。
2. 在弹出的 Edge 或 Chrome 窗口中登录同花顺投资账本。登录成功后，插件自动保存 Cookie 并关闭窗口。

有多个账本时，请在 **选择账本** 中选一个。切回 Cookie 会保留 MCP 授权。两种方式分别记住上次选择的账本，切换后请核对。

**卡片与登录设置**

- 点击 **立即更新数据** 刷新盈亏和指数。“上次”表示沿用上次有效值，`--` 表示暂无数据。
- 在 **设置 → 同花顺持仓** 中可调整刷新间隔（默认 60 秒）或隐藏卡片。隐藏后停止自动刷新，Skill 仍可使用。
- 选择 **退出并清除 Cookie** 或 **清除本机 MCP 授权**，仅移除对应的本机凭据和账本选择。同花顺端的授权不受影响。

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

> 💡 完成一笔新交易后，请在投资账本 **APP** 上重新上传数据到网页版，避免两端持仓不一致。
>
> ![上传数据教程](assets/update.png)

## 聊天查询持仓

安装插件并启用“持仓报告 Skill”组件后会自动挂载随包的 `ths-portfolio-report` Skill，普通聊天和定时任务均可使用，无需单独安装 Skill 或部署 MCP 服务。登录和账本选择可使用卡片 ⚙ 或“设置 → 同花顺持仓 → 登录与账本”，无需手动查找或填写账本 ID。

完成登录后，在 DSH 聊天中直接说：

> 查询我的同花顺投资账本持仓

助手会使用当前选择的账本。有多个账本且尚未选择时，按提示选择账本名称即可。也可以直接说“查询同花顺投资账本中‘长期投资’的持仓”。

报告默认包含资产概览、完整持仓和主要持仓分布，列出股票名称与代码、数量、成本价、现价、市值、仓位、持仓盈亏和日盈亏。报告会区分本次查询时间与账本上传时间；数据缺失时会说明，不把缺失项当作零。

## 定时报告

例如，在聊天中说：

> 每个工作日下午4点半，查询我的同花顺投资账本持仓，生成持仓和盈亏报告。按北京时间执行，固定使用当前选择的账本。

也可以结合新闻查询：

> 每个工作日上午9:00，查询同花顺投资账本的持仓，并告诉我持仓相关的重要新闻

创建后请让助手确认账本名称和下次运行时间。定时报告需要 DSH 保持运行，并启用定时任务功能（Schedule）；工作日规则不会自动排除交易所节假日。

## 特性

- **📊 持仓盈亏** — 默认每 60 秒刷新一次，可调整间隔
- **¥ 显示金额** — 默认显示百分比，勾选「显示金额（¥）」后同时显示金额
- **📈 当日分时图** — Cookie 模式下有足够的分时数据时显示
- **🇨🇳 上证指数** — 与盈亏并列显示
- **🔄 账本选择** — 单个账本自动选用，多个账本可从下拉框选择
- **⚙ 登录与设置** — 可连接官方 MCP，或通过 Edge / Chrome 自动获取 Cookie
- **↕ 可拖动** — 沿右侧边缘上下拖动标题栏，卡片会记住位置

## FAQ / 故障排查

| 常见问题 | 处理方法 |
|---|---|
| 提示「请配置 Cookie」，必须手动复制吗？ | 无需手动复制。打开卡片 ⚙，连接或切回官方 MCP，也可点击 **自动获取 Cookie**。 |
| 官方 MCP 显示「需重新授权」 | 点击 **检查官方 MCP 授权**。如果出现 **打开同花顺授权页**，点击链接并完成授权。 |
| 为什么没有分时图，也找不到 Cookie 输入框？ | 官方 MCP 提供日度数据。点击 **切回 Cookie**，再选择 **自动获取 Cookie** 或展开 **手动粘贴 Cookie**。 |
| 自动获取 Cookie 时已登录，窗口还没关闭 | 回到插件点击 **我已登录，继续 →**。如果仍未完成，请取消后重试。 |
| 显示「正在恢复登录…」或「暂时无法验证」 | 正在恢复时请等待。暂时无法验证时，稍后点击 **选择账本** 旁的 **↻** 再试。 |
| 显示「Token 已过期」或「Cookie 无效」 | 在 Cookie 模式下点击 **自动获取 Cookie** 或 **重新自动获取 Cookie**，重新登录投资账本。 |
| 账本列表为空，或切换后显示了其他账本 | 确认当前数据源和登录账号，点 **↻** 刷新列表，再选择目标账本。MCP 和 Cookie 分别保存选择。 |
| 卡片显示「上次」或 `--` | 「上次」表示沿用当天上一次有效读数。`--` 表示暂无数据。盈亏和指数分别更新，可在卡片 ⚙ 中点击 **立即更新数据**。 |
| 交易后持仓没变 | 在同花顺投资账本 App 中重新上传数据，再刷新卡片。报告中的账本上传时间可用于核对。 |
| 助手无法查询持仓 | 在插件详情页启用 **持仓报告 Skill**，再到 **设置 → 同花顺持仓 → 登录与账本** 检查登录状态和账本选择。 |
| 卡片有数值，为什么报告仍然失败？ | 卡片可能显示上次读数。报告只使用本次查询结果，请根据报告中的错误提示处理后重试。 |
| 为什么只有账本今日盈亏，没有个股日盈亏？ | 插件在 MCP 模式下只显示账本整体的日盈亏。需要个股明细时可切回 Cookie 再查询。 |

## 已知限制

- 自动获取 Cookie 需要 DSH 所在的电脑安装 Edge 或 Chrome，并能显示登录窗口。也可使用官方 MCP 或手动粘贴 Cookie。
- 持仓报告目前支持人民币沪深股票及 ETF 普通账本，暂不支持融资融券、空头、B 股及其他市场。
- 登录信息只填写在插件设置中，不要放进聊天或定时任务提示。

## Star History

[![Star History Chart for PM25000/dsh-ths-holdings](https://api.star-history.com/svg?repos=PM25000/dsh-ths-holdings&type=Date)](https://www.star-history.com/?repos=PM25000%2Fdsh-ths-holdings&type=date)

## npm 累计下载量

[![dsh-ths-holdings 的 npm 累计下载量](https://raw.githubusercontent.com/PM25000/dsh-ths-holdings/master/assets/npm-download-history.svg)](https://www.npmjs.com/package/dsh-ths-holdings)

## License

[MIT](LICENSE)
