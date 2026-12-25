import type { GuestView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Navigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Select } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useSignInList } from "@/features/app-access/queries";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { useAppHost } from "@/features/native/app-host";
import { guessDeviceName } from "@/features/settings/notifications/queries";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { formatShortDate, formatShortDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { SettingsHead } from "../SettingsHead";
import { GuestOutsideCard } from "../sign-in-outside/GuestOutsideCard";
import { STILL_THERE } from "../sign-in-outside/model";
import { appsOfGuest, useOutside } from "../sign-in-outside/queries";
import { Avatar } from "./GuestsPage";
import { LinkDialog } from "./LinkDialog";
import {
	firstName,
	honest,
	NETWORK_NAMES,
	STATE_BADGE,
	when,
	worksAt,
} from "./model";
import { guestsKey, useGuestApps, useGuests } from "./queries";
import "../settings.css";
import "./guests.css";

export function GuestPage({ id }: { id: string }) {
	const features = useFeatures();
	if (!features) return null;
	if (!features.includes("app-login") || !features.includes("gateway"))
		return <Navigate to="/settings" replace />;
	return <Loaded id={id} />;
}

function Loaded({ id }: { id: string }) {
	const guests = useGuests();
	if (guests.isPending) return <Skeleton kind="rows" />;
	if (guests.isError && !guests.data)
		return (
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
		);
	const guest = guests.data?.find((g) => g.id === id);
	// an unknown or removed one shows the list
	if (!guest || guest.state === "removed")
		return <Navigate to="/settings/guests" replace />;
	return <Guest key={guest.id} guest={guest} />;
}

type Asking =
	| { what: "off" | "all" | "remove" }
	| { what: "key"; passkey: string; name: string }
	| null;

function Guest({ guest }: { guest: GuestView }) {
	const host = useAppHost();
	const go = useGo();
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const appList = useGuestApps();
	// the apps outside; nothing without the sign-in from outside
	const outside = useOutside().data;
	const outsideApps = appsOfGuest(outside, guest.id);
	const choices = appList.data ?? [];
	const addresses = useSignInList()?.addresses ?? [];
	const [asking, setAsking] = useState<Asking>(null);
	const [link, setLink] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [picked, setPicked] = useState<string>();
	/** After a switch-on that follows a restore: the ids of the passkeys the backup brought. */
	const [fromBackup, setFromBackup] = useState<string[]>();

	const first = firstName(guest.displayName);
	const appOf = (route: string) => {
		const choice = choices.find((a) => a.id === route);
		const address = addresses.find((a) => a.id === route);
		return {
			label:
				choice?.label ??
				address?.label ??
				// only the list, once read, says that an app is gone
				(appList.data
					? "An app that no longer has an address"
					: appList.isError
						? "An app"
						: "…"),
			host: address?.host ?? "",
			signsIn: (choice?.auth ?? address?.auth ?? "login") === "login",
		};
	};
	const rest = choices.filter((a) => !guest.apps.includes(a.id));
	const adding = rest.find((a) => a.id === picked) ?? rest[0];
	const reload = () => queryClient.invalidateQueries({ queryKey: guestsKey });

	/** One call that takes nothing but the session: the screen is read again and says what was done. */
	const run = async (
		call: () => Promise<unknown>,
		done: string,
		sub?: string,
	) => {
		try {
			await call();
		} catch (cause) {
			await reload();
			throw cause;
		}
		await reload();
		toast(done, { kind: "success", ...(sub ? { sub } : {}) });
	};
	/** The same from a plain button, where a failure is said in a toast. */
	const act = async (
		call: () => Promise<unknown>,
		done: string,
		sub?: string,
	) => {
		setBusy(true);
		try {
			await run(call, done, sub);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast("Not done", { kind: "error", sub: errorText(cause) });
		} finally {
			setBusy(false);
		}
	};

	const newLink = async () => {
		setBusy(true);
		try {
			// not a mutation of the query client: its cache would keep the link
			const made = await retry(
				() => trpcClient.guests.link.mutate({ id: guest.id }),
				{
					summary: [
						`A new link lets ${guest.displayName} set up a passkey on a new device.`,
					],
				},
			);
			setLink(made.url);
			void reload();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast("No link made", { kind: "error", sub: errorText(cause) });
		} finally {
			setBusy(false);
		}
	};
	const switchOn = () =>
		act(async () => {
			const answer = await retry(
				() => trpcClient.guests.switchOn.mutate({ id: guest.id }),
				{ summary: [`${guest.displayName} can sign in again.`] },
			);
			if (answer.fromBackup?.length)
				setFromBackup(answer.fromBackup.map((key) => key.id));
		}, `${guest.displayName} is switched on`);
	const give = () => {
		if (!adding) return;
		void act(
			() =>
				retry(
					() => trpcClient.guests.give.mutate({ id: guest.id, app: adding.id }),
					{
						summary: [`${guest.displayName} can open ${adding.label}.`],
					},
				),
			`${adding.label} added`,
			worksAt(guest.behindAccess),
		);
	};

	const [state, kind] = STATE_BADGE[guest.state];
	const until =
		guest.inviteUntil && guest.inviteUntil > Date.now()
			? formatShortDateTime(guest.inviteUntil)
			: null;

	const who = (
		<>
			<Avatar name={guest.displayName} />
			<Badge kind={kind}>{state}</Badge>
		</>
	);

	return (
		<div className="set-page gs-page">
			<SettingsHead
				current="guests"
				title={guest.displayName}
				subtitle={
					<>
						{guest.email} · short name{" "}
						<code className="m">{guest.shortName}</code>
					</>
				}
				back={{ label: "Guests", href: "/settings/guests" }}
				badges={who}
			/>
			{host?.kind === "phone" ? <div className="gs-who-line">{who}</div> : null}

			{guest.state === "off" ? (
				<Banner
					kind="warn"
					title="Switched off"
					action={
						<Button size="sm" disabled={busy} onClick={() => void switchOn()}>
							Switch on
						</Button>
					}
				>
					{first} can’t sign in.
					{guest.fromBackup
						? " neod was restored. Their passkeys are as in the backup: look through their passkeys below before you switch them on."
						: null}
				</Banner>
			) : guest.state === "invited" ? (
				<Banner
					kind="info"
					title="Invited, not set up yet"
					action={
						<Button size="sm" disabled={busy} onClick={() => void newLink()}>
							New link
						</Button>
					}
				>
					{until
						? `The link works once, until ${until}. neod can’t show it again.`
						: "They need a new link to set up a passkey."}
				</Banner>
			) : null}

			<Card
				title="Apps"
				subtitle={
					guest.behindAccess
						? "Adding or taking away works at the next request at home and over Tailscale. At a public address Cloudflare decides who gets in."
						: "Adding or taking away works at the next request."
				}
				flush
			>
				<ul className="gs-rows">
					{guest.apps.map((route) => {
						const app = appOf(route);
						return (
							<li className="gs-row" key={route}>
								<Tile icon="box" />
								<div className="gs-main">
									<b>{app.label}</b>
									{app.host ? <span>{app.host}</span> : null}
									{app.signsIn ? null : (
										<span className="gs-warn">
											No “Sign in with neod” on its address yet
										</span>
									)}
								</div>
								<div className="gs-acts">
									<Button
										size="sm"
										disabled={busy}
										aria-label={`Take away ${app.label}`}
										onClick={() =>
											void act(
												() =>
													trpcClient.guests.take.mutate({
														id: guest.id,
														app: route,
													}),
												`${app.label} taken away`,
												worksAt(guest.behindAccess),
											)
										}
									>
										Take away
									</Button>
								</div>
							</li>
						);
					})}
					{guest.away?.map((right) => (
						<li className="gs-row" key={right.key}>
							<Tile icon="box" />
							<div className="gs-main">
								<b>{right.name}</b>
								<span className="gs-warn">Its address is switched off</span>
							</div>
							<div className="gs-acts">
								<Button
									size="sm"
									disabled={busy}
									aria-label={`Take away ${right.name}`}
									onClick={() =>
										void act(
											() =>
												trpcClient.guests.take.mutate({
													id: guest.id,
													away: right.key,
												}),
											`${right.name} taken away`,
										)
									}
								>
									Take away
								</Button>
							</div>
						</li>
					))}
					{guest.apps.length === 0 && !guest.away ? (
						<Row text="No apps. They can sign in but open nothing." />
					) : null}
					{adding ? (
						<li className="gs-row">
							<div className="gs-main">
								<Select
									aria-label="App to add"
									value={adding.id}
									options={rest.map((a) => ({ value: a.id, label: a.label }))}
									onChange={(e) => setPicked(e.target.value)}
								/>
							</div>
							<div className="gs-acts">
								<Button size="sm" icon="plus" disabled={busy} onClick={give}>
									Add app
								</Button>
							</div>
						</li>
					) : null}
				</ul>
			</Card>

			<Card title="Passkeys and devices" flush>
				<ul className="gs-rows">
					{guest.passkeys.map((k) => (
						<li className="gs-row" key={k.id}>
							<Icon name="fingerprint" />
							<div className="gs-main">
								<b>{k.name}</b>
								<span>
									Added {formatShortDate(k.createdAt)} ·{" "}
									{k.lastUsedAt === null
										? "never used"
										: `last used ${when(k.lastUsedAt)}`}
								</span>
							</div>
							<div className="gs-acts">
								<Button
									size="sm"
									aria-label={`Remove ${k.name}`}
									onClick={() =>
										setAsking({ what: "key", passkey: k.id, name: k.name })
									}
								>
									Remove
								</Button>
							</div>
						</li>
					))}
					{guest.passkeys.length === 0 ? <Row text="No passkey yet." /> : null}
				</ul>
			</Card>

			<Card title="Signed in" flush>
				<ul className="gs-rows">
					{guest.sessions.map((s) => {
						const app = appOf(s.app);
						return (
							<li className="gs-row" key={s.grant}>
								<Tile icon="box" />
								<div className="gs-main">
									<b>{app.label}</b>
									<span>
										{guessDeviceName(s.userAgent)} ·{" "}
										{NETWORK_NAMES[s.network] ?? s.network} · since{" "}
										{when(s.since)}
									</span>
								</div>
								<div className="gs-acts">
									<Button
										size="sm"
										disabled={busy}
										onClick={() =>
											void act(
												() =>
													trpcClient.guests.signOutApp.mutate({
														id: guest.id,
														grant: s.grant,
													}),
												`${first} is signed out of ${app.label}`,
												guest.behindAccess
													? `At home and over Tailscale, ${app.label} opens again without a passkey until you sign ${first} out everywhere.`
													: `${app.label} opens again without a passkey until you sign ${first} out everywhere.`,
											)
										}
									>
										Sign out of {app.label}
									</Button>
								</div>
							</li>
						);
					})}
					{guest.signedIn ? (
						<li className="gs-row">
							<Tile icon="lock" />
							<div className="gs-main">
								<b>Signed in at the sign-in page</b>
								<span>
									{guest.behindAccess
										? "At home and over Tailscale their apps open in that browser without a passkey, until you sign them out everywhere."
										: "In that browser their apps open without a passkey, until you sign them out everywhere."}
								</span>
							</div>
						</li>
					) : guest.sessions.length === 0 ? (
						// what Cloudflare holds for them, neod cannot see
						<Row
							text={
								guest.behindAccess
									? "Not signed in at neod."
									: "Not signed in anywhere."
							}
						/>
					) : null}
				</ul>
			</Card>

			{outside && outside.apps.length > 0 ? (
				<GuestOutsideCard apps={outsideApps} />
			) : null}

			<Card title="Access" flush>
				<ul className="gs-rows">
					{guest.state === "off" ? null : (
						<Action
							title="New link for a new device"
							text="Works once, for 3 days."
						>
							<Button
								size="sm"
								icon="link"
								disabled={busy}
								onClick={() => void newLink()}
							>
								New link
							</Button>
						</Action>
					)}
					{guest.state === "off" ? (
						<Action title="Switch on" text="They can sign in again.">
							<Button size="sm" disabled={busy} onClick={() => void switchOn()}>
								Switch on
							</Button>
						</Action>
					) : (
						<Action
							title="Switch off"
							text="They can’t sign in until you switch them on again."
						>
							<Button size="sm" onClick={() => setAsking({ what: "off" })}>
								Switch off
							</Button>
						</Action>
					)}
					<Action
						title="Sign out everywhere"
						text={
							guest.behindAccess
								? "Every sign-in at neod. Passkeys stay. It does not end Cloudflare’s sign-in at a public address."
								: "Every app and device. Passkeys stay."
						}
					>
						<Button
							size="sm"
							icon="log-out"
							disabled={guest.sessions.length === 0 && !guest.signedIn}
							onClick={() => setAsking({ what: "all" })}
						>
							Sign out everywhere
						</Button>
					</Action>
					<Action
						title="Remove guest"
						text="Their e-mail stays taken. Can be undone."
					>
						<Button
							size="sm"
							variant="danger"
							icon="trash"
							onClick={() => setAsking({ what: "remove" })}
						>
							Remove
						</Button>
					</Action>
				</ul>
			</Card>
			<p className="gs-note">{honest(guest.behindAccess)}</p>
			{outsideApps.length > 0 ? <p className="gs-note">{STILL_THERE}</p> : null}

			<ConfirmDialog
				open={asking?.what === "off"}
				onOpenChange={(open) => !open && setAsking(null)}
				title={`Switch off ${guest.displayName}?`}
				message={`${guest.behindAccess ? "They are signed out at neod and can’t sign in. At a public address neod refuses their e-mail address." : "They are signed out and can’t sign in."} A live connection that is already open, such as a video stream, may run on for a while.${outsideApps.length > 0 ? ` ${STILL_THERE}` : ""}`}
				confirmLabel="Switch off"
				danger
				onConfirm={() =>
					run(
						() => trpcClient.guests.switchOff.mutate({ id: guest.id }),
						`${guest.displayName} is switched off`,
					)
				}
			/>
			<ConfirmDialog
				open={asking?.what === "all"}
				onOpenChange={(open) => !open && setAsking(null)}
				title={`Sign ${first} out everywhere?`}
				message={
					guest.behindAccess
						? "Every sign-in at neod is ended. They can sign in again with a passkey. At a public address Cloudflare decides who gets in; this does not end it there."
						: "Every app and device is signed out. They can sign in again with a passkey."
				}
				confirmLabel="Sign out everywhere"
				danger
				onConfirm={() =>
					run(
						() => trpcClient.guests.signOutEverywhere.mutate({ id: guest.id }),
						guest.behindAccess
							? `${first} is signed out of neod`
							: `${first} is signed out everywhere`,
					)
				}
			/>
			<ConfirmDialog
				open={asking?.what === "remove"}
				onOpenChange={(open) => !open && setAsking(null)}
				title={`Remove ${guest.displayName}?`}
				message={
					guest.behindAccess
						? "Their passkeys and their sign-ins at neod are deleted. At a public address neod refuses their e-mail address. You can undo this."
						: "Their passkeys and sign-ins are deleted. You can undo this."
				}
				confirmLabel="Remove guest"
				danger
				onConfirm={async () => {
					await trpcClient.guests.remove.mutate({ id: guest.id });
					toast(`${guest.displayName} removed`, {
						kind: "success",
						sub: "You can undo this under Removed.",
					});
					go("/settings/guests");
					await reload();
				}}
			/>
			<ConfirmDialog
				open={asking?.what === "key"}
				onOpenChange={(open) => !open && setAsking(null)}
				title={`Remove “${asking?.what === "key" ? asking.name : ""}”?`}
				message={`${first} can no longer sign in with it, and that device is signed out.${guest.behindAccess ? " At a public address Cloudflare decides who gets in; this does not end it there." : ""}${guest.passkeys.length === 1 ? " It is their only passkey: they will need a new link." : ""}`}
				confirmLabel="Remove passkey"
				danger
				onConfirm={() =>
					asking?.what === "key"
						? run(
								() =>
									trpcClient.guests.removePasskey.mutate({
										id: guest.id,
										passkey: asking.passkey,
									}),
								"Passkey removed",
							)
						: undefined
				}
			/>
			{fromBackup ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setFromBackup(undefined)}
					title="Passkeys from the backup"
					icon="fingerprint"
					size="sm"
					flush
					footer={
						<Button variant="primary" onClick={() => setFromBackup(undefined)}>
							Done
						</Button>
					}
				>
					<p className="gs-say">
						These passkeys are from the backup. Remove the ones that are not in
						use any more.
					</p>
					<ul className="gs-rows">
						{guest.passkeys
							.filter((k) => fromBackup.includes(k.id))
							.map((k) => (
								<li className="gs-row" key={k.id}>
									<Icon name="fingerprint" />
									<div className="gs-main">
										<b>{k.name}</b>
										<span>
											Added {formatShortDate(k.createdAt)} ·{" "}
											{k.lastUsedAt === null
												? "never used"
												: `last used ${when(k.lastUsedAt)}`}
										</span>
									</div>
									<div className="gs-acts">
										<Button
											size="sm"
											disabled={busy}
											aria-label={`Remove ${k.name}`}
											onClick={() =>
												void act(
													() =>
														trpcClient.guests.removePasskey.mutate({
															id: guest.id,
															passkey: k.id,
														}),
													"Passkey removed",
												)
											}
										>
											Remove
										</Button>
									</div>
								</li>
							))}
					</ul>
				</Dialog>
			) : null}
			{link ? (
				<LinkDialog
					name={guest.displayName}
					url={link}
					onClose={() => setLink(undefined)}
				/>
			) : null}
		</div>
	);
}

function Row({ text }: { text: string }) {
	return (
		<li className="gs-row">
			<div className="gs-main">
				<span>{text}</span>
			</div>
		</li>
	);
}

function Action({
	title,
	text,
	children,
}: {
	title: string;
	text: string;
	children: ReactNode;
}) {
	return (
		<li className="gs-row">
			<div className="gs-main">
				<b>{title}</b>
				<span>{text}</span>
			</div>
			<div className="gs-acts">{children}</div>
		</li>
	);
}
