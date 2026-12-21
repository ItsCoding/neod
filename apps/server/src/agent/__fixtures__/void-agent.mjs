// An agent whose operations return nothing, for agent.connection.test.ts. It runs the real session code of the built server
// (dist/agent/session.js) as a child process, like neo-agent does, but with a table of its own, because the real operations all
// answer something. Run `tsc -b` first.
import { z } from "zod";
import { runAgentSession } from "../../../dist/agent/session.js";

const defs = {
	"t.void": { args: z.strictObject({}), result: z.unknown() },
	"t.voidcall": {
		mode: "call",
		args: z.strictObject({}),
		result: z.unknown(),
		progress: z.unknown(),
	},
	"t.voidstream": {
		mode: "stream",
		args: z.strictObject({}),
		result: z.unknown(),
	},
};

const handlers = {
	"t.void": async () => {},
	"t.voidcall": async (_args, ctx) => {
		ctx.progress(undefined);
	},
	"t.voidstream": async () => ({
		result: undefined,
		async run({ output }) {
			output.write("done\n");
		},
	}),
};

const end = await runAgentSession({
	input: process.stdin,
	output: process.stdout,
	hello: {
		v: 1,
		release: "9.9.9",
		machineId: "0123456789abcdef0123456789abcdef",
		role: "worker",
	},
	ops: { defs, handlers },
});
await new Promise((resolve) => process.stdout.write("", resolve));
process.exit(end.code);
