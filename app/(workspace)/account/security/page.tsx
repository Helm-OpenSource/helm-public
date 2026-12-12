import { redirect } from "next/navigation";

export default function AccountSecurityPage() {
  redirect("/settings?tab=account#workspace-password");
}
