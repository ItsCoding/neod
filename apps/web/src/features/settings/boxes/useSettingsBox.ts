import { BoxId, type BoxView } from "@neo/shared";
import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import type { BoxChoice } from "@/components/BoxSwitch";
import { panelName, useHostInfo } from "@/lib/host";
import { useBoxes } from "./queries";

/** The computer a page of Settings is about, by the `?box=` of its address; nothing there is this server. */
export interface SettingsBox {
	id: BoxId;
	name: string;
	/** This server. */
	own: boolean;
	/** Undefined while the list is not there (this server is shown all the same). */
	view: BoxView | undefined;
	/** It answers and runs the same release. */
	online: boolean;
}

/** `?box=` of a page of Settings. */
export const boxSearch = (raw: Record<string, unknown>): { box?: string } =>
	raw.box === undefined ? {} : { box: String(raw.box) };

/** The address of a page about a computer. */
export function boxHref(
	path: string,
	box: BoxId,
	more: Record<string, string> = {},
): string {
	const query = new URLSearchParams({
		...(box === "local" ? {} : { box }),
		...more,
	}).toString();
	return query ? `${path}?${query}` : path;
}

const markOf = (box: BoxView): string | null => {
	switch (box.link) {
		case "online":
			return null;
		case "mismatch":
			return box.update && box.update.step !== "failed" ? "updating" : "update";
		default:
			return box.link;
	}
};

export function useSettingsBox(
	path: string,
	address: string | undefined,
): {
	/** Null while it is not known whether the box of the address is there. */
	box: SettingsBox | null;
	/** The address names a box that is not in the list. */
	gone: boolean;
	/** The computers of the switch: none while there is only one. */
	choices: BoxChoice[];
	choose: (box: BoxId) => void;
} {
	const router = useRouter({ warn: false });
	const list = useBoxes({ watch: true });
	const info = useHostInfo().data;
	const asked = address === undefined ? "local" : BoxId.safeParse(address).data;
	const view = list.data?.find((b) => b.id === asked);
	const local = list.data?.find((b) => b.id === "local");
	const choose = useCallback(
		(box: BoxId) => router?.history.replace(boxHref(path, box)),
		[router, path],
	);
	const waits = asked !== undefined && asked !== "local" && list.isPending;
	const shown = view ?? local;
	const own = !view || view.id === "local";
	return {
		box: waits
			? null
			: {
					id: shown?.id ?? "local",
					name: shown?.name ?? (info ? panelName(info) : "This server"),
					own,
					view: shown,
					online: own || shown?.link === "online",
				},
		gone: !waits && asked !== "local" && view === undefined,
		choices:
			list.data && list.data.length > 1
				? list.data.map((b) => ({
						box: b.id,
						name: b.name,
						color: b.color,
						mark: markOf(b),
					}))
				: [],
		choose,
	};
}
