---
status: draft
owner: helm-core
created: 2026-12-03
review_after: 2027-01-03
public_safety: Product and operations description of a Core module. Synthetic examples only (example.com); no tenant data, people, credentials, host names, deployment identifiers or production receipts.
---

# 成员个人邮箱同步

> **语言 / Language**: 中文主文本 + [English reference](HELM_MEMBER_MAIL.en.md)

状态：草案。本文描述 Core 1 期的成员邮箱同步，包括：表与状态、开关与环境键、两个数据库身份的授权、邮件工作进程、凭据保管端口、保留与断开。读信页面在后续切片交付，不在本文范围。功能默认关闭。本文不构成任何部署的启用许可。

## 定位

- 成员用 IMAP 专用密码接入自己的个人邮箱。工作进程以只读方式（`EXAMINE`）同步收件箱和「已发送」，不改标记，不移动或删除邮件。
- 1 期没有发信代码路径，也不调用任何模型。
- 任何人都看不到别人个人邮箱里的邮件，工作区 OWNER 和管理员也不例外，没有角色旁路。读取只经 `lib/mail/access`，并按本人在 `MailboxAccess` 里的条目判定。
- 正文、主题、收发件地址不进日志、审计摘要和告警。日志里只有行 id、闭集状态码、步骤名、计数和耗时。

## 表和状态

六张新表，迁移都只新增表和索引。回滚时回退代码、保留表，不删表。

| 表 | 内容 |
|---|---|
| `Mailbox` | 一行一个邮箱：地址、归属人、状态、凭据引用（`credentialRef`、`retiredCredentialRef`）、同意版本、同步时间与错误码、租约列 |
| `MailboxAccess` | 谁能读这个邮箱。个人邮箱只有归属人一条 |
| `MailboxFolderState` | 每个文件夹（收件箱、已发送）的 UIDVALIDITY、水位和回填游标 |
| `MailMessage` | 信头：主题、发件人、收件人、时间、方向、`bodyState` |
| `MailMessageBody` | 纯文本正文，以及是否截断 |
| `MailAttachment` | 附件的文件名、类型和大小，不存附件内容 |

`Mailbox.status` 有四种取值：

- `PENDING_VERIFY`：刚接入或刚换了专用密码，等工作进程验证。
- `ACTIVE`：验证通过，按间隔同步。
- `AUTH_FAILED`：认证失败，停止轮询，等本人重新接入。已验证过的凭据连续失败 3 次才置错；从未验证成功的凭据第一次失败就置错。连不上和超时不算认证失败。
- `DISCONNECTING`：本人断开或归属人离开工作区。这个状态下本人立即读不到，同步停止，工作进程清除后删掉这一行。

`MailMessage.bodyState` 有三种取值：`STORED`（有正文）、`PARSE_FAILED`（信无法解析，只留占位信头）、`PURGED`（正文已过保留期删除）。

## 开关与环境键

所有键都在 `.env.example` 里，空值或纯空白视为未设置。

| 键 | 缺省 | 说明 |
|---|---|---|
| `HELM_MEMBER_MAIL_ENABLED` | `false` | 总开关 |
| `HELM_MEMBER_MAIL_ALLOWED_USER_IDS` | 空 | 开放给哪些用户 id；`*` 表示所有人；空表示谁都不开放 |
| `HELM_MEMBER_MAIL_IMAP_HOST` | 无，必填 | IMAP 主机名，只写主机名，不带协议、端口或路径。由部署固定，用户不能填 |
| `HELM_MEMBER_MAIL_IMAP_PORT` | `993` | 端口，SSL |
| `HELM_MEMBER_MAIL_ALLOWED_DOMAINS` | 空 | 允许接入的邮箱域名，逗号分隔。为空时任何地址都不能接入 |
| `HELM_MEMBER_MAIL_BACKFILL_DAYS` | `180` | 首次接入的回看天数，不得超过正文保留期 |
| `HELM_MEMBER_MAIL_BODY_RETENTION_DAYS` | `365` | 正文保留天数 |
| `HELM_MEMBER_MAIL_HEADER_RETENTION_DAYS` | `1095` | 信头保留天数，不得短于正文保留期 |
| `HELM_MEMBER_MAIL_SYNC_INTERVAL_SECONDS` | `300` | 每个邮箱两次同步之间的间隔 |
| `HELM_MEMBER_MAIL_SYNC_CONCURRENCY` | `2` | 同时同步的邮箱数上限 |
| `HELM_MEMBER_MAIL_FETCH_MAX_BYTES` | `26214400` | 单封信下载上限 |
| `HELM_MEMBER_MAIL_BODY_MAX_BYTES` | `1048576` | 存储的正文上限，超出截断并标记；不得大于下载上限 |
| `HELM_MEMBER_MAIL_NOTICE_URL` | 空 | 接入页上告知书的链接，只接受 http(s) |

开关关闭时：

- 接入入口隐藏，不能新接入，工作进程不再同步。
- 已接入的人仍能进设置页提交断开。
- 工作进程照常清除断开中的邮箱、执行保留期清理，保证「断开后 24 小时内删光」不受开关影响。

工作进程只在启动时读一次开关。改开关后要重启工作进程才生效；在那之前，它按启动时的开关继续同步或不同步。

开关打开后，旧的工作区邮箱连接器（`features/connectors`）拒绝新的接入，即使部署配置了 `CONNECTOR_TOKEN_SECRET`：那条路径同步的邮件整个工作区可见。

## 两个数据库身份的授权

邮件表的授权只有一个来源：[`lib/mail/least-privilege-matrix.json`](../../lib/mail/least-privilege-matrix.json)。本文不另抄一份，部署的 ACL 模板也从该文件渲染。

- **网页身份**：插入和更新 `Mailbox`（接入、换密码、断开），插入 `MailboxAccess` 和 `AuditLog`，读信。它不删任何邮件行。
- **工作进程身份**：读取凭据引用，写入和删除邮件行，删除 `Mailbox` 行，读取 `Membership` 判断归属人是否还在。它不能插入 `Mailbox`。

网页进程只封存凭据，从不打开或销毁凭据，部署可以只给网页进程写入凭据库的权限。

## 工作进程

只有工作进程会打开专用密码、连接 IMAP 服务器。

### 命令行

```bash
npm run mail:worker -- --once
npm run mail:worker -- --interval-seconds=30 --heartbeat-file=/run/mail-worker/heartbeat
```

| 参数 | 说明 |
|---|---|
| `--once` | 只跑一轮 |
| `--interval-seconds=<10..3600>` | 两轮之间的间隔，缺省 30 秒 |
| `--heartbeat-file=<绝对路径>` | 心跳文件，每次写入当前时间（ISO 8601） |

两轮之间的等待里不写心跳，所以部署用的 `--interval-seconds` 要小于心跳监控的窗口，否则空闲时也会被判为停摆。

退出码：

- `0`：正常结束，或收到停止信号后结束。
- `2`：用法错误。错误信息只说是哪个参数有问题，不回显参数值。
- `1`：配置错误，或 `--once` 下有步骤失败，或第二次收到停止信号。

开关关闭时，工作进程先打印一行 `{"ok":true,"code":"disabled"}`，然后继续运行清除和保留期清理，只是不同步。每轮打印一行 JSON 摘要，字段包括 `ok`、`at`、`failed`、`orphansDestroyed`、`departed`、`retiredCleared`、`purged`、`purgePending`、`oldestPendingSeconds`、`synced`、`skipped`、`authFailed`、`retention`。

### 一轮做什么

按顺序执行：

1. **销毁孤儿凭据。** 网页端封存了凭据，但对应的行没写成，会留一行 `mail_credential_orphaned` 审计。工作进程读这些行，确认没有任何邮箱列还持有这个引用后，调用 `destroy` 删除，再写一行 `mail_credential_orphan_destroyed`。两种审计行的 payload 都只有引用。每轮最多尝试 50 个。凭据库删不掉（例如只有封存权限）或销毁记录写不进时，日志只记这条孤儿审计行的 id 和闭集码，这一条留到下一轮，本轮其他孤儿照常处理。读不懂的孤儿记录不处理，每个进程只记一次它的 id。
2. **离职断开。** 归属人已不是工作区有效成员的个人邮箱置为 `DISCONNECTING`，并写一行不含内容的系统审计。这一步每轮恰好执行一次，在清除之前，所以成功时同一轮里就会被清除。某个邮箱断开失败只记闭集码，不影响其他邮箱，下一轮重试。这一步不是不同步的保证：不同步靠第 5 步的到期查询（见下）。开关打开时，成员离开工作区的那个事务里网页端已经断开了他的邮箱；开关关闭时网页端不碰邮件表，只靠这一步。
3. **销毁退役凭据。** 本人换了专用密码后，旧凭据由同步在新凭据验证通过后销毁。不再轮询的邮箱（例如新密码第一次就失败）由这一步处理。
4. **清除断开中的邮箱。** 依次删除凭据、正文、附件元数据、信头、水位和名单，最后删除 `Mailbox` 行，同时写一行只有计数的审计。
5. **同步到期的邮箱。** 到期指：状态为 `PENDING_VERIFY` 或 `ACTIVE`，并且从未尝试过，或上次尝试早于同步间隔；个人邮箱还要求归属人仍是该工作区的有效成员（共享邮箱没有归属人，只看前两条）。所以即使第 2 步失败，已离开的成员的邮箱也不会被打开凭据或同步。等得最久的排在前面。最多 `syncConcurrency` 个邮箱同时进行，共用一个队列，慢的邮箱只占一个位置。每个邮箱每轮最多处理 200 封信，回填从新到旧。
6. **保留期清理。** 每个进程启动后第一轮执行，此后每 24 小时最多一次。一次清理会分批进行，直到两类都清完；被预算或停止信号打断时，下一轮接着做。
7. **写心跳。** 每处理完一个邮箱（清除或同步）写一次，每轮结束再写一次。每次先写同目录下的临时文件再改名覆盖，读的一方不会读到空文件或半截内容。每台主机只运行一个工作进程（由部署的服务单元保证），所以不加文件锁。

其他规则：

- 第 1 到 4 步从本轮开始计时，超过 240 秒就不再开始新的邮箱，剩下的留到下一轮。这个预算小于一个同步间隔，也小于 600 秒的租约。
- 每一步都按需重新读取时间，长时间运行时不会拿到已过期的租约。
- 某一步失败时，只记步骤名和闭集码，后面的步骤照常执行。单个邮箱失败不影响其他邮箱。

### 租约和停止

- 同步和清除抢的是同一把租约，有效期 600 秒。每次抢到租约都会生成一个令牌，此后对 `Mailbox` 行的每次写入都比对这个令牌。误起两个实例时，同一个邮箱不会被同时处理。
- 收到 `SIGTERM` 或 `SIGINT` 后，手上的邮箱会做完并用令牌放掉租约，之后不再开始新的邮箱或步骤，然后退出；两轮之间的等待会立即结束。
- 再收到一次 `SIGTERM` 或 `SIGINT`，工作进程不等手上的邮箱，立即以退出码 1 退出。
- 单个邮箱的一轮最长约 9 分钟（`MAIL_SYNC_PASS_DEADLINE_SECONDS`）。被强杀时，租约最多 600 秒后自然过期，这期间别的进程拿不到这个邮箱；每封信单独一个事务，已存的信不受影响。

## 凭据保管端口

接口是 `MailCredentialVault`（`lib/mail/credential-vault.ts`）：

- `seal(secret)`：返回引用，不返回也不记录密码本身。
- `open(ref)`：取回密码。
- `destroy(ref)`：删除凭据，幂等。
- `destroyRequired`：凭据是否存放在行外。

调用方把实现抛出的任何异常都当作 `vault_unavailable` 处理，实现不需要引用 Core 的错误类。读不到凭据时本轮跳过该邮箱，不会退回别的凭据。同步记下的错误码（`Mailbox.lastSyncErrorCode`）区分两种情况：凭据库里没有这条凭据记 `credential_missing`，凭据库抛错记 `vault_unavailable`。两者都不带异常文本和引用。

**缺省实现：** 用 `CONNECTOR_TOKEN_SECRET`（至少 32 个字符）加密，引用就是密文本身，存在 `Mailbox` 行里。`destroyRequired` 为 `false`，删行即删凭据，也不会产生孤儿记录。

**外部凭据库**（例如每个邮箱一条云端密钥）的安装步骤：

1. 实现上述端口，`destroyRequired` 设为 `true`。
2. 网页进程和工作进程各自在组合根里调用一次 `registerMailCredentialVault(vault)`。网页进程只需要写入权限。
3. 工作进程需要读取和删除权限。部署用自己的入口先注册凭据库，再调用 `runMailWorkerCli(process.argv.slice(2))`，并以返回值作为退出码。Core 自带的 `scripts/mail-worker.ts` 不做注册，只能配合缺省实现使用。

## 保留与断开

- **保留期：** 从 `MailMessage.receivedAt` 起算。`receivedAt ≤ 当前时间 − 正文保留天数` 的正文被删除，信头标记为 `PURGED`。`receivedAt ≤ 当前时间 − 信头保留天数` 的信连同附件元数据一起删除。
- **首次接入：** 回看 180 天，回看窗口之外的信一封不取。
- **断开：** 本人提交断开后立即读不到。正在进行的同步不再写入新行。工作进程删除凭据，并在 24 小时内删光该邮箱在六张表里的所有行，只留下不含内容的审计行。
- **离职：** 开关打开时，成员离开工作区的同一事务里断开该成员的邮箱；无论开关如何，工作进程每轮都会补查一遍（见上文第 2 步）。

## 已知局限

- 不跟踪服务器端删除：在邮箱里删掉的信，已同步的副本会一直保留到保留期满。
- 数据库管理者可以读到明文正文。
- 网页身份的代码不读取凭据列；表级 SELECT 仍覆盖该列，授权本身不挡。缺省实现里凭据引用就是密文。
- UIDVALIDITY 变化时，没有 Message-ID 的信可能被重复保存一份。
- 超过下载上限的信只存正文文本部分，附件大小是按信件结构估算的。
- 以下情况不在任何页面上提示：
  - 离职引起的自动断开：留一行不含内容的审计；
  - 清除失败、凭据删除失败：只在工作进程日志里以闭集码出现。
  - 告警在后续阶段接入。
- 单个邮箱的一轮可能持续数分钟，这期间心跳不会更新。首次回填时，一轮同步可能比较长，排在后面的清除要等到下一轮。
- 归属人是否在职，在本轮取到期列表时判定一次。成员如果不是经网页端离开（例如直接改库），而恰好在取列表之后、轮到他的邮箱之前离开，他的邮箱在这一轮里还会被同步，下一轮才断开。
