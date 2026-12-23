#!/usr/bin/env bash
# Emit grants for a single disposable fixture schema and its local test identity.
set -euo pipefail
schema=${1:?fixture schema required}
host=${2:?fixture socket or container host required}
IFS= read -r password
: "${password:?synthetic credential required}"
[[ "$schema" =~ ^[[:alnum:]_]+$ ]] || exit 1
[[ "$host" == localhost ]] || [[ "$host" == "%" ]] || exit 1
[[ "$password" =~ ^[a-f0-9]{48}$ ]] || exit 1
principal="'helm_memory_status_fixture'@'${host}'"
printf 'CREATE USER %s IDENTIFIED BY "%s";\n' "$principal" "$password"
for table in Membership Workspace; do
  printf 'GRANT SELECT ON `%s`.`%s` TO %s;\n' "$schema" "$table" "$principal"
done
cat <<SQL
GRANT SELECT (id, name, passwordSetAt) ON \`${schema}\`.\`User\` TO ${principal};
GRANT SELECT (id, audience, revokedAt, issuedAt, lastRefreshAt, expiresAt, accessExpiresAt, accessDigest, connectionId, connectionVersion, passwordSetAt, membershipJoinedAt) ON \`${schema}\`.AiDeviceGrant TO ${principal};
GRANT SELECT (id, userId, workspaceId, membershipId, clientType, resourceType, status, scopesJson, decidedAt, claimDeadlineAt, version, deviceLabel) ON \`${schema}\`.MemberAgentConnection TO ${principal};
GRANT SELECT (id, workspaceId, status, resolvedAt, updatedAt, resolutionNote, title, blockerType, severity, relatedOpportunityId), UPDATE (status, resolvedAt, resolutionNote, updatedAt) ON \`${schema}\`.Blocker TO ${principal};
GRANT INSERT (id, workspaceId, actorType, actorId, eventType, objectType, objectId, sourceType, sourceId, payload, importance, createdAt), SELECT (id) ON \`${schema}\`.DeltaEvent TO ${principal};
GRANT INSERT (id, workspaceId, actorUserId, connectionId, operationDigest, payloadDigest, blockerId, status, revision, resolvedAt, createdAt), SELECT (id, workspaceId, actorUserId, connectionId, operationDigest, payloadDigest, blockerId, status, revision, resolvedAt, createdAt, evolutionRefreshedAt) ON \`${schema}\`.BlockerStatusWriteReceipt TO ${principal};
GRANT SELECT, INSERT (id, workspaceId, userId, connectionId, capability, route, grantId, operationKeyDigest, inputDigest, summary, reauth, status, createdAt, expiresAt), UPDATE (status) ON \`${schema}\`.BusinessActionConfirmation TO ${principal};
GRANT SELECT, INSERT ON \`${schema}\`.AuditLog TO ${principal};
GRANT SELECT, INSERT ON \`${schema}\`.EventLog TO ${principal};
GRANT SELECT, INSERT, UPDATE ON \`${schema}\`.DailyUsageSnapshot TO ${principal};
SQL
if [[ "${3:-}" == "with-commitment" ]]; then
  cat <<SQL
GRANT SELECT (id, workspaceId, status, fulfilledAt, updatedAt, statusNote, title, overdueFlag, relatedOpportunityId), UPDATE (status, fulfilledAt, overdueFlag, statusNote, updatedAt) ON \`${schema}\`.Commitment TO ${principal};
GRANT INSERT (id, workspaceId, actorUserId, connectionId, operationDigest, payloadDigest, commitmentId, status, revision, fulfilledAt, createdAt), SELECT (id, workspaceId, actorUserId, connectionId, operationDigest, payloadDigest, commitmentId, status, revision, fulfilledAt, createdAt, evolutionRefreshedAt) ON \`${schema}\`.CommitmentStatusWriteReceipt TO ${principal};
SQL
fi
