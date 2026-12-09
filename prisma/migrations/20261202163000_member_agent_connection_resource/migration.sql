ALTER TABLE `MemberAgentConnection`
  ADD COLUMN `resourceType` VARCHAR(32) NOT NULL DEFAULT 'member_collaboration',
  ADD COLUMN `destinationPolicyRef` VARCHAR(80) NULL,
  ALGORITHM=INSTANT;
