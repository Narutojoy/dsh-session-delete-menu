# DSH 会话删除与回收站

DeepSeek Harness 桌面插件。右键左侧会话选择 **「删除对话」**，确认后会话从列表移除，完整记录移动到本机回收站。工作区文件不受影响。

## 功能

- **删除对话**：保留原有右键菜单和二次确认，将会话目录移动到本机 `.session-trash`。
- **回收站入口**：左侧栏新增「回收站」面板，列出备份标题、删除时间、原工作区和 Session ID。
- **恢复**：将备份移回原会话目录，保留原 Session ID，并重新挂回原工作区。目标位置已存在同 ID 会话时拒绝恢复，绝不覆盖。恢复后请重启 Harness 重新载入列表。
- **永久删除**：单项永久删除前二次确认。
- **清空回收站**：清空前二次确认；只处理插件能识别且路径校验通过的备份目录。
- **刷新**：重新扫描本机回收站目录，不依赖会话列表缓存。

## 备份位置

默认位于 DSH 数据目录下的 `.session-trash`（Windows 默认数据目录为 `%USERPROFILE%\\.dsh`；自定义路径以本机配置为准）。回收站面板直接扫描该目录。标题和工作区信息优先读取 `session_projcache`；缓存不可用时显示 Session ID 和备份分组。

插件不会自动清理回收站。永久删除和清空操作不可撤销。请勿手动修改回收站目录结构。

## 安装

使用 Node.js 24.9 或更高版本。下载 GitHub Releases 中的 `.tgz`，用 Desktop 自带 CLI 安装，再重启 DSH。请按实际位置替换路径：

```powershell
& 'C:\\path\\to\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd' plugin --profile desktop add 'C:\\path\\to\\dsh-session-delete-menu-0.2.0.tgz'
```

卸载：用同一 CLI 执行 `plugin --profile desktop remove dsh-session-delete-menu`。卸载不会自动恢复或删除回收站备份。

## 安全边界与兼容性

- 运行中或被其他窗口占用的会话不会被删除或恢复。
- 恢复时必须能验证原会话目录、会话头信息和原工作区；无法验证时备份保留在回收站。
- 永久删除只接受回收站内符合插件命名规则的直接子目录，并拒绝符号链接和路径越界。
- 依赖 DSH 的插件接口；未来宿主版本变更时可能需要适配。

[MIT 许可证](LICENSE)。本项目是独立第三方插件。
