# AppDock Plugins

AppDock 官方插件目录与自营多插件仓库。

## 仓库结构

- `index.json`：AppDock 插件管理与语言包页读取的官方目录（由 CI 校验）。
- `appdock-plugins.json`：多插件仓库集合清单，AppDock 指向本仓库时会逐个列出这里的子插件供选择安装。
- `plugins/<name>/plugin.json`：每个子插件自己的清单与实现。
- `schema/index.schema.json`：索引 JSON Schema。
- `scripts/validate.mjs`：本地与 CI 通用的结构与一致性校验脚本。

## 多插件仓库约定

一个 GitHub 仓库可以包含多个 AppDock 插件。在仓库根目录放置 `appdock-plugins.json`：

```json
{
  "schemaVersion": 1,
  "plugins": [
    { "path": "plugins/demo", "name": "演示插件", "description": "..." },
    { "path": "plugins/git", "name": "Git 项目", "description": "..." }
  ]
}
```

每个 `path` 下有自己的 `plugin.json`，可以是控制台小组件（`widgets`）、顶级页面（`pages`）、自定义配色主题（`themes`）或纯数据语言包（`locales`）。单个插件仍然只能在 `widgets` 与 `pages` 中二选一；`themes` 可以与它们共存，也可以单独构成纯主题包（不需要 `entry`），`locales` 也可以单独构成纯语言包。兼容旧单插件仓库（根目录直接 `plugin.json`）。

## 主题插件

`plugin.json` 可以声明 `themes` 数组，为 AppDock 提供自定义配色主题；纯主题包不需要 `entry`、`widgets` 或 `pages`。完整示例见 `plugins/theme-aurora/plugin.json`。

- 每套主题字段：`id`、`name`、可选 `description`、`dark`、`light`。
- `dark` / `light` 必须各自包含全部 24 个调色板字段：`bg`、`topbar`、`sidebar`、`drawerBg`、`drawerBgDeep`、`modalBg`、`modalBgDeep`、`toastBg`、`text`、`text2`、`muted`、`ink`、`accent`、`accent2`、`warn`、`warnSoft`、`ok`、`okSoft`、`danger`、`dangerSoft`、`overlayRgb`、`overlayGain`、`scrim`、`scrimGain`。
- 颜色字段为 `#RRGGBB`；`overlayGain` / `scrimGain` 为 `0..=2` 的数字。
- 单个插件最多声明 16 套主题；主题 `id` 在插件内唯一。

## MCP 工具（`mcpTools`）

需要向 AppDock 内置 MCP Server 暴露 AI 工具的插件，可在 `plugin.json` 添加 `mcpTools`（最多 16 个，声明后必须有 `entry`）：

```json
"mcpTools": [
  {
    "name": "list_notes",
    "title": "列出笔记",
    "description": "列出指定笔记组件里的笔记",
    "readOnly": true,
    "inputSchema": { "type": "object", "properties": {} }
  }
]
```

- `name`：1–48 位小写字母、数字或 `_`，插件内唯一；宿主暴露为 `appdock_plugin_<plugin>_<tool>`。
- `title` ≤80 字符、`description` ≤500 字符；`readOnly` 与 `destructive` 不能同时为 `true`。
- 调用时宿主以 `method: "mcp"` 启动插件，请求包含 `tool`、`args` 与只读宿主上下文；插件返回 `{"ok": true, "result": ...}`（失败使用结构化错误字段）。
- 完整协议见 [AppDock 插件文档](https://github.com/EasyGame-Vac/appdock/blob/main/docs/plugins/README.md)；示例见 `plugins/notes/plugin.json`。

## 语言包插件

`plugin.json` 可以声明 `locales` 数组，为 AppDock 提供纯数据界面语言包；纯语言包不需要 `entry`、`widgets`、`pages` 或 `themes`，不会启动任何外部进程。完整示例见 `plugins/locale-zh-tw/plugin.json` 与 `plugins/locale-zh-tw/locales/zh-TW.json`。

```json
{
  "id": "locale.zh-TW",
  "name": "繁體中文",
  "version": "1.0.0",
  "description": "繁體中文介面語言包",
  "author": "AppDock",
  "apiVersion": 1,
  "locales": ["zh-TW"]
}
```

- `locales` 为 BCP 47 风格语言标签数组，最多 16 个；每个标签必须在 `locales/<locale>.json` 提供有效语言包文件。
- 语言包格式：`{ "locale": "zh-TW", "name": "繁體中文", "messages": { "中文源文或语义 key": "译文" } }`；空字符串视为未填写，会回退到英文 / 中文源文。
- `index.json` 里的语言包条目增加 `"locale": "zh-TW"` 字段，AppDock 插件市场的「语言包」页会列出并支持一键安装/更新。
- 普通插件也可以在 `locales/` 下附带数据语言包，但插件自身返回的 UI 文案仍应由插件按请求里的 `locale` 本地化。

## 让 GitHub 探索发现你的插件

1. 仓库包含 `appdock-plugins.json`（多插件）或根目录 `plugin.json`（单插件）。
2. 在 GitHub 仓库添加 topic：`appdock-plugin`。
3. 确保 `plugin.json` 的 `apiVersion` 为 `1`，`id` 不以 `core.` 开头。
4. 可选：提 PR 把插件条目加入 `index.json`，进入官方目录（需要经过审核）。

## 索引条目

```json
{
  "id": "demo.plugin",
  "name": "演示插件",
  "version": "1.0.0",
  "description": "...",
  "author": "AppDock",
  "repo": "EasyGame-Vac/appdock-plugins",
  "ref": "main",
  "subdir": "plugins/demo",
  "icon": "sparkle",
  "apiVersion": 1,
  "minAppVersion": "0.1.0",
  "tags": ["演示", "插件开发"]
}
```

- 同一个 `repo` 可以出现多个条目，通过 `subdir` 区分要安装的子插件。
- 语言包条目需要额外提供 `locale`（如 `"locale": "zh-TW"`），与插件 `locales` 声明一致。
- 官方条目建议固定 `ref` 为 tag / commit，避免安装内容漂移；如果希望 AppDock 设置页的「检查更新」直接读取默认分支最新清单，则使用分支名（如 `main`）。更新仍需预览确认，不会静默安装。
- 图标使用 AppDock 内置图标白名单。
- 修改 `index.json` 或插件清单后运行：

```powershell
node scripts/validate.mjs
```

## 安全说明

插件是本机外部进程，按当前用户权限运行，没有沙箱隔离。AppDock 安装前会展示 `plugin.json` 预览（入口命令、提供功能）并要求确认；纯数据语言包 / 主题不会启动外部进程。GitHub topic 搜索到的第三方插件未经官方审核，请只安装你信任的来源。
