# dsh-ths-holdings 开发指南

## 每次任务必须遵守的文档规则

1. **每次都必须检查并更新 `AGENTS.md`。** 开始任务时先通读本文件，结束前对照本次改动和验证结果更新相关说明，补充遗漏并修正过时内容。
2. **修改 README 前必须先取得用户确认。** 涉及 `README.md`、`README.zh.md` 或 `README.en.md` 时，都要先列出拟修改的文件、内容和原因，等用户明确确认后再动笔。确认前保持原文件不变。

## 项目概况

本仓库是 DeepSeek Harness（DSH）的同花顺投资账本插件。悬浮卡片和持仓报告 Skill 可以独立启停，共用登录状态和账本选择。对投资账本只做查询。

先用 `git status --short --branch` 和 `git diff` 确认已有改动。排查问题时先确认宿主版本、桌面端或网页端、启用的组件、Cookie 或官方 MCP 数据源，再用模拟数据复现。修复缺陷时为原失败场景补回归测试。

## 从哪里开始

| 改动 | 先看这些文件 |
| --- | --- |
| 组件注册、启停和共享服务 | `cordis.patch.yml`、`src/index.ts`、`src/component.ts`、`src/card.ts`、`src/skill.ts` |
| 宿主路由、登录和账本选择 | `src/host.ts`、`src/settings.ts`、`src/acquire.ts`、`src/mcp-auth.ts` |
| HTTP 路由准入、方法与组件推送 | `src/routes.ts`、`src/host.ts`、`src/index.ts`、`tests/package-consumer.smoke.mjs` |
| Cookie 请求、卡片行情和持仓 | `src/transport.ts`、`src/fetch.ts`、`src/ledger.ts` |
| 数据源选择和官方 MCP | `src/mcp-ledger.ts` 中的 `SourceLedger`、`src/mcp-transport.ts` |
| 卡片、轮询和设置页 | `src/client/StockPnlCard.tsx`、`src/client/useCardPolling.ts`、`src/client/components.tsx`、`src/client/Preferences.tsx` |
| 只读工具、返回字段和报告规则 | `src/model.ts`、`src/report-schema.ts`、`skills/ths-portfolio-report/SKILL.md` |

## 组件与宿主兼容性

- 保留卡片入口 ID `ths-holdings`，已有设置挂在这个 ID 下。Skill 入口为 `ths-holdings-skill`。两者按需挂载 `ths-holdings-shared`，共用一个 `HoldingsRuntime`。
- 只开卡片时无需工具或 Skill 服务。只开 Skill 时仍能从设置页登录和选账本。隐藏卡片应停止行情轮询，不能停掉报告功能。
- 组件启停通过 `/api/stock-pnl/components` 同步。增加路由、订阅或定时器时，随所属组件或共享会话释放。验证反复启停、最后一个组件卸载和重新启用。
- 调整加载器时保留共享组的 `config: []` 兼容处理和卡片设置的固定字段路径。检查 `src/index.ts` 的配置校验与 `src/component.ts` 的创建逻辑。
- `tsdown.config.ts` 分别生成 Node ESM 和由宿主加载的浏览器 CJS。保持 `react` 与 `react/jsx-runtime` 由宿主一起提供，避免 React 18/19 混用导致 `ReactCurrentOwner` 错误。
- 扩展兼容范围时一起核对 `package.json` 的导出、peer 依赖、`pnpm-lock.yaml`、安装测试的宿主矩阵和双语 README。开发依赖只代表基线宿主。
- 调整最低兼容版本时，核对双语 README 的 `[!IMPORTANT]`、兼容表、安装命令及 FAQ。保留同花顺接口变更导致的 0.4.0 升级提示和旧版 DSH 的安装步骤。桌面端和网页端均按 DSH 版本指定插件版本，区分 DSH 会话权限与同花顺登录问题。拟改文案仍须先交用户审核。
- 插件 0.5.1 要求 DSH `>=0.3.0-rc.1 <0.4.0-0`。显式 `engines.dsh` 优先于 DSH peer 范围，`>=0.3.0` 会排除 `0.3.0-rc.*`。用 `evaluatePluginCompatibility` 检查不支持的版本，再验证支持版本的实际安装和路由准入。DSH 0.2 用户暂时保留 `dsh-ths-holdings@0.4.0` 时，应明确旧版缺少原生路由准入，仅在受信环境中使用。

## 项目链接与一次性邀请

- 设置页的 GitHub 和反馈链接位于 `src/client/components.tsx`，仅启用 Skill 也应显示。链接只在用户点击时打开，不自动加星，不携带账本标识、凭据或查询参数。
- `src/client/support.ts` 只在本机记录首次使用时间、最近计数的北京时间日期和累计天数（上限 3）。从首次成功读取盈亏满 7 天且已使用至少 3 天后，在展开卡片上邀请一次。后台、过期、缓存和错误读数不触发。展示后或从设置页访问仓库后只保留完成标志。清除站点数据会重置。邀请逻辑不发送网络请求。
- 回归检查 `tests/support.spec.ts`、`tests/client-login.spec.ts` 和 `tests/client-preferences.spec.ts`。用模拟账本核对展开、收起、窄屏、设置页和重新加载。演示中的报告为示意，不能用真实持仓。

## 登录、切换账号与请求恢复

- 全部插件 HTTP 路由（含组件 SSE）经 `registerOwnerRoute` 注册，显式要求 `auth: 'required'`，只接受宿主传入的存活 owner Peer。缺少身份时拒绝请求，禁止绕过准入。SSE 随 Peer 失效或连接关闭释放。独立的 MCP 回调保留回环监听、state 和 PKCE 校验。
- 查询与 SSE 用 GET。自动登录启动、立即检查、取消以及其他设置和授权操作用 JSON POST，保留跨站检查。新增路由时补充安装测试的路径清单，并验证被拒绝的请求不会读取账本、写入凭据、启动浏览器或建立订阅。
- 凭据由宿主管理。日志、样例、截图、开发对话和提交中不得包含真实 Cookie、令牌、授权码、私人持仓或未经脱敏的上游响应。设置接口只接受预设凭据项，不向前端回传已保存的凭据。
- Cookie 与 MCP 分别记住账本。切回 Cookie 保留 MCP 授权。确认清除时只清除相应数据源的本机凭据和选择，不声称撤销了服务端授权。
- 换账号后重新校验账本归属。优先使用明确指定的 `portfolio_id`，其次使用有效的已保存选择。无选择时仅可自动使用唯一账本，多账本返回 `PORTFOLIO_REQUIRED`。指定账本失效时不能改查其他账本。
- Cookie 校验、账本发现、卡片和报告共用 `CookieSession`。排队、恢复和有限重试共用请求期限，等待者取消不能中断其他调用者的共享刷新。发送前重读凭据，只接受同一登录的续期。
- 自动登录、手动保存、清除和静默刷新按凭据引用共用 `src/credential-writer.ts` 的写锁。等待超时后仍须等底层写入结束才释放锁。后台结果写回前核对原凭据，丢弃过期结果。
- 改动 `src/token-refresh-scheduler.ts` 或 `src/silent-refresh.ts` 时覆盖连续 403、恢复中换号、排队取消和刷新失败。临时无法验证时不要提示用户登录已过期。

## 卡片与报告的数据规则

**卡片允许有条件地展示旧读数，报告只使用本次查询结果。**

- 盈亏与上证指数分别判断可用性、更新时间和是否沿用上次读数。某项失败时保留另一项的成功结果。无有效值显示 `--`，真实零值正常显示。不要把传输层的占位零当成行情。
- 仅在数据源、账号、账本和北京时间日期都匹配时沿用旧值，保留原时间并标明「上次」。恢复本地缓存前等待宿主确认 `scope`。切换身份、账本或跨日后丢弃旧值，防止迟到的响应覆盖新选择。
- 点击「立即更新数据」应刷新两项，合并重复点击，完成后只保留一个轮询计时器。刷新时保持已有读数和布局稳定。展开设置保持同宽，时间和状态共用左下角一行，避开右下角输入法区域。
- Cookie 模式支持分时图和个股日盈亏。官方 MCP 只接受明确标为北京时间当天的日盈亏，保留 `quote_date` 和空的 `points`。不要用上一交易日、账本整体盈亏或零填补缺失明细。
- 两个数据源共用 `src/ledger.ts` 的 `validateHolding`。用 `decimal.js` 计算，报告中的十进制值用字符串表示，缺失为 `null`。负价格或负市值应拒绝，数量乘价格与市值超出容差时应告警。
- `status=error`、`data=null` 表示查询失败。只有成功查得 `positions=[]` 才能报告空仓。部分结果展示 `warnings`，按 `analysis_available` 决定能否做衍生分析。
- `ths_get_positions` 的 `totals.day_profit` 是持仓行合计，`ths_get_pnl` 的 `day_profit` 是账本整体盈亏。分别保留查询时间、上传时间和行情日期。修改工具时同步检查返回结构、工具描述与随包发布的 Skill。
- 定时报告由 DSH Schedule 调度，提示中固定 `portfolio_id`。缺少选择时提示配置后结束。兼容新旧调度接口时参考 `tests/schedule-api.mjs`，先判断能力再创建，避免重试产生重复任务。

## 开发与验证

在仓库根目录运行。优先使用 Node 24，版本范围和 pnpm 版本见 `package.json` 的 `engines` 与 `packageManager`。新环境按 CI 执行 `pnpm install --frozen-lockfile --trust-lockfile`。沿用 TypeScript 严格检查和显式的本地导入扩展名，遵循 `.gitattributes`。

代码改动先跑 `pnpm typecheck` 和 `pnpm test`。后者只匹配 `tests/*.spec.ts`。单文件复现可用 `node --import tsx --test tests/client-login.spec.ts`。仅改文档时核对路径、命令和实际行为。

| 改动范围 | 补充验证 |
| --- | --- |
| 登录、凭据和请求 | 重点看 `tests/credential-writer.spec.ts`、`tests/transport.spec.ts`、`tests/card-deadline.spec.ts`。改浏览器登录时跑 `pnpm test:browser`，会打开隔离的可见浏览器访问本地测试页。 |
| 数据解析和报告 | 对照 `tests/ledger.spec.ts` 与 `tests/mcp-ledger.spec.ts`，覆盖缺字段、异常金额、多账本和数据源切换。 |
| 卡片与布局 | 检查 `tests/client-login.spec.ts` 和 `tests/client-preferences.spec.ts`。布局改动还要在浏览器观察展开、收起、金额开关、长提示和刷新前后的尺寸。 |
| 构建、依赖、导出、宿主兼容或打包资源 | Node 24 执行 `pnpm test:package --all-hosts`。脚本会重建、打包、在独立目录安装并验证各宿主与客户端渲染，可能需要联网。默认不带参数只测基线。 |
| Desktop 集成 | 已安装 Desktop 时运行 `pnpm test:desktop-compat`。使用隔离的 `DSH_HOME` 和模拟账本。要求验证定时功能时加 `--require-schedule`，避免把宿主缺少服务当成通过。 |
| 定时报告 | 先 `pnpm build`，将 `DSH_SOURCE_ROOT` 指向已构建的 DSH 源码目录，再运行 `pnpm test:schedule`。核对工具调用和最终保存的报告，仅收到投递回执还不够。 |

- `pnpm build` 会先清理 `lib/`。不要并行运行会清理同一输出目录的构建或集成测试。不要手改或提交 `lib/`、`dist/`、本地包和测试配置目录。
- 打包测试在 `dist/` 下用 `pnpm install --ignore-workspace` 独立安装，避免主项目的工作区配置影响验证。Windows 上的 Node 26 在该测试目录使用 `hoisted` 布局，避免目录联接导致 jsdom 的间接依赖无法解析。Node 24 和 Linux CI 保留默认布局。
- 若已有依赖且 pnpm 意外要求删除并重装 `node_modules`，先检查环境。可用 `npm run typecheck` 和 `npm test` 调用相同脚本，不要强制清空依赖。安装包测试仍通过 pnpm 运行。
- 汇报时列出实际宿主版本、测试范围和未验证项。分开说明模拟账本、打包安装、已安装 Desktop 和真实账号验收。不要用用户日常配置做故障注入。

## 文档、提交和发布

- 中文首页为 `README.md`，`README.zh.md` 保留完整副本以兼容旧链接和章节锚点，英文版为 `README.en.md`。双语首页引用 `assets/holdings-demo.gif`。动图使用模拟账本，依次展示放大的悬浮卡片、对话查询和定时报告。首幕标明加速演示，按模拟交易时间同步更新分时线、盈亏、指数涨跌幅和时间，收盘盈亏应与对话示例一致。更新后在桌面和 390 像素宽的手机视口核对首屏和数字可读性。快速安装保留旧版 DSH 的可见提示，详细升级步骤与分类 FAQ 使用折叠区。核对中英文导航时同时检查折叠内容与原有章节锚点。打包测试会检查三份文档、语言切换链接、中文副本一致性及动图资源。

- 核对 Awesome DSH Plugin 收录信息时，以[上游条目](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/data/plugins/PM25000__dsh-ths-holdings.yml)和[贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)为准。更新时只改该 YAML，合并后上游自动生成双语 README。描述应区分读取账本与券商实时同步，兼顾悬浮卡片和持仓报告 Skill，提及分时图时注明仅限 Cookie 模式。
- 申请移除 HTTP 路由提示前，按 [Awesome 路由迁移指南](https://awesome-dsh-plugin.com/guides/dsh-route-admission-and-023-migration/) 核对实际安装来源。确认 npm `latest` 已包含宿主版本限制和全路由准入修复再提收录 PR。
- DSH 已安装插件共用 `assets/icon.png`（256 × 256，最大 256 KiB）。`package.json` 顶层 `icon` 供组合包和卡片使用，Skill 通过 `exports["./skill/icon"]` 单独解析。保留 `./package.json` 导出和 PNG 打包规则。安装测试用 `readPluginMeta` 核对两个入口，Desktop 测试核对组合包和两个组件行返回的图片。
- Awesome 条目的可选 `icon` 写入 `plugins.json`，供 dsh-market 等客户端使用。核对展示时看 dsh-market 卡片作者名旁的 16 像素圆形图标，Awesome 官网列表和详情页标题不显示该字段。
- 替换图标时检查 16、24 和 32 像素预览，用 `npm pack --dry-run --ignore-scripts` 核对打包清单。Awesome 条目的 `icon` 使用 [master 上的 PNG](https://raw.githubusercontent.com/PM25000/dsh-ths-holdings/master/assets/icon.png)。先推送插件图标，再匿名下载并比对 SHA-256，确认一致后提交收录更新。路径不变时无需为换图单独修改条目。
- 用户可见行为变化时，检查中英文 README 和 FAQ，按文首规则取得用户确认后再同步修改。用 `dsh plugin --help` 核对安装语法，`add` 后的参数会转交 pnpm。按实际影响更新 `src/client/locales.ts` 和 `locale/`。登录说明推荐 Cookie，官方 MCP 为可选方式。修改图片时确认 GitHub 和 npm 包中的引用都可用。
- 提交前核对差异，按主题拆分，只纳入本次改动。按用户指定的阶段停下，提交、推送、合并和发布分别处理。日常维护无需升版或打标签。推送前核对远端分支和待推送提交，使用 `--no-follow-tags` 避免随分支推送版本标签。
- 按近期版本流程准备发布时，先查已有 Issue 和 PR，避免重复创建。用关联 Issue 的草稿 PR 汇总变更、兼容范围和验收结果。审核时对照远端最新提交核对 CI、普通评论和未解决的行内讨论。作者自审记录与其他维护者的批准分开报告。
- 准备版本时同步 `package.json` 与 `src/mcp-transport.ts` 的 `clientInfo.version`。在打标签前将中文说明放入对应提交的 `docs/releases/v<版本>.md`，缺失或空文件时由 GitHub 自动生成。
- `.github/workflows/ci.yml` 验证 PR 和 `master` 推送。Node 24 测 DSH 0.3.0-rc.1、rc.2、rc.3，Node 26 测基线 rc.1，矩阵见 `tests/package-install.smoke.mjs`。
- `.github/workflows/publish.yml` 校验标签与包版本完全一致。推送对应的 `v<版本>` 标签后，通过 OIDC 将构建好的包发布到 npm，成功后才创建附带同一安装包的 GitHub Release。保留 OIDC 单一发布方式。
- 手动运行发布工作流默认只打包。只有在匹配标签上显式勾选发布才会发布 npm，手动运行不会创建 GitHub Release。发布后分别核对 npm 版本、安装包和 GitHub Release。
