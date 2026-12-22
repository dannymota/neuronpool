import Models from "@/pages/models";
import { isAirGapped } from "../env";
import { accountFromCookie, type App, type AppDeps } from "../http";
import { searchModels, type HubFetch } from "../models/hub";
import { heldModels, spaceOn } from "../models/library";
import { timedFetch } from "../outside";
import { loginRedirect } from "./account";
import { appPage } from "./view";

const FIRST_LIST_MS = 1_200;

async function soon<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work.catch(() => null), late]).finally(() => clearTimeout(timer));
}

export function registerModelsPage(app: App, deps: AppDeps) {
  const reach: HubFetch = deps.hubFetch ?? timedFetch();
  app.get("/dashboard/models", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    const store = c.get("store");
    const search = !isAirGapped(c.env);
    const [held, found] = await Promise.all([heldModels(store, account.id, now), search ? soon(searchModels(reach, "chat", ""), FIRST_LIST_MS) : null]);
    return c.html(
      appPage(
        "models",
        Models,
        {
          user: { email: account.email },
          flash: null,
          computers: held.computers.length,
          room: held.computers.reduce((most, host) => Math.max(most, spaceOn(host, held.rows).most), 0),
          held: held.models,
          search,
          found,
        },
        "Models",
      ),
    );
  });
}
