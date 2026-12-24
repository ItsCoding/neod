import type { ReactNode } from "react";
import { PhoneAppContext } from "@/features/native/phone-app-context";
import type { Leaving } from "@/lib/window";

/**
 * A phone app that counts the holds on it: `held()` is true while the shell must not drop it, `blocks()` while a tap on its
 * dock icon must not leave the screen either.
 */
export function keptApp() {
	const holds: Leaving[] = [];
	const value = {
		app: "home" as const,
		visible: true,
		immersive: false,
		setImmersive: () => {},
		setBadge: () => {},
		keepMounted: (leaving: Leaving) => {
			holds.push(leaving);
			return () => {
				holds.splice(holds.indexOf(leaving), 1);
			};
		},
	};
	// biome-ignore lint/correctness/noComponentHookFactories: one component per test, made before the first render
	const Kept = ({ children }: { children: ReactNode }) => (
		<PhoneAppContext.Provider value={value}>
			{children}
		</PhoneAppContext.Provider>
	);
	return {
		Kept,
		held: () => holds.length > 0,
		blocks: () => holds.includes("loses"),
	};
}
