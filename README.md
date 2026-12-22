# AppDock Plugins

AppDock 官方插件目录与自营多插件仓库。

## 仓库结构

- `index.json`：AppDock「发现插件」读取的官方目录（由 CI 校验）。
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

每个 `path` 下有自己的 `plugin.json`，可以是控制台小组件（`widgets`）或顶级页面（`pages`），但单个插件只能二选一。兼容旧单插件仓库（根目录直接 `plugin.json`）。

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
- 官方条目建议固定 `ref` 为 tag / commit，避免安装内容漂移；如果希望 AppDock 设置页的「检查更新」直接读取默认分支最新清单，则使用分支名（如 `main`）。更新仍需预览确认，不会静默安装。
- 图标使用 AppDock 内置图标白名单。
- 修改 `index.json` 或插件清单后运行：

```powershell
node scripts/validate.mjs
```

## 安全说明

插件是本机外部进程，按当前用户权限运行，没有沙箱隔离。AppDock 安装前会展示 `plugin.json` 预览（入口命令、提供功能）并要求确认；GitHub topic 搜索到的第三方插件未经官方审核，请只安装你信任的来源。
