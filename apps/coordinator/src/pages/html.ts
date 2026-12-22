import { CASHOUT_MIN_MICROUSD, formatUsd } from "@neuronpool/shared";

const MIN_PAYOUT = formatUsd(CASHOUT_MIN_MICROUSD).replace(/\.00$/, "");
import { PASSWORD_MIN_LENGTH } from "../crypto";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export const FLASH: Record<string, string> = {
  org_forbidden: "Not a member of that organization. Choose “Just me” or one of yours.",
  below_minimum: `Minimum payout: ${MIN_PAYOUT}.`,
  connect_required: "Set up payouts first.",
  cashout_unconfigured: "Payouts paused. Earnings stay in your balance.",
  cashout_submitted: "Payout sent.",
  cashout_failed: "Stripe declined the transfer. Amount returned to your balance.",
  insufficient_balance: "Ready balance too low.",
  already_processed: "Payout already sent.",
  auto_payout_on: `Weekly payouts on. Sent Mondays from ${MIN_PAYOUT}.`,
  auto_payout_instead: `Weekly payouts on, to your bank. Sent Mondays from ${MIN_PAYOUT}. USDC payouts off.`,
  auto_payout_off: "Weekly payouts off. Cash out anytime.",
  usdc_payout_on: `Weekly USDC payouts on. Sent Mondays from ${MIN_PAYOUT}.`,
  usdc_payout_instead: `Weekly USDC payouts on. Sent Mondays from ${MIN_PAYOUT}. Bank payouts off.`,
  usdc_payout_unconfigured: "USDC payouts unavailable.",
  usdc_payout_off: "Weekly USDC payouts off.",
  usdc_wallet_invalid: "Invalid wallet address. Use 0x plus 40 characters.",
  notify_email_on: "Emails on.",
  notify_email_off: "Emails off.",
  last_invoice_unready: "Stripe didn’t answer. Last invoice not created. Account still open. Retry in a few minutes.",
  earnings_pending: `${MIN_PAYOUT} or more ready. Cash out before deleting your account.`,
  stripe_unconfigured: "Credits unavailable. Pools still work.",
  stripe_live_key_required: "Payments paused.",
  stripe_test_key_required: "Payments paused.",
  usdc_unconfigured: "USDC payments unavailable.",
  new_account_cap: "New accounts: up to $25 in the first 7 days.",
  checkout_failed: "Checkout failed to open. Try again.",
  credits_added: "Credits added.",
  checkout_success: "Payment received. Credits appear once cleared.",
  checkout_cancel: "Checkout canceled. Not charged.",
  unknown_pack: "Amount unavailable.",
  invalid_amount: "Enter an amount above $0.",
  invoice_created: "Invoice created. Open below to pay.",
  invoice_failed: "Invoice failed. Try again.",
  invalid_name: "Name the pool.",
  name_saved: "Name saved.",
  member_limit_saved: "Daily limit saved.",
  pool_deleted: "Pool deleted. Computers stay on your account.",
  pool_busy: "Pool still answering. Retry in a minute.",
  split_saved: "Saved.",
  invalid_split_mode: "Choose who earns.",
  public_spend_on: "Network on for busy times. Your credits pay for your requests. Each member chooses for themselves.",
  public_spend_off: "Pool keys stay in the pool.",
  own_credits_on: "Your credits pay for your requests when the pool can’t answer.",
  own_credits_off: "Credits off. Your requests stay in the pool.",
  invalid_bundle: "Paste the full exported file.",
  bad_signature: "File changed after export. Can’t import.",
  invalid_routing_mode: "File has an unknown setting.",
  forbidden: "Permission denied.",
  connect_failed: "Stripe failed to open. Try again.",
  country_required: "Select your bank account country.",
  connect_return: "Back from Stripe. Payout status below.",
  connect_unfinished: "Stripe needs more details. Finish setup below.",
  connect_refresh: "Stripe link expired. Start again below.",
  rate_limited: "Too many sign-ups from your network. Retry in a minute.",
  login_rate_limited: "Too many tries. Retry in a minute.",
  checkout_rate_limited: "Too many tries. Retry in a minute.",
  password_short: `Password: ${PASSWORD_MIN_LENGTH}+ characters.`,
  email_taken: "Account exists. Sign in instead.",
  invalid_credentials: "Wrong email or password.",
  wrong_password: "Wrong current password.",
  password_changed: "Password changed. Other sign-ins ended.",
  reset_expired: "Link expired or already used. Get a new one.",
  email_required: "Enter your email.",
  email_invalid: "Invalid email.",
  terms_required: "Agree to the terms to continue.",
  sso_required: "Use organization sign-in below.",
  sso_not_configured: "No organization sign-in for that email.",
  google_cancelled: "Google sign-in canceled. Try again or use your password.",
  google_expired: "Google sign-in expired. Try again.",
  google_unverified: "Email not verified by Google. Verify it there or sign up with a password.",
  google_failed: "Google sign-in failed. Try again.",
  google_mismatch: "Email linked to another Google account. Use your password.",
  inactive: "Account turned off. Ask your organization’s admin.",
  unauthorized: "Sign in again to continue.",
  unknown_code: "Wrong code.",
  self_referral: "Can’t use your own code.",
  already_applied: "Code already applied.",
  already_deposited: "Codes work only before your first credits.",
  transfer_required: "Transfer ownership before leaving.",
  already_owner: "Already the owner.",
  invalid_role: "Role not allowed.",
  invalid_max_uses: "Max people: whole number, 1 or more.",
  invalid_expiry: "Hours: 1 to 87,600.",
  code_generation_failed: "Link failed. Try again.",
  unknown_host: "Computer not on your account.",
  unknown_pool: "Pool unavailable.",
  invalid_scopes: "Pick key access, or leave empty for full access.",
  scopes_saved: "Saved.",
  not_found: "No longer exists.",
  unreachable: "Connection failed. Try again.",
};

export function flashCopy(code: string): string {
  return FLASH[code] ?? "Failed. Try again.";
}

const ROLE_COPY: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  auditor: "Auditor",
};

export function roleCopy(role: string): string {
  return ROLE_COPY[role] ?? role;
}

export function usdCopy(microusd: number): string {
  return microusd > 0 && microusd < 10_000 ? "<$0.01" : formatUsd(microusd);
}

export function spentCopy(microusd: number): string {
  return microusd > 0 && microusd < 5_000 ? "<$0.01" : formatUsd(Math.round(microusd / 10_000) * 10_000);
}
