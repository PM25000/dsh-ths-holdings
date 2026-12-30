<h1 align="center">dsh-ths-holdings</h1>

<p align="center">
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/v/dsh-ths-holdings?style=flat-square" alt="npm version"></a>
  <a href="https://github.com/PM25000/dsh-ths-holdings"><img src="https://img.shields.io/github/stars/PM25000/dsh-ths-holdings?style=flat-square" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-ths-holdings"><img src="https://img.shields.io/npm/dt/dsh-ths-holdings?style=flat-square" alt="Total npm downloads"></a>
  <img src="https://img.shields.io/badge/license-MIT-ff1493?style=flat-square" alt="MIT">
</p>

[中文](README.md) · English ｜ [Install](#installation-and-upgrades) · [Chat](#query-holdings-in-chat) · [Schedule](#schedule-reports)

**Use [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) to read your [Tonghuashun investment ledger](https://tzzb.10jqka.com.cn) and schedule daily portfolio reports.**

- 📊 **Track P&L.** See today's P&L and the Shanghai Composite Index on one floating card.
- 💬 **Ask about your holdings.** Skip screenshots and manual stock entry.
- ⏰ **Schedule a recap.** Get a report after market close. Enable web search to include relevant news.
- 🔒 **Read-only access.** The plugin reads synced holdings and never places trades.

![Floating P&L card with an intraday chart, followed by a chat query and a scheduled report](assets/holdings-demo.gif)

*The demo uses simulated holdings. Intraday charts require Cookie sign-in. The chat and schedule are examples.*

If the plugin saves you time, consider [starring it on GitHub](https://github.com/PM25000/dsh-ths-holdings). Remove account details, credentials and holdings before [reporting an issue](https://github.com/PM25000/dsh-ths-holdings/issues).

> [!IMPORTANT]
> A Tonghuashun API change requires plugin **0.4.0 or later**. On **DSH 0.2.x**, use [0.4.0](#version-compatibility) only in a trusted environment. Keep it off the public internet.

## Installation and upgrades

**Quick start for DSH 0.3.x starting with 0.3.0-rc.1**

1. **Install and enable.** On Desktop, open **Plugins → Add plugin**, enter `dsh-ths-holdings@0.5.1`, confirm trust, then select **Install** and **Enable now**. Web requires a separate installation using the command below.
2. **Sign in and select a portfolio.** Open ⚙ on the card and select **自动获取 Cookie** to sign in. You can also [authorize official MCP](#sign-in-and-portfolio).
3. **Try a query.** Enable **Portfolio report Skill** and ask “Show my holdings in Tonghuashun Investment Ledger.”

For **Web**, run this command on the computer hosting DSH.

```sh
dsh plugin --profile web add dsh-ths-holdings@0.5.1
```

If 0.5.1 is unavailable on npm, substitute `0.5.0` in the package name above. Existing users can check [compatibility and upgrade steps](#version-compatibility).

## Usage

On the plugin page, you can enable the **Portfolio report Skill** and the **Tonghuashun holdings plugin** (floating card) independently. They share sign-in and portfolio selection. Open **⚙** on the card. If the card is hidden or only the Skill is enabled, go to **Settings → Tonghuashun holdings → Sign-in and portfolio**.

### Sign-in and portfolio

- **Cookie sign-in (recommended)** — Enables intraday charts and daily P&L by stock. Click **自动获取 Cookie** and sign in to your investment ledger in the Edge or Chrome window. The plugin saves the Cookie and closes the window automatically. If MCP is active, first click **切回 Cookie** (Switch to Cookie).
- **Official MCP (optional)** — No Cookie is required. Click **连接同花顺官方 MCP（没有分时图）**, then **打开同花顺授权页** to authorize access. You can check holdings, daily portfolio P&L and the Shanghai Composite. Intraday charts and daily P&L by stock are unavailable in this mode.

The plugin selects a single portfolio automatically. If you have several, choose one under **选择账本**. Switching to Cookie keeps your MCP authorization. Each source remembers its own selection, so check the portfolio after switching.

**Using Web remotely?** Automatic Cookie sign-in requires a visible browser window on the computer running DSH. For official MCP, open the authorization page on that same computer. The browser redirects to `127.0.0.1`, so authorization from another device may fail.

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

### Card settings

- Open **⚙** on the card and click **立即更新数据** to refresh P&L and the index. Select **显示金额（¥）** to show the yuan amount alongside the percentage.
- Drag the header up or down along the right edge. The card remembers its position.
- Under **Settings → Tonghuashun holdings**, change the refresh interval (default 60,000 ms, or 60 seconds) or hide the card. Hiding it stops automatic refresh and leaves the Skill available if enabled.

> 💡 The plugin reads the last data synced to your investment ledger. If a trade is missing, upload your data again from the Tonghuashun investment ledger app, then refresh the card.

<details>
<summary>View upload instructions</summary>

![Data upload tutorial](assets/update.png)

</details>

<details>
<summary>View the card in Cookie mode</summary>

### Screenshot

![Daily P&L, intraday chart and Shanghai Composite in Cookie mode](assets/screenshot.png)

*The screenshot shows Cookie mode. Official MCP provides daily P&L without an intraday chart.*

</details>

## Query holdings in chat

Enable **Portfolio report Skill**, sign in and try this message in chat.

> Show my holdings in Tonghuashun Investment Ledger.

The assistant uses the selected portfolio by default. You can also ask “Show holdings from my ‘Long-term investments’ portfolio in Tonghuashun Investment Ledger.” No separate Skill installation, MCP server or manual portfolio ID is required.

Reports normally include an asset overview, holdings and position weights. They distinguish query time from ledger upload time. **Official MCP provides daily P&L only for the portfolio as a whole.** Use Cookie mode for daily P&L by stock. Reports flag missing values instead of treating them as zero.

## Schedule reports

Enable Schedule in DSH and keep DSH running. You can create a task in chat with a message like this.

> Every weekday at 4:30 p.m. Beijing time, check my holdings in Tonghuashun Investment Ledger and generate a holdings and P&L report. Keep this task linked to the currently selected portfolio.

If web search is enabled in DSH, you can also ask for relevant news.

> Every weekday at 9:00 a.m. Beijing time, check my selected portfolio and summarize important news about its holdings.

Ask the assistant to confirm the portfolio name and next run time. Check the portfolio linked to the task after switching data sources. Weekday rules do not automatically exclude exchange holidays.

## Privacy and data security

- The plugin reads your ledger and never places trades. Chat and scheduled reports may include holdings in the DSH model context. Web searches may use the names of securities you hold.
- Enter credentials only on the sign-in page or in plugin settings. Keep Cookies, tokens and authorization codes out of chats, scheduled prompts and public issues. Redact accounts and holdings before sharing screenshots.
- Confirm **退出并清除 Cookie** or **清除本机 MCP 授权** to remove local credentials and the portfolio selection for that source only. Authorization at Tonghuashun remains in place.

## Known Limitations

- Reports currently support ordinary CNY portfolios holding Shanghai/Shenzhen stocks and ETFs. Margin accounts, short positions, B shares and other markets are outside the supported scope.

## Version compatibility

<details>
<summary>Version matrix, Node.js requirements and upgrades</summary>

| DSH version | Plugin version | Test coverage |
| --- | --- | --- |
| 0.3.x starting with 0.3.0-rc.1 | 0.5.1 | Packed installation tests on 0.3.0-rc.1, rc.2 and rc.3. |
| 0.2.x | Stay on 0.4.0 | Previously tested on 0.2.1-rc.2 and 0.2.2-rc.5. |

If you supply your own Node.js runtime for plugin 0.5.1, use a version matching `^24.22.3 || >=26.13.1`. Do not use a compatibility exemption to run plugin 0.5.1 on an older DSH host.

- **DSH 0.3.x** — On Desktop, open **Plugins → Tonghuashun holdings plugin** and select **Update to 0.5.1**. On Web, rerun the [installation command](#installation-and-upgrades). The HTTP endpoints in 0.5.1 require an authenticated DSH owner session.
- **DSH 0.2.x** — Plugin 0.4.0 lacks DSH route admission. Keep 0.4.0 if already installed. To upgrade on Desktop, open **Plugins → Tonghuashun holdings plugin** and select **Update to 0.4.0**. If unavailable, uninstall the old plugin and enter `dsh-ths-holdings@0.4.0` in **Add plugin**. Run `dsh plugin --profile web add dsh-ths-holdings@0.4.0` for Web.

If you installed by package name and the plugin page has a **Versions** section, select **Check again** to look for updates. See the [DSH plugin update guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/client/ui-plugin-manager/README.md#updating-a-bundle).

Fully quit and restart DSH after upgrading. On Web, restart `dsh web` and reload the page. Check your Tonghuashun account and portfolio, then open the card settings and click **立即更新数据** (Refresh now).

</details>

## FAQ / Troubleshooting

<details>
<summary>Installation, upgrades and access</summary>

**Plugins fail to sync or DSH reports `ReactCurrentOwner` after an upgrade**

Install a [compatible version](#version-compatibility), restart DSH and reload the page.

**A plugin endpoint returns 401 or 403**

For 401, reconnect to DSH. For 403, check that you are signed in as the DSH owner and use the controls on the same DSH site. Once access is restored, check your Tonghuashun account if the card still asks you to sign in.

</details>

<details>
<summary>Sign-in and portfolio selection</summary>

**The card says “请配置 Cookie”. Do I need to copy a Cookie?**

No. Open ⚙ on the card, click **自动获取 Cookie** and sign in. You can also use official MCP without a Cookie.

**The card says “请更新 Cookie” or settings show “Cookie 无效”**

Open **⚙** on the card, click **自动获取 Cookie** or **重新自动获取 Cookie**, and sign in again in the browser window. Check the selected portfolio afterward.

**The card says “请授权 MCP” or settings show “需重新授权”**

Open **⚙** on the card and click **检查官方 MCP 授权**. If **打开同花顺授权页** appears, open the link on the computer running DSH and authorize access.

**Where are the intraday chart and Cookie field?**

Official MCP provides daily data. Click **切回 Cookie**, then choose **自动获取 Cookie** or expand **手动粘贴 Cookie**.

**The Cookie sign-in window stays open after I sign in**

Return to the plugin and click **我已登录，继续 →**. If sign-in still does not finish, cancel and try again.

**“正在恢复登录…” or “暂时无法验证”**

Wait for automatic sign-in recovery to finish. If verification is temporarily unavailable, click **↻** beside **选择账本** later to check your sign-in and refresh the portfolio list.

**The portfolio list is empty or the wrong portfolio appears after switching**

Check the active source and account. Click **↻** and select the intended portfolio. MCP and Cookie remember separate selections.

</details>

<details>
<summary>Sync, P&L and card display</summary>

**Holdings and P&L stop updating**

A Tonghuashun API change affects plugin versions before 0.4.0. Choose the version in the [version matrix](#version-compatibility), restart DSH and check your sign-in and portfolio.

**The card shows “上次” or `--`**

P&L and the index refresh independently. “上次” marks the last valid reading from today. `--` means no reading is available. Open **⚙** on the card and click **立即更新数据** to refresh both.

**Where can I see the update time and full status message?**

The bottom left of the card shows the P&L update time and status. Official MCP shows the trading date. Hover over the date to see the query time, or over a truncated message to read it in full.

**My holdings have not changed after a trade**

Upload your data again from the Tonghuashun investment ledger app, then refresh the card. Check the upload time in the report if available.

</details>

<details>
<summary>Chat and reports</summary>

**The assistant cannot query holdings**

Enable **Portfolio report Skill** in the plugin details. Check **Settings → Tonghuashun holdings → Sign-in and portfolio** for the active account and portfolio.

**Why did the report fail when the card still shows values?**

The card may show an earlier reading. Reports use only the current query. Follow the error message in the report and try again.

**Why is daily P&L available for the portfolio but missing for individual stocks?**

In MCP mode, the plugin shows daily P&L only for the portfolio as a whole. Switch to Cookie and query again for per-stock figures.

</details>

<details>
<summary>Dismiss the Star invitation</summary>

**How do I dismiss the GitHub Star invitation?**

Select ×. Starting in 0.5.1, the expanded card shows the invitation once, at least seven days after the first successful P&L reading and after readings on three distinct days. The flag is stored locally. Clearing site data or switching devices resets it. Project and feedback links are also available in Settings.

</details>

## Star History

[![Star History Chart for PM25000/dsh-ths-holdings](https://api.star-history.com/svg?repos=PM25000/dsh-ths-holdings&type=Date)](https://www.star-history.com/?repos=PM25000%2Fdsh-ths-holdings&type=date)

## npm Download History

The chart counts npm package downloads. Repeat installs, upgrades and automated jobs can all add downloads. These totals do not measure unique or active users.

[![Cumulative npm downloads for dsh-ths-holdings](https://raw.githubusercontent.com/PM25000/dsh-ths-holdings/master/assets/npm-download-history.svg)](https://www.npmjs.com/package/dsh-ths-holdings)

## License

[MIT](LICENSE)
