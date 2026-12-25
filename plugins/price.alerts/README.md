# 价格提醒（`price.alerts`）

加密资产价格提醒插件页（`pages`）：设置上限、下限或 24h 涨跌幅阈值，触发后写入活动中心并自动静默去重。

## 功能

- **规则**：币种 + 条件（`above` 价格上限 / `below` 价格下限 / `change_abs` 24h 涨跌幅绝对值）+ 阈值，可启用/停用、删除。
- **触发与去重**：检查时命中条件即 `silenced = true` 并写入活动中心（`messages`，带「确认复位」动作），在条件复位（价格回到阈值内）或手动「确认复位」前不再重复提醒。
- **手动检查**：`check-now` 立即拉取公共行情（CoinGecko）评估所有启用规则并给出 toast 汇总。
- **批量检查任务**：`start-check-task` 发起 `task`，进度事件写入活动中心（`check-task`：准备 → 拉取行情 → 评估阈值 → 完成）。
- **上次检查时间**：卡片底部显示相对时间。

## 已知边界

- 无自动定时检查：需要手动点「立即检查」或发起后台任务（宿主不会周期触发）。
- 规则数据持久化到 `%APPDATA%\AppDock\plugin-data\price.alerts\alerts.json`（开发版 `AppDockDev`）。
- 行情来自 CoinGecko 公共接口，可能限流；失败返回结构化错误，不伪装成成功。

## 安装（开发期）

把 `plugins/price.alerts` 整个目录复制到 `%APPDATA%\AppDockDev\plugins\price.alerts`（开发版），或在 AppDock 中通过「添加插件 → 本地目录」选择该目录（本地安装；插件市场条目见官方仓库）。

## 依赖

- `lib/kit.mjs`（与 `plugins/_shared/kit.mjs` 同步）；币种代码映射见 `main.mjs` 的 `COINGECKO_IDS`（BTC/ETH/SOL/BNB/XRP/ADA/DOGE/SUI/ARB/OP，其余按小写 id 尝试）。
- 协议特性：`messages`、`task`、`checkbox`、`select`（`minAppVersion: 0.3.1`）。
