---
status: active
owner: helm-core
created: 2026-11-04
review_after: 2026-12-04
public_safety: Generic workspace membership lifecycle behavior and settings only; no customer, credential or production data.
---

# Membership auto-activation

`Workspace.featureFlagsJson.membershipAutoActivation` controls whether a member's own authenticated first workspace use automatically changes their `INVITED` membership to `ACTIVE`.

## Compatibility and operations

- Missing keys and older workspace settings preserve the existing behavior (enabled). This is a compatibility opt-out, not an opt-in rollout.
- New workspaces use the same enabled default. Workspace owners/admins can disable it in **Settings → Pilot → Automatic invite activation**; the setting change is audited and preserves other feature flag keys, including keys written by other modules. If the stored settings text is not a JSON object, the save is refused and nothing changes; see [Unreadable stored settings](#unreadable-stored-settings).
- No database migration is needed: the existing workspace JSON settings field stores this flag. Existing workspaces that should stop automatic activation must explicitly turn the switch off.

The switch never accepts an invitation or activates a membership on another person's behalf. Only the member's own authenticated login/workspace selection or verified invitation signup flow can trigger the guarded transition. When disabled, an invited membership stays `INVITED`; active-member authorization and a workspace-bound signup session are not granted. Verified signup returns the member to `/invite-pending`, which explains that the owner/admin may review the setting and that only the member can complete a later login. The transition uses an `INVITED` compare-and-swap and records the member as actor in the same transaction as the audit row. A concurrent revocation remains authoritative.

## Unreadable stored settings

When `featureFlagsJson` holds text that is not a JSON object, both settings saves are refused and the server logs `[settings] workspace_flags_save_refused` with the workspace id and the reason, never the text. Until it is repaired, readers fall back to their own defaults: automatic activation counts as enabled and cannot be turned off in Settings.

Find the affected workspaces with this read-only query:

```sql
SELECT id FROM Workspace
WHERE TRIM(COALESCE(featureFlagsJson, '')) <> ''
  AND CASE WHEN JSON_VALID(featureFlagsJson)
        THEN JSON_TYPE(featureFlagsJson) NOT IN ('OBJECT', 'NULL') ELSE TRUE END;
```

Repair the text; do not clear the column, because it also held keys written by other modules. Recover the other modules' keys from `before.featureFlagsJson` in the workspace's latest readable `WORKSPACE_OPERATIONAL_CONTROLS_UPDATED` audit entry: it holds the whole text as it was before that save, and `after.featureFlags` holds the switches that save set. Use a backup when there is no such entry. Confirm the values with whoever operates those modules, then write one JSON object back while holding the row lock.

## Account password management / 账号密码管理

Open **Settings → Workspace → Login password** to change your own password. Existing bookmarks to `/account/security` redirect to this section.
本人改密位于「设置 → 工作区 → 登录密码」。旧书签 `/account/security` 会跳转到该区块。修改成功后请重新登录。

- Self change requires an active, unscoped membership, active workspace and live PASSWORD session, plus the current password.
- Owner can reset another active member of the same workspace. Admin can reset non-Owner/non-Admin members. Open Reset password on the member’s row to see eligibility or the reason for refusal in **Settings → Team management** and enter your own current password to confirm. The same list offers First activation on eligible invited member rows when first activation is enabled.
- Shared accounts default to self change. A deployment may register a managed reset policy at server bootstrap. Only the designated workspace’s Owner/Admin can look up a seat by exact sign-in email. Every non-inactive membership must be active, unrestricted, a Member or Operator, and covered by the policy. Submission checks the policy again in the write transaction. Invited/passwordless users continue through first activation.
- New passwords follow the existing 8–256 character policy with letters and digits. Unchanged passwords are refused. There is no automatic delivery, forced-change flag, recovery link or external message. Direct administrator-set passwords are intentional: members decide whether to change them again. Private delivery does not attest that the member has taken control.
- 管理员在「设置 → 团队管理」的对应成员行重置密码，或为符合条件的受邀成员发放首次激活凭证。重置成功后，请通过已有私密渠道交付新密码；成员可再自行修改。点击「重置密码」后才显示不可操作的原因。「编辑成员」直接在列表操作。Admin 不能重置 Owner 或其他 Admin。仅配置了统一管理策略的指定工作区管理员或所有者可通过完整登录邮箱查找授权范围内的跨工作区坐席。

## Ownership transfer / 所有权转让

Only the sole active Owner can transfer ownership. In Settings → Team management, edit your own membership, select **Transfer ownership**, choose another active, unrestricted account in the same workspace and confirm. The former Owner becomes an Admin. Admins can receive ownership but cannot initiate a transfer.

只有唯一的活跃 Owner 可以发起转让。在「设置 → 团队管理」编辑自己的成员资料，点击「转让所有者」，选择本工作区内其他活跃且访问范围未受限的账号，确认后原所有者变为管理员。管理员可以接任，不能发起转让。

## Atomicity and failure behavior / 原子性与失败行为

A bounded Serializable transaction rechecks session, membership, role, target scope, current hash and the account's existing failed-login counter. Eight wrong step-ups within fifteen minutes lock further attempts for fifteen minutes; counter storage failure refuses the operation. Wrong attempts commit only their counter. Password hash and strictly increasing passwordSetAt, all browser-session revocations, unused activation-token revocations, approved/active device revocations and secret-free audit commit together. Device observers are notified only after commit. Audit/device failure rolls back the change; conflicts are refused without blind retry. In-flight password sign-in and session rotation recheck their credential/session in Serializable transactions.

修改密码、撤销已有网页登录和桌面设备授权、审计在同一事务完成。未确认的响应不代表失败；先尝试新密码登录，避免反复重置。密码重置不会撤销企业 SSO 提供者本身的身份，也不更改独立 API 凭据。

## Integration and validation / 集成与验证

No schema migration, release-time SQL, new ACL or environment value is introduced. Runtime writes reuse User, AuthSession, FailedLoginAttempt, MemberActivationToken, SeatDeviceAuthorization and AuditLog. Deployments must already provide their existing schema and SELECT/required UPDATE/INSERT permissions; lack of any required dependency refuses the transaction. Source assembly includes the ordinary Core app/features/lib paths. Pin the reviewed Core SHA in the consumer's normal release BOM; deployment and production readback are separate authorized stages. Rolling code back does not restore old passwords or revoked sessions.

The PR-triggered CI `Password Management` job migrates a disposable MySQL database, runs the real transaction suite and existing auth/session regressions, then builds the production app and runs Chromium desktop/narrow-screen flows. Failed commands stop the job. Local commands:

```sh
PASSWORD_MANAGEMENT_MYSQL_REQUIRED=1 PASSWORD_MANAGEMENT_DATABASE_URL="$DATABASE_URL" npx vitest run lib/auth/password-management.mysql.test.ts --config vitest.public.config.ts --fileParallelism=false
npx vitest run lib/auth/session.test.ts features/auth/actions.test.ts lib/seat-device/password-write-gate.test.ts --config vitest.public.config.ts
npx playwright test tests/e2e/password-management.spec.ts
```

Use only disposable databases and synthetic identities. The required integration suite fails if its database input is absent. The global User model is tested with synthetic independent-workspace and shared-identity cases; no tenant-specific contract is introduced.

## Platform account management

A dedicated deployment may register its workspace and live authorization policy at bootstrap. Without this policy the platform accounts tab is absent and requests are denied. Enable it only on a dedicated identity directory whose entire user population is administered by that workspace. The password session, active unrestricted administrator or owner membership, active workspace, policy and operator password are checked on writes. The deployment policy is also checked before commit.

Administrators manage accounts up to their own role. Renaming, disabling, deleting or restoring an account that holds an owner membership that is not inactive in any workspace, or an owner role in the platform workspace, requires an owner of the platform workspace. A held account is judged by the roles recorded when it was held and now, active or not; an unclear record is treated as an owner's. Keep at least one active owner in the platform workspace, because nobody else can restore such an account. Administrators still see these accounts in the list.

Apply the Core migration `20261228190000_account_hold` before switching any process. The HTTP identity needs SELECT, INSERT and UPDATE on AccountHold. Reusing the normal membership and session guards makes the table a required dependency for login even without the optional tab. Existing accounts have no hold. The current list includes suspended accounts and pending invitations. Deletion marks a hold as deleted and hides the user from every team. Undo makes the suspended user visible. Resume checks the saved memberships before restoring their prior states. New sessions are required. Disconnected mail and revoked credentials are not restored. Do not roll back to a version ignoring holds while holds are outstanding.

The tab supports display name changes only. No login identifier change, password reset, role change or transfer of ownership is granted by this policy.

## Before turning email entry off

`HELM_AUTH_EMAIL_ENTRY_ENABLED` is off unless set to `true`. A member with no password and no SSO cannot sign in while it is off, and an administrator password reset does not apply to an account that never had a password. Prepare these members first, with `HELM_AUTH_MEMBER_ACTIVATION_ENABLED=true`:

- **Invited members:** send an activation link; it expires after 30 minutes. The issuer must have signed in with a password, only an owner can issue one for an invited administrator or owner, the member must not be invited or active in another workspace, and a deployment in `governed` organization creation mode needs a registered approver. The issuer must stay signed in to the same workspace until the link is used; otherwise issue a new one.
- **Active members who are not owners:** check the conditions above first; if they are not met, do not set the member inactive. Then set the member inactive, restore the invitation, then send an activation link. Setting a member inactive disconnects their devices, personal mail and granted approvals. In a workspace without automatic activation the member then waits for an administrator, who sets them inactive and active again.
- **Owners** cannot go back to invited. Connect SSO. Otherwise, a sole active owner can transfer ownership while still signed in, to an active member who already signs in with a password; the new owner then follows the step above. Ownership cannot be transferred while there is more than one active owner; use SSO there. Personal workspaces cannot be transferred.
- **Members still finishing their first sign-in** can set the password in the same browser.

If someone was missed, setting `HELM_AUTH_EMAIL_ENTRY_ENABLED=true` again lets their unexpired sessions work until they are prepared. An active member who has signed out cannot use email entry to come back.
