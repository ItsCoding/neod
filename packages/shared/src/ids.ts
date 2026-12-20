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
