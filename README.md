# cx (`codex-switch`)

Codex CLI 多账号管理与**任务中途无感自动切换**工具（零外部依赖，支持 Windows / macOS / Linux）。

## 核心能力

- **任务中途无感切换（`cx run`）**：内置本地透明 HTTP 反向代理。当账号 A 做任务做到一半触发 `429` / 额度用完时，代理自动标记冷却、切换到下一个健康账号 B、静默刷新过期 Token 并重放同一请求——Codex 端无感知、不中断当前任务、不丢上下文。
- **多账号一键切换与轮换**：支持 `cx` 方向键交互式菜单、`cx use <别名>`、`cx next` / `cx prev`。
- **Token 自动回写同步**：切换账号前自动把 `~/.codex/auth.json` 中刷新过的新 `refresh_token` / `access_token` 同步回账号快照，防止旧令牌失效。
- **防丢登录保护**：切换或新增账号前，若当前登录态未保存会自动备份；`cx add` 登录取消或失败时自动恢复原账号。
- **共享配置与历史**：仅切换认证凭据，`config.toml`、`skills`、`sessions` 全部共享。

## 安装（全局可用）

在项目根目录执行：

```powershell
npm link
```

安装完成后即可在任意终端目录使用 `cx` 或 `codex-switch`。

## 快速上手

```powershell
# 1. 保存当前已登录的主账号
cx save main

# 2. 登录并保存第二个账号（自动备份当前账号 -> 拉起 codex login -> 保存）
cx add backup

# 3. 查看所有已保存账号及状态
cx list

# 4. 以「无感自动切换模式」启动 Codex（推荐日常使用）
cx run
cx run "帮我重构这个模块并补全单元测试"
cx run resume --last
```

## 常用命令速查

| 命令 | 说明 |
| --- | --- |
| `cx` | 打开交互式方向键菜单选择并切换账号 |
| `cx run [codex 参数...]` | 启动本地透明故障转移代理并运行 `codex`（额度耗尽自动无感切下一账号） |
| `cx proxy [--port 18080]` | 前台启动常驻本地故障转移代理（支持 `/__cx/status` 状态查询） |
| `cx list` / `cx ls` | 查看所有账号（激活标记、邮箱、套餐、冷却状态、最近刷新时间） |
| `cx save [别名] [--force]` | 保存当前 `~/.codex/auth.json` |
| `cx use <别名>` | 切换到指定账号 |
| `cx next` / `cx prev` | 一键轮换到下一个 / 上一个健康账号 |
| `cx add [别名] [--browser\|--device-auth]` | 自动弹出隔离隐私窗口登录新账号（不吊销旧账号，登录完自动关闭窗口） |
| `cx check` | 并发检测所有已保存账号的在线令牌状态（有效 / 已吊销） |
| `cx usage` / `cx u` / `cx quota` | 并发查看所有账号的 5h/7d 使用量百分比、倒计时与本地重置时间（支持 `--json`） |
| `cx warmup` / `cx wake` | 并发唤醒尚未启动 5h 窗口的账号以对齐重置时间（支持 `--dry-run` / `--all` / `--model`） |
| `cx schedule set <HH:mm>` | 设置 Windows 每日定时自动执行 `cx warmup`（支持 `status` / `off`） |
| `cx relogin [别名] [--browser]` | 重新登录指定账号，或自动批量弹出隔离窗口重登所有已吊销账号 |
| `cx reload` | 手动重启 Codex 后台守护进程（`app-server-daemon`），切换账号时已自动执行 |
| `cx current` / `cx status` | 查看当前活跃账号详情 |
| `cx rename <旧别名> <新别名>` | 重命名账号别名 |
| `cx rm <别名>` | 删除已保存的账号快照 |
| `cx cooldown clear [别名]` | 手动清除冷却状态 |
| `cx logs [--tail 30]` | 查看代理自动切换日志 |

## 测试

```powershell
npm test
```
