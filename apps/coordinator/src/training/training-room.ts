import { DurableObject } from "cloudflare:workers";
import { r2Files } from "../files";
import { durableRing } from "../jobs/ring";
import { D1Store } from "../storage/d1-store";
import type { Bindings } from "../types";
import { RoomKeeper, type RoomCall } from "./keeper";
import type { Room } from "./room";

export class TrainingRoom extends DurableObject<Bindings> {
  private readonly keeper: RoomKeeper;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.keeper = new RoomKeeper(
      {
        read: async () => (await ctx.storage.get<Room>("room")) ?? null,
        write: (room) => ctx.storage.put("room", room),
        clear: () => ctx.storage.deleteAll(),
      },
      { store: new D1Store(env.DB, durableRing(env.COMPUTER_LINK)), files: r2Files(env.FILES!) },
    );
  }

  async fetch(request: Request): Promise<Response> {
    return Response.json((await this.answer((await request.json()) as RoomCall)) ?? null);
  }

  private answer(call: RoomCall): Promise<unknown> {
    switch (call.call) {
      case "open":
        return this.keeper.open(call.input);
      case "hear":
        return this.keeper.hear(call.host, call.message, call.now);
      case "view":
        return this.keeper.view(call.now);
      case "invite":
        return this.keeper.invite(call.host);
      case "leave":
        return this.keeper.leave(call.host, call.now);
      case "finish":
        return this.keeper.finish(call.now);
      case "stop":
        return this.keeper.stop(call.now);
      case "clear":
        return this.keeper.clear();
    }
  }
}
