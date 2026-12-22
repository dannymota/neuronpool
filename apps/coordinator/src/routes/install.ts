import installPs1 from "../../../../scripts/install.ps1";
import installSh from "../../../../scripts/install.sh";
import { APP_URL } from "@neuronpool/shared";
import { sha256Hex } from "../crypto";
import type { App, AppDeps } from "../http";
import { originOf } from "../pages/view";

export const INSTALL_CACHE_CONTROL = "public, max-age=300";

export const INSTALL_SCRIPTS = {
  "/install.sh": installSh,
  "/install.ps1": installPs1,
} as const;

export function installScript(path: keyof typeof INSTALL_SCRIPTS, origin: string): string {
  return origin === APP_URL ? INSTALL_SCRIPTS[path] : INSTALL_SCRIPTS[path].replaceAll(APP_URL, origin);
}

export function registerInstallRoutes(app: App, _deps: AppDeps = {}) {
  app.get("/install.sh", async (c) => {
    const body = installScript("/install.sh", originOf(c));
    c.header("Cache-Control", INSTALL_CACHE_CONTROL);
    c.header("X-Content-Sha256", await sha256Hex(body));
    return c.text(body);
  });
  app.get("/install.ps1", async (c) => {
    const body = installScript("/install.ps1", originOf(c));
    c.header("Cache-Control", INSTALL_CACHE_CONTROL);
    c.header("X-Content-Sha256", await sha256Hex(body));
    return c.text(body);
  });
}
