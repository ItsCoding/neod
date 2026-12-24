import type { ReactNode } from "react";
import { PhoneAppContext } from "@/features/native/phone-app-context";

/** A phone app that counts the holds on it: `held()` is above zero while the shell must not drop it. */
export function keptApp() {
	let holds = 0;
	const value = {
		app: "home" as const,
		visible: true,
		immersive: false,
		setImmersive: () => {},
		setBadge: () => {},
		keepMounted: () => {
			holds++;
			return () => {
				holds--;
			};
		},
	};
	// biome-ignore lint/correctness/noComponentHookFactories: one component per test, made before the first render
	const Kept = ({ children }: { children: ReactNode }) => (
		<PhoneAppContext.Provider value={value}>
			{children}
		</PhoneAppContext.Provider>
	);
	return { Kept, held: () => holds > 0 };
}
