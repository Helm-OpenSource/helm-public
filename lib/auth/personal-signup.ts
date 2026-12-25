import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { AUTH_CODE_TTL_MINUTES, generateVerificationCode, hashPassword, hashVerificationCode,
  normalizePhoneNumber, verifyHashedVerificationCode } from "./formal-auth";
import { isWorkspaceAllowedForDeployment } from "./deployment-entry";
import { provisionPersonalWorkspace } from "./personal-workspace";

type Statement = { version: string; text: string };
type Binding = Parameters<typeof provisionPersonalWorkspace>[2];
export type PersonalSignupHost = {
  statement: () => Statement | null;
  // A trusted delivery adapter must enforce its own source and delivery limits.
  deliver: (phone: string, code: string) => Promise<void>;
  enrollment: (statement: Statement) => Binding;
};
const slot = Symbol.for("helm.personal.signup");
const hosts = globalThis as typeof globalThis & { [slot]?: PersonalSignupHost };
export function registerPersonalSignup(host: PersonalSignupHost) {
  if (hosts[slot] && hosts[slot] !== host) throw new Error("Personal signup already registered");
  hosts[slot] = host;
}
export function personalSignupHost() {
  const host = hosts[slot];
  return host?.statement() ? host : null;
}

const phone = z.string().trim().max(24).regex(/^\+?[0-9 -]+$/).transform(normalizePhoneNumber)
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/));
const request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send"), phone }).strict(),
  z.object({
    action: z.literal("open"), phone, challenge: z.string().uuid(), code: z.string().regex(/^\d{6}$/),
    accepted: z.literal(true), password: z.string().min(8).max(128).regex(/[a-z]/i).regex(/[0-9]/),
  }).strict(),
]);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const maxAttempts = 5;
const invalid = { state: "invalid_code" } as const;
const purpose = "personal-enrollment-v1";

async function send(host: PersonalSignupHost, number: string, id: string, statement: Statement) {
  const challenge = randomUUID();
  const code = generateVerificationCode();
  const target = purpose + ":" + challenge;
  const issued = await db.$transaction(async tx => {
    // A single row for each normalized number, across hosts and resends. Never
    // overlap the targets accepted by the organization signup or login paths.
    await tx.$executeRaw`INSERT INTO AuthVerificationCode
      (id,purpose,channel,target,codeHash,expiresAt,attempts,createdAt)
      VALUES (${id},'SIGNUP_PHONE','PHONE',${target},'',UTC_TIMESTAMP(3),0,UTC_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE id=id`;
    const [slot] = await tx.$queryRaw<{ cooling: number; attempts: number }[]>`
      SELECT (codeHash<>'' AND createdAt>UTC_TIMESTAMP(3)-INTERVAL 60 SECOND) cooling,
        IF(expiresAt>UTC_TIMESTAMP(3),attempts,0) attempts FROM AuthVerificationCode WHERE id=${id} FOR UPDATE`;
    if (Number(slot.cooling) || Number(slot.attempts) >= maxAttempts) return false;
    const user = await tx.user.findUnique({ where: { phone: number }, select: { id: true } });
    const codeHash = hashVerificationCode({ purpose, target: binding(number, target, statement), code });
    await tx.$executeRaw`UPDATE AuthVerificationCode SET target=${target},codeHash=${codeHash},
      userId=${user?.id ?? null},attempts=${Number(slot.attempts)},consumedAt=NULL,createdAt=UTC_TIMESTAMP(3),
      expiresAt=TIMESTAMPADD(MINUTE,${AUTH_CODE_TTL_MINUTES},UTC_TIMESTAMP(3)) WHERE id=${id}`;
    return true;
  });
  if (!issued) return { state: "rate_limited" } as const;
  try {
    await host.deliver(number, code);
  } catch {
    await db.$executeRaw`UPDATE AuthVerificationCode SET consumedAt=UTC_TIMESTAMP(3) WHERE id=${id} AND target=${target}`;
    return { state: "unavailable" } as const;
  }
  return { state: "sent", challenge, text: statement.text, version: statement.version } as const;
}

function binding(number: string, target: string, statement: Statement) {
  return digest(JSON.stringify([number, target, statement.version, statement.text]));
}

async function firstPassword(tx: Prisma.TransactionClient, userId: string | null, number: string, password: string) {
  if (!userId) {
    // A phone added by another transaction since send is not our account.
    if (await tx.user.findUnique({ where: { phone: number }, select: { id: true } })) return null;
    const now = new Date();
    const created = await tx.user.create({ data: {
      name: "个人用户", phone: number, phoneVerifiedAt: now, email: randomUUID() + "@placeholder.helm.local",
      passwordHash: hashPassword(password), passwordSetAt: now,
    }, select: { id: true } });
    return created.id;
  }
  const [user] = await tx.$queryRaw<{ id: string; established: number }[]>`
    SELECT id,(passwordHash IS NOT NULL OR passwordSetAt IS NOT NULL) established FROM User
    WHERE id=${userId} AND phone=${number} AND phoneVerifiedAt IS NOT NULL FOR UPDATE`;
  if (!user || Number(user.established)) return null;
  // Never turn an invitation, an unverified contact or an external-only
  // membership into a first-password authority.
  const memberships = await tx.membership.findMany({ where: { userId, status: "ACTIVE", accessScope: null },
    select: { workspace: { select: { status: true, slug: true, systemKey: true } } } });
  if (!memberships.some(m => m.workspace.status === "ACTIVE" && isWorkspaceAllowedForDeployment(m.workspace))) return null;
  const now = new Date();
  await tx.user.update({ where: { id: userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
  await tx.memberActivationToken.updateMany({ where: { userId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
  await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  return userId;
}

export async function personalSignup(host: PersonalSignupHost, input: unknown) {
  const statement = host.statement();
  if (!statement?.version || !statement.text.trim()) return { state: "unavailable" } as const;
  const parsed = request.safeParse(input);
  if (!parsed.success) return { state: "invalid_input" } as const;
  const data = parsed.data;
  const id = "ps_" + digest(data.phone);
  if (data.action === "send") return send(host, data.phone, id, statement);
  const target = purpose + ":" + data.challenge;
  return db.$transaction(async tx => {
    const attempted = await tx.$executeRaw`UPDATE AuthVerificationCode SET attempts=attempts+1
      WHERE id=${id} AND purpose='SIGNUP_PHONE' AND channel='PHONE' AND target=${target} AND enrollmentId IS NULL
      AND consumedAt IS NULL AND expiresAt>UTC_TIMESTAMP(3) AND attempts<${maxAttempts}`;
    if (attempted !== 1) return invalid;
    const row = await tx.authVerificationCode.findUniqueOrThrow({ where: { id } });
    if (!verifyHashedVerificationCode({ purpose, target: binding(data.phone, target, statement),
      code: data.code, expectedHash: row.codeHash })) return invalid; // commit failed attempt
    const used = await tx.$executeRaw`UPDATE AuthVerificationCode SET consumedAt=UTC_TIMESTAMP(3)
      WHERE id=${id} AND consumedAt IS NULL AND expiresAt>UTC_TIMESTAMP(3)`;
    if (used !== 1) return invalid;
    const userId = await firstPassword(tx, row.userId, data.phone, data.password);
    if (!userId) return { state: "sign_in" } as const;
    await provisionPersonalWorkspace(tx, userId, host.enrollment(statement));
    return { state: "opened" } as const;
  }, { isolationLevel: "ReadCommitted", timeout: 8000 });
}
