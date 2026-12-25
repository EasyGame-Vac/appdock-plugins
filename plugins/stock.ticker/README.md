# 股票行情插件（stock.ticker）

## 数据源评审（先于开发）

| 数据源 | 覆盖市场 | Key | 延迟与限流 | 合规与风险 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Yahoo Finance Chart (`query1.finance.yahoo.com/v8/finance/chart`) | 美股 / 港股 / A 股（`.SS`/`.SZ`） | 无需 | 约 15 分钟延迟（视市场），高并发易 429 | 非商业官方公开 SLA，仅供个人只读展示 | 主源（带缓存与退避） |
| 腾讯财经行情 (`qt.gtimg.cn`) | A 股 / 港股 / 美股 | 无需 | 延迟或准实时，返回 GBK 文本 | 第三方网页接口，可能限流/改版 | 仅作备用评审，默认不启用防编码/合规风险 |
| Stooq CSV | 美股 / ETF | 无需 | EOD / 延迟 | 需按市场后缀转换，覆盖面较窄 | 备选 |
| Alpha Vantage / Finnhub / TwelveData | 全球股票 | 需要用户自备 Key | 免费档 5–60 req/min | 合规明确 | 推荐生产或高频场景由用户填入 `settings.json` |

## 用户配置（可选）

配置文件位于 `%APPDATA%\AppDock\plugin-data\stock.ticker\settings.json`（开发版为 `AppDockDev`）：

```json
{
  "cacheTtlSecs": 60,
  "timeoutMs": 6000,
  "apiBaseUrl": "https://query1.finance.yahoo.com",
  "delayMinutes": 15
}
```

- 如需通过自有反代访问，可修改 `apiBaseUrl`（仅保存在本地用户数据目录，不入库）。
- 本插件仅作信息展示与记账辅助，**不提供投资建议**。

## 代码格式

- 美股：`AAPL`、`MSFT`、`NVDA`
- 港股：`0700.HK`、`9988.HK`
- A 股：`600519.SH`（自动映射为 `.SS`）、`000001.SZ`
