import "./styles.css";

import type { ComponentType } from "react";
import { hydrateRoot } from "react-dom/client";
import { HostedContext } from "@/lib/hosted";
import { reopenSoon } from "@/lib/reopen";

type PageModule = { default: ComponentType<object> };

const pages = import.meta.glob<PageModule>("./pages/*.tsx");
const root = document.getElementById("app");
const data = document.getElementById("page");

if (root && data?.textContent) {
  const { name, props, hosted } = JSON.parse(data.textContent) as { name: string; props: object; hosted: boolean };
  const load = pages[`./pages/${name}.tsx`];
  if (load) {
    const agents = "modelContext" in document || "modelContext" in navigator ? import("./lib/agent") : null;
    void Promise.all([load(), agents]).then(([{ default: Page }]) => {
      hydrateRoot(
        root,
        <HostedContext.Provider value={hosted}>
          <Page {...props} />
        </HostedContext.Provider>,
      );
    }, reopenSoon);
  }
}
