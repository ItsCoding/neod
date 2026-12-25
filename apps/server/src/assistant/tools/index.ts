import type { ToolModule } from "../registry.js";
import { agentFilesTools } from "./agent-files.js";
import { appAccessTools } from "./app-access.js";
import { appTools } from "./apps.js";
import { diskTools } from "./disk.js";
import { dockerTools } from "./docker.js";
import { filesTools } from "./files.js";
import { imageTools } from "./images.js";
import { lanTools } from "./lan.js";
import { machineModule } from "./machines.js";
import { memoryTools } from "./memory.js";
import { memoryPagesTools } from "./memory-pages.js";
import { notesTools } from "./notes.js";
import { settingsTools } from "./settings.js";
import { vmToolModule } from "./vm.js";
import { webTools } from "./web.js";

/**
 * The Assistant's tool modules, in the order they register. Each milestone that adds tools appends one import and one entry.
 * An entry names its module inside a function: `registry.ts` imports this file and the modules import `registry.ts`, so a module
 * must not be read while the files load.
 *
 * The host shell (`shell.ts`) is not in this list on purpose: it alone is given the host's shell, and `wiring.ts` registers it with that
 * shell as its own argument, so that no other module can reach `host.shell` through the deps.
 */
export const toolModules: ToolModule[] = [
	agentFilesTools,
	memoryTools,
	// inside a function, as said above: its module reads the registry
	(registry, deps) => memoryPagesTools(registry, deps),
	machineModule(),
	dockerTools,
	appTools,
	diskTools,
	filesTools,
	imageTools,
	lanTools,
	notesTools,
	settingsTools,
	webTools,
	(registry, deps) => vmToolModule(registry, deps),
	(registry, deps) => appAccessTools(registry, deps),
];
