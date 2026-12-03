---
status: draft
owner: helm-core
created: 2026-12-03
review_after: 2027-01-03
public_safety: English reference for member mail sync. Synthetic examples only (example.com); no tenant data, people, credentials, host names, deployment identifiers or production receipts.
---

# Member Mail Sync (English Reference)

> **语言 / Language**: [中文主文本](HELM_MEMBER_MAIL.md) + English reference

Status: draft. This page describes phase 1 of member mail sync in Core: the tables and their states, the switch and environment keys, the grants of the two database identities, the mail worker, the credential vault port, and retention and disconnect. The mail reading page ships in a later slice and is out of scope here. The feature is off by default. This page does not authorise any deployment to turn it on.

## Scope

- A member connects their own personal mailbox with an IMAP app password. The worker syncs the inbox and the sent folder read-only (`EXAMINE`): it never changes a flag, moves or deletes a message.
- Phase 1 has no sending code path and calls no model.
- Nobody can see the mail in someone else's personal mailbox, including workspace OWNERs and administrators. There is no role bypass. Reads go through `lib/mail/access` only, which checks the viewer's own `MailboxAccess` entry.
- Bodies, subjects and addresses never reach logs, audit summaries or alerts. Logs carry row ids, closed status codes, step names, counts and durations only.

## Tables and states

There are six new tables. The migrations add these tables and their indexes, and one nullable column, `leaseToken`, on `Mailbox` (the sync lease's token; see "Leases and stopping" below). Rolling back means rolling back the code and keeping the tables and the `leaseToken` column; neither is dropped, and code from before the column never reads or writes it. With the mail tables in a database of their own, rolling back has a further limit; see "The mail database" below.

| Table | Holds |
|---|---|
| `Mailbox` | One row per mailbox: address, owner, status, credential references (`credentialRef`, `retiredCredentialRef`), consent version, sync times and error code, lease columns |
| `MailboxAccess` | Who may read the mailbox. A personal mailbox has one entry, its owner |
| `MailboxFolderState` | Per folder (inbox, sent): UIDVALIDITY, watermark and back-fill cursor |
| `MailMessage` | Headers: subject, sender, recipients, times, direction, `bodyState`. Direction follows the folder alone: a message in the sent folder is outbound, one in the inbox is always inbound, whatever its sender address (which anyone can forge) |
| `MailMessageBody` | Plain-text body and whether it was truncated |
| `MailAttachment` | Attachment file name, type and size; never the content |

`Mailbox.status` takes four values:

- `PENDING_VERIFY`: just connected, or the app password was just replaced; waiting for the worker to verify it.
- `ACTIVE`: verified and synced on its interval.
- `AUTH_FAILED`: polling has stopped until the member connects again. A credential that has worked before fails after 3 refusals in a row; one that never worked fails on its first refusal. Unreachable servers and timeouts do not count as refusals.
- `DISCONNECTING`: the member disconnected, or the owner left the workspace. The mailbox is unreadable at once and is no longer synced; the worker erases it and then deletes the row.

`MailMessage.bodyState` takes three values: `STORED` (body present), `PARSE_FAILED` (the message could not be parsed, the database refused the values parsed from it, the server's answer for it was over the bounds, or the server gave no data for it; only a placeholder header is kept), `PURGED` (the body was removed at the end of its retention period).

## Switch and environment keys

All keys are listed in `.env.example`. An empty or whitespace-only value counts as unset.

| Key | Default | Meaning |
|---|---|---|
| `HELM_MEMBER_MAIL_DATABASE` | none; the worker requires it | MySQL database that holds the mail tables; see "The mail database" below |
| `HELM_MEMBER_MAIL_ENABLED` | `false` | Master switch |
| `HELM_MEMBER_MAIL_ALLOWED_USER_IDS` | empty | User ids it is open to; `*` for everyone; empty for no one |
| `HELM_MEMBER_MAIL_IMAP_HOST` | none, required | IMAP host name only, without scheme, port or path. Fixed by the deployment; users cannot enter it |
| `HELM_MEMBER_MAIL_IMAP_PORT` | `993` | Port, SSL |
| `HELM_MEMBER_MAIL_ALLOWED_DOMAINS` | empty | Mailbox domains that may connect, comma-separated. When empty, no address can connect |
| `HELM_MEMBER_MAIL_BACKFILL_DAYS` | `180` | Look-back on first connection; may not exceed body retention |
| `HELM_MEMBER_MAIL_BODY_RETENTION_DAYS` | `365` | Days a body is kept |
| `HELM_MEMBER_MAIL_HEADER_RETENTION_DAYS` | `1095` | Days a header is kept; may not be shorter than body retention |
| `HELM_MEMBER_MAIL_SYNC_INTERVAL_SECONDS` | `300` | Interval between two syncs of one mailbox |
| `HELM_MEMBER_MAIL_SYNC_CONCURRENCY` | `2` | Most mailboxes synced at once |
| `HELM_MEMBER_MAIL_FETCH_MAX_BYTES` | `26214400` | Download limit per message |
| `HELM_MEMBER_MAIL_BODY_MAX_BYTES` | `1048576` | Stored body limit; a longer body is truncated and marked; may not exceed the download limit |
| `HELM_MEMBER_MAIL_NOTICE_URL` | empty | Link to the member notice on the connect page; http(s) only |

With the switch off:

- The connect entry is hidden, nothing new can connect, and the worker stops syncing.
- A member who is already connected can still open settings and disconnect.
- The worker keeps erasing disconnected mailboxes and applying retention, so the 24-hour erase promise holds whether the switch is on or off.

The worker reads the switch once, when it starts. After changing the switch, restart the worker; until then it keeps syncing, or not, as the switch stood at start.

With the switch on, the older workspace mail connector (`features/connectors`) refuses new connections even when the deployment sets `CONNECTOR_TOKEN_SECRET`: mail synced that way is visible to the whole workspace.

## The mail database

The six mail tables live in the MySQL database named by `HELM_MEMBER_MAIL_DATABASE`, on the same server as `DATABASE_URL`. Every SQL statement on a mail table names it through `lib/mail/tables` as `database.table`; every other table (`Membership`, `AuditLog` and the rest) stays unqualified and resolves to the connection's own main database. One connection reaches both, so changing a mailbox and writing its audit row is still one transaction, and a failure part-way rolls back both sides.

| Layout | Value of the key | Meaning |
|---|---|---|
| Same | The main database's own name | The mail tables are in the main database |
| Separate | Another database, for example `helm_member_mail` | The mail tables are in a database of their own. The six tables of the same names that the main migrations create stay empty. Whether the runtime identities hold a grant on them depends on the deployment's grants, which should give them none |

What the separate layout buys: an account with database-wide read access to the main database (reporting, troubleshooting) reads none of the mail tables.

The value may only contain lower-case letters, digits and underscores, 1 to 64 characters; anything else is a configuration error whose message does not echo the value. Upper case is refused because on a server that folds database names to lower case, a case variant of the main database's name is the main database. A missing key never falls back to the main database:

- The worker does not start: it prints `{"ok":false,"code":"config_invalid",...}` and exits with 1. On a normal start it first prints `{"event":"mail_worker_start","layout":...}`, where `layout` is `same` or `separate`, or `unknown` when no database name can be read from the worker's database URL. The log never carries a database name.
- With the switch on, connecting answers `config_invalid`, and reading mail, disconnecting and the other operations throw a configuration error; the transaction in which a member leaves the workspace fails as a whole and the member's status is unchanged.
- With the switch off, the settings entry is treated as "no mailbox" without a query. When the key is set but the web identity cannot reach that database (it does not exist, or there is no grant), the entry is also treated as "no mailbox", and one line `{"event":"mail_settings_entry","code":...}` is logged: `mail_table_denied` for no grant or no database, `mail_table_missing` for no table, never a database name.

**Migrations:** the mail database has its own migrations directory, `prisma/member-mail/migrations`, with `prisma/member-mail/schema.prisma` holding only the datasource. Every migration that touches a mail table goes in both `prisma/migrations` and `prisma/member-mail/migrations`, under the same directory name and byte for byte the same; `npm run check:mail-access-boundary` checks this. Such a migration may only hold DDL for the mail tables: the same file also runs on the mail database, so a change to any other table goes in a migration of its own. `prisma/setup-db.ts` migrate and prepare run `migrate deploy` on the mail database after the main migrations (skipped when the key is empty or names the main database).

**Reset:** the main and the mail database are judged one by one, and nothing is touched unless both may be reset. A database may be reset when its name is in `DB_RESET_ALLOWLIST` (comma-separated), or when `CI=true` and its name has a `ci`, `tmp`, `temp`, `test` or `e2e` part set off by underscores (`helm_member_mail_ci`, say). `helm2026` and `helm2026_main` are always refused. The mail database's name comes from `HELM_MEMBER_MAIL_DATABASE` (the environment or the root env files), not from `DATABASE_URL`; with the key empty or naming the main database, only the main database is reset.

**Grants:** the grant matrix is unchanged. Rendered from it, the mail tables' grants land on the mail database, and those on `Membership` and `AuditLog` on the main database. A runtime identity needs at least one grant on the main database to connect; both identities already hold one on `AuditLog` or `Membership`. Creating the database and granting on it in production is the deployment's job.

**Removing the key and rolling back:**

- Before removing the key, have every mailbox disconnected and erased, that is, the `Mailbox` table in the database `HELM_MEMBER_MAIL_DATABASE` names empty, then remove the key. The other way round, the worker no longer starts and disconnecting mailboxes are never erased.
- To roll back, turn only the switch off (`HELM_MEMBER_MAIL_ENABLED=false`) and keep the key; the worker keeps erasing and applying retention.
- In the separate layout, as long as the mail database holds any mailbox or message, do not roll Core back to a version from before this key, whether the switch is on or off; to roll back, have every mailbox disconnected and erased first. Such a version only knows the tables in the main database: it sees empty tables, and the mailboxes and messages in the mail database are never disconnected, erased or removed by retention again. Rolled back to an earlier version that already has the mail code, newly connected mailboxes are written to the main database.

**Upgrading:** a deployment that enabled member mail before this key, with mail data in the main database, first sets the key to the main database's own name and runs in the same layout. Moving to a separate database means moving the data to it, which is a separate operation outside Core; once it is moved and checked, switch the key to the mail database's name.

## Grants of the two database identities

The mail tables' grants have one source: [`lib/mail/least-privilege-matrix.json`](../../lib/mail/least-privilege-matrix.json). This page does not copy it, and a deployment's ACL template is rendered from that file.

- **Web identity:** inserts and updates `Mailbox` (connect, replace the password, disconnect), inserts `MailboxAccess` and `AuditLog`, and reads mail. It deletes no mail row.
- **Worker identity:** reads credential references, writes and deletes mail rows, deletes `Mailbox` rows, and reads `Membership` to tell whether an owner is still a member. It cannot insert a `Mailbox`.

The web process only ever seals a credential; it never opens or destroys one. A deployment may give it write-only access to the vault.

## The mail worker

The worker is the only process that opens app passwords and connects to the IMAP server.

### Command line

```bash
npm run mail:worker -- --once
npm run mail:worker -- --interval-seconds=30 --heartbeat-file=/run/mail-worker/heartbeat
```

| Argument | Meaning |
|---|---|
| `--once` | Run one pass and stop |
| `--interval-seconds=<10..3600>` | Pause between passes; default 30 seconds |
| `--heartbeat-file=<absolute path>` | Heartbeat file; each write puts the current time in it (ISO 8601) |

No heartbeat is written during the pause between passes, so a deployment's `--interval-seconds` must be shorter than the window its heartbeat monitor allows, or an idle worker reads as stalled.

Exit codes:

- `0`: finished normally, or stopped on a signal.
- `2`: usage error. The message names the argument at fault and never echoes its value.
- `1`: configuration error (a missing `HELM_MEMBER_MAIL_DATABASE` included), a failed step under `--once`, or a second stop signal.

With the switch off, the worker first prints `{"ok":true,"code":"disabled"}` and then keeps running the erasure and retention steps without syncing. Each pass prints one JSON summary line with the fields `ok`, `at`, `failed`, `orphansDestroyed`, `departed`, `retiredCleared`, `purged`, `purgePending`, `oldestPendingSeconds`, `synced`, `skipped`, `authFailed` and `retention`.

### What a pass does

In this order:

1. **Disconnect departed owners.** Personal mailboxes whose owner is no longer an active member of the workspace are put into `DISCONNECTING`, each with a system audit row that holds no content. This step runs exactly once per pass, before the purge, so when it succeeds such a mailbox is erased in the same pass. A failure on one mailbox is logged as a closed code, does not hold back the others and is retried on the next pass. This step is not what keeps such a mailbox from being synced: the due query in step 5 is (see below). With the switch on, the web process has already disconnected the mailbox in the transaction that removed the member; with the switch off, the web process does not touch the mail tables and this step is the only one.
2. **Erase disconnecting mailboxes.** Removes, in order, the credentials, bodies, attachment metadata, headers, watermarks and access entries, then the `Mailbox` row, together with an audit row that holds counts only.
3. **Destroy orphaned credentials.** When the web process sealed a credential but failed to write its row, it leaves a `mail_credential_orphaned` audit row. The worker reads these rows. Once no mailbox column holds the reference, it calls `destroy` and writes a `mail_credential_orphan_destroyed` row. Both kinds of row carry the reference only. At most 50 attempts per pass. When the vault cannot delete (a seal-only role, say) or the closing row cannot be written, the log holds only the orphan row's id and a closed code; that record waits for the next pass and the other orphans of the pass go on. An orphan record that cannot be read is left alone, and each process logs its id once.
4. **Destroy retired credentials.** When a member replaces the app password, the sync destroys the old credential once the new one is verified. This step handles mailboxes that are no longer polled, such as one whose new password failed at once; a disconnecting mailbox is not among them, its credentials go with the erasure.
5. **Sync due mailboxes.** A mailbox is due when it is `PENDING_VERIFY` or `ACTIVE` and has never been tried, or was last tried earlier than the sync interval ago; a personal mailbox also needs its owner to still be an active member of the workspace (a shared mailbox has no owner, and only the first two conditions apply). So even when step 1 fails, a departed member's mailbox is neither opened nor synced. The longest-waiting comes first. At most `syncConcurrency` mailboxes run at once, sharing one queue, so a slow mailbox holds one slot only. A mailbox handles at most 200 messages per pass; back-fill goes newest first. A message that cannot be parsed, or whose values the database refuses, is stored as a placeholder header and the watermark moves on, with the closed code `stored_as_placeholder` in the log; when even the placeholder cannot be stored, or the database cannot take the write just now (Prisma code P2034 for a write conflict or deadlock, P2024 for a pool timeout, P2028 for a transaction that could not start or ran out of time, P2010 with MySQL code 1205 for a lock wait timeout or 1213 for a deadlock, a P1 code for a connection error), or the worker identity lacks a grant, table or database the deployment should have set up (P2010 with MySQL code 1142, 1146 or 1044), the mailbox's pass stops at that message without a placeholder, with the error code `store_failed`, and the next pass tries it again. Listing takes only what the server itself records: the UID, the size and the received time; the Message-ID is read message by message, from the first 64 KiB of the header only. When the server's answer for a message is over the bounds (see known limitations), the message is stored as a placeholder header and the watermark moves on, with the closed code `answer_too_large` in the log; the connection is gone by then, so the mailbox's pass ends there and its last attempt time is cleared: the next pass syncs the later mail at once, without waiting for the sync interval. When the server gives no data for a message (when its structure is nested deeper than imapflow parses, say, the client drops the whole answer), the message is stored as a placeholder header too and the watermark moves on, with the closed code `message_unreadable` in the log; the connection is still usable and the pass goes on. When such messages reach 20 in one pass (`MAIL_SYNC_MAX_UNREADABLE_PER_PASS`), the server or the client is likely at fault: the pass stops with the error code `protocol_error`, keeping the placeholders it stored and the watermark.
6. **Apply retention.** On the first pass after the process starts, then at most once every 24 hours. One run takes batches until both kinds are cleared; when the budget or a stop request cuts it short, the next pass carries on.
7. **Write the heartbeat.** After every mailbox erased or synced, and once more at the end of the pass. Each write goes to a temporary file in the same directory, which is then renamed over the heartbeat, so a reader never sees an empty or half-written file. One worker runs per host (the deployment's service unit ensures it), so no file lock is taken.

Other rules:

- Steps 1 to 4 start no new mailbox once 240 seconds have passed since the start of the pass; the rest wait for the next pass. The erasure comes before steps 3 and 4, which wait on the vault to delete credentials no mailbox holds any more, so a slow vault does not hold the erasure back. This budget is shorter than one sync interval and shorter than the 600-second lease.
- Each step reads the clock again as it goes, so a long run never takes a lease that has already expired.
- When a step fails, only its name and a closed code are logged and the later steps still run. One mailbox failing does not affect the others.

### Leases and stopping

- Sync and erasure take the same lease, valid for 600 seconds. Each time a lease is taken, a fresh token is drawn, and every later write to the `Mailbox` row checks that token. If two instances run by mistake, they never work on the same mailbox at the same time.
- On `SIGTERM` or `SIGINT`, the mailboxes in hand are finished and their leases released by token. No new mailbox or step starts after that, and the worker exits; a pause between passes ends at once.
- On a second `SIGTERM` or `SIGINT`, the worker exits with code 1 at once, without waiting for the mailboxes in hand.
- One mailbox's pass can last up to about 9 minutes (`MAIL_SYNC_PASS_DEADLINE_SECONDS`), counted from its start and covering the credential, the connection and every IMAP call: a vault that has not answered by then is recorded as `vault_timeout`; a connection not yet made or a download still running is dropped and recorded as `timeout`. A connection made after the deadline is closed at once. When the worker is killed, its leases run out on their own within 600 seconds, and no other process can take those mailboxes meanwhile; each message is stored in its own transaction, so mail already stored is not affected.

## Credential vault port

The interface is `MailCredentialVault` (`lib/mail/credential-vault.ts`):

- `seal(secret)`: returns a reference; never returns or logs the password.
- `open(ref)`: returns the password.
- `destroy(ref)`: removes the credential; idempotent.
- `destroyRequired`: whether credentials live outside the row.

Callers treat any exception from an implementation as `vault_unavailable`, so implementations need not import Core's error class. When a credential cannot be read, the mailbox is skipped for that pass; no other credential is tried. The error code the sync records (`Mailbox.lastSyncErrorCode`) tells the two cases apart: `credential_missing` when the vault has no such credential, `vault_unavailable` when the vault threw, `vault_timeout` when the vault had not answered by the pass deadline. None carries the error text or the reference.

**Default implementation:** encrypts with `CONNECTOR_TOKEN_SECRET` (at least 32 characters). The reference is the ciphertext itself and lives in the `Mailbox` row. `destroyRequired` is `false`: deleting the row deletes the credential, and no orphan records arise. A worker on the default implementation clears only references it sealed itself: a reference of any other shape (the web process registered an external vault and the worker did not, say) stays in its column and the log gets the mailbox id and `vault_unavailable`; the mailbox's mail is still deleted, but its row stays and no erasure is recorded. When open orphan records exist, every pass logs one line with `vault_unavailable` and how many are open.

**Installing an external vault** (for example one cloud secret per mailbox):

1. Implement the port above with `destroyRequired` set to `true`.
2. Call `registerMailCredentialVault(vault)` once in the composition root of both the web process and the worker. The web process needs write access only.
3. The worker needs read and delete access. The deployment's own entry point registers the vault, then calls `runMailWorkerCli(process.argv.slice(2))` and exits with its return value. Core's `scripts/mail-worker.ts` registers nothing and works with the default implementation only. `runMailWorkerCli` opens its own database connection and closes it before it returns. That connection has Prisma's own logging off: the error text Prisma prints for a failed query can quote the values written (a subject, an address, a piece of a body), and the worker logs closed codes only.

## Retention and disconnect

- **Retention:** counted from `MailMessage.receivedAt`. A body with `receivedAt ≤ now − body retention days` is deleted and its header marked `PURGED`. A message with `receivedAt ≤ now − header retention days` is deleted together with its attachment metadata.
- **First connection:** looks back 180 days; nothing older is fetched.
- **Disconnect:** the mailbox is unreadable as soon as the member submits. A sync already running writes no new rows. The worker destroys the credential and, within 24 hours, deletes every row of the mailbox in all six tables, leaving only audit rows without content.
- **Leaving the workspace:** with the switch on, the member's mailbox is disconnected in the same transaction that removes them. Whatever the switch, the worker checks again on every pass (step 1 above).

## Known limitations

- Deletions on the server are not followed: a message deleted in the mailbox stays in the synced copy until its retention ends.
- Database administrators can read bodies in plain text.
- The web identity's code does not read the credential columns; its table-level SELECT still covers them, so the grants alone do not keep them out. In the default implementation the credential reference is the ciphertext.
- When UIDVALIDITY changes (or the sent role moves to another folder), the folder is back-filled again as on first sight. A message already stored is skipped by its Message-ID before it is downloaded, and stored rows are left as they are, under their old UIDs; the back-fill cursor moves with every message, so a walk a pass did not finish goes on in the next. A message without a Message-ID (a placeholder whose Message-ID was not read included) is stored a second time; one whose Message-ID is not within the first 64 KiB of its header is downloaded again and recognised as a duplicate when it is inserted. When the sent role moves to another folder whose UIDVALIDITY happens to equal the old one, stored rows keep their old UIDs, and the check by UID may take another message at the same UID in the new folder for one already stored and miss it; this is left to a later task.
- When an external vault is slow, orphaned and retired credentials are handled later. The erasure itself calls the vault to delete credentials, so an upper bound on every vault call is a precondition of an external implementation.
- A message over the download limit keeps only its body text, and its attachment sizes are estimated from the message structure. An empty body part is stored as an empty body.
- At most 500 attachment rows are stored for one message (`MAIL_MAX_ATTACHMENTS_PER_MESSAGE`); the rest are not stored, and the body is marked truncated. A message's rows go in with its watermark step in one transaction, and a transaction that runs out of time (P2028) is retried on the next pass as a transient error; with this bound, a sender cannot list so many parts in one message that the transaction runs out of time on every pass and holds the folder at that message.
- A message deleted after it was listed and before it was fetched is also stored as a placeholder header.
- A pass ends once 20 messages it could not read add up in it (see above). A sender who delivers enough such messages every sync interval makes the inbox stop there on every pass, and the same mailbox's sent folder and back-fill wait until such messages no longer reach 20 in a pass; this is a delay, no mail is lost, and the error code shows `protocol_error` throughout.
- One server answer is bounded: a counted block of bytes (a literal) at most 2 MiB plus 64 KiB, a line at most 8 MiB. Over either, the connection is dropped and the call fails; when a server ignores a partial fetch, what it sends beyond the request is cut on the client and marked truncated. The message structure cannot be fetched in part: a message with a name in it (an attachment name, say) over the bound is stored as a placeholder header, and the pass ends after it. When a server ignores partial fetches and sends a block over the bound whole, every such message is stored as a placeholder, one per pass.
- For a message whose body is HTML only, the first 256 KiB of HTML are turned into text; the rest is not stored and the body is marked truncated. HTML nested too deeply to be turned into text is stored as a placeholder header.
- Dates the database cannot hold (a year outside 1000 to 9999): a `Date` header is stored as empty; a received time from the server outside that range is a protocol error, recorded as `protocol_error`, and the mailbox stops at that message on every pass.
- Only the Prisma codes listed above count as transient; for P2010, only MySQL codes 1205 and 1213, while 1142, 1146 and 1044 also give `store_failed` as a deployment's configuration problem. Any other write error still stores the message as a placeholder header, and its body is not fetched again later.
- The following are not shown on any page:
  - an automatic disconnect after a member leaves: it leaves an audit row without content;
  - a failed erasure or a failed credential delete: it appears only as a closed code in the worker log.
  - Alerts are wired in a later phase.
- One mailbox's pass can take several minutes, and the heartbeat is not updated during it. During a first back-fill a sync step can run long, and erasures queued behind it wait for the next pass.
- Whether an owner is still a member is checked once per pass, when the due list is read. A member removed other than through the web process (directly in the database, say) after that point but before their mailbox's turn has it synced in that pass and disconnected on the next.
