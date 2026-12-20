import { createConnection } from "node:net";
import type { Readable } from "node:stream";
import type { FlowSource, FlowStreamKind } from "@neo/host";
import { FLOW_SOCKETS } from "@neo/shared";

export type { FlowSource, FlowStreamKind };

/** The sources of a real host: the sockets of the three capture units (install/units/neo-flows-*.socket). */
export function createSocketSource(
	paths: { ct: string; ctdump: string; pcap: string } = FLOW_SOCKETS,
): FlowSource {
	return {
		connect(kind: FlowStreamKind): Readable {
			return createConnection(paths[kind]);
		},
		dump(): Promise<Readable> {
			return new Promise((resolve, reject) => {
				const socket = createConnection(paths.ctdump);
				socket.once("connect", () => {
					socket.off("error", reject);
					resolve(socket);
				});
				socket.once("error", reject);
			});
		},
	};
}
