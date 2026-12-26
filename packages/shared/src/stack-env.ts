import { z } from "zod";
import { ServiceName, ShownStackId, StackName } from "./stack-names.js";
import { EpochMs } from "./terminal.js";

export const EnvKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export type EnvKey = z.infer<typeof EnvKey>;

export const EnvValue = z
	.string()
	.max(32768)
	.refine((value) => !value.includes("\0"), {
		message: "must not contain NUL",
	});
export type EnvValue = z.infer<typeof EnvValue>;

/** Names that look like secrets (from the click dummy): the wizard and the import suggest `secret` for these. */
export const SECRET_KEY_RE =
	/(PASS(WORD)?|SECRET|TOKEN|API_?KEY|PRIVATE|CREDENTIAL)/i;

export const EnvKind = z.enum(["plain", "secret"]);
export type EnvKind = z.infer<typeof EnvKind>;

export const EnvVarInput = z.object({
	key: EnvKey,
	kind: EnvKind,
	value: EnvValue,
});
export type EnvVarInput = z.infer<typeof EnvVarInput>;

export const EnvVar = z.object({
	key: EnvKey,
	kind: EnvKind,
	/** null for secrets */
	value: z.string().nullable(),
	/** The value is shown only with full access on this network; `value` is `WITHHELD`, never to be saved. */
	withheld: z.literal(true).optional(),
	origin: z.enum(["neo", "dotenv", "compose"]),
	usedBy: z.array(ServiceName),
	updatedAt: EpochMs.nullable(),
});
export type EnvVar = z.infer<typeof EnvVar>;

export const EnvSummary = z.object({
	vars: z.array(EnvVar),
	missing: z.array(z.string()),
	unused: z.array(z.string()),
	dirty: z.boolean(),
});
export type EnvSummary = z.infer<typeof EnvSummary>;

export const EnvSetInput = z.object({
	name: StackName,
	id: ShownStackId,
	key: EnvKey,
	kind: EnvKind,
	value: EnvValue,
});
export type EnvSetInput = z.infer<typeof EnvSetInput>;

export const EnvDeleteInput = z.object({
	name: StackName,
	id: ShownStackId,
	key: EnvKey,
});
export type EnvDeleteInput = z.infer<typeof EnvDeleteInput>;

export const EnvImportInput = z.object({
	name: StackName,
	id: ShownStackId,
	text: z.string().max(262144),
	secretsByName: z.boolean(),
});
export type EnvImportInput = z.infer<typeof EnvImportInput>;

export const EnvImportResult = z.object({
	added: z.number().int().nonnegative(),
	updated: z.number().int().nonnegative(),
	skipped: z.array(z.object({ line: z.number().int(), reason: z.string() })),
});
export type EnvImportResult = z.infer<typeof EnvImportResult>;

export const EnvExportInput = z.object({
	name: StackName,
	includeSecrets: z.boolean(),
});
export type EnvExportInput = z.infer<typeof EnvExportInput>;

export const EnvRevealInput = z.object({ name: StackName, key: EnvKey });
export type EnvRevealInput = z.infer<typeof EnvRevealInput>;
