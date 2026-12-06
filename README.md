# 钉钉 OAuth2 授权回调中转站（Cloudflare Worker）

给 Fabric / Minecraft 钉钉扫码绑定用的极简中转 Worker：接收注册的一次性 token，接收钉钉回调的 `code`，让游戏侧轮询取走。

纯 Web 标准 API，**零依赖、单文件**，fork 后 5 分钟可上线。

> 如果你不在用 Fabric 模组，而是想给自己的 Web 应用做钉钉扫码登录：流程通用，只是 `/api/register` 换成你自己的会话 id 即可。

## 接口

| 接口 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/api/register` | POST | `X-API-KEY` 请求头 | body `{"token":"xxx"}`，写入 KV（空串，待扫码），10 分钟过期 |
| `/callback` | GET | 无 | 钉钉回调地址，取 `code` + `state`，把 code 写回 KV |
| `/api/query` | GET | `X-API-KEY` 请求头 | `?token=xxx`，返回 `expired` / `pending` / `success` |

### 返回值约定（`/api/query`）

```json
{"status": "expired"}                    // 过期或未注册
{"status": "pending"}                    // 已注册，玩家还没扫码
{"status": "success", "code": "abc123"}  // 拿到 code；该 token 立即失效
```

## 快速部署

### 1. 前置

- 一个 Cloudflare 账号 + 已验证域名（或直接用 `*.workers.dev`）
- Node.js ≥ 18
- 已创建 KV 命名空间：控制台 → Workers & Pages → KV → 创建，名字随意（如 `AUTH_KV`），复制 namespace id

### 2. Fork / clone 并配置

```bash
git clone <your-fork-url>
cd 钉钉OAuth2授权登录_CloudflareWorker
npm i -g wrangler   # 或 npx wrangler
wrangler login
```

编辑 `wrangler.toml`（把 `你的_KV_namespace_id` 换成第 1 步复制的 id；`name` 决定 workers.dev 子域名）：

```toml
name = "oauth-relay"
main = "worker.js"
compatibility_date = "2024-09-23"

[[kv_namespaces]]
binding = "AUTH_KV"
id = "你的_KV_namespace_id"
```

设置密钥（**不要写进文件**）：

```bash
wrangler secret put API_KEY   # 自定一个强随机串，例如 openssl rand -hex 24
```

### 3. 部署

```bash
SELF_CHECK=1 node worker.js   # 先本地自检，失败退出码 1
wrangler deploy
```

得到地址如 `https://oauth-relay.xxx.workers.dev`。

### 4. 让模组指向它

把模组的配置改成：

- 注册接口：`POST {worker}/api/register`，header `X-API-KEY: <你的密钥>`
- 回调地址（钉钉开放平台应用配置里）：`{worker}/callback`
- 查询接口：`GET {worker}/api/query?token=<token>`，header `X-API-KEY: <你的密钥>`

> 回调 URL 必须完全一致（含结尾有无 `/`），钉钉侧校验严格。

## 安全说明

- `API_KEY` 用 `wrangler secret` 注入，只存在于 Cloudflare 端，代码里不含密钥。
- 未配置 `API_KEY` 时：游戏接口（register/query）一律 503 拒绝，`/callback` 仍放行（否则玩家扫码后看不到成功页）。
- `/callback` 无需鉴权（钉钉服务器无法携带自定义 header），`state` 即一次性 token，泄露即失效（10 分钟 TTL，且取走 code 后立即删除）。
- KV 仅存 `token -> code`，不存任何钉钉用户资料。
- 如需更高安全：在 `/callback` 加一层你自己的共享密钥 query 参数校验（在 worker.js 的 callback 分支里加 3 行判断即可）。

## 文件

- `worker.js` — 全部逻辑（含 `SELF_CHECK=1` 内置自检）
- `wrangler.toml` — 部署配置（只需改 KV id）
- `README.md` — 本文

## 本地自测

```bash
SELF_CHECK=1 node worker.js   # 内置自检，失败退出码 1：register→pending→success→expired 状态机 + 鉴权/坏 JSON 分支
```

或用 `wrangler dev` 起本地服务后，用 curl 三连：

```bash
KEY=$(openssl rand -hex 8)
curl -X POST https://<worker>/api/register -H "X-API-KEY: $KEY" -H 'content-type: application/json' -d '{"token":"t1"}'
curl "https://<worker>/api/query?token=t1" -H "X-API-KEY: $KEY"      # pending
curl "https://<worker>/callback?code=abc&state=t1"                     # 浏览器看到 授权成功页
curl "https://<worker>/api/query?token=t1" -H "X-API-KEY: $KEY"      # success + code
curl "https://<worker>/api/query?token=t1" -H "X-API-KEY: $KEY"      # expired
```

## 已知取舍

- 10 分钟 TTL 是给「扫码 + 回调」留的余量；超时模组需重新注册。
- `delete` 与响应非原子，同一 token 并发查询理论上可能都拿到 code；单客户端轮询不会触发。要严格一次性可上 Durable Objects。
- `/callback` 不校验 `state` 是否已注册（任何人拿任意 state + code 都能写入 KV），但 key 无意义且 10 分钟过期，影响有限。

## 修复记录

- **2026-12-06**：修复 `/callback` 被 API_KEY 校验拦截的 bug。原代码对所有路径统一校验 `X-API-KEY`，导致钉钉服务器回调（无法携带自定义 header）返回 401，玩家扫码后无法完成授权。修复：在 401 校验分支中排除 `/callback` 路径，并补充自检覆盖（无密钥/错密钥/缺参回调均放行，完整流程 register→pending→callback→success→expired 通过）。