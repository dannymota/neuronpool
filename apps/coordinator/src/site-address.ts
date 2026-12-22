import { AsyncLocalStorage } from "node:async_hooks";

import { isHostedAddress } from "./env";

const serving = new AsyncLocalStorage<boolean>();

export function atAddress<T>(address: string | undefined, work: () => T): T {
  return serving.run(!address || isHostedAddress(address), work);
}

export const onOurSite = (): boolean => serving.getStore() ?? true;
