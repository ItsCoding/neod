import { AccessPolicy } from "@neo/shared";
import type { Opening } from "../gateway/routes.js";

// What a change of an Access policy lets in beyond what was there. More people is the owner's step; fewer is not.

/** The addresses of `next` that `was` does not have, however they are written. */
export function addedPeople(
	was: readonly string[],
	next: readonly string[],
): string[] {
	const had = new Set(was.map((email) => email.toLowerCase()));
	return next.filter((email) => !had.has(email.toLowerCase()));
}

/** The owner's step for a new policy of a public name, said; null: nobody more gets in. */
export function morePeople(
	hostname: string,
	stored: unknown,
	next: AccessPolicy | undefined,
): Opening | null {
	if (!next) return null;
	const was = AccessPolicy.safeParse(stored).data;
	if (was?.mode === "public") return null;
	const refusal = "change it in the panel, with your password";
	if (next.mode === "public")
		return {
			what: `${hostname} then lets in anyone on the Internet, without Cloudflare Access`,
			label: hostname,
			instead: "leave it as it is",
			refusal,
		};
	const added = addedPeople(was?.emails ?? [], next.emails);
	return added.length === 0
		? null
		: {
				what: `${hostname} then lets in more people: ${added.join(", ")}`,
				label: hostname,
				instead: "leave it as it is",
				refusal,
			};
}
