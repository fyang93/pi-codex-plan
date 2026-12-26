<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-codex.svg" width="96" height="96" alt="pi-codex"></a>
</p>

<h1 align="center">pi-codex</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

在 [pi](https://pi.dev) 输入框下方查看 ChatGPT（Codex）额度、重置卡、API 余额和已公布的重置预告——切换到其他模型服务商时同样显示。

```text
Codex │ 5h 2h30m ━━━━━━━━━━┃━━━━━━━ 12% │ Week 3d4h ━━━━━━━━━┃━━━━━━━ 59% │ 2 resets │ reset 12-20 02:00–08:00
```

## 安装

```bash
pi install npm:pi-buff-codex
```

或使用 Git：`pi install git:github.com/norepfy/pi-codex`。请只选一种来源（`pibuff` 使用 Git）；切换前先在原安装范围执行 `pi remove <旧来源>`。

需要先通过 **`openai-codex`** 登录 ChatGPT：运行 `/login`，选择 **OpenAI Codex (legacy)**。未登录时额度栏保持隐藏。

> 新版 pi 推荐通过 **OpenAI → Sign in with ChatGPT** 调用模型，但其 OAuth token 会被本扩展使用的额度和重置卡查询接口拒绝。请保留 `openai-codex` 登录用于查询和兑换；模型调用仍可使用 `openai` 或任意其他 provider。

## 命令

| 命令 | 作用 |
|---|---|
| `/codex` | 强制刷新套餐额度、API 权益期限及关联组织余额（启用后） |
| `/codex credits` | 查看余额、管理 Chrome 连接、取消查询或导入表格 |
| `/codex fast` | 选择 Standard（默认）、Fast 或 Ultrafast，同一配置目录下的会话实时同步，重启后保留 |
| `/codex reset` | 列出可用重置卡（最快过期的在前）并兑换一张 |

**兑换或开启快速模式前请注意：**
- **兑换重置卡**前会二次确认，**默认选项是取消**，因为兑换会永久消耗该卡。兑换后额度立即恢复，但不会推迟原来的周重置时间（`Week` 倒计时会如实反映）。返回 `nothing_to_reset` 表示当前额度未受限，不会消耗重置卡。重置卡在发放 30 天后过期。
- **Fast 和 Ultrafast** 可能消耗更多额度或产生更高 API 费用，实际权限取决于套餐或工作区。切档只影响后续请求，不中断正在进行的请求。Fast 显示渐变色 `Codex`，Ultrafast 显示渐变色 `Codex✦`。切到不支持所选档位或未知的模型时，临时使用 Standard，切回支持的模型后自动恢复。

## API Credits（可选）

自动刷新余额需要 [pi-browse](https://github.com/norepfy/pi-browse) ≥ 0.2.6。在 Chrome 登录 OpenAI Platform 后，选择 `/codex credits` → `Connect Chrome`。未连接时隐藏余额。

当 Chrome 确认本期赠送额度已用完且组织余额为零时，额度栏会隐藏余额并暂停自动查询，进入新权益周期后恢复（Codex 重置不会触发查余额）。充值后可运行 `/codex` 或 `/codex credits` → `Check balance` 立即查询。

设置、导入的余额和快照存放在 Pi agent 目录的 `codex/` 下。`credits-connection` 只记录用于自动查余额的账号与组织短摘要，不保存 Chrome 凭据。

<details>
<summary>显示规则、轮询与接口</summary>

### 显示规则

- **进度条：** 显示已用比例（超过 50% 变黄、超过 75% 变红）。宽度至少为 6 格时，会在已过时间比例处画一条 `┃` 线性参考线。
- **重置卡数量：** 任一可用卡将在 14 天内到期时变黄、7 天内变红（均含边界），24 小时内改用四色动态渐变。
- **重置预告：** 紧跟重置卡数量之后，按本机时区显示（发放重置卡时显示 `reset card`），使用相同渐变色，窄屏时最先省略。仅显示尚未结束的预告，不根据历史间隔推测，获取失败时静默保留上次的值。
- **预告来源：** 匿名读取 [AIHOT](https://aihot.news/codex-reset) 的公开 Codex 重置日历（无需 API Key）。时间为 AIHOT 根据原帖和历史重置推算，并非 OpenAI 官方时间表。

### 多会话轮询

每 5 分钟及每轮对话结束后自动检查额度（最多每分钟一次）。同一配置目录、同一账号的会话通过带锁的 `codex/usage.json` 共享快照。快照更新后，空闲会话也会立即同步额度、重置卡、已核实的余额及预告，不额外请求 API 或查询 Chrome。断开 Chrome 后，各会话都会隐藏余额。

`/codex` 会强制刷新，重叠的手动刷新共享一次查询结果。兑换重置卡后会单独核验最新额度。

AIHOT 日历通过 `codex/aihot.json` 共享，最多每 10 分钟请求一次并携带 `If-None-Match`（未变化返回 `304`）。收到 `429` 按 `Retry-After` 暂停（无该头则 1 小时），其他失败退避 10 分钟。

若刷新停止，请检查 Pi 配置目录下的 `codex/usage.lock` 和 `codex/aihot.lock`。锁应为目录。若发现同名普通文件，请先关闭共享此配置目录的所有 Pi 会话，将该文件移至备份位置，再重启。不要改动锁目录。

### 接口

从 `~/.pi/agent/auth.json`（或 `$PI_CODING_AGENT_DIR/auth.json`）中的 **`openai-codex` 条目**读取 OAuth token，请求 `chatgpt.com`，并匿名读取 AIHOT 公开日历：

| 接口 | 用途 |
|---|---|
| `GET /backend-api/wham/usage` | 速率限制窗口 |
| `GET /backend-api/product-account-links/accounts/{id}` 及其 `/benefits/chatgpt_api_credits_promo` | 关联组织与 API 权益期限 |
| `GET /backend-api/wham/rate-limit-reset-credits` | 重置卡列表 |
| `POST /backend-api/wham/rate-limit-reset-credits/consume` | 兑换一张重置卡 |
| `GET https://aihot.news/api/v1/codex-resets/recent` | 下一次已公布的重置（无鉴权，须开 gzip，10 分钟一次，ETag） |

以上为 ChatGPT 私有接口，OpenAI 随时可能调整。

</details>

额度栏样式参考了 [pi-sub-bar](https://github.com/marckrenn/pi-sub-bar)。本项目与 OpenAI 无关。

## 许可证

MIT
