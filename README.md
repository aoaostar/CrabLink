# CrabLink

**简洁、好用的 Windows 远程桌面（RDP）连接管理工具。**

把常用的办公电脑、服务器和家庭主机集中放在一起管理：打开软件点一下就能连接，支持多标签、独立窗口、标签分类、明暗双主题，连接信息和密码只保存在你自己的电脑上。

![平台](https://img.shields.io/badge/平台-Windows%2010%20%2F%2011-blue) ![许可证](https://img.shields.io/badge/License-MIT-green)

## 界面预览

> 截图中使用的是示例数据；主机地址与登录账号均已做像素马赛克遮挡处理。

<table>
  <tr>
    <td width="50%" valign="top" align="center">
      <strong>主界面（明亮模式）</strong><br /><br />
      <img src="docs/images/main-light.png" alt="CrabLink 主界面 - 明亮模式" width="100%" />
    </td>
    <td width="50%" valign="top" align="center">
      <strong>主界面（深色模式）</strong><br /><br />
      <img src="docs/images/main-dark.png" alt="CrabLink 主界面 - 深色模式" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top" align="center">
      <strong>编辑 RDP 连接</strong><br /><br />
      <img src="docs/images/connection-editor.png" alt="编辑 RDP 连接" width="100%" />
    </td>
    <td width="50%" valign="top" align="center">
      <strong>偏好设置（深色模式）</strong><br /><br />
      <img src="docs/images/preferences.png" alt="CrabLink 偏好设置" width="100%" />
    </td>
  </tr>
</table>

## 功能亮点

- **专注远程桌面**：专为 Windows 远程桌面（RDP）打造，连接快、界面清爽，没有多余功能干扰。
- **多标签与多窗口**：默认可以把多个连接放在同一个独立窗口的不同标签页里切换；右键「独立窗口」可单独弹出专属窗口，也可以按住标签拖出来或拖到别的窗口合并。
- **会话切换不中断**：标签在主窗口与独立窗口之间拖动合并时，远程桌面保持连接，不会断开重连。
- **画面清晰、自动适配**：支持高分屏显示；开启动态分辨率后，调整窗口大小会自动匹配远端的画面尺寸。
- **标签分类与批量操作**：给连接贴上「生产环境」「办公」「家庭」等标签，常用标签可固定在顶部一键筛选；支持勾选多台后批量连接、批量添加/移除标签或批量删除。
- **快捷搜索与直接修改**：顶部搜索框按名称、主机、端口、账号或标签快速过滤；双击名称或标签列即可直接修改；列宽也可以拖动调整。
- **密码安全保存**：密码加密保存在本机，不会上传到任何服务器；编辑时还可以查看、复制或清除已保存的密码。
- **方便导入旧配置**：支持从 **1Remote** 导入已有的 RDP 连接（可预览、勾选导入并提示名称冲突），换工具不用一条条重新录入。
- **顺手的桌面体验**：无边框窗口支持置顶、全屏、双击空白处最大化；支持最小化到系统托盘、关闭主窗口行为自定义、后台自动检查更新，以及带圆形过渡动画的明暗主题切换。

## 下载与安装

请前往 **[GitHub Releases](https://github.com/aoaostar/CrabLink/releases)** 下载最新版本。

| 版本文件 | 适合人群 | 说明 |
| --- | --- | --- |
| `CrabLink_<版本号>_x64-setup.exe` | **大多数用户（推荐）** | 安装版。安装到系统开始菜单，后续新版本支持在软件内自动更新。 |
| `CrabLink_<版本号>_x64-portable.exe` | 喜欢免安装的用户 | 单文件绿色版。下载后直接双击运行，不写开始菜单。 |

### 系统要求

- Windows 10 或 Windows 11（64 位）。
- 需要系统装有 Microsoft Edge WebView2 运行时（Windows 11 及新版 Windows 10 通常已预装）。

> **关于 Windows 安全提示**：如果首次运行时 SmartScreen 弹出「Windows 已保护你的电脑」，请确认文件是从上方官方 Releases 页面下载的，点击「更多信息」→「仍要运行」即可。

## License

[MIT](https://opensource.org/licenses/MIT) · Copyright © aoaostar
