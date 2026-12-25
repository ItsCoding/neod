// What is kept for a database that was deleted for good has no field left to save it from.
import type { NoteNode } from "@neo/shared";
import { useEffect } from "react";
import { useToast } from "@/components/ui/toast";
import { forgetTyped, keptOutside } from "./kept";
import { sayLost } from "./say-unsaved";

/** `tree`: only one that was read; a database in the trash is still in it. */
export function useForgetKept(tree: readonly NoteNode[] | undefined): void {
	const toast = useToast();
	useEffect(() => {
		if (!tree) return;
		const ids = new Set(tree.map((node) => node.id));
		for (const [key, typed] of keptOutside(ids)) {
			forgetTyped(key);
			sayLost(
				toast,
				typed.what,
				"The database was deleted meanwhile.",
				typed.type === "date" || typed.type === "reminder"
					? undefined
					: typed.text,
			);
		}
	}, [tree, toast]);
}
