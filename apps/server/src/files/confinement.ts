import { AsyncLocalStorage } from "node:async_hooks";

// The folder the files calls of the current task are confined to (`Confinement` in protocol.ts). The Assistant's file tools
// reach the files service through the routers, which have no room for a per-call folder, so the tool runs its calls inside
// `confinedTo(folder, ...)` and the service puts the folder on every request it sends to the host's helper.

const store = new AsyncLocalStorage<string>();

/** Runs `body`; every files request made inside it (and what it awaits) is confined to `folder`. */
export const confinedTo = <T>(folder: string, body: () => T): T =>
	store.run(folder, body);

/** The folder the current task is confined to, or undefined. */
export const currentConfinement = (): string | undefined => store.getStore();
