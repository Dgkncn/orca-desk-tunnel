[![Twitter Contact](https://img.shields.io/badge/Twitter_%2F_X-@zixunclub-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/zixunclub)

> 🐦 **有任何问题联系推特：[https://x.com/zixunclub](https://x.com/zixunclub)（`@zixunclub`）**  
> ✦ **作者 / 归属**：`nnnnbbbplus`（[@Dgkncn](https://github.com/Dgkncn)）

# Orca Cloud + Reverse Device Tunnel 一体化部署手册

将 **Orca 全系 30+ AI Agent（Claude Code、Codex、Gemini CLI、Antigravity `agy`、OpenCode、Grok、Kimi、Qwen 等）** 集中部署在单一 Linux 云服务器上运行，同时通过 **免公网反向加密隧道（`/_device-tunnel`）** 操控你的本地 Windows / macOS / Linux 电脑：

- **防封保护**：Claude Code 等 CLI 与登录凭据 100% 驻留云服务器固定纯净出口 IP，本机不存凭据、不直连模型 API。
- **零额外负载**：不做 `SSHFS` 全目录挂载，杜绝跨网 `stat` 风暴与关机 FUSE 假死；2 核 4G 服务器即可流畅运行。
- **双态无缝切换**：本地电脑开机时自动拨出反向隧道供云端全系 Agent 操控本机；**本地电脑关机后，云端工作区、定时任务（Automations）、机器人（Bots）与手机端 App 照常 24 小时独立运行**。

---

## 1. 云端一键启动（Linux + Docker Compose）

在你的海外/纯净 IP Linux 服务器上进入本目录（将 `<YOUR_SERVER_IP_OR_DOMAIN>` 替换为你的服务器公网 IP、域名或 Tailscale 地址）：

```bash
export ORCA_PUBLIC_HOST="<YOUR_SERVER_IP_OR_DOMAIN>"
export ORCA_HTTPS_PORT=8787
docker compose up -d --build
```

查看启动日志获取 **TLS 证书 SHA-256 指纹** 与 **配对链接（Pairing URL）**：

```bash
docker compose logs -f orca-server
# 如需单独生成桌面端或手机端配对链接：
docker exec -it orca-desk-tunnel orca-ide pair --address "<YOUR_SERVER_IP_OR_DOMAIN>"
docker exec -it orca-desk-tunnel orca-ide pair --mobile --address "<YOUR_SERVER_IP_OR_DOMAIN>"
```

在云服务器内首次登录各家 Agent 账号（凭据持久保存在 `/data` 卷）：

```bash
docker exec -it orca-desk-tunnel orca-ide account add --agent claude
docker exec -it orca-desk-tunnel orca-ide account add --agent codex
```

---

## 2. 本地电脑接入与反向隧道开启

### 方式 A：在 Orca 桌面客户端中一键开启
1. 打开本地电脑的 **Orca Desktop** → **Settings → Remote Orca Servers → Add server**，粘贴服务端的配对链接。
2. 展开该服务器详情（Details），在 **Reverse Local-PC Tunnel** 区域填入服务端打印的 **TLS SHA-256 指纹**（若使用域名可留空；若走 Tailscale 内网 `ws://` 则无需填写），点击 **Enable**。
3. 状态变为 `Online (device-<你的电脑名>)` 即表示云端所有 Agent 均可操控本机。

### 方式 B：不开桌面窗口、开机静默挂载（命令行模式）
适合希望电脑一开机就自动挂在云端待命、平时只用手机或网页指挥的场景：

```bash
# 直接复用已配对且启用了反向隧道的服务器配置：
orca tunnel enable "<你的服务器名称>" --cert-fingerprint "<SHA256指纹>"
orca tunnel online

# 或在无桌面端环境直接指定地址与令牌连接：
orca tunnel online --url "wss://<YOUR_SERVER_IP_OR_DOMAIN>:8787" --token "<PAIRING_OR_TUNNEL_TOKEN>" --cert-fingerprint "<SHA256指纹>" --forward web=3000:127.0.0.1:3000
```

---

## 📬 联系方式与问题反馈 (Contact & Links)

- 🐦 **有问题联系推特 / X**：[https://x.com/zixunclub](https://x.com/zixunclub)（`@zixunclub`）
- 🤝 **友情链接**：[LinuxDo 开源社区 (https://linux.do/)](https://linux.do/)
- ⭐ 如果本项目对你有帮助，欢迎点个 **Star** 支持！

<div align="center">

### 📢 **有任何问题联系推特：[https://x.com/zixunclub](https://x.com/zixunclub)**

[![Twitter Follow](https://img.shields.io/badge/X%20(Twitter)-%40zixunclub-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/zixunclub)

</div>
