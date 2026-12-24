import { z } from "zod";

// Identity primitives of stacks and services. A leaf module: docker.ts, publishing.ts and stacks.ts all need these
// and stacks.ts needs `Container` from docker.ts, so they cannot live in stacks.ts without an import cycle.
// stacks.ts re-exports everything here.

/** Names that would collide with neo itself, a gateway label or a hostname rule. */
export const RESERVED_STACK_NAMES = [
	"neo",
	"host",
	"hooks",
	"lab",
	"www",
	"api",
	"localhost",
	"neo-proxy",
	/** The folder of the image projects in the Stacks place (the pattern below refuses a leading dot as well). */
	".images",
] as const;

/** The compose project name and the default internal label: 2 to 40 chars, lower case, digits and inner dashes. */
export const StackName = z
	.string()
	.min(2)
	.max(40)
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
	.refine(
		(value) => !(RESERVED_STACK_NAMES as readonly string[]).includes(value),
		{
			message: "this name is reserved",
		},
	);
export type StackName = z.infer<typeof StackName>;

/**
 * The first path segments of the Docker section's own pages (`/docker/images`, `/docker/new`, ...). A stack lives at
 * `/docker/<name>`, so a stack with one of these names would lose its page to the section's. They are refused for a new stack
 * only (`NewStackName`); a stack that already has such a name keeps working and the web shows a warning for it.
 */
export const DOCKER_ROUTE_NAMES = [
	"images",
	"containers",
	"volumes",
	"networks",
	"new",
] as const;

/** The name of a stack that is being created: a stack name that is not the name of a page of the Docker section. */
export const NewStackName = StackName.refine(
	(value) => !(DOCKER_ROUTE_NAMES as readonly string[]).includes(value),
	{ message: "this name is a page of the Docker section" },
);

/** Keys the `stack_*` tables, secret names (`stack/<id>/...`) and the `dev.neo.stack` label. */
export const StackId = z.string().regex(/^[a-z0-9]{12}$/);
export type StackId = z.infer<typeof StackId>;

/**
 * The id of the stack the caller was looking at (the panel sends it): a name can be deleted and made again, on this
 * server or another computer, and a button of the old page must not act on the new stack. Absent: the name alone.
 */
export const ShownStackId = StackId.optional();

/** A compose service name. Never starts with a dash or a dot. */
export const ServiceName = z
	.string()
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/);
export type ServiceName = z.infer<typeof ServiceName>;
