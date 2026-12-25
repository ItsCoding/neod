import {
	CF_METHOD_RIGHT_ALLOWS,
	CF_METHOD_RIGHT_LACKS,
	CF_METHOD_RIGHT_LINE,
	CF_METHOD_RIGHT_MISSING,
	type CfMethodStatus,
	type CfSecretDoubt,
	cfSecretDoubt,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { Ask, CopyBox } from "./dialogs";
import {
	type Fate,
	inTheWay,
	MethodFate,
	Names,
	useApplications,
	useFate,
} from "./method-fate";
import { CLOUDFLARE_FORM, dropsAdded, HELD_WARNING } from "./model";
import { type Outside, outsideKey } from "./queries";

const takeOver = (held: boolean) => (held ? { takeOver: true } : {});

/**
 * Removes the login method neod made; the password step is part of it. `orKeep`: the app or the page is going anyway, so
 * the answer may say that it stays.
 */
export function useRemoveAtCloudflare() {
	const retry = useRetryAfterConfirm();
	return (held: boolean, orKeep = false) =>
		retry(
			() =>
				trpcClient.signInProvider.cloudflareRemove.mutate({
					...takeOver(held),
					...(orKeep ? { orKeep } : {}),
				}),
			{
				summary: [
					"neod removes its login method from your Cloudflare account.",
				],
			},
		);
}

/** What the window decided, carried out for the login method. Resolves to whether it stays, and why neod kept it. */
export function useSettleMethod() {
	const remove = useRemoveAtCloudflare();
	return async (
		fate: Fate,
		held: boolean,
	): Promise<{ stays: boolean; why?: string }> => {
		if (fate !== "remove") return { stays: fate === "stays" };
		const answer = await remove(held, true);
		return answer.removed
			? { stays: false }
			: { stays: true, why: answer.reason ?? undefined };
	};
}

function SetUpDialog({
	app,
	onClose,
	done,
}: {
	app: string;
	onClose: () => void;
	done: () => Promise<void>;
}) {
	const retry = useRetryAfterConfirm();
	const apps = useApplications();
	const [seen, setSeen] = useState(false);
	const found = apps.data;
	const needsYes = !!found && (found.accepting.length > 0 || !found.complete);
	return (
		<Ask
			title="Set it up at Cloudflare"
			subtitle="neod adds itself to your account as a login method (OpenID Connect)."
			icon="shield"
			size="md"
			action="Set it up"
			disabled={!found || (needsYes && !seen)}
			onClose={onClose}
			go={async () => {
				if (!found) return;
				try {
					await retry(
						() =>
							trpcClient.signInProvider.cloudflareSetUp.mutate({
								id: app,
								seen: found.accepting.map((a) => a.id),
								partial: !found.complete,
							}),
						{
							summary: [
								"neod adds a login method to your Cloudflare account and gives it this app’s secret.",
							],
						},
					);
				} catch (cause) {
					// the list may be why: look again, and ask again
					if (!(cause instanceof ConfirmCancelledError)) {
						setSeen(false);
						void apps.refetch();
					}
					throw cause;
				}
				await done();
			}}
		>
			{apps.isPending ? (
				<p className="so-p" role="status">
					Reading your applications from Cloudflare…
				</p>
			) : null}
			{apps.error ? (
				<Banner kind="error">{errorText(apps.error)}</Banner>
			) : null}
			{found?.accepting.length ? (
				<div className="so-box">
					<p className="so-p">
						These applications accept every login method, so they accept this
						one at once. neod does not change them. To keep it out of one,
						choose that one’s login methods at Cloudflare first.
					</p>
					<Names apps={found.accepting} />
				</div>
			) : found?.complete ? (
				<p className="so-p">No application accepts every login method.</p>
			) : null}
			{found && !found.complete ? (
				<Banner kind="warn">
					neod could not read all your applications. There may be more that
					accept every login method.
				</Banner>
			) : null}
			{needsYes ? (
				<Checkbox
					label="They may accept it"
					checked={seen}
					onChange={(event) => setSeen(event.currentTarget.checked)}
				/>
			) : null}
			<p className="so-p">{CF_METHOD_RIGHT_LINE}</p>
			<details className="so-hand">
				<summary>What this right allows</summary>
				<p className="so-p">{CF_METHOD_RIGHT_ALLOWS}</p>
			</details>
		</Ask>
	);
}

// Not a `ConfirmDialog`: its message is one paragraph, and this window lists applications and says why it cannot.
function RemoveMethod({
	held,
	onClose,
	done,
}: {
	held: boolean;
	onClose: () => void;
	done: () => Promise<void>;
}) {
	const remove = useRemoveAtCloudflare();
	const apps = useApplications();
	const [sure, setSure] = useState(false);
	const blocked = inTheWay(apps);
	const others = apps.data?.naming.filter(
		(app) => !apps.data.only.some((o) => o.id === app.id),
	);
	return (
		<Ask
			title="Remove from Cloudflare?"
			icon="alert-triangle"
			tone="bad"
			action="Remove from Cloudflare"
			danger
			disabled={apps.isPending || !!blocked || (held && !sure)}
			onClose={onClose}
			go={async () => {
				await remove(held);
				await done();
			}}
		>
			<p className="so-p">
				Nobody can sign in at Cloudflare with neod after this. The app and its
				secret stay in neod.
			</p>
			{apps.isPending ? (
				<p className="so-p" role="status">
					Reading your applications from Cloudflare…
				</p>
			) : null}
			{blocked ? (
				<Banner kind="warn" title="neod cannot remove it now">
					{blocked.reason}
					<Names apps={blocked.apps} />
				</Banner>
			) : others?.length ? (
				<div className="so-box">
					<p className="so-p">
						These applications offer it beside other methods. They keep those.
					</p>
					<Names apps={others} />
				</div>
			) : null}
			{held && !blocked ? (
				<Checkbox
					label="Remove it from here"
					desc={HELD_WARNING}
					checked={sure}
					onChange={(event) => setSure(event.currentTarget.checked)}
				/>
			) : null}
		</Ask>
	);
}

/** What neod loses track of, and what becomes of a new secret Cloudflare has not confirmed. */
function ForgetDialog({
	method,
	forget,
	onClose,
}: {
	method: CfMethodStatus;
	forget: () => Promise<void>;
	onClose: () => void;
}) {
	return (
		<Ask
			title="Let neod forget the login method?"
			icon="alert-triangle"
			tone="bad"
			action="Forget it"
			onClose={onClose}
			go={forget}
		>
			<p className="so-p">
				{method.state === "unknown" ? "neod could not read Cloudflare. " : ""}
				Cloudflare is not changed, so the login method may stay there. neod can
				no longer change or remove it.
			</p>
			<p className="so-p">
				Afterwards the name of the sign-in page
				{method.keeps.length ? ` (${method.keeps.join(", ")})` : ""} is free.
				Remove the login method at Cloudflare first.
			</p>
			{method.unsure ? (
				<p className="so-p">
					neod does not know which secret Cloudflare has. It keeps only the old
					one, so signing in may fail: make a new secret afterwards and put it
					into Cloudflare by hand.
				</p>
			) : method.waiting ? (
				<p className="so-p">
					The new secret that Cloudflare does not have is thrown away; the one
					in use stays. If that one may be known to somebody else, make another
					one afterwards and put it into Cloudflare by hand.
				</p>
			) : null}
		</Ask>
	);
}

/** A window, so that what Cloudflare refuses can be read whole. */
function RepairDialog({
	held,
	added,
	repair,
	onClose,
}: {
	held: boolean;
	added: string[];
	repair: () => Promise<void>;
	onClose: () => void;
}) {
	const [sure, setSure] = useState(false);
	return (
		<Ask
			title={held ? "Repair it for this neod?" : "Repair at Cloudflare"}
			icon={held ? "alert-triangle" : "refresh"}
			tone={held ? "bad" : undefined}
			action="Repair"
			disabled={held && !sure}
			onClose={onClose}
			go={repair}
		>
			<p className="so-p">
				neod puts its values and this app’s secret into the login method at
				Cloudflare.
			</p>
			{added.length ? <p className="so-p">{dropsAdded(added)}</p> : null}
			{held ? (
				<Checkbox
					label="Point it at this neod"
					desc={HELD_WARNING}
					checked={sure}
					onChange={(event) => setSure(event.currentTarget.checked)}
				/>
			) : null}
		</Ask>
	);
}

/** Removing the app "Cloudflare" while neod's login method for it is there. */
export function RemoveAppDialog({
	name,
	method,
	remove,
	onClose,
}: {
	name: string;
	method: CfMethodStatus;
	/** The app goes; `fate` says what becomes of the login method. */
	remove: (fate: Fate) => Promise<void>;
	onClose: () => void;
}) {
	const held = !!method.held;
	const [too, setToo] = useState(!held);
	const fate = useFate(method);
	return (
		<Ask
			title={`Remove ${name}?`}
			icon="alert-triangle"
			tone="bad"
			action="Remove"
			danger
			disabled={too && fate.pending}
			onClose={onClose}
			go={() => remove(fate.stays ? "stays" : too ? "remove" : "keep")}
		>
			<p className="so-p">
				Its secret stops working, so nobody can sign in there with neod any
				more.
			</p>
			<MethodFate {...fate} held={held} too={too} setToo={setToo} />
		</Ask>
	);
}

interface Said {
	kind: "warn" | "error";
	title: string;
	text: ReactNode;
}

/** What the card's buttons are now, so that its words name none that is not there. */
interface Buttons {
	/** There is a Repair button. */
	repairs: boolean;
	/** The button that finishes what is unfinished, as it is labelled; null where there is none. */
	finish: string | null;
	/** That button repairs or sets up: it does that itself. */
	sends: boolean;
	/** It is off while the sign-in page is not online. */
	waitsForPage: boolean;
}

/** What is said of a new secret Cloudflare has not confirmed, with the button that is there. */
function doubt(
	unsure: CfSecretDoubt,
	{ finish, sends, waitsForPage }: Buttons,
): string {
	if (sends && !waitsForPage) return cfSecretDoubt(unsure, finish);
	const known = cfSecretDoubt(unsure, null);
	if (waitsForPage)
		return `${known} Put the sign-in page online, then press ${finish}.`;
	return finish ? `${known} Press ${finish}.` : known;
}

/** What needs the owner's eye, one notice each. */
function notices(method: CfMethodStatus, buttons: Buttons): Said[] {
	const said: Said[] = [];
	const { repairs } = buttons;
	const warn = (title: string, text: ReactNode) =>
		said.push({ kind: "warn", title, text });
	if (method.held === "restore")
		warn(
			"neod was restored",
			"It changes nothing at Cloudflare until you say so.",
		);
	if (method.held === "other-server")
		warn(
			"Made on another server",
			"This is a copy of its database, or the server was set up anew. neod changes nothing at Cloudflare until you say so.",
		);
	if (method.unsure)
		said.push({
			kind: "error",
			title: "New secret not confirmed",
			text: (
				<>
					{doubt(method.unsure, buttons)} If the old one may be known to
					somebody else, remove the app.
				</>
			),
		});
	else if (method.waiting)
		said.push({
			kind: "error",
			title: "Cloudflare does not have the new secret yet",
			text: (
				<>
					The old one stays in use.{" "}
					{!repairs && method.problem === CF_METHOD_RIGHT_MISSING
						? CF_METHOD_RIGHT_LACKS
						: method.problem}{" "}
					If the old one may be known to somebody else, remove the app.
				</>
			),
		});
	if (method.byNeod && method.state === "by-hand")
		warn(
			"neod cannot tell whether it made this one",
			"It asked Cloudflare for a login method and did not hear back, and the one there differs. Delete it at Cloudflare, or let neod forget it.",
		);
	if (method.orphan)
		warn(
			"The app it was made for is removed",
			"The login method is still at Cloudflare.",
		);
	switch (method.state) {
		case "changed":
			warn(
				"Changed at Cloudflare",
				`${method.fields.join(", ")}.${repairs ? " Repair puts neod’s values back." : ""}`,
			);
			break;
		case "gone":
			warn(
				"Gone at Cloudflare",
				"The login method neod made is not there any more.",
			);
			break;
		case "not-ours":
			warn(
				"Changed at Cloudflare",
				"Its app ID is not neod’s any more, so neod leaves it alone.",
			);
			break;
		case "other-account":
			warn(
				"In another Cloudflare account",
				"neod made it in another account than its key’s. It changes nothing there.",
			);
			break;
		case "unfinished":
			warn(
				"Not finished",
				"neod asked Cloudflare to make it and did not hear back.",
			);
			break;
		case "unknown":
			warn("Could not read Cloudflare", method.problem);
			break;
	}
	return said;
}

/** The one line that says where things stand, when no notice says it already. */
function line(method: CfMethodStatus, repairs: boolean): string | null {
	switch (method.state) {
		case "not-set-up":
			return method.byNeod
				? "Not set up. neod asked Cloudflare for one before, and none is there."
				: "Not set up. neod can add it to your Cloudflare account, so that you don’t have to fill in Cloudflare’s form.";
		case "ready":
			return repairs
				? `Set up by neod, as “${method.name}”. A secret changed by hand at Cloudflare cannot be seen from here: Repair puts neod’s back.`
				: `Set up by neod, as “${method.name}”.`;
		case "by-hand":
			// where neod asked for one itself, a notice says that it cannot tell
			return method.byNeod ? null : "Set up by hand. neod leaves it as it is.";
		default:
			return null;
	}
}

export function CloudflareMethod({
	status,
	method,
	retryRead,
	leftOver,
}: {
	status: Outside;
	method: CfMethodStatus;
	retryRead: () => void;
	/** The sign-in is switched off and its page is down: what is left can only be taken away. */
	leftOver?: boolean;
}) {
	const client = useQueryClient();
	const retry = useRetryAfterConfirm();
	const toast = useToast();
	const [asking, setAsking] = useState<
		"set-up" | "remove" | "repair" | "forget"
	>();
	const [busy, setBusy] = useState(false);
	const close = () => setAsking(undefined);
	const done = async (text: string) => {
		await client.invalidateQueries({ queryKey: outsideKey });
		close();
		toast(text, { kind: "success" });
	};
	const online = status.name !== null;
	const held = method.held !== null;
	const { state, byNeod, orphan } = method;

	const repair = async () => {
		await retry(
			() => trpcClient.signInProvider.cloudflareRepair.mutate(takeOver(held)),
			{
				summary: [
					"neod puts its values and this app’s secret back into the login method at Cloudflare.",
					...(method.added.length ? [dropsAdded(method.added)] : []),
				],
			},
		);
		await done("Cloudflare has neod’s values");
	};
	/** From a plain button, where a failure is said in a toast. */
	const act = async (failed: string, call: () => Promise<void>) => {
		setBusy(true);
		try {
			await call();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast(failed, { kind: "error", sub: errorText(cause) });
			void client.invalidateQueries({ queryKey: outsideKey });
		} finally {
			setBusy(false);
		}
	};

	const canSetUp =
		!orphan &&
		!leftOver &&
		(state === "not-set-up" || state === "gone" || state === "unfinished");
	const canRepair =
		byNeod &&
		!orphan &&
		!leftOver &&
		(state === "ready" || state === "changed");
	const canRemove =
		byNeod &&
		(state === "ready" || state === "changed" || state === "unfinished");
	const canForget =
		byNeod &&
		(held ||
			state === "gone" ||
			state === "not-ours" ||
			state === "other-account" ||
			state === "by-hand" ||
			state === "unknown" ||
			// asked for and never made: only the note is left, and it can keep a new secret from being made
			state === "not-set-up");
	const forget = async () => {
		await retry(() => trpcClient.signInProvider.cloudflareForget.mutate(), {
			summary: ["neod forgets its login method. Cloudflare is not changed."],
		});
		await done("neod forgot it. Cloudflare is as it was.");
	};
	const app = status.apps.find((a) => a.id === method.app);
	const setUpLabel =
		state === "not-set-up" ? "Set it up at Cloudflare" : "Set it up again";
	const sends = canRepair || canSetUp;
	const buttons: Buttons = {
		repairs: canRepair,
		finish: canRepair
			? "Repair"
			: canSetUp
				? setUpLabel
				: state === "unknown"
					? "Try again"
					: canRemove
						? "Remove from Cloudflare"
						: canForget
							? "Let neod forget it"
							: null,
		sends,
		waitsForPage: sends && !online,
	};
	const text = line(method, canRepair);

	return (
		<Card
			className="so-card"
			title={<h2 className="so-h">Cloudflare’s login method</h2>}
			subtitle="Cloudflare Access asks neod who somebody is through it."
		>
			<div className="so-form">
				{notices(method, buttons).map((said) => (
					<Banner key={said.title} kind={said.kind} title={said.title}>
						{said.text}
					</Banner>
				))}
				{text ? <p className="so-p">{text}</p> : null}
				<div className="so-acts">
					{canSetUp ? (
						<Button
							size="sm"
							variant="primary"
							icon="shield"
							disabled={!online}
							onClick={() => setAsking("set-up")}
						>
							{setUpLabel}
						</Button>
					) : null}
					{canRepair ? (
						<Button
							size="sm"
							icon="refresh"
							disabled={!online}
							onClick={() => setAsking("repair")}
						>
							Repair
						</Button>
					) : null}
					{state === "unknown" ? (
						<Button size="sm" icon="refresh" onClick={retryRead}>
							Try again
						</Button>
					) : null}
					{canRemove ? (
						<Button size="sm" onClick={() => setAsking("remove")}>
							Remove from Cloudflare
						</Button>
					) : null}
					{canForget ? (
						<Button
							size="sm"
							disabled={busy}
							onClick={() =>
								// what is gone there loses nothing by being forgotten; anything else is said first
								(state === "gone" || state === "not-set-up") &&
								!method.waiting &&
								!method.unsure
									? void act("Not forgotten", forget)
									: setAsking("forget")
							}
						>
							Let neod forget it
						</Button>
					) : null}
				</div>
				{canSetUp && !online ? (
					<p className="so-p">Put the sign-in page online first.</p>
				) : null}
				{!byNeod && app && online ? (
					<details className="so-hand">
						<summary>Do it by hand</summary>
						<div className="so-form">
							<p className="so-p">
								In Cloudflare, add an OpenID Connect login method with these
								values. New secret shows the secret once. {CLOUDFLARE_FORM}
							</p>
							<CopyBox label="App ID" what="the app ID" text={app.id} />
							<CopyBox
								label="Auth URL"
								what="the Auth URL"
								text={status.authorizeUrl as string}
							/>
							<CopyBox
								label="Token URL"
								what="the Token URL"
								text={status.tokenUrl as string}
							/>
							<CopyBox
								label="Certificate URL"
								what="the Certificate URL"
								text={status.keysUrl as string}
							/>
						</div>
					</details>
				) : null}
			</div>
			{asking === "set-up" && method.app ? (
				<SetUpDialog
					app={method.app}
					onClose={close}
					done={() => done("Cloudflare has the login method")}
				/>
			) : null}
			{asking === "remove" ? (
				<RemoveMethod
					held={held}
					onClose={close}
					done={() => done("Removed from Cloudflare")}
				/>
			) : null}
			{asking === "repair" ? (
				<RepairDialog
					held={held}
					added={method.added}
					onClose={close}
					repair={repair}
				/>
			) : null}
			{asking === "forget" ? (
				<ForgetDialog method={method} onClose={close} forget={forget} />
			) : null}
		</Card>
	);
}
