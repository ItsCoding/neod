import {
	GenerateKeyInput,
	ImportKeyInput,
	KeyNameInput,
	NeoError,
	SshKeyInfo,
} from "@neo/shared";
import { z } from "zod";
import { actorName } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import {
	type Actor,
	deleteKey,
	generateKey,
	importKey,
	listKeys,
	publicKeyOf,
	setDefaultKey,
	type VaultEnv,
} from "../vault/keys.js";
import { Ok } from "./stub.js";

function vault(ctx: Context): { env: VaultEnv; who: Actor } {
	const { db, dataKey, clock } = ctx.deps;
	if (!dataKey) {
		throw new NeoError(
			"UNAVAILABLE",
			"The key vault is not available: the data key is not loaded",
		);
	}
	return {
		env: { db, dataKey, now: clock },
		who: { actor: actorName(ctx), ip: ctx.ip },
	};
}

/** Only the public side leaves the server: no procedure here returns, logs or audits a private key. */
export const sshKeysRouter = router({
	list: authedProcedure
		.output(z.array(SshKeyInfo))
		.query(({ ctx }) => listKeys(vault(ctx).env)),
	generate: authedProcedure
		.input(GenerateKeyInput)
		.output(SshKeyInfo)
		.mutation(({ ctx, input }) => {
			const { env, who } = vault(ctx);
			return generateKey(env, who, input);
		}),
	import: authedProcedure
		.input(ImportKeyInput)
		.output(SshKeyInfo)
		.mutation(({ ctx, input }) => {
			const { env, who } = vault(ctx);
			return importKey(env, who, input);
		}),
	/** Refused for the default key and for the only key. */
	delete: authedProcedure
		.input(KeyNameInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const { env, who } = vault(ctx);
			deleteKey(env, who, input.name);
			return { ok: true as const };
		}),
	setDefault: authedProcedure
		.input(KeyNameInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const { env, who } = vault(ctx);
			setDefaultKey(env, who, input.name);
			return { ok: true as const };
		}),
	publicKey: authedProcedure
		.input(KeyNameInput)
		.output(z.string())
		.query(({ ctx, input }) => publicKeyOf(vault(ctx).env, input.name)),
});
