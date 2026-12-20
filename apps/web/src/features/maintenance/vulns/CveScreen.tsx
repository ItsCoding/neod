import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { CveDetail } from "./CveDetail";
import { IgnorePopover } from "./IgnorePopover";
import { VULNS_HREF, type VulnSelection } from "./queries";
import "../maintenance.css";

/**
 * `/maintenance/vulnerabilities/<cve>?kind=&ref=` on a compact frame and on the phone: the finding as a screen pushed on the
 * list (a wide frame shows it beside the list instead). The way back is the phone's navigation bar, or a link in a narrow
 * window. Ignoring works as it does beside the list.
 */
export function CveScreen({ sel }: { sel: VulnSelection }) {
	const phone = useAppHost()?.kind === "phone";
	const [ignoring, setIgnoring] = useState<string | null>(null);
	useScreen({ title: sel.cve });
	return (
		<div className="mx-cve is-screen">
			{phone ? null : (
				<NavLink className="mx-back" href={VULNS_HREF}>
					<Icon name="chevron-left" />
					Vulnerabilities
				</NavLink>
			)}
			<CveDetail sel={sel} onIgnore={(view) => setIgnoring(view.target.name)} />
			{ignoring !== null ? (
				<IgnorePopover
					target={sel}
					targetName={ignoring}
					onClose={() => setIgnoring(null)}
				/>
			) : null}
		</div>
	);
}
