import type { VsCodeInstance, VsCodeSessionStatus } from "@neo/shared";

/** Test fixtures: the status of a session's VS Code server as `vscode.status` answers it. */
export function instance(patch: Partial<VsCodeInstance> = {}): VsCodeInstance {
	return {
		state: "stopped",
		message: null,
		routeId: null,
		label: null,
		since: null,
		...patch,
	};
}

export function status(
	patch: Partial<VsCodeSessionStatus> = {},
): VsCodeSessionStatus {
	return {
		target: "host",
		machineLabel: "this host",
		user: "user",
		ssh: { host: null, port: 22 },
		folder: "/home/user/src",
		inNeo: { ok: true, reason: null },
		instance: instance(),
		...patch,
	};
}

export const ROUTE = "abcdefghij12";
