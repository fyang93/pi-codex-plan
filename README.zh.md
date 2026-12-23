# pi-codex-plan

[English](README.md) · [简体中文](README.zh.md)

一个 [pi](https://pi.dev) 扩展，管理 pi 已登录的 ChatGPT（Codex）套餐：

- **输入框下方的额度栏**：5 小时和每周两个窗口的进度条、已用比例、各自的重置倒计时、可用的重置卡数量，以及下一次已公布的额度重置。
- **`/codex reset`**：列出可用的重置卡并兑换一张。

```
Codex │ 5h 2h30m ██        ┃        12% │ Week 3d4h █████████┃        59% │ 2 resets │ reset 12-20 02:00–08:00
```

额度栏跟随 ChatGPT 的登录状态，而不是当前选择的模型，所以在路由器或其他服务商的模型下也会显示。进度条表示已用多少，剩余不足 50% 变黄、不足 25% 变红。每条窗口进度条还会在已过时间比例处画一条 `┃` 平均线（线性匀速参考）。默认使用块状风格（`█`/`▌` 搭配 `toolPendingBg` 背景底槽）；设置环境变量 `PI_CODEX_PLAN_BAR=line` 可切换回细线 `━` 风格（同样保留 `┃` 平均线）。

如果任一可用重置卡将在 14 天内到期，`resets` 数量显示为黄色；7 天内到期则显示为红色（均包含边界）；24 小时内改用与 fast 模式标题相同的动态四色渐变。

已公布的重置紧跟在重置卡数量后面，按本机时区显示时间窗口（发放重置卡时显示 `reset card`），同样使用动态渐变色，终端变窄时最先被省略。只显示尚未结束的预告，不根据过去的间隔猜测；日历获取失败时静默保留上一次的值。

重置预告来自 [AIHOT](https://aihot.news/codex-reset) 的公开 Codex 重置日历，匿名读取，无需 API Key。时间是 AIHOT 根据原帖和历史重置推算的，并非 OpenAI 官方时间表，实际到账仍以你 Codex 里显示的额度为准。

## 安装

```bash
pi install git:github.com/norepfy/pi-codex-plan
```

需要先通过 **`openai-codex`** 登录 ChatGPT：在 pi 里运行 `/login`，选择 **OpenAI Codex (legacy)**（即 `openai-codex` provider）。未登录此通道时，额度栏不显示。

虽然新版 pi 推荐通过 **OpenAI → Sign in with ChatGPT** 调用模型，但这种登录不能替代本扩展所需的 `openai-codex` 登录：它的 OAuth token 会被本扩展使用的额度和重置卡查询接口拒绝。请保留 `openai-codex` 登录，用于查询额度和兑换重置卡；模型调用仍可使用 `openai` 或任意其他 provider。

## 命令

| 命令 | 作用 |
|---|---|
| `/codex` | 刷新套餐额度、API 权益期限及关联组织余额（启用自动刷新后） |
| `/codex credits` | 查看余额，按当前状态管理连接、取消查询或导入表格 |
| `/codex fast` | 切换全局快速模式（默认关闭），设置会在下次启动时恢复；启用时 Codex 字样会显示彩色动效。仅对支持优先处理的 OpenAI/Codex Responses 模型生效，可能消耗更多额度或产生更高的 API 费用。 |
| `/codex reset` | 列出重置卡（最快过期的在前）并兑换一张 |

**API Credits（可选）**：自动刷新余额需要 [pi-browse](https://github.com/norepfy/pi-browse)。在 Chrome 登录 OpenAI Platform 后，选择 `/codex credits` → `Connect Chrome`。未连接时隐藏余额。

当 Chrome 确认本期赠送额度已用完、组织余额为零时，额度栏会隐藏余额并暂停自动查询 Chrome。进入新权益周期后自动恢复查询，Codex 重置不会触发查余额。充值后可运行 `/codex` 或选择 `/codex credits` → `Check balance` 立即查询。

额度每 5 分钟刷新一次，每轮对话结束后也会刷新（最多每分钟一次）。所有打开的 pi 会话共用一份快照（pi agent 目录下的 `codex-plan-usage.json`，由锁文件保护），所以同时开多个会话也不会比单个会话多发请求。`/codex` 总是直接查询后端。兑换前需要确认，**默认选项是取消**，因为兑换会用掉这张卡。

AIHOT 日历同样共用一份快照（`codex-plan-aihot.json`），最多每 10 分钟读一次，并带上 `If-None-Match`，内容没变时只返回 304；开再多会话也不会成倍请求。
收到 `429` 时按 `Retry-After` 暂停（没有该头则暂停 1 小时），其他失败也至少退避 10 分钟。

## 实现

从 pi 的凭据存储（`~/.pi/agent/auth.json` 或 `$PI_CODING_AGENT_DIR/auth.json`）中的 **`openai-codex` 条目**读取 ChatGPT OAuth token，访问 `chatgpt.com`，并匿名读取 AIHOT 的公开重置日历：

| 接口 | 用途 |
|---|---|
| `GET /backend-api/wham/usage` | 速率限制窗口 |
| `GET /backend-api/product-account-links/accounts/{id}` 及其 `/benefits/chatgpt_api_credits_promo` | 核实关联组织与 API 订阅权益期限 |
| `GET /backend-api/wham/rate-limit-reset-credits` | 重置卡 |
| `POST /backend-api/wham/rate-limit-reset-credits/consume` | 兑换一张重置卡 |
| `GET https://aihot.news/api/v1/codex-resets/recent` | 下一次已公布的重置（无鉴权，须开 gzip，10 分钟一次，ETag） |

这些是 ChatGPT 的私有接口，OpenAI 随时可能修改。兑换重置卡会立刻恢复额度，但不会推迟原来的周重置时间（`Week` 窗口的重置倒计时会如实反映）。

重置卡在发放 30 天后过期。返回 `nothing_to_reset` 表示当前额度没有受限，不会消耗重置卡。额度栏的样式参考了 [pi-sub-bar](https://github.com/marckrenn/pi-sub-bar)。本项目与 OpenAI 无关。

## 许可证

MIT
