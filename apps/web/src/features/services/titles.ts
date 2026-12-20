import type { ServiceApp } from "@neo/shared";

/**
 * The title of one route's app. An owner with several routes (a stack with several internal names, a machine with several
 * web addresses) has one app per route, and each is titled `<owner> · <label>`; an owner with a single route keeps the plain
 * title. `all` is the desktop's whole service list.
 */
export function serviceTitleOf(
	service: ServiceApp,
	all: readonly ServiceApp[],
): string {
	const routesOfOwner = all.filter(
		(s) =>
			s.owner.kind === service.owner.kind &&
			s.owner.name === service.owner.name,
	).length;
	return routesOfOwner > 1
		? `${service.title} · ${service.label}`
		: service.title;
}
