import type { GuestView } from "@neo/shared";
import { Navigate } from "@tanstack/react-router";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useAppHost } from "@/features/native/app-host";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { SettingsHead } from "../SettingsHead";
import { AddGuestDialog } from "./AddGuestDialog";
import { KeyCard } from "./KeyCard";
import { LinkDialog } from "./LinkDialog";
import {
	compactLine,
	honest,
	initials,
	lastSignInText,
	STATE_BADGE,
} from "./model";
import { OwnerCard, SET_EMAIL_FIRST } from "./OwnerCard";
import { useGuests, useOwner } from "./queries";
import "../settings.css";
import "./guests.css";

const SUBTITLE =
	"People who can open the apps you choose, with a passkey. They never get into neod itself.";

export function GuestsPage() {
	const features = useFeatures();
	if (!features) return null;
	// without sign-in for apps there is no such page
	if (!features.includes("app-login") || !features.includes("gateway"))
		return <Navigate to="/settings" replace />;
	return <Guests />;
}

function Guests() {
	const host = useAppHost();
	const guests = useGuests();
	const [adding, setAdding] = useState(false);
	// the invitation link lives here and nowhere else
	const [link, setLink] = useState<{ name: string; url: string }>();
	const all = guests.data ?? [];
	const present = all.filter((g) => g.state !== "removed");
	const removed = all.filter((g) => g.state === "removed");
	const add = () => setAdding(true);
	const owner = useOwner().data;
	// a guest's link names the owner by it: without one the server takes no guest
	const noEmail = owner !== undefined && owner.email === null;

	return (
		<div className="set-page gs-page">
			<SettingsHead
				current="guests"
				subtitle={SUBTITLE}
				actions={
					present.length > 0
						? [
								{
									id: "add",
									label: host?.kind === "phone" ? "Add" : "Add guest",
									icon: "user-plus",
									primary: true,
									disabled: noEmail,
									onSelect: add,
								},
							]
						: undefined
				}
			/>
			{guests.isError ? (
				<Banner
					kind="error"
					title="Guests could not be read"
					action={
						<Button size="sm" onClick={() => void guests.refetch()}>
							Try again
						</Button>
					}
				>
					{errorText(guests.error)}
				</Banner>
			) : null}
			{noEmail ? <Banner kind="warn">{SET_EMAIL_FIRST}</Banner> : null}
			{guests.isPending ? <Skeleton kind="rows" /> : null}
			{guests.data ? (
				present.length > 0 ? (
					<>
						<GuestTable guests={present} />
						<p className="gs-note">
							{honest(present.some((g) => g.behindAccess))}
						</p>
					</>
				) : (
					<Card>
						<Empty
							icon="users"
							title="No guests yet"
							text="A guest can open the apps you choose, with a passkey. They never get into neod itself."
							actions={
								<Button
									variant="primary"
									icon="user-plus"
									disabled={noEmail}
									onClick={add}
								>
									Add guest
								</Button>
							}
						/>
					</Card>
				)
			) : null}
			{removed.length > 0 ? <Removed guests={removed} /> : null}
			{owner ? <OwnerCard owner={owner} /> : null}
			<KeyCard />
			{adding ? (
				<AddGuestDialog
					onClose={() => setAdding(false)}
					onAdded={(name, made) => {
						setAdding(false);
						setLink({ name, url: made.url });
					}}
				/>
			) : null}
			{link ? (
				<LinkDialog {...link} onClose={() => setLink(undefined)} />
			) : null}
		</div>
	);
}

export function Avatar({ name }: { name: string }) {
	return (
		<span className="gs-av" aria-hidden="true">
			{initials(name)}
		</span>
	);
}

function GuestTable({ guests }: { guests: GuestView[] }) {
	return (
		<div className="card gs-table">
			<div className="gs-line is-head" aria-hidden="true">
				<span>Name</span>
				<span>Short name</span>
				<span>State</span>
				<span>Apps</span>
				<span>Last sign-in</span>
				<span />
			</div>
			<ul className="gs-rows">
				{guests.map((g) => {
					const [state, kind] = STATE_BADGE[g.state];
					return (
						<li key={g.id}>
							<NavLink className="gs-line" href={`/settings/guests/${g.id}`}>
								<span className="gs-who">
									<Avatar name={g.displayName} />
									<span>
										<b>{g.displayName}</b>
										<small>{g.email}</small>
									</span>
								</span>
								<span className="gs-wide mono">{g.shortName}</span>
								<span>
									<Badge kind={kind}>{state}</Badge>
								</span>
								<span className="gs-wide">{g.apps.length}</span>
								<span className="gs-wide">{lastSignInText(g)}</span>
								<span className="gs-wide">
									<Icon name="chevron-right" size="sm" />
								</span>
								<span className="gs-compact">{compactLine(g)}</span>
							</NavLink>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function Removed({ guests }: { guests: GuestView[] }) {
	const toast = useToast();
	const [busy, setBusy] = useState<string>();
	const list = useGuests();

	const undo = async (guest: GuestView) => {
		setBusy(guest.id);
		try {
			await trpcClient.guests.undo.mutate({ id: guest.id });
			toast(`${guest.displayName} is back, switched off`, {
				kind: "success",
				sub: "Switch on, then make a new link.",
			});
		} catch (cause) {
			toast("Not undone", { kind: "error", sub: errorText(cause) });
		} finally {
			await list.refetch();
			setBusy(undefined);
		}
	};

	return (
		<details className="card gs-removed">
			<summary>
				<span className="gs-chev">
					<Icon name="chevron-right" size="sm" />
				</span>
				Removed ({guests.length})
			</summary>
			<ul className="gs-rows">
				{guests.map((g) => (
					<li className="gs-row" key={g.id}>
						<Avatar name={g.displayName} />
						<div className="gs-main">
							<b>{g.displayName}</b>
							<span>{g.email} · removed</span>
						</div>
						<div className="gs-acts">
							<Button
								size="sm"
								disabled={busy === g.id}
								onClick={() => void undo(g)}
							>
								Undo
							</Button>
						</div>
					</li>
				))}
			</ul>
		</details>
	);
}
