<h1 align="center">dsh-ths-holdings</h1>

<p align="center">
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/v/dsh-ths-holdings?style=flat-square" alt="npm version"></a>
  <a href="https://github.com/PM25000/dsh-ths-holdings"><img src="https://img.shields.io/github/stars/PM25000/dsh-ths-holdings?style=flat-square" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/license-MIT-ff1493?style=flat-square" alt="MIT">
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/dt/dsh-ths-holdings?style=flat-square" alt="npm version"></a>
</p>

English | [中文](README.zh.md)

A **Tonghuashun holdings plugin** providing a floating **position P&L card** and a **portfolio report Skill** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) Desktop and Web. It automatically syncs your **real portfolio data** from the [Tonghuashun investment-ledger](https://tzzb.10jqka.com.cn) (同花顺投资账本) — no manual stock picking. The card shows **今日盈亏** (today's P&L) and **上证指数** (Shanghai Composite Index), with gains in red and losses in green. Cookie mode also supports an intraday chart.

Unlike watchlist tools, this plugin reads your **actual positions** and shows your **real profit & loss** — both as a percentage and as a yuan amount — updating every 60 seconds by default.

## Screenshots

![dsh-ths-holdings card](assets/screenshot.png)

## Version compatibility

Plugin **0.3.2** targets the DSH **0.2 series** and has been tested with Desktop **0.2.0-rc.2**, without a compatibility exemption. For DSH 0.1, keep plugin **0.2.0**; this migration does not support the older host.

**0.3.2** lets you enable the card and portfolio report Skill independently, sharing sign-in and portfolio selection. All card settings remain available; with only the Skill enabled, configure sign-in under **Settings → Tonghuashun holdings**. Fully quit and restart DSH after upgrading.

## Installation

### Desktop

1. Open DSH Desktop and select **Plugins** in the sidebar.
2. Select **Add plugin** and enter `dsh-ths-holdings` in the package field.
3. Confirm that you trust the plugin as prompted, then select **Install**.
4. When installation finishes, select **Enable now**. The floating card appears at the bottom-right corner. If a restart is requested, fully quit Desktop and reopen it.

Desktop does not currently update plugins automatically. To upgrade an installed version, uninstall it from the Plugins page, then install the new version. See the [official DSH installation guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-plugin-manager/README.md#installing-a-bundle).

### Web

Run in a terminal:

```sh
dsh plugin --profile web add dsh-ths-holdings
```

After installation, **restart `dsh web`** and refresh the DSH page. The floating card appears at the bottom-right corner.

Desktop and Web manage their plugins separately; use the installation method for the application you run.

## Usage

The plugin details page provides two independent component switches:

- **Portfolio report Skill**: holdings queries in ordinary chat and scheduled reports.
- **Tonghuashun holdings plugin (card component)**: the floating card with P&L and index data.

Both components share your sign-in and portfolio selection. Click **⚙** on the card to get started. If only the Skill is enabled, go to **Settings → Tonghuashun holdings → Sign-in and portfolio**.

**Official MCP (recommended)**

Click **连接同花顺官方 MCP（没有分时图）** and follow the prompts to authorize access. The card shows daily P&L and the Shanghai Composite. For an intraday chart, use Cookie mode.

**Automatic Cookie sign-in**

1. In Cookie mode, click **自动获取 Cookie**.
2. Sign in to the Tonghuashun investment ledger in the Edge or Chrome window. The plugin saves the Cookie and closes the window automatically.

If you have several portfolios, choose one under **选择账本**. Switching back to Cookie keeps your MCP authorization. Each source remembers its own portfolio, so check your selection after switching.

**Card and sign-in settings**

- Click **立即更新数据** to refresh P&L and the index. **上次** marks the last available reading. `--` means no data is available.
- Under **Settings → Tonghuashun holdings**, change the refresh interval (60 seconds by default) or hide the card. Hiding it stops automatic refresh and leaves the Skill available.
- Choose **退出并清除 Cookie** or **清除本机 MCP 授权** to remove the local credentials and portfolio selection for that source. This leaves authorization at Tonghuashun unchanged.

<details>
<summary>Paste a Cookie manually (optional)</summary>

1. Open [https://tzzb.10jqka.com.cn](https://tzzb.10jqka.com.cn) and log in.
2. **Click the browser's top-right menu → More tools → Developer tools** (`…` in Edge, `⋮` in Chrome). F12 may have no effect on this page; open the tools through the browser menu.
3. **Keep developer tools open**, select **Network**, then refresh the ledger page to record requests.
4. Select a page or ledger API request to **`tzzb.10jqka.com.cn`**. Under **Headers → Request Headers**, copy the complete **Cookie** value. Copy only the `name=value; name2=value2` portion, without the `Cookie:` prefix; do not copy a response's `Set-Cookie` header.
5. Back in DSH, open the card settings, switch to Cookie and expand **手动粘贴 Cookie**, paste the Cookie, and click **保存 Cookie**.
6. When using the Cookie source, check the connection status shown in the card settings.

If you cannot copy the Cookie, use **自动获取 Cookie** instead.

</details>

> 💡 After completing a new trade, re-upload your data from the investment-ledger **app** to the web version so your holdings stay consistent between the two.
>
> ![Data upload tutorial](assets/update.png)

## Query holdings in chat

Installing the plugin and enabling the **Portfolio report Skill** component automatically makes the bundled `ths-portfolio-report` Skill available in ordinary chat and scheduled tasks. No separate Skill installation or MCP server is needed. Sign-in and portfolio selection use either the card settings or **Settings → Tonghuashun holdings → Sign-in and portfolio**; you do not need to find or enter a portfolio ID.

After signing in, simply say in DSH chat:

> Show my holdings in Tonghuashun Investment Ledger.

The assistant uses the selected portfolio. If several are available and none is selected, choose by name when asked. You can also say “Show holdings from my ‘Long-term investments’ portfolio in Tonghuashun Investment Ledger.”

Reports default to an asset overview, the full holdings table and the largest positions. They include security names and codes, quantities, cost and current prices, market values, portfolio weights, holding P&L and daily P&L. Query time and ledger upload time are shown separately; missing data is identified rather than treated as zero.

## Schedule reports

For example, say:

> Every weekday at 4:30 p.m. Beijing time, check my holdings in Tonghuashun Investment Ledger and generate a holdings and P&L report. Keep this task linked to the currently selected portfolio.

You can also include relevant news:

> Every weekday at 9:00 a.m., check my holdings in Tonghuashun Investment Ledger and tell me about important news related to those holdings.

Have the assistant confirm the portfolio name and next run time. Scheduled reports require a running DSH host with Schedule enabled. Weekday rules do not automatically exclude exchange holidays.

## Features

- **📊 Position P&L** — refreshes every 60 seconds by default, with an adjustable interval
- **¥ Show amount** — select **显示金额（¥）** to show the yuan amount alongside the percentage
- **📈 Intraday chart** — appears in Cookie mode once there are at least two data points
- **🇨🇳 Shanghai Composite Index** — displayed alongside P&L
- **🔄 Portfolio selection** — a single portfolio is selected automatically. Choose from the dropdown if you have several.
- **⚙ Sign-in and settings** — connect to official MCP or get a Cookie automatically using Edge or Chrome
- **↕ Draggable card** — drag the header along the right edge. The card remembers its position.

## FAQ / Troubleshooting

| Question or message | What to do |
|---|---|
| The card says “请配置 Cookie”. Do I need to copy a Cookie? | Open ⚙ and connect or switch back to official MCP, or click **自动获取 Cookie**. |
| Official MCP shows “需重新授权” | Click **检查官方 MCP 授权**. If **打开同花顺授权页** appears, follow the link to authorize access. |
| Where are the intraday chart and Cookie field? | Official MCP provides daily data. Click **切回 Cookie**, then choose **自动获取 Cookie** or expand **手动粘贴 Cookie**. |
| The Cookie sign-in window stays open after I sign in | Return to the plugin and click **我已登录，继续 →**. If sign-in still does not finish, cancel and try again. |
| “正在恢复登录…” or “暂时无法验证” | Wait while sign-in recovery is running. If verification is temporarily unavailable, try **↻** beside **选择账本** again later. |
| “Token 已过期” or “Cookie 无效” | In Cookie mode, click **自动获取 Cookie** or **重新自动获取 Cookie** and sign in to the ledger again. |
| The portfolio list is empty or the wrong portfolio appears after switching | Check the active source and account. Click **↻** and select the intended portfolio. MCP and Cookie remember separate selections. |
| The card shows “上次” or `--` | “上次” marks the last valid reading from today. `--` means no data is available. P&L and the index update independently. Click **立即更新数据** in ⚙ to refresh both. |
| My holdings have not changed after a trade | Upload your data again from the Tonghuashun investment ledger app, then refresh the card. Check the upload time in the report. |
| The assistant cannot query holdings | Enable **Portfolio report Skill** in the plugin details. Check **Settings → Tonghuashun holdings → Sign-in and portfolio** for the active account and portfolio. |
| Why did the report fail when the card still shows values? | The card may show an earlier reading. Reports use only the current query. Follow the error message in the report and try again. |
| Why is daily P&L available for the portfolio but missing for individual stocks? | In MCP mode, the plugin shows daily P&L only for the portfolio as a whole. Switch to Cookie and query again for per-stock figures. |

## Known Limitations

- Automatic Cookie sign-in requires Edge or Chrome and a visible desktop session on the computer running DSH. You can also use official MCP or paste a Cookie manually.
- Reports currently support ordinary CNY portfolios holding Shanghai/Shenzhen stocks and ETFs. Margin accounts, short positions, B shares and other markets are outside the supported scope.
- Enter login information only in plugin settings, not in chat or scheduled prompts.

## Star History

[![Star History Chart for PM25000/dsh-ths-holdings](https://api.star-history.com/svg?repos=PM25000/dsh-ths-holdings&type=Date)](https://www.star-history.com/?repos=PM25000%2Fdsh-ths-holdings&type=date)

## npm Download History

[![Cumulative npm downloads for dsh-ths-holdings](https://raw.githubusercontent.com/PM25000/dsh-ths-holdings/master/assets/npm-download-history.svg)](https://www.npmjs.com/package/dsh-ths-holdings)

## License

[MIT](LICENSE)
