import type { RemoteConn, RemoteServerDriver } from "@neo/host";
import type { DumpTransport } from "../dumps/transport.js";

/**
 * The SSH transport of the database dumps (B6): the same `DumpTransport` the local stacks use, running the argv with `docker exec`
 * on another server. The command line is built by the host driver from quoted words (`dockerExecCommand`); a credential the
 * script needs is read inside the container and never passes through here.
 */
export function sshDumpTransport(
	remote: Pick<RemoteServerDriver, "exec">,
	conn: RemoteConn,
	dockerSudo: boolean,
): DumpTransport {
	return {
		exec: (container, argv, options) =>
			remote.exec(conn, container, argv, {
				...(options.stdin ? { stdin: options.stdin } : {}),
				...(options.stdout ? { stdout: options.stdout } : {}),
				signal: options.signal,
				...(options.stderrMaxBytes !== undefined
					? { stderrMaxBytes: options.stderrMaxBytes }
					: {}),
				sudo: dockerSudo,
			}),
	};
}
