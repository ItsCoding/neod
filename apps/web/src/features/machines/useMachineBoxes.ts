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
};

const NONE: MachineBoxes = { multi: false, boxes: [], byId: new Map() };

/**
 * The boxes the Machines app names. They are read only where Settings may be used (a hidden app would refuse the read, and the
 * refusal is audited), so with no second box, or where the boxes cannot be read, nothing changes in the Machines app.
 */
export function useMachineBoxes(): MachineBoxes {
	const featureOn = useFeatures()?.includes("settings") === true;
	const levels = useAccess()?.levels;
	const on = featureOn && mayOpen(levels, "settings");
	const query = useBoxes({ enabled: on, watch: on });
	const data = query.data;
	return useMemo(() => {
		if (!on || !data || addedBoxes(data).length === 0) return NONE;
		return {
			multi: true,
			boxes: data,
			byId: new Map(data.map((box) => [box.id, box])),
		};
	}, [on, data]);
}
