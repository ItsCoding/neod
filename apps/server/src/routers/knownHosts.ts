import { KnownHost, RemoveKnownHostInput } from "@neo/shared";
import { z } from "zod";
import { actorName } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";
import { listKnownHosts, removeKnownHost } from "../vault/knownhosts.js";
import { Ok } from "./stub.js";

export const knownHostsRouter = router({
	list: authedProcedure
		.output(z.array(KnownHost))
		.query(({ ctx }) => listKnownHosts(ctx.deps.db)),
	/** Forgets the host's keys: the next connection trusts what it sees first. */
	remove: authedProcedure
		.input(RemoveKnownHostInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			removeKnownHost(
				ctx.deps.db,
				ctx.deps.clock(),
				{ actor: actorName(ctx), ip: ctx.ip },
				input.host,
				input.port,
			);
			return { ok: true as const };
		}),
});
