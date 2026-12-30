---
status: active
owner: helm-core
created: 2026-04-29
review_after: 2026-07-28
# frontmatter backfilled by scripts/docs-frontmatter-backfill.ts on 2026-05-19
# rationale: default — no archive/dormant signal in path
---
> **语言 / Language**：**中文** · [English](getting-started.en.md)

# 开发者上手指引

本文档面向**第一次在本地跑 Helm**的开发者。读完应该能在 15 分钟内：

1. 装好依赖
2. 起好 MySQL
3. 跑通迁移与种子
4. 启动 dev server 并看到 `/dashboard` 的「今天的工作」
5. 知道下一步该读哪份文档

如果你只是想 90 秒看 demo，请回到 [README.md](../README.md#90-秒看到-helm) 用 `docker compose up`。

---

## 0. 系统要求

| 项 | 最低版本 | 备注 |
|---|---|---|
| Node.js | 20.x（建议 LTS） | 16.x 已不支持 |
| npm | 10.x | 仓库使用 npm，未配置 pnpm/yarn lockfile |
| MySQL | 8.4 | 远端或本地都可；推荐本地 Docker |
| Git | 2.30+ | LFS 不强制要求 |
| 操作系统 | macOS / Linux / WSL2 | Windows 原生未做主线验证 |

可选（按需）：

- Docker Desktop / OrbStack / colima — 用来跑本地 MySQL
- VS Code / Cursor / JetBrains — 仓库带 `.vscode/` 推荐设置

---

## 1. 克隆仓库

```bash
git clone https://github.com/Helm-OpenSource/helm-public.git
cd helm-public
```

---

## 1.1 中国大陆 / 受限网络准备（可选）

如果你的网络访问 Docker Hub 或 `registry.npmjs.org` 不稳定，先把镜像源作为**本地
环境配置**处理，不要把私有 mirror、token 或凭据提交进仓库。

本地 `npm install` 可复制模板：

```bash
cp .npmrc.example .npmrc
```

模板只设置：

```ini
registry=https://registry.npmmirror.com
```

Docker 构建里的 `npm ci` 可以用同一个镜像：

```bash
NPM_REGISTRY=https://registry.npmmirror.com docker compose up --build
```

这个 build arg 只影响镜像内的 npm 下载。`node:22-slim` 和 `mysql:8.4` 仍由你的
Docker daemon 拉取；如果 Docker Hub 不稳定，请在 Docker Desktop / OrbStack /
colima 或企业镜像网关里配置你们组织认可的 registry mirror，例如：

```json
{
  "registry-mirrors": [
    "https://<your-org-approved-dockerhub-mirror>"
  ]
}
```

镜像构建还会访问 Debian `apt` 源安装 OpenSSL / CA 证书；如果企业网络也拦截这条
链路，请先配置 Docker / 企业网络代理，或在你的 fork 中替换为组织批准的基础镜像。

需要恢复 npm 默认 registry 时，删除本地 `.npmrc` 即可。

---

## 2. 安装依赖

```bash
npm install
```

`postinstall` 只运行本地 macOS lightningcss 签名修复 helper；它**不会**自动生成
Prisma client。请在完成 MySQL 与 `.env` 配置后，按第 5 步显式运行
`npm run db:generate`。

---

## 3. 准备 MySQL

最简单的方式——用 Docker 起一个本地实例：

```bash
docker run -d --name helm-mysql \
  -e MYSQL_ROOT_PASSWORD=root \
  -e MYSQL_DATABASE=helm2026 \
  -p 3306:3306 \
  mysql:8.4
```

启动后默认 `DATABASE_URL`：

```
mysql://root:root@127.0.0.1:3306/helm2026?charset=utf8mb4
```

这与 `.env.example`、`docker-compose.yml` 保持一致。如果你已有 MySQL，跳过这一步，
把对应 URL 替换到 `.env` 即可。

---

## 4. 配置环境变量

```bash
cp .env.example .env
```

`.env` 三档说明：

### MUST（最小集，必须填）

| 变量 | 用途 |
|---|---|
| `DATABASE_URL` | MySQL 连接串 |
| `APP_URL` | 本地通常填 `http://localhost:3000` |
| `CONNECTOR_TOKEN_SECRET` | 至少 32 字节随机字符串，用 `openssl rand -hex 32` 生成 |
| `CONNECTOR_TOKEN_SECRET_ID` | 当前连接器 token 加密密钥版本；轮换时改成新版本号 |
| `CONNECTOR_TOKEN_SECRET_PREVIOUS` / `CONNECTOR_TOKEN_SECRET_PREVIOUS_ID` | 轮换窗口内保留旧密钥和值对应版本，确认旧 token 重写后再清空 |

### OPTIONAL_AI（可选，缺失时走 placeholder）

| 变量 | 用途 |
|---|---|
| `OPENAI_API_KEY` | 任意 OpenAI 兼容 endpoint 都可 |
| `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL` | Qwen（百炼）provider 凭据与 endpoint |
| `LLM_BASE_URL` / `LLM_MODEL` | 本地 / 替代模型 |

缺失时 UI 不会崩，会显式标注「未配置 LLM」。

LLM 调用日志只保留输出长度、成功状态和可检测 PII 模式等元数据；`LLMCallLog.outputSummary` 不落库原始 LLM 输出或 ASR 转写正文。

### OPTIONAL_CONNECTORS（可选，按需）

DingTalk · WeCom · HubSpot · Salesforce · Stripe · 支付宝 · 微信支付。

第一次跑全部留空即可。

### OPTIONAL_SCHEDULERS（可选，默认全部关闭）

| 变量 | 用途 |
|---|---|
| `SIGNAL_COLLECTION_SCHEDULER_ENABLED` | 信号采集调度器；`true` 才启动 |
| `LIGHT_CHAIN_FOLLOW_THROUGH_CRON_ENABLED` | 轻量任务链催办扫描（每日一次）：对逾期 / 停留的任务与承诺产出**内部提醒与审计**，不外发、不改任何任务状态。部署级开关，会扫描库内所有工作区；建议先在内部自用工作区验证节奏，参考[自身租户运营 runbook §5](./product/HELM_SELF_TENANT_OPERATING_RUNBOOK.md) |
| `HELM_CAIO_ATTENTION_REMINDERS_ENABLED` | CAIO 运营关注事项的提醒、升级与评估看门狗（每 5 分钟）：只发站内定向通知，不外发、不改事项状态；`true` 或 `1` 才启动，且须由 overlay 注册租户提醒策略后才会实际扫描（本版本未接入进程启动，设置不生效；随下一次启动文件准入更新接线） |

三个调度器都不影响首次启动，留空 / `false` 即可。

### DEPLOYMENT_ENTRY（可选，部署入口）

| 变量 | 用途 |
|---|---|
| `HELM_DEPLOYMENT_ENTRY_PROFILE` | 入口类型：`public`、`cloud`、`tenant` 或 `first-party` |
| `HELM_DEPLOYMENT_ENTRY_DISPLAY_NAME` | 产品或工作区入口名称 |
| `HELM_DEPLOYMENT_ENTRY_COMPANY_NAME` | 可选的所属公司展示名称；Core 只读取通用配置，不内置任何公司 |
| `HELM_DEPLOYMENT_ENTRY_HOME_PATH` | 登录成功后的默认同源站内路径 |
| `HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS` | `tenant` / `first-party` 必填的工作区白名单之一 |
| `HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS` | 可替代或补充 slug 的 system key 白名单 |
| `HELM_DEPLOYMENT_SELF_SERVE_SIGNUP` | 仅 `public` / `cloud` 可开启；私有入口始终关闭 |
| `HELM_AUTH_EMAIL_ENTRY_ENABLED` | 只填邮箱即可登录的兼容入口，供被邀请成员和内置 `/demo` 使用。**默认关闭**：未配置、空值和无效值都按关闭处理，只有显式设为 `true` 才开启。**默认值有变化**：以前未配置等于开启，仍需使用的部署必须显式设为 `true`。关闭后服务端拒绝这种登录，已有的 EMAIL_ENTRY、空或未知来源会话随即失效，成员须改用密码或单点登录重新登录；手机验证码只适用于手机已验证且部署已接通短信的成员。**升级前**先数出没有密码的成员，按 [`MEMBERSHIP_AUTO_ACTIVATION.md`](operations/MEMBERSHIP_AUTO_ACTIVATION.md#before-turning-email-entry-off) 逐类设好密码或接入单点登录；办完之前可暂时显式设为 `true`。与自主注册开关独立。 |
| `HELM_AUTH_MEMBER_ACTIVATION_ENABLED` | 默认关闭。仅在组织创建/审批已受控、管理员可安全私密交付时显式设为 `true`；提供 `/settings/member-activation` 首次密码激活。不得用来重置已有密码或验证邮箱所有权。 |
| `HELM_ORGANIZATION_CREATION_MODE` | 未配置或 `self-service` 保留自主创建；`governed` 在服务端拒绝普通组织创建，改由部署的审核事务调用受控初始化接口。无效值拒绝创建。 |

`first-party` 使用极简内部登录首页。显式填写的公司名称若包含控制字符或超过
120 个字符，部署入口会 fail closed。该展示配置不替代下方工商登记证据与法律页面
激活流程。

`/login` 固定导入 `app/(auth)/login/appearance.css`。Public Core 的该文件只有
通用说明注释，因此缺省保持原有外观。部署的已审核构建流程可向此唯一目标组合
静态 CSS；客户样式与资产由部署自行提供，Core 不反向导入客户内容，且不新增
运行时配置键。CSS 应以 `[data-helm-auth="login"]` 限定范围，通过
`data-helm-auth-part` 选择 `header`、`brand`、`controls`、`main`、`intro`、
`eyebrow`、`title`、`description`、`notice` 或 `panel`。登录页标题使用已有
部署展示名称及当前界面语言，并使用绝对标题，避免继承父布局的品牌模板。
样式组合不改变注册、SSO、cookie、tab 或登录跳转。
构建可提供公开 Logo `public/assets/logo.svg`；仅 `/assets/logo.svg` 精确路径免于
登录及身份补全跳转，不开放整个 `/assets` 目录或该路径的子级。

直接打开受保护的工作区链接时，登录页用 `callback` 保留原站内地址。完成登录及
所需的工作区选择、身份补全后，系统返回原路径和查询参数。如果浏览器在登录跳转后仍保留锚点，回跳也会带上锚点。目标
页面照常校验当前工作区和访问权限。外部成员使用其注册入口，缺失或无效的
`callback` 使用默认入口。

### RUNTIME_ATTESTATION（可选，source-built 发布绑定）

| 变量 | 用途 |
|---|---|
| `HELM_HEALTH_ATTESTATION_MODE` | 缺失、空值或 `reachability` 时保持既有公开可达性检查；只有精确为 `artifact-bound` 才启用源码发布绑定 |
| `HELM_RUNTIME_DEPLOYMENT_ID` | 私有发布流程注入的 non-secret opaque ID；仅允许 1–128 个 ASCII 字符，并匹配 `[A-Za-z0-9][A-Za-z0-9._:-]*` |
| `HELM_RUNTIME_NODE_ID` | CAIO 运营关注事项的本机节点标识（每台主机一个，non-secret，匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,95}`）；与 `artifact-bound` 部署标识同时存在时才写 RuntimeNode 心跳，本机能力探针才报告该节点，就绪证明才可能签发；缺失或非法时不心跳，入口保持暂停（本版本未接入进程启动，设置不生效；随下一次启动文件准入更新接线） |
| `HELM_RUNTIME_NODE_ROLE` | 心跳上报的进程角色，匹配 `[a-z][a-z0-9_-]{0,31}`；缺失或空值为 `http`，非法值不心跳（本版本未接入进程启动，设置不生效；随下一次启动文件准入更新接线） |

`artifact-bound` 是显式选择：ID 缺失、超长、含空白、控制字符或其他非法字符时，
`GET /api/health` 固定返回 `503`，且不会回显非法原值。合法时，该端点在
`data.runtimeDeploymentId` 回显 opaque ID，供 source-deployment heartbeat 与已验证
发布回执做精确绑定。默认 `reachability` 的既有 `200` 契约保持不变；公开健康仍不证明
数据库、客户业务、Webhook、连接器或生产采用已经就绪。

### PUBLIC_IDENTITY（可选，正式公开部署前必审）

| 变量 | 用途 |
|---|---|
| `HELM_PUBLIC_OPERATOR_DISPLAY_NAME` | `/terms` 与 `/privacy` 展示的部署运营方简称；不等同于法定名称 |
| `HELM_PUBLIC_OPERATOR_LEGAL_NAME` | 法定运营主体名称；只在登记证据已由部署方私有发布流程核验后填写 |
| `HELM_PUBLIC_OPERATOR_REGISTRATION_VERIFIED` | 仅接受 `true` / `false`；只有精确为 `true` 时页面才显示法定名称 |

默认保持租户中立且 `false`。如果 verification 为 `true` 但法定名称缺失，或填写了
其他模糊真值，`npm run validate:env` 会失败。公开 Core 不携带任何公司的工商登记
证明；正式上线还需要部署方完成法律文本、隐私政策、备案、域名和联系渠道复核。

### 中国交付 profile 预检（可选）

如果这个 fork 准备面向中国客户交付，先把本地 `.env` 里的 profile 与网络镜像提示对齐：

```bash
# .env
HELM_DEPLOYMENT_REGION="cn"
HELM_DATA_RESIDENCY="cn"
NPM_REGISTRY="https://registry.npmmirror.com"
LLM_DEFAULT_PROVIDER="qwen"
DASHSCOPE_API_KEY="<your-dashscope-key>"
ASR_ENABLED="false"
```

然后运行只读静态 doctor：

```bash
npm run delivery:doctor -- --region cn
```

这条命令不会联网，也不会读取客户系统。它会提示常见中国交付误配：Qwen 只填了
`OPENAI_API_KEY`、region / residency 仍为 `global`、未配置 npm 镜像提示，或在中国
profile 下启用 ASR 时选择 OpenAI，或选择 DashScope 但没有配置所需 key。

---

## 5. 初始化数据库

```bash
npm run db:generate    # 生成 Prisma client
npm run db:migrate     # 应用迁移
npm run db:seed        # 灌入开发示例数据
```

`db:migrate` 会执行标准扩展建表 / 升级 SQL。测试与回滚文件，以及含有
`DELIMITER`、存储过程或 prepared-statement 控制指令的脚本由各自的测试或
扩展迁移 runner 执行，不会交给 Core 的单语句启动器。遇到缺失表/列错误时，
先检查扩展 SQL 的建表与升级顺序及对应 runner，不要重复重置已有数据。

如果迁移失败提示 extension SQL 相关，单独跑：

```bash
npm run db:migrate     # 重新应用迁移入口
```

如果仍失败，先确认 `.env` 里的 `DATABASE_URL` 与 MySQL 启动参数一致。

需要重置时（**会删本地数据**）：

```bash
npm run db:reset
```

---

## 6. 启动开发服务器

```bash
npm run dev
```

打开浏览器：

| URL | 看到什么 |
|---|---|
| http://localhost:3000 | 公开首页 |
| http://localhost:3000/dashboard | 今天的工作（需登录） |
| http://localhost:3000/mobile | 移动端 Ask Helm |
| http://localhost:3000/setup | 6 步初始化；数据来源先走 L0/L1/L2 source intake |

首次数据接入不要直接从生产 connector 开始。先按
[数据接入体验](product/HELM_DATA_INTAKE_EXPERIENCE.md) 判断你手上是会议摘要、IM /
邮件 digest、CRM / 工单 snapshot、脱敏表格、业务系统显式标记，还是只读 API 授权；
再决定 L0 诊断材料、L1 fixture / dry-run 或 L2 只读接入。这个流程不授权写回、外发、
审批执行或客户部署。

种子数据里有现成的演示账号，直接走 `/login` 用其中一个邮箱登录即可。

---

## 7. 验证你的环境

跑一遍最小校验链：

```bash
npm run typecheck
npm run lint
npm run test
```

如果你打算改东西并提 PR，建议在提交前跑完整链：

```bash
npm run db:reset
npm run self-check
npm run check:boundaries
npm run typecheck
npm run lint
npm run test
npm run build
npm run e2e
npm run quality:regression
```

---

## 8. 常见问题

### `prisma generate` 找不到 binary
通常是 Node 版本问题。确认 `node -v` ≥ 20，然后删 `node_modules` 重装。

### MySQL 8.4 报 `caching_sha2_password`
确认连接串的密码与启动参数一致。Prisma 走 native 协议，不需要额外配置。

### `npm run e2e` 在 CI 失败但本地通过
本地也跑一次 `npx playwright install chromium` 确保浏览器装齐。E2E 端口默认在 65xxx 范围随机。

### dev server 起来但 `/dashboard` 跳到 `/login`
正常——种子数据里要先登录。如果连 `/login` 都不能提交，检查 `CONNECTOR_TOKEN_SECRET` 是否填了。

### 不想跑 MySQL，想用 SQLite
**不支持**。SQLite 已完全退役（schema 与迁移档案已从仓库移除，历史保留在 git 记录中）。请用 MySQL 8.4。

---

## 9. 目录速查

| 目录 | 作用 |
|---|---|
| `app/` | Next.js App Router 路由所有者 |
| `features/<domain>/` | 业务领域逻辑、页面、服务端动作 |
| `data/queries.ts` | 当前查询聚合层 |
| `lib/<domain>/` | 领域服务、记忆、AI、连接器、计费 |
| `components/` | 跨领域可复用 UI |
| `prisma/` | Schema、迁移、种子 |
| `scripts/` | 验证、自检、维护脚本 |
| `tests/e2e/` | Playwright E2E |
| `docs/` | 产品 / 架构 / 实现文档 |
| `report-skills/` | BI 报表主动推送 skill 包规范（资产随扩展分布） |
| `external-resource-kit/` | 外部资源接入套件（独立于产品运行时，入口 `kit:dry-run`） |

---

## 10. 下一步该读什么

- 想理解架构哲学：[../AGENTS.md](../AGENTS.md) §1-§4
- 想做 UI 改动：[../DESIGN.md](../DESIGN.md)
- 想判断数据接入路径：[product/HELM_DATA_INTAKE_EXPERIENCE.md](product/HELM_DATA_INTAKE_EXPERIENCE.md)
- 想接连接器：[integrations/INTEGRATION_TEMPLATE.md](integrations/INTEGRATION_TEMPLATE.md)
- 想了解当前优先级：[../WORKING-CONTEXT.md](../WORKING-CONTEXT.md)
- 想提 PR：[../CONTRIBUTING.md](../CONTRIBUTING.md)
- 想看完整文档列表：[README.md](README.md)

---

## 11. 卡住了找谁

- GitHub 议题（Issues）— 优先公开提问，便于其他人搜到
- 微信 `ffjw0821` — 联系我们 / 商业合作 / 社群沟通（人工受控入口）
- 微信公众号 `Helm开源经营系统`（微信号 `HelmCoreCN`）— 信息发布入口，非默认支持工单入口
- 安全漏洞——**不要**走公开议题，见 [../SECURITY.md](../SECURITY.md)


## 登录会话元数据边界

登录创建和会话刷新均将 `User-Agent` 去除首尾空白并限制为 191 字符，以匹配
MySQL baseline 的 `AuthSession.userAgent VARCHAR(191)`；缺失或空白值保持为空。
刷新复用旧会话标识时也应用相同边界。该字段只记录浏览器元数据，不参与身份认证或授权。
修复不需要数据库迁移，不重置密码，不调整成员角色、租户或案件权限。

可运行 `npx vitest run lib/auth/session.test.ts --config vitest.public.config.ts`
复核 191 字符边界、超长标识、空值及刷新回退路径。测试替换数据库边界，不需真实数据库。

## 工作区切换

同一账号加入多个组织后，点击顶部头像／姓名区域，在下拉列表中选择目标组织，无需退出登录。列表显示组织名称、当前角色和当前组织标识；只有一个可进入的组织时，保留静态账号信息。

列表和登录后的组织选择页共用成员资格及部署白名单过滤。切换仍调用现有认证动作，服务端重新校验目标成员资格、更新活动会话并记录切换审计。成功后整页进入服务端返回的目标首页，清除原工作区的页面临时状态和路由缓存。切换前应保存未提交的编辑。失败会显示错误，可在当前组织重试。

这项改动不新增成员、角色或权限，不需要数据库迁移。回滚前端代码即可移除入口。多标签页共享既有登录会话的活动工作区语义，本次没有增加每个标签页独立的工作区会话。
