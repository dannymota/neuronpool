export const PAGE_ACCOUNT_FIELD = "page_account";
export const PAGE_ACCOUNT_HEADER = "X-NeuronPool-Account";

export const SWITCHED_ACCOUNTS = "Account switched in another tab. Reload.";

export function accountHeader(email: string | undefined): Record<string, string> {
  return email ? { [PAGE_ACCOUNT_HEADER]: encodeURIComponent(email) } : {};
}

let drawnFor: string | undefined;

export function pageAccount(): string | undefined {
  if (drawnFor === undefined) {
    const page = JSON.parse(document.getElementById("page")?.textContent || "{}") as { props?: { user?: { email?: string } | null } };
    drawnFor = page.props?.user?.email ?? "";
  }
  return drawnFor || undefined;
}
