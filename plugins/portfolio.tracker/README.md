# 持仓与资产组合（`portfolio.tracker`）

多市场持仓记账与资产分布页面（`pages`），**不做券商自动同步，不提供投资建议，仅作本地记账与分布展示**。

## 功能

- **持仓页签**：手动录入标的代码、数量、成本价、可选现价、币种与市场，自动计算 成本市值 / 现值 / 浮盈（金额与百分比）/ 权重占比。
- **资产分布**：按市场汇总占比与占比条。
- **CSV 导入**：弹窗内粘贴 `代码,数量,成本价,现价(可选),币种,市场` 多行文本，解析后批量导入，非法行跳过并计数提示。
- **多币种折算**：按 `fxRates` 离线默认汇率折算到基准货币（USD/CNY/HKD/EUR/JPY），可在 `settings.json` 的 `fxRates` 覆盖。
- **只读钱包余额**：支持 BTC（mempool.space）与 ETH（BlockCypher）公开地址余额查询并展示，不签名、不转账。
- **基准货币切换**：USD/CNY/HKD/EUR/JPY 一键切换，汇总与各行同步折算。

## 已知边界

- **当日盈亏**依赖手工录入的 `dayChangePct`（默认 0），**未接实时行情**；现价也需手输或由 CSV 带入。
- 不保存任何私钥，只查询公开地址余额。
- 数据持久化到 `%APPDATA%\AppDock\plugin-data\portfolio.tracker\portfolio.json`（开发版 `AppDockDev`）。

## 安装（开发期）

把 `plugins/portfolio.tracker` 整个目录复制到 `%APPDATA%\AppDockDev\plugins\portfolio.tracker`（开发版），或在 AppDock 中通过「添加插件 → 本地目录」选择该目录（本地安装；插件市场条目见官方仓库）。

## 依赖

- `lib/kit.mjs`（与 `plugins/_shared/kit.mjs` 同步）；BTC/ETH 余额查询访问公开接口，失败会给出明确错误，不伪装成 0。
- 协议特性：`variant: "tab"`、`surface: "panel"` / `"card"`、`dialog`、`select`、`progress`（`minAppVersion: 0.3.1`）。
