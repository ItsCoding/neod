import type { SshServerDriver } from "../ports.js";
import { loginGates } from "./login-gate.js";
import { runSsh } from "./run-ssh.js";
import {
	installServerKey,
	removeServerKey,
	type ServerTestDeps,
	setServerKeyForwarding,
	testServer,
} from "./server-key-install.js";
import { probeServerHostKey, type ServerAuthReport } from "./server-ssh.js";

/** The seams of the tests; a running neod uses none of them. */
export type RealSshServersOptions = Partial<
	Pick<
		ServerTestDeps,
		"exec" | "spawnProcess" | "parentOf" | "gates" | "baseDir" | "loginLimitMs"
	>
>;

/** The saved servers as neod's server side asks for them: first contact, key setup, test and key removal, over the real ssh. */
export function createRealSshServers(
	options: RealSshServersOptions = {},
): SshServerDriver {
	const deps = (report?: (r: ServerAuthReport) => void): ServerTestDeps => ({
		...options,
		exec: options.exec ?? runSsh,
		report,
	});
	return {
		probe: (target, report) => probeServerHostKey(target, deps(report)),
		installKey: (call) => installServerKey({ ...deps(call.report), ...call }),
		test: (endpoint, report, signal) =>
			testServer(endpoint, { ...deps(report), signal }),
		signInChanged: (server) => (options.gates ?? loginGates).drop(server),
		removeKey: (endpoint, comment, report) =>
			removeServerKey(endpoint, comment, deps(report)),
		keyForwarding: (endpoint, comment, forwarding, report) =>
			setServerKeyForwarding(endpoint, comment, forwarding, deps(report)),
	};
}
