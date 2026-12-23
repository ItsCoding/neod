import { Duplex, PassThrough } from "node:stream";
import type { BoxSession, BoxTransport } from "@neo/host";
import type { AGENT_OPS, AgentHello } from "@neo/shared";
import { type AgentOps, runAgentSession } from "./session.js";

// The agent in the same process as box 1, for tests and for the dev loop: one `open()` is one session of `runAgentSession` on a pair of
// pipes, exactly the bytes the agent would read and write on its stdin and stdout. Unlike `localTransport` (a process per session) the
// sessions share the objects `ops` is made of, so a mock host keeps its machines from one session to the next.

export function inProcessTransport(o: {
	ops: () => AgentOps<typeof AGENT_OPS>;
	hello: AgentHello | (() => AgentHello);
	log?(line: string): void;
}): BoxTransport {
	return {
		open(): BoxSession {
			const toAgent = new PassThrough();
			const fromAgent = new PassThrough();
			const stderr = new PassThrough();
			let ended = false;
			const stream = new Duplex({
				read() {
					fromAgent.resume();
				},
				write(chunk, _encoding, callback) {
					if (toAgent.destroyed) callback();
					else toAgent.write(chunk, (error) => callback(error ?? undefined));
				},
				final(callback) {
					toAgent.end();
					callback();
				},
				destroy(error, callback) {
					terminate();
					callback(error);
				},
			});
			fromAgent.on("data", (chunk: Buffer) => {
				if (!stream.push(chunk)) fromAgent.pause();
			});
			const end = (): void => {
				if (ended) return;
				ended = true;
				stream.push(null);
			};
			fromAgent.on("end", end);
			fromAgent.on("close", end);
			fromAgent.on("error", end);
			toAgent.on("error", () => {});
			const terminate = (): void => {
				toAgent.destroy();
				fromAgent.destroy();
				stderr.end();
			};
			const hello = typeof o.hello === "function" ? o.hello() : o.hello;
			const done = runAgentSession({
				input: toAgent,
				output: fromAgent,
				hello,
				ops: o.ops(),
				log: o.log,
			}).then(
				(result) => {
					// what the agent wrote is delivered before the end
					fromAgent.end();
					stderr.end();
					return { code: result.code };
				},
				() => {
					terminate();
					return { code: 1 };
				},
			);
			return {
				stream,
				stderr,
				done,
				kill: terminate,
			};
		},
	};
}
