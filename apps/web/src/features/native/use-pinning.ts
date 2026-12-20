import type { AppRef } from "@neo/shared";
import { useCallback } from "react";
import { useToast } from "@/components/ui/toast";
import { togglePin } from "./phone-dock-model";

/** Pins or unpins an app of the phone dock; a pin beyond `slotCount - 1` is refused with a toast that says why (Q10). */
export function usePinning({
	pins,
	slotCount,
	onPinsChange,
}: {
	pins: readonly AppRef[];
	slotCount: number;
	onPinsChange(pins: AppRef[]): void;
}): (ref: AppRef) => void {
	const toast = useToast();
	return useCallback(
		(ref) => {
			const next = togglePin(pins, ref, slotCount);
			if (next.refused === "limit") {
				toast(`At most ${slotCount - 1} apps can be pinned`, {
					kind: "info",
					sub: "The other slots follow your recent apps.",
				});
				return;
			}
			onPinsChange(next.pins);
		},
		[pins, slotCount, onPinsChange, toast],
	);
}
