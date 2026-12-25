import { useEffect, useState } from "react";
import { badgesOf } from "./model";
import { useSignInQuery } from "./queries";
import { SignInDialog } from "./SignInDialog";
import "./app-access.css";

/** Who may open an address, at a glance. Every badge opens its sign-in settings. */
export function AddressBadges({ routeId }: { routeId: string }) {
	const list = useSignInQuery();
	const [open, setOpen] = useState(false);
	const found = list.data?.addresses.find((a) => a.id === routeId);
	// a name added or switched on since the list was read has a new route: read the list once more for it
	const missing = Boolean(list.data) && !found;
	const { refetch } = list;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each route that is missing
	useEffect(() => {
		if (missing) void refetch();
	}, [routeId, missing]);
	const badges = found
		? badgesOf(found)
		: list.isError
			? // what they say is unknown; the settings still read the address themselves
				[{ kind: "outline" as const, text: "Sign-in settings" }]
			: [];
	if (badges.length === 0) return null;
	return (
		<div className="al-badges">
			{badges.map((badge) => (
				<button
					type="button"
					className={`badge badge-${badge.kind}`}
					title="Sign-in settings"
					key={badge.text}
					onClick={() => setOpen(true)}
				>
					{badge.text}
				</button>
			))}
			<SignInDialog routeId={routeId} open={open} onOpenChange={setOpen} />
		</div>
	);
}
