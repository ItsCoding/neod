import type { AutoUpdateKind } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { lastText, scheduleText } from "./labels";
import { useAutoUpdate } from "./queries";

/**
 * "Auto-update: weekly Sun 04:00 · last: updated 2 days ago", a link to the item's drawer. It is on the stack page, the VM
 * page and the host view. `itemRef` is the stack id, the machine id or `host` (`ref` is not a prop name in React).
 * Nothing shows while it loads, when auto-update is not available, or when the item is not one auto-update knows.
 */
export function AutoUpdateLine({
	kind,
	itemRef,
}: {
	kind: AutoUpdateKind;
	itemRef: string;
}) {
	const data = useAutoUpdate();
	const item = data.data?.items.find(
		(i) => i.kind === kind && i.ref === itemRef,
	);
	if (!item) return null;
	const { mode, schedule } = item.effective;
	const what = item.hold
		? "held"
		: mode === "off"
			? "off"
			: mode === "notify"
				? "notify only"
				: scheduleText(schedule);
	return (
		<NavLink
			className="au-line"
			href={`/maintenance/auto-update/${item.id}`}
			data-testid="au-line"
		>
			Auto-update: {what}
			{item.last ? ` · last: ${lastText(item.last)}` : ""}
		</NavLink>
	);
}
