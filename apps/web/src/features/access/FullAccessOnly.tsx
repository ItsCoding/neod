import { type AppId, type JobKind, jobActRefusal } from "@neo/shared";
import type { ReactNode } from "react";
import { useAccess } from "./useAccess";
import "./access.css";

/** True where this network may only look at `app`: what takes full access is not asked for, and the page says so. */
export function useViewLevel(app: AppId): boolean {
	return useAccess()?.levels?.[app] === "view";
}

/**
 * The sentence a cancel of a job of this kind is refused with on this network, or null when it may: the button stands only
 * where the answer is null.
 */
export function useJobRefusal(kind: JobKind): string | null {
	const access = useAccess();
	return access?.levels && access.network
		? jobActRefusal(kind, access.network, access.levels)
		: null;
}

/** The one line a page shows in place of what takes full access: "The compose file is shown only with full access." */
export function FullAccessOnly({ children }: { children: ReactNode }) {
	return <p className="acc-full-only">{children}</p>;
}
