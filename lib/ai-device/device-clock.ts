import "server-only";
import type { Prisma } from "@prisma/client";
import { AiDeviceError } from "./pairing";

export async function aiDeviceNow(tx: Prisma.TransactionClient, fixtureTime?: Date) {
  if (fixtureTime) return fixtureTime;
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!(clock?.now instanceof Date) || !Number.isFinite(clock.now.getTime())) throw new AiDeviceError("unavailable", 1);
  return clock.now;
}
