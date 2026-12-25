import type { TerminalDriver } from "@neo/host";
import { isServerTarget, NeoError } from "@neo/shared";
import type { EventHub } from "./events.js";
import type { ClaudeServers } from "./servers.js";

// The chat view works on the host, on machines and on saved servers. A saved server's calls go through `ClaudeServers`, which
// refuses one that is not switched on and uses only the connection it holds; everything else goes to the driver as it did.

type ChatDriver = Pick<TerminalDriver, "runScript" | "readClaudeTranscript">;

export function routeClaudeDriver(
	driver: ChatDriver,
	servers: () => ClaudeServers | undefined,
): ChatDriver {
	const serversFor = (target: string | undefined) => {
		if (target === undefined || !isServerTarget(target)) return null;
		const found = servers();
		if (!found)
			throw new NeoError("UNAVAILABLE", "Not available on saved servers");
		return found;
	};
	const { runScript, readClaudeTranscript } = driver;
	return {
		...(runScript
			? {
					runScript: async (options) =>
						serversFor(options.target)?.runScript(options) ??
						runScript.call(driver, options),
				}
			: {}),
		...(readClaudeTranscript
			? {
					readClaudeTranscript: async (options) => {
						const found = serversFor(options.target);
						return found
							? found.readTranscript(options)
							: readClaudeTranscript.call(driver, options);
					},
				}
			: {}),
	};
}

export type ChatEvents = Pick<EventHub, "acquire" | "subscribe" | "hookState">;

/**
 * The hook events of the machines and of the saved servers as the chat view sees them. The link to a server is held by
 * `ClaudeServers` while a session runs there, so a view takes no hold of its own; what a server says about itself counts
 * only while its plugin is neod's own.
 */
export function routeClaudeEvents(
	machines: EventHub,
	servers: () => EventHub | undefined,
): ChatEvents {
	const hubOf = (target: string) =>
		isServerTarget(target) ? servers() : machines;
	return {
		acquire: (target, options) =>
			isServerTarget(target) ? () => {} : machines.acquire(target, options),
		subscribe: (target, listener) =>
			hubOf(target)?.subscribe(target, listener) ?? (() => {}),
		hookState: (target, session) => {
			const hub = hubOf(target);
			if (isServerTarget(target) && hub?.pluginTrusted(target) === false)
				return undefined;
			return hub?.hookState(target, session);
		},
	};
}
