import type { BoxView } from "@neo/shared";
import { useMemo } from "react";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { addedBoxes, useBoxes } from "@/features/settings/boxes/queries";
import { useFeatures } from "@/lib/features";

export type MachineBoxes = {
	/** A second box was added: the list shows each machine's box, the filter, and the new machine asks where. */
	multi: boolean;
	/** This box first, then the added ones. */
	boxes: BoxView[];
	byId: ReadonlyMap<string, BoxView>;
	/** The boxes are being read for the first time (where they may be read at all): what depends on them waits. */
	pending?: boolean;
	/** This server, wherever the boxes could be read, also while it is the only one: its colour is its machines' colour. */
	local?: BoxView;
};

const NONE: MachineBoxes = { multi: false, boxes: [], byId: new Map() };
const READING: MachineBoxes = { ...NONE, pending: true };

/**
 * The boxes the Machines app names. They are read only where Settings may be used (a hidden app would refuse the read, and the
 * refusal is audited), so with no second box, or where the boxes cannot be read, nothing changes in the Machines app.
 *
 * `watch` false: a place that only marks a name with a colour reads the list and does not subscribe to the boxes.
 */
export function useMachineBoxes(wanted = true, watch = true): MachineBoxes {
	const featureOn = useFeatures()?.includes("settings") === true;
	const levels = useAccess()?.levels;
	// `wanted` false: the caller has nothing to show of the boxes now, so nothing is asked for them
	const on = wanted && featureOn && mayOpen(levels, "settings");
	const query = useBoxes({ enabled: on, watch: on && watch });
	const data = query.data;
	const pending = on && query.isPending;
	return useMemo(() => {
		if (pending) return READING;
		if (!on || !data) return NONE;
		const local = data.find((box) => box.id === "local");
		if (addedBoxes(data).length === 0) return { ...NONE, local };
		return {
			multi: true,
			boxes: data,
			byId: new Map(data.map((box) => [box.id, box])),
			local,
		};
	}, [on, data, pending]);
}
