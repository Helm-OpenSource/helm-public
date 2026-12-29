import { notFound } from "next/navigation";
import { personalSignupHost } from "@/lib/auth/personal-signup";
import { PersonalSignupForm } from "@/features/auth/personal-signup-form";

export const dynamic = "force-dynamic";

export default function PersonalSignupPage() {
  if (!personalSignupHost()) notFound();
  return <main className="mx-auto max-w-md space-y-6 px-6 py-12">
    <h1 className="text-2xl font-semibold">开通个人工作区</h1>
    <PersonalSignupForm />
  </main>;
}
