import { useQueryClient } from "@tanstack/react-query";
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
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { addOutsidePasskey, passkeyErrorText } from "@/features/auth/passkey";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { formatShortDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { timeAgo } from "../format";
import { when } from "../guests/model";
import { useGuests } from "../guests/queries";
import { SettingsHead } from "../SettingsHead";
import {
	CloudflareMethod,
	RemoveAppDialog,
	useSettleMethod,
} from "./CloudflareMethod";
import {
	AppDialog,
	CloudflareDialog,
	CopyBox,
	KeyDialog,
	PublishDialog,
	SecretDialog,
	TakeDownDialog,
	WhoDialog,
} from "./dialogs";
import {
	CLOUDFLARE_FORM,
	dropsAdded,
	OUTSIDE_SUB,
	outsideOn,
	removable,
	STILL_THERE,
	STOPS_NEW,
	WAITING,
	whoMayUse,
} from "./model";
import {
	type Outside,
	outsideKey,
	useCloudflareMethod,
	useOutside,
} from "./queries";
import "../settings.css";
import "../guests/guests.css";
import "./outside.css";

/** Settings, "Sign-in from outside": the one page on the Internet, the owner's passkeys for it and who asks it. */
export function SignInOutsidePage() {
	const features = useFeatures();
	if (!features) return null;
	if (!outsideOn(features)) return <Navigate to="/settings" replace />;
	return <Page />;
}

function Page() {
	const status = useOutside();
	return (
		<div className="so-page">
			<SettingsHead current="sign-in-outside" subtitle={OUTSIDE_SUB} />
			{status.data ? (
				<Loaded status={status.data} />
			) : status.isError ? (
				<Banner
					kind="error"
					title="Could not load this page"
					action={
						<Button size="sm" onClick={() => void status.refetch()}>
							Try again
						</Button>
					}
				>
					{errorText(status.error)}
				</Banner>
			) : (
				<Skeleton kind="rows" />
			)}
		</div>
	);
}

type Asking =
	| { what: "publish" | "cloudflare" | "app" | "key" | "down" }
	| { what: "who"; id: string };

function Loaded({ status }: { status: Outside }) {
	const client = useQueryClient();
	const guests = useGuests();
	const retry = useRetryAfterConfirm();
	const toast = useToast();
	const [asking, setAsking] = useState<Asking>();
	// the one place a new secret is in: closing the window forgets it
	const [secret, setSecret] = useState<{
		name: string;
		id: string;
		secret: string;
		note?: string;
	}>();
	const [busy, setBusy] = useState(false);
	const { data: method, refetch: reread } = useCloudflareMethod(true);
	const settle = useSettleMethod();
	/** The login method neod made, which goes or stays with the app and with the sign-in page. */
	const made = removable(method);
	const [removing, setRemoving] = useState<{ id: string; name: string }>();

	const reload = () => client.invalidateQueries({ queryKey: outsideKey });
	const close = () => setAsking(undefined);
	/** After a change: what the server says now, the window gone, and a word. */
	const done = async (text: string, sub?: string) => {
		await reload();
		close();
		toast(text, { kind: "success", sub });
	};
	/** From a plain button, where a failure is said in a toast. */
	const act = async (failed: string, call: () => Promise<void>) => {
		setBusy(true);
		try {
			await call();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast(failed, { kind: "error", sub: errorText(cause) });
			void reload();
		} finally {
			setBusy(false);
		}
	};

	const people = (guests.data ?? []).filter((g) => g.state !== "removed");
	const waiting = status.passkeys.filter((key) => key.waiting);
	const online = status.name !== null;
	const hasCloudflare = status.apps.some((app) => app.cloudflare);
	const asked =
		asking?.what === "who"
			? status.apps.find((app) => app.id === asking.id)
			: undefined;

	const removeKey = (id: string) =>
		act("Passkey not removed", async () => {
			await trpcClient.signInProvider.ownerPasskeyRemove.mutate({ id });
			await reload();
			toast("Passkey removed", { kind: "success" });
		});

	const newSecret = (app: { id: string; name: string }) =>
		act("No new secret", async () => {
			// not a mutation of the query client: its cache would keep the secret
			const answer = await retry(
				() => trpcClient.signInProvider.clientNewSecret.mutate({ id: app.id }),
				{
					summary: [
						made?.app === app.id
							? "neod makes a new secret and gives it to Cloudflare. The old one stops working once Cloudflare has the new one."
							: "neod makes a new secret. The old one stops working at once, so the app needs the new one.",
						...(made?.app === app.id && made.added.length
							? [dropsAdded(made.added)]
							: []),
					],
				},
			);
			// no secret in the answer: neod gave it to Cloudflare itself
			if (answer.secret !== null)
				setSecret({ name: app.name, id: app.id, secret: answer.secret });
			else if (answer.applied)
				toast("Cloudflare has the new secret", { kind: "success" });
			else
				toast("Cloudflare has not confirmed the new secret", {
					kind: "error",
					sub: answer.problem ?? undefined,
				});
			void reload();
		});

	const removeApp = async (
		id: string,
		kept: { stays: boolean; why?: string } = { stays: false },
	) => {
		await trpcClient.signInProvider.clientRemove.mutate({ id });
		await reload();
		setRemoving(undefined);
		toast(
			kept.stays ? "Removed. The login method stays at Cloudflare." : "Removed",
			{ kind: "success", sub: kept.why },
		);
	};

	const cloudflare = method ? (
		<CloudflareMethod
			status={status}
			method={method}
			retryRead={() => void reread()}
		/>
	) : null;

	const waitingNotice =
		waiting.length === 0 ? null : (
			<Banner
				kind="warn"
				title="Your passkeys for outside are waiting"
				action={
					<Button
						size="sm"
						disabled={busy}
						onClick={() =>
							void act("Not confirmed", async () => {
								await retry(
									() => trpcClient.signInProvider.ownerPasskeysConfirm.mutate(),
									{
										summary: [
											`Your passkeys for outside can sign you in again: ${waiting.map((key) => key.name).join(", ")}.`,
										],
									},
								);
								await reload();
								toast("Confirmed", { kind: "success" });
							})
						}
					>
						Confirm them
					</Button>
				}
			>
				{WAITING}
			</Banner>
		);

	const keys = (
		<Card
			className="so-card"
			title={<h2 className="so-h">Your passkey for outside</h2>}
			subtitle="Works on the public sign-in page only, never for neod itself."
			flush
			actions={
				online && status.passkeys.length > 0 ? (
					<Button
						size="sm"
						icon="plus"
						onClick={() => setAsking({ what: "key" })}
					>
						Add passkey
					</Button>
				) : undefined
			}
		>
			<ul className="gs-rows">
				{status.passkeys.length === 0 ? (
					<li className="gs-row">
						<div className="gs-main">
							<span>No passkey yet.</span>
						</div>
					</li>
				) : (
					status.passkeys.map((key) => (
						<li className="gs-row" key={key.id}>
							<Icon name="fingerprint" />
							<div className="gs-main">
								<b>
									{key.name}{" "}
									{key.waiting ? <Badge kind="warn">Waiting</Badge> : null}
								</b>
								<span>
									{`Added ${formatShortDate(key.createdAt)} · `}
									{key.lastUsedAt === null
										? "never used"
										: `last used ${when(key.lastUsedAt)}`}
								</span>
							</div>
							<div className="gs-acts">
								<Button
									size="sm"
									disabled={busy}
									aria-label={`Remove ${key.name}`}
									onClick={() => void removeKey(key.id)}
								>
									Remove
								</Button>
							</div>
						</li>
					))
				)}
			</ul>
		</Card>
	);

	const address = (host: string, broken: boolean) => {
		const checked = broken ? null : status.checked;
		const bad = checked !== null && !checked.ok;
		return (
			<Card className="so-card" title={<h2 className="so-h">Address</h2>} flush>
				<ul className="gs-rows">
					<li className="gs-row">
						<Icon name="globe" />
						<div className="gs-main">
							<b>
								{`https://${host}`}{" "}
								{broken ? (
									<Badge kind="warn">Not working</Badge>
								) : bad ? (
									<Badge kind="warn">Not answering</Badge>
								) : (
									<Badge kind="success">Online</Badge>
								)}
							</b>
							<span className={broken || bad ? "gs-warn" : undefined}>
								{broken
									? "Cloudflare has no working record for this name. Take it down and put it online again."
									: checked === null
										? "Through your Cloudflare tunnel."
										: checked.ok
											? `Through your Cloudflare tunnel. Checked ${timeAgo(checked.at)}.`
											: `${checked.problem} (checked ${timeAgo(checked.at)}). Look at the tunnel in Settings, Cloudflare, then check again.`}
							</span>
						</div>
						<div className="gs-acts">
							{broken ? null : (
								<Button
									size="sm"
									disabled={busy}
									onClick={() =>
										void act("Not checked", async () => {
											const found =
												await trpcClient.signInProvider.check.mutate();
											await reload();
											if (found.ok)
												toast("Everything works from outside", {
													kind: "success",
												});
										})
									}
								>
									Check
								</Button>
							)}
							<Button size="sm" onClick={() => setAsking({ what: "down" })}>
								Take down
							</Button>
						</div>
					</li>
				</ul>
			</Card>
		);
	};

	return (
		<>
			{waitingNotice}
			{!status.enabled ? (
				<div className="card">
					<h2 className="sr-only">Address</h2>
					<Empty
						icon="globe"
						title="Set up names first"
						text="neod needs its own domain name before a sign-in page can go online."
						actions={
							<NavLink className="btn btn-primary" href="/settings/names">
								Names & DNS
							</NavLink>
						}
					/>
				</div>
			) : !online && status.broken !== null ? (
				address(status.broken, true)
			) : !online ? (
				<div className="card">
					<h2 className="sr-only">Address</h2>
					<Empty
						icon="lock"
						title="Not on the Internet"
						text="Your sign-in works at home and over Tailscale only. Put the sign-in page online if Cloudflare or an app outside should ask neod who somebody is."
						actions={
							<Button
								variant="primary"
								onClick={() => setAsking({ what: "publish" })}
							>
								Put it online
							</Button>
						}
					/>
				</div>
			) : null}
			{/* after a restore they are listed even while the page is not online */}
			{!online && waiting.length > 0 ? keys : null}
			{online ? (
				<>
					{status.passkeys.length === 0 ? (
						<Banner
							kind="warn"
							title="You can’t sign in from outside yet"
							action={
								<Button size="sm" onClick={() => setAsking({ what: "key" })}>
									Add passkey
								</Button>
							}
						>
							Add a passkey for it. Your passkeys for neod itself don’t work
							there, on purpose.
						</Banner>
					) : null}
					{status.ownerEmail ? null : (
						<Banner
							kind="warn"
							title="Apps can’t be told who you are yet"
							action={
								<NavLink
									className="btn btn-secondary btn-sm"
									href="/settings/guests"
								>
									Guests
								</NavLink>
							}
						>
							Add your e-mail address on the Guests page.
						</Banner>
					)}
					{address(status.name as string, false)}
					{keys}
					<Card
						className="so-card"
						title={<h2 className="so-h">Who asks neod</h2>}
						subtitle="Each one gets its own secret and learns the name and e-mail of people who sign in to it."
						flush
						actions={
							<>
								{hasCloudflare ? null : (
									<Button
										size="sm"
										icon="shield"
										onClick={() => setAsking({ what: "cloudflare" })}
									>
										Add Cloudflare
									</Button>
								)}
								<Button
									size="sm"
									icon="plus"
									onClick={() => setAsking({ what: "app" })}
								>
									Add app
								</Button>
							</>
						}
					>
						<ul className="gs-rows">
							{status.apps.length === 0 ? (
								<li className="gs-row">
									<div className="gs-main">
										<span>
											Nothing uses it yet. Start with Cloudflare, or with an app
											that has its own sign-in settings.
										</span>
									</div>
								</li>
							) : (
								status.apps.map((app) => (
									<li className="gs-row" key={app.id}>
										<span
											className={
												app.cloudflare ? "so-tile is-cloudflare" : "so-tile"
											}
											aria-hidden="true"
										>
											<Icon name={app.cloudflare ? "shield" : "grid"} />
										</span>
										<div className="gs-main">
											<b>{app.name}</b>
											<span>{whoMayUse(app.people, people)}</span>
										</div>
										<div className="gs-acts">
											<Button
												size="sm"
												aria-label={`Who may use it: ${app.name}`}
												onClick={() => setAsking({ what: "who", id: app.id })}
											>
												Who may use it
											</Button>
											<Button
												size="sm"
												disabled={busy}
												aria-label={`New secret for ${app.name}`}
												onClick={() => void newSecret(app)}
											>
												New secret
											</Button>
											<Button
												size="sm"
												disabled={busy}
												aria-label={`Remove ${app.name}`}
												onClick={() =>
													// with a login method at Cloudflare for it, neod asks about that one
													made?.app === app.id
														? setRemoving(app)
														: void act("Not removed", () => removeApp(app.id))
												}
											>
												Remove
											</Button>
										</div>
									</li>
								))
							)}
						</ul>
					</Card>
					{cloudflare}
					<Card
						className="so-card"
						title={<h2 className="so-h">For the app’s settings</h2>}
						subtitle="An app asks for these when you set it up. Many need only the first one."
					>
						<div className="so-form">
							<CopyBox
								label="Issuer"
								what="issuer"
								text={status.issuer as string}
							/>
							<CopyBox
								label="Sign-in address"
								what="sign-in address"
								text={status.authorizeUrl as string}
							/>
							<CopyBox
								label="Token address"
								what="token address"
								text={status.tokenUrl as string}
							/>
							<CopyBox
								label="Keys address"
								what="keys address"
								text={status.keysUrl as string}
							/>
						</div>
					</Card>
					<p className="gs-note">
						{STOPS_NEW} {STILL_THERE}
					</p>
				</>
			) : null}
			{/* with the page down, what neod made at Cloudflare can still be removed */}
			{online ? null : cloudflare}

			{removing && made ? (
				<RemoveAppDialog
					name={removing.name}
					method={made}
					onClose={() => setRemoving(undefined)}
					remove={async (fate) => {
						// first what needs the password: closing that step changes nothing
						await removeApp(removing.id, await settle(fate, !!made.held));
					}}
				/>
			) : null}
			{asking?.what === "publish" ? (
				<PublishDialog
					base={status.base ?? ""}
					onClose={close}
					publish={async (label) => {
						await retry(
							() => trpcClient.signInProvider.publish.mutate({ label }),
							{
								summary: [
									`The sign-in page can be reached from the Internet at https://${label}.${status.base}.`,
								],
							},
						);
						await done("The sign-in page is online");
					}}
				/>
			) : null}
			{asking?.what === "cloudflare" ? (
				<CloudflareDialog
					onClose={close}
					add={async (team) => {
						const made = await retry(
							() =>
								trpcClient.signInProvider.clientAddCloudflare.mutate({ team }),
							{ summary: ["Cloudflare Access may ask neod who somebody is."] },
						);
						close();
						setSecret({
							name: "Cloudflare Access",
							note: CLOUDFLARE_FORM,
							...made,
						});
						void reload();
					}}
				/>
			) : null}
			{asking?.what === "app" ? (
				<AppDialog
					onClose={close}
					add={async (input) => {
						const made = await retry(
							() => trpcClient.signInProvider.clientAdd.mutate(input),
							{
								summary: [
									`${input.name} may ask neod who somebody is. Only you may use it for now.`,
								],
							},
						);
						close();
						setSecret({ name: input.name, ...made });
						void reload();
					}}
				/>
			) : null}
			{asked ? (
				<WhoDialog
					app={asked}
					guests={people}
					onClose={close}
					save={async ({ added, removed }) => {
						// what needs the password comes first: closing that step changes nothing
						if (added.length > 0) {
							const names = people
								.filter((g) => added.includes(g.id))
								.map((g) => g.displayName)
								.join(", ");
							await retry(
								() =>
									trpcClient.signInProvider.clientGive.mutate({
										id: asked.id,
										persons: added,
									}),
								{ summary: [`${names} may use it as well.`] },
							);
						}
						for (const person of removed)
							await trpcClient.signInProvider.clientTake.mutate({
								id: asked.id,
								person,
							});
						await done("Saved");
					}}
				/>
			) : null}
			{asking?.what === "key" ? (
				<KeyDialog
					panel={status.panel}
					onClose={close}
					add={async (name) => {
						try {
							await addOutsidePasskey(name, () =>
								retry(
									() => trpcClient.signInProvider.ownerPasskeyOptions.mutate(),
									{
										summary: [
											"This passkey signs you in on the public sign-in page.",
										],
									},
								),
							);
						} catch (cause) {
							if (cause instanceof ConfirmCancelledError) throw cause;
							throw new Error(passkeyErrorText(cause));
						}
						await done("Passkey added");
					}}
				/>
			) : null}
			{asking?.what === "down" ? (
				<TakeDownDialog
					apps={status.apps.length}
					name={status.name as string}
					mayBeByHand={hasCloudflare && method?.state !== "not-set-up"}
					method={made}
					onClose={close}
					takeDown={async (fate) => {
						const kept = await settle(fate, !!made?.held);
						await trpcClient.signInProvider.unpublish.mutate();
						await done(
							kept.stays
								? "The sign-in page is down. The login method stays at Cloudflare."
								: "The sign-in page is down",
							kept.why,
						);
					}}
				/>
			) : null}
			{secret ? (
				<SecretDialog
					{...secret}
					issuer={status.issuer}
					onClose={() => setSecret(undefined)}
				/>
			) : null}
		</>
	);
}
