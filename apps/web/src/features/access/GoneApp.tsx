import { refusalMessage } from "@neo/shared";
import { accessAppsOf, mayOpen } from "./model";
import { useAccess } from "./useAccess";

/**
 * What a window or a phone screen shows when its app is not offered: the sentence a refused call carries when the levels of
 * this network hide it, else only that it is not there.
 */
export function GoneApp({
	app,
	className,
}: {
	app: string;
	className: string;
}) {
	const access = useAccess();
	const hidden = accessAppsOf(app).at(-1);
	const text =
		hidden && access?.network && !mayOpen(access.levels, app)
			? refusalMessage(hidden, access.network, "hidden")
			: "This app is not available.";
	return <p className={`muted ${className}`}>{text}</p>;
}
