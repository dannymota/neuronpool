import { computerName } from "../hosts/name";
import { allowsPublicSpend } from "../jobs/routing";
import PoolView, { type PoolProps } from "@/pages/pool";
import type { Host, Pool, PoolMember } from "../types";
import { GUIDE_PATHS } from "./guides";
import { roleCopy } from "./html";
import { appPage, countCopy, flashView, hostAbout, messagePage, modelCopy, modelNames } from "./view";
import { dayCopy, timeCopy } from "../time-zone";

export type PoolPageMember = {
  account_id: string;
  email: string;
  role: PoolMember["role"];
  created_at: number;
};
export type PoolPageHost = {
  host: Host;
  online: boolean;
  ownerEmail: string;
  models: string[];
  answers: number;
};
export type PoolPageUsage = {
  account_id: string;
  email: string;
  jobs: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};
export type PoolPageInvite = {
  id: string;
  code: string;
  role: string;
  url: string;
  uses: number;
  max_uses: number | null;
  created_at: number;
  expires_at: number | null;
  created_by_email: string;
};

export type PoolPageOpts = {
  pool: Pool;
    role: PoolMember["role"];
  members: PoolPageMember[];
  hosts: PoolPageHost[];
  usageByMember: PoolPageUsage[];
    usageWindowDays: number;
    flash?: string;
    canManageInvites: boolean;
    invites: PoolPageInvite[];
    baseUrl: string;
    keyPrefix: string | null;
    openModels: { id: string; name: string }[];
    attachableHosts: Array<{ id: string; hostname: string }>;
    viewerAccountId: string;
  spendsCredits: boolean;
  user: { email: string };
    quota?: PoolPageQuota;
    memberLimit?: number | null;
};

export type PoolPageQuota = {
  used: number;
  limit: number;
  memberLimit: number;
  maxConcurrency: number;
  warning: boolean;
  exceeded: boolean;
};

function canRemovePoolMember(
  viewerRole: PoolMember["role"],
  viewerId: string,
  target: PoolPageMember,
): boolean {
  if (target.account_id === viewerId) return viewerRole !== "owner";
  if (viewerRole !== "owner" && viewerRole !== "admin") return false;
  if (target.role === "owner") return false;
  if (viewerRole === "admin" && target.role === "admin") return false;
  return true;
}

function canPatchPoolMemberRole(
  viewerRole: PoolMember["role"],
  viewerId: string,
  target: PoolPageMember,
): boolean {
  if (target.account_id === viewerId) return false;
  if (target.role === "owner") return false;
  return viewerRole === "owner" || (viewerRole === "admin" && target.role !== "admin");
}

export function poolPageHtml(opts: PoolPageOpts): string {
  const { pool, role, viewerAccountId } = opts;
  const used = new Map(opts.usageByMember.map((row) => [row.account_id, row]));
  const quota = opts.quota;
  const props: PoolProps = {
    user: { email: opts.user.email },
    flash: flashView(opts.flash),
    pool: {
      id: pool.id,
      name: pool.name,
      role: roleCopy(role),
      isOwner: role === "owner",
      canManage: role === "owner" || role === "admin",
      ofOrganization: Boolean(pool.org_id),
      fallback: allowsPublicSpend(pool),
      spendsCredits: opts.spendsCredits,
      memberLimit: opts.memberLimit ?? null,
      shareEarnings: pool.split_mode === "pro_rata_tokens",
    },
    members: opts.members.map((member) => {
      const usage = used.get(member.account_id);
      return {
        id: member.account_id,
        email: member.email,
        role: roleCopy(member.role),
        roleCode: member.role,
        joined: dayCopy(member.created_at),
        used: usage ? `${countCopy(usage.jobs, "question")}, ${countCopy(usage.total_tokens, "token")} in ${opts.usageWindowDays} days` : "",
        me: member.account_id === viewerAccountId,
        canRemove: canRemovePoolMember(role, viewerAccountId, member),
        canChangeRole: canPatchPoolMemberRole(role, viewerAccountId, member),
      };
    }),
    computers: opts.hosts.map(({ host, online, ownerEmail, models, answers }) => ({
      id: host.id,
      name: computerName(host),
      owner: ownerEmail === opts.user.email ? "you" : ownerEmail,
      about: hostAbout(host),
      models: modelNames(models),
      used: answers > 0 ? `Answered ${countCopy(answers, "question")} in ${opts.usageWindowDays} days` : "",
      canRemove: role === "owner" || role === "admin" || ownerEmail === opts.user.email,
      state: host.revoked_at ? { tone: "off", text: "Removed" } : !online ? { tone: "off", text: "Offline" } : host.paused_at == null ? { tone: "on", text: "Online" } : { tone: "off", text: "Paused" },
    })),
    models: [...new Set(opts.hosts.filter((row) => row.online && !row.host.revoked_at).flatMap((row) => row.models))].filter((id) => !id.includes("/")).map((id) => ({ id, name: modelCopy(id) })).concat(opts.openModels),
    attachable: opts.attachableHosts.map((host) => ({ id: host.id, name: host.hostname })),
    invites: opts.canManageInvites
      ? opts.invites.map((invite) => ({
          id: invite.id,
          url: invite.url,
          role: roleCopy(invite.role),
          used: invite.max_uses === null ? `Used ${countCopy(invite.uses, "time")}` : `Used ${invite.uses} of ${countCopy(invite.max_uses, "time")}`,
          ends: invite.expires_at == null ? "No expiry" : `Ends ${timeCopy(invite.expires_at)}`,
          by: invite.created_by_email === opts.user.email ? "you" : invite.created_by_email,
        }))
      : [],
    quota:
      quota && Number.isFinite(quota.limit)
        ? {
            used: quota.used.toLocaleString("en-US"),
            limit: quota.limit.toLocaleString("en-US"),
            percent: Math.min(100, Math.round((quota.used / quota.limit) * 100)),
            low: quota.warning,
            out: quota.exceeded,
          }
        : null,
    baseUrl: opts.baseUrl,
    keyPrefix: opts.keyPrefix,
    limitsHref: GUIDE_PATHS.poolLimits,
    selfHostHref: GUIDE_PATHS.selfHosting,
  };
  return appPage("pool", PoolView, props, pool.name);
}

export function poolNotFoundHtml(user: { email: string }): string {
  return messagePage({
    user,
    title: "Pool Unavailable",
    text: "Deleted, or you’re not a member. Ask the owner for an invite link.",
    href: "/dashboard/pools",
    label: "View pools",
  });
}
