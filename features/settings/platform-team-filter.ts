import type {Prisma} from "@prisma/client";
// Inactive and invited members are still part of the team. Only a global deletion hides a row.
export function teamMemberWhere(workspaceId:string):Prisma.MembershipWhereInput{
  return {workspaceId,user:{NOT:{accountHold:{is:{deleted:true}}}}};
}
