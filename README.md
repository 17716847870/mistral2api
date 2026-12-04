<p align="center">
  <img src="docs/banner.png" alt="Mistral Vibe Gateway" width="100%">
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.0.0-FF3D00?style=flat-square&labelColor=17171D">
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D22.13-FF7A00?style=flat-square&labelColor=17171D">
  <img alt="storage" src="https://img.shields.io/badge/storage-SQLite%20(node%3Asqlite)-B1004B?style=flat-square&labelColor=17171D">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-2B2B33?style=flat-square&labelColor=17171D">
</p>

<p align="center">
  可独立部署到服务器的 <strong>Mistral Vibe Code</strong> OpenAI 兼容网关。<br>
  多账号池自动轮询与故障转移 · PKCE 浏览器登录 · Vibe / Studio 双额度监控 · SQLite 用量与成本统计 · 内置 Web 控制台。
</p>

---

## 核心特性

- **标准 OpenAI 兼容网关 (`/v1/chat/completions` & `/v1/models`)**：任何支持 OpenAI 协议的客户端（Cursor、Open WebUI、Claude/Codex 代理、OpenAI SDK、ChatBox 等）只需配置 Base URL 与网关 API Key 即可使用。
- **多账号池与智能故障转移**：
  - 支持通过 **PKCE 浏览器登录** 或 **手动粘贴 API Key** 绑定多个 Mistral 账号（可选配独立的 Studio/API Key 查询额度与模型）。
  - 支持 **智能均衡（优先级 + 最低已用额度）**、**轮询 (Round Robin)**、**最低额度优先** 三种路由策略，以及 **会话账号粘性**（同一会话优先固定到同一账号以最大化命中 Mistral 前缀缓存）。
  - 实时追踪每个账号的 `ratelimit-*` 与 `Retry-After` 响应头，遇到 `429`、`402`、`401`、`403 tier_not_allowed` 或 `5xx` 时自动记录冷却并无缝切换下一个健康账号重试。
- **完整保留 Mistral Vibe 协议与缓存优化**：
  - **思考档位映射 (`reasoning_effort`)**：内置目录和 `models.dev` 思考档位表，支持思考的模型默认开启 `high`（可切换透传），并将 Mistral `thinking` 块自动转为通用 `reasoning_content`、`<think>` 标签或原生格式。
  - **严格字段清洗与工具适配**：自动剥离 Mistral 会报 `422` 的 `reasoning_content` / `cache_control` 等字段；自动将 `tool_call_id` 确定性映射为 9 位合法字符；将工具返回的图片自动顺延为紧邻的 `user` 消息。
  - **20 图上限与前缀缓存保护**：超出 Mistral 20 张图片上限时按固定量子步长（默认 4 张）将最早的图片替换为 `"not a failed read"` 占位符，保证多轮前缀字节一致；自动对 `*.mistral.ai` 发送 `x-affinity` 粘性路由头。
- **实时模型目录、单价与 SQLite 成本分析**：
  - 内置 13 个主流 Mistral Vibe 模型的单价（含缓存读取价）与思考档位，支持从账号池在线同步 `/v1/models` 并结合 `models.dev` 补全元数据。
  - 每次请求自动按模型单价落盘到 SQLite（零外部依赖，使用 Node.js 内置 `node:sqlite` + WAL 模式），支持按 24h / 7d / 30d / 全部查看总流量、缓存命中率、按模型/账号/Session 成本排行及最近请求日志。
- **服务端安全与零依赖部署**：
  - 零第三方 npm 依赖，无需编译原生 C++ 模块。
  - 管理员后台使用独立 `ADMIN_TOKEN` + `HttpOnly; SameSite=Strict` 签名 Cookie；代理 API Key 仅存 SHA-256 哈希；Mistral 账号密钥在 SQLite 中采用 **AES-256-GCM** 加密存储。

---

## 快速部署

### 方式一：Docker Compose（推荐）

```sh
cp .env.example .env
# 编辑 .env，至少修改 ADMIN_TOKEN（强烈建议设置强密码）
docker compose up -d --build
```

启动后访问：
- **Web 管理后台**：`http://<服务器IP>:3080/`
- **OpenAI Base URL**：`http://<服务器IP>:3080/v1`
- **健康检查**：`http://<服务器IP>:3080/health`

数据文件持久化在宿主机 `./data/`（包含 `gateway.db` 与自动生成的 `.master.key`）。

### 方式二：Node.js 直接运行

要求 **Node.js >= 22.13**（推荐 Node 24 LTS）：

```sh
cp .env.example .env
# 编辑 .env 设置 ADMIN_TOKEN
npm start
```

开发热重载：

```sh
npm run dev
```

> 若未配置 `ADMIN_TOKEN`，首次启动时会自动生成一个高强度随机 Token 并在终端打印一次（其哈希将保存在 SQLite 中）。

---

## 首次使用流程

1. 打开 Web 控制台 `http://<host>:3080/`，输入 `ADMIN_TOKEN` 登录。
2. 在 **「账号池」** 页面点击 **「Mistral 浏览器登录 (PKCE)」**（或在远程部署浏览器拦截弹窗时复制授权链接在新标签页打开），也可点击 **「手动添加账号」** 填入 Vibe Code Key 与可选 Studio Key。可重复添加多个账号组成账号池。
3. 在 **「模型目录」** 页面点击 **「从账号池同步模型」**，确认各账号套餐覆盖的模型与单价。
4. 在 **「网关与设置」** 页面生成一个 **网关代理 API Key**（形如 `mvg-...`）。
5. 将客户端配置为：
   - **Base URL**：`http://<host>:3080/v1`
   - **API Key**：刚才生成的 `mvg-...`

### `curl` 调用示例

```sh
curl http://localhost:3080/v1/chat/completions \
  -H "Authorization: Bearer mvg-your-gateway-key" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: session-demo-1" \
  -d '{
    "model": "deepseek-v4-1-flash-1017",
    "messages": [{"role": "user", "content": "用一句话解释前缀缓存。"}],
    "stream": true
  }'
```

---

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `3080` | 监听端口 |
| `DATA_DIR` | `./data` | SQLite 数据库与加密主密钥存放目录 |
| `ADMIN_TOKEN` | 自动生成 | Web 控制台管理员登录密码 / Bearer Token |
| `PROXY_API_KEYS` | 空 | 逗号分隔的静态代理 API Key（也可在 Web 后台动态创建） |
| `ALLOW_UNAUTHENTICATED_PROXY` | `false` | 设为 `true` 时允许无 Key 调用 `/v1/*`（仅限可信内网使用） |
| `ENCRYPTION_KEY` | 自动生成 | 用于加密 SQLite 中 Mistral 密钥的主密钥（64 位 hex 或任意口令） |
| `MISTRAL_API_KEY` | 空 | 可选：首次启动账号池为空时自动导入的默认 Vibe Code Key |
| `MISTRAL_STUDIO_API_KEY` | 空 | 可选：配合上面变量使用的默认 Studio Key |
| `MISTRAL_BASE_URL` | `https://api.mistral.ai/v1` | 默认上游 Mistral API 地址 |
| `TRUST_PROXY` | `false` | 位于 Nginx/Caddy/Traefik 等 HTTPS 反向代理后时设为 `true` |

---

## 接口总览

### OpenAI 兼容代理接口（代理 Key 鉴权）
- `GET /v1/models` — 合并后的启用模型目录（附带价格、上下文、思考档位与可用账号数）
- `POST /v1/chat/completions` — 支持流式 SSE 与非流式 JSON，自动账号调度、故障转移、图片上限保护与 SQLite 用量记录

### 运维与管理接口
- `GET /health` — 公开健康检查接口（返回服务版本与账号池健康计数）
- `GET/POST /api/auth/{status,login,logout}` — 管理员会话登录与状态查询
- `GET/POST/PATCH/DELETE /api/accounts` 及 `/refresh-budget`、`/discover`、`/clear-cooldown`、`/refresh-all-budgets`
- `POST /api/pkce/start` & `GET /api/pkce/status?processId=...` — Mistral Console PKCE 浏览器授权
- `GET /api/models`、`POST /api/models/discover`、`PATCH /api/models/:id`
- `GET/POST/PATCH/DELETE /api/api-keys` — 网关代理 Key 管理
- `GET/PATCH /api/settings` — 路由策略、思考协议、图片上限与缓存配置
- `GET /api/usage?range=24h|7d|30d|all` & `GET /api/session-cost?sessionId=...` — SQLite 用量与会话成本查询

---

## 目录结构

```text
src/
├── server.js        # 服务端启动入口与优雅停机
├── app.js           # HTTP 路由、CORS、安全头与静态控制台托管
├── config.js        # .env 加载与运行配置校验
├── db.js            # SQLite (node:sqlite) 持久化与 AES-256-GCM 密钥加密
├── auth.js          # 管理员会话/Token 鉴权、CSRF 保护与代理 Key 校验
├── catalogue.js     # 模型目录、价格计算、models.dev 补全与别名合并
├── mistral-wire.js  # 消息清洗、工具 ID 规范化、20 图量子卸载、SSE 思考流转换
├── pool.js          # 多账号调度、粘性会话、限流头解析、额度读取与故障转移
├── pkce.js          # Mistral Console PKCE S256 授权流程
├── proxy.js         # /v1/models 与 /v1/chat/completions 代理实现
└── admin-api.js     # /api/* 管理接口
public/
├── index.html       # 语义化无构建 Web 管理后台
├── styles.css       # 自适应深浅色主题与响应式布局
└── app.js           # 控制台交互逻辑
test/                # Node 内置测试套件 (npm test)
```

---

## 运行测试

```sh
npm test
```

## 致谢与协议

本项目由 DeepSeek Harness 插件 `@khuraie/dsh-mistral-vibe-provider`（派生自 Meltartica 的 `dsh-mistral-vibe`）改造而来，保留了其 Mistral 协议适配、模型目录单价、PKCE 登录与预算监控等核心能力，并重构为可独立部署的多账号服务端网关。

MIT © 2026 Meltartica and Mars-Sea — 详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
