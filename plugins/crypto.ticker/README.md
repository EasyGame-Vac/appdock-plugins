# 加密行情（crypto.ticker）

AppDock 加密行情小组件原型：只读、公共接口、无 API Key。

## 安装（开发期）

把 `plugins/crypto.ticker` 整个目录复制到 `%APPDATA%\AppDockDev\plugins\crypto.ticker`（开发版）或 `%APPDATA%\AppDock\plugins\crypto.ticker`（发布版），或在 AppDock 中通过「添加插件 → 本地目录」选择该目录。然后在控制台「添加小部件 → 插件」中找到「加密行情」。

## 功能

- 自选币种列表：现价、24h 涨跌幅（涨绿跌红）、24h 高/低、成交额
- 添加/移除自选：输入币种代码（如 `BTC`、`doge`），添加前会先校验该币种能拉到行情
- 手动刷新 + 每 30 秒自动刷新
- 数据缓存 45 秒；数据源失败时显示缓存并标注「缓存」和失败原因；无缓存时返回明确错误
- 多个组件实例各自保存自选列表（按 `instanceId` 隔离）

## 数据源

- 主：CoinGecko `https://api.coingecko.com/api/v3/coins/markets`（USD 口径）
- 兜底：Binance 公共数据 `https://data-api.binance.vision/api/v3/ticker/24hr`（USDT / USDC 对）

> 注意：`api.binance.com` 在部分网络区域返回 451（受限地区），因此默认使用 `data-api.binance.vision`。公共接口可能限流或变更，插件会显示明确失败原因。行情仅作展示，不构成投资建议。

## 数据文件

`APPDOCK_PLUGIN_DATA_DIR` 下按实例保存：

- `instances/w-<item_id>/watchlist.json`：自选币种
- `instances/w-<item_id>/cache.json`：最近一次成功行情缓存

## 已知限制 / 后续

- 暂无迷你走势图（sparkline）与单币种详情页
- 未做 MCP 工具、未支持多种计价货币 / 汇率换算
- 未在 AppDock 界面中实际点开验收（仅通过宿主协议解析器本地校验）
