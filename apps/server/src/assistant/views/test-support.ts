// What the tests over the whole registry share: every tool there is, with stand-ins for what the modules ask for.
import type { HostShell } from "@neo/host";
import { createRegistry, registerToolModules } from "../registry.js";
import { toolModules } from "../tools/index.js";
import { shellModule } from "../tools/shell.js";

export function everyTool() {
	const registry = createRegistry();
	const shellGate = async () => undefined;
	const deps = {
		appLogin: true,
		apps: { appOfDevName: () => null },
		db: {},
		shellGate,
		vm: { driver: {}, shellGate },
		agentFiles: {},
		memoryTools: {},
		memoryChanges: {},
		memoryPages: {},
	};
	registerToolModules(registry, deps, toolModules);
	registerToolModules(registry, deps, [
		shellModule({ run: async () => undefined } as unknown as HostShell),
	]);
	return registry.tools();
}
