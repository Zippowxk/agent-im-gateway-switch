# agent-im-gateway-switch

在 macOS 上切换同一个飞书机器人的消息接收方，可选 Hermes Agent 或 DeepSeek Harness。工具先关闭另一端对该机器人的接入，再开启目标端。命令退出后，由目标 Agent 维持飞书长连接。

## 全局安装

需要 macOS、Git 和 Node.js 22.13 或更新版本。

```bash
npm install -g git+https://github.com/Zippowxk/agent-im-gateway-switch.git
agent-im-gateway-switch --help
imsw --help
```

`imsw` 是 `agent-im-gateway-switch` 的简称。两条命令可在任意目录运行，共用子命令和配置。

升级时重跑安装命令，卸载时运行 `npm uninstall -g agent-im-gateway-switch`。如果升级后终端仍找不到命令，确认 `$(npm prefix -g)/bin` 已加入 `PATH`。

## 切换与验证

已有飞书配置时，可直接查看状态。下例预览把消息切给 DeepSeek Harness 的动作。 [首次配置](#首次配置)

```bash
imsw status
imsw switch deepseek --dry-run
```

| 命令 | 用途 |
| --- | --- |
| `imsw status` | 查看两端的飞书配置和运行状态 |
| `imsw switch hermes` | 让 Hermes 接收飞书消息 |
| `imsw switch deepseek` | 让 DeepSeek Harness 接收飞书消息 |
| `imsw enable hermes` 或 `imsw enable deepseek` | 等同于对应的 `switch`，也会关闭另一端 |
| `imsw disable hermes` 或 `imsw disable deepseek` | 关闭指定 Agent 的飞书接入 |
| `imsw disable all` | 关闭两端的飞书接入 |

在 `switch`、`enable` 或 `disable` 命令末尾加 `--dry-run` 可预览配置变更和重启动作。

切换后运行 `imsw status`，再私聊飞书机器人，确认收到回复。Hermes 会报告飞书连接状态。DeepSeek 的状态显示飞书配置和桌面进程，实际收发以飞书回复为准。

## 首次配置

如果已在 Hermes 或 DeepSeek Harness 配置飞书，安装后可直接运行 `imsw status`。工具会自动识别已有的飞书 App ID，也能识别此前由工具暂停的机器人。

两端都有配置时，工具会匹配共同的应用。只有一端配置了唯一应用时，工具会直接使用。两端配置不同，或检测到多个应用且无法匹配时，请手动指定 `FEISHU_APP_ID`。 [手动指定应用](#手动指定应用)

1. 用 `hermes gateway status` 检查 Hermes 网关。如果尚未注册为 macOS 服务，运行 `hermes gateway install`。可用 `hermes gateway setup` 检查飞书允许名单。
2. 在 DeepSeek Harness 桌面版的 dsh-im 设置中添加与 Hermes 相同的飞书企业自建应用，并配置为由插件直接接收消息。CLI 使用插件的第 2 版飞书机器人配置。 [dsh-im 插件](https://github.com/xmanrui/dsh-im)
3. 在飞书开放平台为该应用启用长连接事件订阅，添加并发布 `im.message.receive_v1` 事件。若旧版转发程序仍在终端运行，先按 `Ctrl+C` 退出。

## 切换失败时

- DeepSeek Harness 弹出退出确认时，在桌面版窗口确认退出。命令已经超时的，确认退出后再重试。 [DeepSeek Harness 的退出机制](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#closing-the-window-and-quitting)
- 提示未配置飞书应用或应用 ID 不匹配时，核对 `FEISHU_APP_ID`，并检查 dsh-im 是否设置为由插件直接收消息。
- Hermes 未连接时，运行 `hermes gateway status`，再检查网关日志、飞书事件订阅和允许名单。

切换中途失败时，CLI 会尝试恢复切换前的配置和运行状态。重试前先用 `imsw status` 查看两端状态。

## 可选配置

Hermes 默认读取 `~/.hermes/.env`，重启后 CLI 会等待新网关报告飞书连接状态。切换 DeepSeek Harness 的接入时，CLI 会按需退出桌面版，暂存或恢复 `~/.dsh/integrations/dsh-feishu/config.json` 中对应的机器人配置，再按需打开桌面版。

DeepSeek Harness 桌面版的默认路径为 `/Applications/DeepSeek Harness.app`。使用自定义路径时，请在工具的 `.env` 中填写绝对路径。

| 变量 | 用途 |
| --- | --- |
| `HERMES_HOME`、`DSH_HOME` | 指定各自的配置目录 |
| `HERMES_COMMAND` | 指定 Hermes 可执行文件，默认从 `PATH` 查找 `hermes` |
| `HERMES_LAUNCHD_LABEL` | 指定 Hermes 的 macOS 服务标签 |
| `DSH_APP_PATH`、`DSH_BUNDLE_ID` | 指定 DeepSeek Harness 桌面版的路径和应用标识 |

### 手动指定应用

需要指定 `FEISHU_APP_ID` 或自定义配置路径时，复制模板到 `~/.config/agent-im-gateway-switch/.env` 后编辑。如果 Hermes 尚未保存所选应用的密钥，也可在这里填写 `FEISHU_APP_SECRET`。

```bash
mkdir -p "$HOME/.config/agent-im-gateway-switch"
cp -n "$(npm root -g)/agent-im-gateway-switch/.env.example" \
  "$HOME/.config/agent-im-gateway-switch/.env"
chmod 600 "$HOME/.config/agent-im-gateway-switch/.env"
nano "$HOME/.config/agent-im-gateway-switch/.env"
```

从原来的 `switch-feishu` 升级时，可以用原项目的 `.env` 代替模板。终端中已导出的同名变量优先。

也可仅为单条命令指定应用，例如 `FEISHU_APP_ID=cli_your_app_id imsw status`。请将示例值换成实际的飞书 App ID。

## 从源码运行

```bash
git clone https://github.com/Zippowxk/agent-im-gateway-switch.git
cd agent-im-gateway-switch
./imsw --help
```

运行 `./imsw` 时优先读取 `~/.config/agent-im-gateway-switch/.env`。这份配置不存在时，CLI 会读取项目根目录的 `.env`。需要手动配置时，可复制仓库内的 `.env.example` 并按上文填写。用 `./imsw status` 查询状态，其他子命令用法相同。

在仓库根目录运行 `npm test` 执行测试，运行 `npm install -g .` 可将当前源码版本安装为全局命令。
