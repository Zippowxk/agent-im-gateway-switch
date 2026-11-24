# agent-im-gateway-switch

在 macOS 上把同一个飞书机器人的消息接收从 Hermes Agent 切到 DeepSeek Harness，或切回 Hermes。切换时先关闭另一端的飞书接入，再开启目标 Agent。命令退出后，飞书长连接由选中的 Agent 自己维持。

## 全局安装

需要 macOS、Git 和 Node.js 22.13 或更新版本。

```bash
npm install -g git+https://github.com/Zippowxk/agent-im-gateway-switch.git
agent-im-gateway-switch --help
```

安装后可在任意目录运行。升级时重跑安装命令，卸载时运行 `npm uninstall -g agent-im-gateway-switch`。如果终端找不到命令，确认 `$(npm prefix -g)/bin` 已加入 `PATH`。

## 首次配置

配置文件位于 `~/.config/agent-im-gateway-switch/.env`。首次安装后复制模板并编辑。

```bash
mkdir -p "$HOME/.config/agent-im-gateway-switch"
cp -n "$(npm root -g)/agent-im-gateway-switch/.env.example" \
  "$HOME/.config/agent-im-gateway-switch/.env"
chmod 600 "$HOME/.config/agent-im-gateway-switch/.env"
nano "$HOME/.config/agent-im-gateway-switch/.env"
```

从原来的 `switch-feishu` 升级时，可以用原项目的 `.env` 代替模板。源码运行时会在用户配置不存在的情况下读取项目根目录的 `.env`，终端中已导出的同名变量优先。

1. 在 `.env` 中填写 `FEISHU_APP_ID`，使用两端共用的飞书企业自建应用。如果 Hermes 尚未保存该应用的密钥，再填写 `FEISHU_APP_SECRET`。
2. 用 `hermes gateway status` 检查 Hermes 网关。如果尚未注册为 macOS 服务，运行 `hermes gateway install`。可用 `hermes gateway setup` 检查飞书允许名单。
3. 在 DeepSeek Harness 桌面版的 dsh-im 设置中添加同一个飞书应用，并配置为由插件直接接收消息。CLI 使用插件的第 2 版飞书机器人配置。 [dsh-im 插件](https://github.com/xmanrui/dsh-im)
4. 在飞书开放平台为该应用启用长连接事件订阅，添加并发布 `im.message.receive_v1` 事件。若旧版转发程序仍在终端运行，先按 `Ctrl+C` 退出。

## 切换与验证

```bash
agent-im-gateway-switch status
agent-im-gateway-switch switch hermes --dry-run
agent-im-gateway-switch switch hermes
agent-im-gateway-switch switch deepseek
```

| 子命令 | 用途 |
| --- | --- |
| `status` | 查看两端的飞书配置及网关或桌面进程状态 |
| `switch hermes` / `switch deepseek` | 让指定 Agent 接收飞书消息 |
| `enable hermes` / `enable deepseek` | 与 `switch` 相同，会关闭另一端 |
| `disable hermes` / `disable deepseek` | 关闭指定 Agent 的飞书接入 |
| `disable all` | 关闭两端的飞书接入 |
| `--dry-run` | 加在 `switch`、`enable` 或 `disable` 命令末尾，预览配置和重启动作 |

Hermes 使用 `~/.hermes/.env`，重启后 CLI 会等待新网关报告连接状态。DeepSeek Harness 会先正常退出桌面版，再从 `~/.dsh/integrations/dsh-feishu/config.json` 暂存或恢复对应的机器人配置。桌面版会按切换需要重新打开。如果出现退出确认，在桌面版窗口确认后命令会继续。 [DeepSeek Harness 的退出机制](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#closing-the-window-and-quitting)

切换后运行 `status`，再用飞书私聊机器人测试收发。DeepSeek 的状态以配置和桌面进程为准，消息收发需要通过飞书确认。切换失败时，CLI 会尝试恢复原有配置和运行状态。

## 可选配置

默认使用当前用户的 `~/.hermes` 和 `~/.dsh`，以及 `/Applications/DeepSeek Harness.app`。自定义路径请填写绝对路径。

| 变量 | 用途 |
| --- | --- |
| `HERMES_HOME`、`DSH_HOME` | 指定各自的配置目录 |
| `HERMES_COMMAND` | 指定 Hermes 可执行文件，默认从 `PATH` 查找 `hermes` |
| `HERMES_LAUNCHD_LABEL` | 指定 Hermes 的 macOS 服务标签 |
| `DSH_APP_PATH`、`DSH_BUNDLE_ID` | 指定 DeepSeek Harness 桌面版的路径和应用标识 |

## 从源码运行

```bash
git clone https://github.com/Zippowxk/agent-im-gateway-switch.git
cd agent-im-gateway-switch
npm start -- status
npm test
```

也可在仓库根目录执行 `npm install -g .`，将当前源码版本安装为全局命令。
