import { z } from "zod";

export const ResourceName = z
	.string()
	.min(1)
	.max(63)
	.regex(/^[a-z0-9][a-z0-9._-]*$/)
	.refine((value) => !value.includes(".."), {
		message: "must not contain '..'",
	});

export type ResourceName = z.infer<typeof ResourceName>;

/** "local" (this server) or "box-" plus 8 hex digits (an adopted box). */
export const BoxId = z.string().regex(/^(?:local|box-[0-9a-f]{8})$/);
export type BoxId = z.infer<typeof BoxId>;
