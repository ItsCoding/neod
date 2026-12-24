import type { Machine } from "@neo/shared";

/** The machines of this server only (a machine of another box is not shut down, started or updated by what this server does to itself). */
export const onThisBox = (m: Machine): boolean =>
	(m.box ?? "local") === "local";

/** The machine service as the host's own runs see it: the list holds only the machines of this server, and `power` is kept. */
export function thisBoxOnly<
	T extends {
		list(): Machine[];
		readonly loaded?: boolean;
		power?(
			name: string,
			action: "shutdown" | "forceOff" | "start" | "resume",
			opId: string,
		): Promise<void>;
		hold?(name: string, op: "snapshot"): Promise<() => void>;
	},
>(service: T) {
	return {
		list: (): Machine[] => service.list().filter(onThisBox),
		get loaded(): boolean | undefined {
			return service.loaded;
		},
		power: service.power?.bind(service),
		hold: service.hold?.bind(service),
	};
}
