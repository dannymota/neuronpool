import { randomId } from "../crypto";
import type { NeuronpoolStore } from "../storage/store";
import type { Pool, PoolInvite, PoolInviteRole, PoolMember } from "../types";

const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_TRIES = 5;

export function inviteCode(len = 10): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export type InviteProblem = "invite_revoked" | "invite_expired" | "invite_used_up" | "invite_before_leaving";

export function managesPool(member: Pick<PoolMember, "role"> | null): boolean {
  return member?.role === "owner" || member?.role === "admin";
}

export async function mayJoin(store: Pick<NeuronpoolStore, "getOrgMembership">, pool: Pick<Pool, "org_id">, accountId: string): Promise<boolean> {
  if (!pool.org_id) return true;
  const membership = await store.getOrgMembership(pool.org_id, accountId);
  return membership !== null && membership.role !== "auditor";
}

export async function inviteProblem(
  store: Pick<NeuronpoolStore, "getPoolMembership" | "poolLeftAt">,
  invite: PoolInvite,
  joining: string | null,
  now: number,
): Promise<InviteProblem | null> {
  if (invite.revoked_at !== null) return "invite_revoked";
  if (invite.expires_at !== null && invite.expires_at <= now) return "invite_expired";
  if (invite.max_uses !== null && invite.uses >= invite.max_uses) return "invite_used_up";
  const [maker, leftAt] = await Promise.all([store.getPoolMembership(invite.pool_id, invite.created_by), joining ? store.poolLeftAt(invite.pool_id, joining) : null]);
  if (!managesPool(maker)) return "invite_revoked";
  return leftAt !== null && invite.created_at <= leftAt ? "invite_before_leaving" : null;
}

export async function makeInvite(
  store: Pick<NeuronpoolStore, "createPoolInvite">,
  invite: { poolId: string; role: PoolInviteRole; maxUses: number | null; expiresAt: number | null; createdBy: string },
  now: number,
): Promise<PoolInvite | null> {
  for (let attempt = 0; attempt < CODE_TRIES; attempt++) {
    try {
      return await store.createPoolInvite({
        id: randomId(),
        pool_id: invite.poolId,
        code: inviteCode(),
        role: invite.role,
        max_uses: invite.maxUses,
        uses: 0,
        expires_at: invite.expiresAt,
        created_by: invite.createdBy,
        created_at: now,
        revoked_at: null,
      });
    } catch (err) {
      if ((err as { code?: string }).code !== "invite_code_taken") throw err;
    }
  }
  return null;
}
