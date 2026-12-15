export const WORKSPACE_PAGE_PREFIXES = [
  "/account",
  "/ai-device",
  "/analytics",
  "/approvals",
  "/billing",
  "/admin",
  "/capture",
  "/commercial-strengthening",
  "/companies",
  "/contacts",
  "/conversations",
  "/customer-success",
  "/dashboard",
  "/delivery-conversations",
  "/delivery-reviews",
  "/delivery-walkthroughs",
  // Seat device verification page (D1): signed-out visitors log in and return here.
  "/device",
  "/diagnostics",
  "/expansion-reviews",
  "/external-narrative-fallbacks",
  "/external-narratives",
  "/external-proposals",
  "/follow-ups",
  "/founder-conversations",
  "/founder-qa",
  "/getting-started",
  "/imports",
  "/inbox",
  "/mail",
  "/meetings",
  "/memory",
  "/mobile",
  "/offers",
  "/operating",
  // Operator terminal verification page: signed-out visitors log in and return here.
  "/operator-device",
  "/opportunities",
  "/package-stage-variants",
  "/package-variants",
  "/packages",
  "/proposals",
  "/reinforcement-variants",
  "/reinforcements",
  "/reports",
  "/review-requests",
  "/runtime",
  "/sales-conversations",
  "/sales-followups",
  "/sales-objections",
  "/search",
  "/sendability",
  "/settings",
  "/setup",
  "/success-checks",
] as const;

export const PUBLIC_PAGE_PREFIXES = [
  "/activate-member",
  "/",
  "/contrast-test",
  "/dark-mode-test",
  "/demo",
  "/health",
  "/login",
  "/portal",
  "/programs",
  "/terms",
  "/trial",
  "/trust-center",
] as const;

function matchesPrefix(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isPublicPagePathname(pathname: string) {
  // The build-owned login logo is public, not the surrounding asset directory.
  return pathname === "/assets/logo.svg" ||
    PUBLIC_PAGE_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
}

function isCustomerExtensionWorkspacePathname(pathname: string) {
  if (isPublicPagePathname(pathname)) {
    return false;
  }

  const parts = pathname.split("/").filter(Boolean);
  return parts.length >= 2;
}

export function isWorkspacePagePathname(pathname: string) {
  return (
    WORKSPACE_PAGE_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix)) ||
    isCustomerExtensionWorkspacePathname(pathname)
  );
}

export function shouldRedirectMissingWorkspaceSession(input: {
  pathname: string;
  hasAuthSessionCookie: boolean;
}) {
  return !input.hasAuthSessionCookie && isWorkspacePagePathname(input.pathname);
}

export function shouldRedirectWorkspaceToIdentitySetup(input: {
  pathname: string;
  hasAuthSessionCookie: boolean;
  hasPendingIdentitySetupCookie: boolean;
}) {
  if (!input.hasAuthSessionCookie || !input.hasPendingIdentitySetupCookie) {
    return false;
  }

  if (!isWorkspacePagePathname(input.pathname)) {
    return false;
  }

  return !(input.pathname === "/getting-started" || input.pathname.startsWith("/getting-started/"));
}
