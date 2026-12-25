# 金融小工具（`finance.tools`）

零网络依赖的金融与行情辅助工具集，插件页形态（`pages`），打开即用、不访问网络。

## 功能（四个页签）

- **定投计算**：输入初始本金、每月定投、年数、预期年化，实时计算定投终值与收益（`changeAction: update-dca` 防抖，输入即出结果）。
- **复利 / 年化**：支持「已知年化求终值」与「已知目标反推年化」两种模式（`set-compound-mode` 切换）。
- **汇率换算**：金额 + 币种互换，内置离线基准汇率，可保存自定义汇率或恢复基准（`set-custom-rate` / `reset-rates`）。
- **比特币减半 & 日历**：半自动估算减半倒计时（可手动校准当前区块高度 `set-block`）；维护行情日历事件（`add-event` / `delete-event`）。

## 交互

- 所有数值输入使用 `input` + `changeAction`（250ms 防抖），不用点按钮即可看到结果。
- 模式切换、页签切换为普通 `action`，状态不落盘（计算器每次打开用默认值，无用户数据）。
- 不提供投资建议，仅作计算辅助。

## 安装（开发期）

把 `plugins/finance.tools` 整个目录复制到 `%APPDATA%\AppDockDev\plugins\finance.tools`（开发版），或在 AppDock 中通过「添加插件 → 本地目录」选择该目录（本地安装；插件市场条目见官方仓库）。

## 依赖

- 仅 `node:` 内置模块 + `lib/kit.mjs`（与 `plugins/_shared/kit.mjs` 同步），无网络请求、无 API Key、无本地数据文件。
- 协议特性：`variant: "tab"`、`changeAction`、`select`、`progress`（`minAppVersion: 0.3.1`）。
