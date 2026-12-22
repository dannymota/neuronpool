import { createContext, useContext } from "react";

export const HostedContext = createContext(true);

export const useHosted = (): boolean => useContext(HostedContext);
