# Sparkle3-SignatureRender

Standalone, high-concurrency HTML/CSS/JS **WebP** renderer service for [Sparkle 3](https://github.com/PBH-BTN/Sparkle3).

Deploy one or more instances and register them in **Sparkle 3 Admin → 应用 → 外部渲染器** (`/admin/external-renderers`).

---

## 一、准备共享密钥（`RENDER_SECRET`）

每个渲染器节点需要配置至少 16 字符的随机 HMAC 密钥（建议 32 字节以上，例如）：

```bash
openssl rand -hex 32
```

该密钥仅填写在渲染器环境变量 `RENDER_SECRET` 和 Sparkle 3 后台节点配置中，用于 HMAC-SHA256 请求签名校验与 Nonce 防重放保护。

---

## 二、部署渲染器

GitHub Actions 会自动发布多架构镜像（`linux/amd64`、`linux/arm64`）到：

```text
ghcr.io/pbh-btn/sparkle3-signature-render:latest
```

### 方式 1：Docker Compose（推荐）

新建 `docker-compose.yml`：

```yaml
services:
  signature-render:
    image: ghcr.io/pbh-btn/sparkle3-signature-render:latest
    container_name: sparkle3-signature-render
    restart: unless-stopped
    ipc: host # 避免 Chromium 共享内存不足崩溃
    ports:
      - "8787:8787"
    volumes:
      - ./data:/app/data # 持久化缓存文件与 SQLite 数据库
    environment:
      RENDER_SECRET: "替换为你生成的长随机密钥"
      # 可选：限制仅允许 Sparkle 3 主站 IP / 网段调用（支持 CIDR，逗号分隔）
      ALLOWED_IPS: ""
      # 如前置 Nginx/Caddy 反代，设为 true 以便准确识别客户端 IP
      TRUST_PROXY: "false"

      # 若使用 302 直连模式，填写该节点对外可访问的 HTTPS 域名（不带末尾斜杠）
      PUBLIC_BASE_URL: "https://render-1.example.com"

      # 输出与缓存
      DEFAULT_FORMAT: "webp"
      WEBP_QUALITY: "82"
      CACHE_DIR: "/app/data/cache"
      CLEANUP_INTERVAL_MS: "60000"
      MAX_TTL_SECONDS: "86400"

      # 元数据存储：sqlite（默认，WAL 模式）或 redis
      METADATA_STORE: "sqlite"
      SQLITE_PATH: "/app/data/cache-meta.sqlite"
      # 若改为 METADATA_STORE: "redis"，再填写：
      # REDIS_URL: "redis://:password@redis-host:6379/0"
      # REDIS_PREFIX: "sparkle:sigrender:"

      # 并发与背压（按机器 CPU/内存调整）
      MAX_CONCURRENCY: "4"     # 同时渲染页面数（建议约 1~2 倍 CPU 核数）
      MAX_QUEUE_SIZE: "32"     # 排队上限，满队列快速返回 503 触发主站故障转移
      QUEUE_TIMEOUT_MS: "3000"
      RENDER_TIMEOUT_MS: "5000"
      WORKER_MAX_USES: "200"   # 单页面复用 200 次后自动重建防内存泄漏
```

启动并检查存活：

```bash
docker compose up -d
curl http://127.0.0.1:8787/health
# 返回 {"status":"ok"} 即启动成功
```

### 方式 2：单条 `docker run`

```bash
docker run -d --name signature-render \
  --restart unless-stopped \
  --ipc=host \
  -p 8787:8787 \
  -v $(pwd)/data:/app/data \
  -e RENDER_SECRET="替换为你生成的长随机密钥" \
  -e MAX_CONCURRENCY=4 \
  ghcr.io/pbh-btn/sparkle3-signature-render:latest
```

---

## 三、在 Sparkle 3 中接入与使用

1. **添加外部渲染器节点**
   - 登录管理员账号，进入 **应用 → 外部渲染器**（`/admin/external-renderers`），点击 **添加节点**：
     - **节点名称**：例如 `render-hk-1`
     - **交付模式**：
       - **代理返回（`PROXY`）**：渲染器调用 `POST /v1/render` 将 WebP 字节返回给 Sparkle 3，主站存入本地 `data/usersignatures/` 并对外提供服务。适合渲染器部署在内网、不直接暴露公网的场景。
       - **302 直连（`DIRECT_REDIRECT`）**：渲染器调用 `POST /v1/render-store` 将 WebP 缓存在自身磁盘并用 SQLite/Redis 记录元数据与 TTL，主站把公开链接缓存到 Redis 并向访客返回 `302` 跳转到渲染器的 `/public/<id>.webp`，**节省主站带宽**。此模式需配置反代 HTTPS 域名并填入 **公开访问地址**（如 `https://render-1.example.com`）。
     - **内部服务地址**：主站访问渲染器 API 的地址（内网如 `http://10.0.0.5:8787` 或公网 `https://render-1.example.com`）。
     - **HMAC 密钥**：与渲染器 `RENDER_SECRET` 保持一致（保存后不回显明文）。
     - **基础权重 / 超时**：多节点可按机器性能设置不同基础权重（默认 `100`）；主站会按**成功率加权平滑轮询（SWRR）**自动调度，并在节点连续失败 3 次后熔断冷却、自动故障转移到其他节点。
   - 保存后点击节点右侧 **测试**，提示连接正常且显示延迟、并发数、存储类型（`sqlite`/`redis`）与默认格式（`webp`）即接入完成。

2. **配置签名档全局策略**
   - 进入 **内容 → 签名档**（`/admin/signatures`）：
     - **全局返回模式**：平时为「正常渲染」；遇异常或维护时可热切换为「固定图片」「固定签名档」或直接拉闸返回「1×1 透明像素」。
     - **缓存时长**：默认 `3600` 秒（1 小时），热更新生效；点击「清理图片缓存」可立即清空主站 `data/usersignatures/` 与 Redis 重定向缓存。
     - **模板管理**：可编辑内置模板（默认输出 `webp`）或新建自定义 HTML/CSS/JS 模板并在线测试渲染。

3. **用户创建与嵌入签名档**
   - 普通用户进入 **设置 → 签名档**（`/user/settings/signatures`），点击「新建签名档」，从左侧将变量模块拖入右侧模板兼容槽位（若对应隐私设置未开会高亮提醒并可一键跳转），刷新预览后即可复制 **BBCode / HTML / Markdown / IMG** 代码嵌入论坛。

---

## 四、安全模型与存储说明

- 所有 `/v1/*` 接口要求 HMAC-SHA256 鉴权（`X-Sparkle-Timestamp`、`X-Sparkle-Nonce`、`X-Sparkle-Signature`），含时间戳窗口校验、Nonce 防重放及可选 `ALLOWED_IPS` IP/CIDR 白名单。
- `GET /public/:filename` 为公开只读接口，仅提供合法 32 位十六进制且未过期的缓存图片，附带 `ETag` 与剩余 TTL 的 `Cache-Control`。
- Playwright 路由与 CSP 沙箱严格阻断所有 `http://`、`https://`、`ws://`、`wss://` 和 `file://` 请求，仅允许 `data:` 与 `about:blank`。
- **单机 vs 多机存储**：每个渲染器节点独立使用默认 `sqlite`（Node 24 内置 `node:sqlite`，`WAL`、`synchronous=NORMAL`、`busy_timeout=5000`）即可获得高并发性能且零外部依赖；若多台渲染器共享同一套缓存索引，可切换为 `METADATA_STORE=redis`。
- **反向代理建议（`DIRECT_REDIRECT`）**：用 Nginx/Caddy 套 HTTPS，对外仅放行 `/public/`；`/v1/` 建议仅限内网或通过 `ALLOWED_IPS` 限制主站访问。
- **定时清理**：渲染器端按 `CLEANUP_INTERVAL_MS` 自动清理过期磁盘缓存与元数据；Sparkle 3 主站端由任务中心的「清理签名档磁盘缓存」（`signature-cache-cleanup`）定时清理 `data/usersignatures/`，并由「同步签名档统计」（`signature-stats-flush`）每分钟将 Redis 查看/点击增量落库。

---

## 五、API 端点

- `GET /health` — 无需鉴权，存活探针。
- `GET /v1/status` — 需鉴权，返回浏览器池并发、排队、存储类型与缓存统计。
- `POST /v1/render` — 需鉴权，渲染并直接返回 `image/webp`（或 `image/png`）。
- `POST /v1/render-store` — 需鉴权，渲染并持久化至本地磁盘，返回 `{ artifactId, publicPath, publicUrl, contentType, sizeBytes, expiresAtEpochMs, cacheHit }`。
- `GET /public/:filename` — 无需鉴权，公开读取未过期的缓存图片。

完整环境变量默认值见 `.env.example`。

---

## 六、CI & GHCR 发布

`.github/workflows/ci-ghcr.yml` 在推送到 `main`/`master`、`v*` 标签、PR 及手动触发时运行：

- 在 Node.js 24 + pnpm 12.9.1 下执行 `typecheck`、`test` 和 `build`。
- 非 PR 运行时将构建产物（`dist/`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.env.example`、`Dockerfile`）上传为 workflow artifact（保留 14 天）。
- 非 PR 运行时构建多架构（`linux/amd64`、`linux/arm64`）Docker 镜像并推送至 `ghcr.io/<owner>/<repo>`（PR 仅做 `linux/amd64` 构建校验，不推送、不上传产物）。
