import type {
	HostnameTestResult,
	HostnameUpdateInput,
	PublicHostname,
} from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, CopyField, Switch } from "@/components/ui/fields";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { useGuests } from "@/features/settings/guests/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { findDirectPort, showDirectPort } from "./model";
import { useAppLogin, useSignInList } from "./queries";
import { useWidening } from "./widening";
import "./app-access.css";

/** Whose public name it is: the two have procedures of their own. */
type Kind = "stack" | "machine";

/** The two calls, by whose name it is. The dialog reads nothing of what a change answers: the page reads its list again. */
const calls = (kind: Kind) => ({
	update: (input: HostnameUpdateInput): Promise<unknown> =>
		kind === "stack"
			? trpcClient.stacks.publishing.hostnames.update.mutate(input)
			: trpcClient.machines.hostnames.update.mutate(input),
	test: (id: string): Promise<HostnameTestResult> =>
		kind === "stack"
			? trpcClient.stacks.publishing.hostnames.test.mutate({ id })
			: trpcClient.machines.hostnames.test.mutate({ id }),
});

/** The server's words where it cannot see what else reaches an app and asks for the owner's own (`app-login/public-tell.ts`). */
const ASKS_FOR_WORD = "confirm that only neod reaches it";

const CLOUDFLARE_ACCESS = "https://one.dash.cloudflare.com/";

/**
 * Who gets in at the public names behind Cloudflare Access: there Cloudflare decides, and neod checks its pass. One line
 * per name, with the switch that tells the app who signed in behind it. Nothing while sign-in to apps is off.
 */
export function PublicSignInCard({
	kind,
	hostnames,
	refresh,
}: {
	kind: Kind;
	hostnames: PublicHostname[];
	refresh: () => void;
}) {
	const appLogin = useAppLogin();
	const [openId, setOpenId] = useState<string | null>(null);
	const root = useRef<HTMLDivElement>(null);
	const names = hostnames.filter((h) => h.access.mode === "access");
	if (!appLogin || names.length === 0) return null;
	const open = names.find((h) => h.id === openId);
	return (
		<div className="al-block" ref={root}>
			<Card
				title={
					<span className="row g8">
						<Icon name="shield" size="sm" />
						Who gets in at public addresses
					</span>
				}
				subtitle="Behind Cloudflare Access, Cloudflare decides who gets in and neod checks its pass on every request."
			>
				<ul className="al-names">
					{names.map((h) => (
						<li key={h.id}>
							<div className="al-names-main">
								<b className="mono">{h.hostname}</b>
								<div className="al-badges">
									<span className="badge badge-info">
										Behind Cloudflare Access
									</span>
									{h.tellApp ? (
										<span className="badge badge-outline">App learns who</span>
									) : null}
									{h.held ? (
										<span className="badge badge-warn">Not opened</span>
									) : null}
								</div>
							</div>
							<Button
								size="sm"
								aria-label={`Who gets in at ${h.hostname}`}
								onClick={() => setOpenId(h.id)}
							>
								Who gets in
							</Button>
						</li>
					))}
				</ul>
			</Card>
			{open ? (
				<PublicSignInDialog
					kind={kind}
					h={open}
					refresh={refresh}
					page={root.current}
					onClose={() => setOpenId(null)}
				/>
			) : null}
		</div>
	);
}

function PublicSignInDialog({
	kind,
	h,
	refresh,
	page,
	onClose,
}: {
	kind: Kind;
	h: PublicHostname;
	refresh: () => void;
	page: Element | null;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Who gets in"
			subtitle={`${h.hostname} · Public, through Cloudflare`}
			icon="shield"
			size="md"
			phone="full"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<div className="al-tab">
				<Banner
					kind="info"
					title="Behind Cloudflare Access"
					action={
						<Button size="sm" icon="external-link" asChild>
							<a
								href={CLOUDFLARE_ACCESS}
								target="_blank"
								rel="noopener noreferrer"
							>
								Open Cloudflare
							</a>
						</Button>
					}
				>
					Who gets in here is decided in your Cloudflare Access policy, not in
					neod. neod checks Cloudflare’s pass on every request.
				</Banner>
				<Facts />
				<Tell
					kind={kind}
					h={h}
					refresh={refresh}
					page={page}
					onClose={onClose}
				/>
				<Check kind={kind} h={h} refresh={refresh} />
			</div>
		</Dialog>
	);
}

function Fact({
	icon,
	title,
	children,
}: {
	icon: IconName;
	title: string;
	children: string;
}) {
	return (
		<div className="al-fact">
			<Icon name={icon} size="sm" />
			<span>
				{title}
				<small>{children}</small>
			</span>
		</div>
	);
}

function Facts() {
	const guests = useGuests().data ?? [];
	const blocked = guests
		.filter((g) => g.state === "off" || g.state === "removed")
		.map((g) => g.email);
	return (
		<div className="al-block">
			<h3 className="al-h3">
				What neod does with the people Cloudflare lets in
			</h3>
			<div className="al-box">
				<div className="al-facts">
					<Fact icon="users" title="You or a guest, known by e-mail">
						The app can be told who it is (in the group “external” too).
					</Fact>
					<Fact icon="globe" title="An e-mail neod does not know">
						Let in. An app that is told who signed in sees them marked as
						“external”.
					</Fact>
					<Fact icon="ban" title="Switched off or removed in neod">
						{blocked.length
							? `Blocked by e-mail. Now: ${blocked.join(", ")}.`
							: "Blocked by e-mail, even if Cloudflare lets them in."}
					</Fact>
				</div>
			</div>
		</div>
	);
}

/** "Tell the app who signed in" at a public name, with what stands in its way. */
function Tell({
	kind,
	h,
	refresh,
	page,
	onClose,
}: {
	kind: Kind;
	h: PublicHostname;
	refresh: () => void;
	page: Element | null;
	onClose: () => void;
}) {
	const widening = useWidening();
	const keysUrl = useSignInList()?.keysUrl ?? null;
	const guest = useGuests().data?.[0];
	const [word, setWord] = useState(false);
	const change = useMutation({
		mutationFn: ({ on, confirm }: { on: boolean; confirm?: boolean }) =>
			widening(
				(extra) =>
					calls(kind).update({
						id: h.id,
						tellApp: on,
						...(confirm ? { confirmNoOtherWay: true } : {}),
						...extra,
					}),
				on
					? undefined
					: {
							summary: [
								`The app at ${h.hostname} is no longer told who signed in.`,
								"An app that was told may then take a visitor without a name for its owner.",
							],
						},
			),
		onSuccess: refresh,
	});
	const refused =
		change.isError && !(change.error instanceof ConfirmCancelledError)
			? errorText(change.error, "The change did not go through. Try again.")
			: null;
	const asksForWord =
		h.held === "unconfirmed" || (refused?.includes(ASKS_FOR_WORD) ?? false);
	const directPort = h.held === "direct-port" && kind === "stack";
	return (
		<div className="al-block">
			<div className="al-box">
				<Switch
					label="Tell the app who signed in"
					desc="For apps that can take the signed-in person from neod."
					checked={h.tellApp === true}
					disabled={change.isPending}
					onChange={(e) => change.mutate({ on: e.target.checked })}
				/>
			</div>
			{h.held === "direct-port" ? (
				<div className="al-gap-l">
					<Banner
						kind="error"
						title="neod does not open the app at this address"
						action={
							directPort && findDirectPort(page) ? (
								<Button
									size="sm"
									onClick={() => {
										const target = findDirectPort(page);
										onClose();
										// after the dialog has given the focus back to what opened it
										if (target) setTimeout(() => showDirectPort(target), 50);
									}}
								>
									Show the direct port
								</Button>
							) : undefined
						}
					>
						The app also has a direct port. Anyone on your network can open it
						there and claim to be someone else. Remove the direct port first.
					</Banner>
				</div>
			) : null}
			{asksForWord ? (
				<div className="al-gap-l">
					<Banner kind="warn" title="neod can’t know who else reaches the app">
						neod does not see what else reaches it. Whoever gets there without
						neod can claim to be someone else.
						{h.held ? " Until then neod does not open it at this address." : ""}
						<span className="al-tick">
							<Checkbox
								label={`I have checked that the app at ${h.hostname} is reachable only through this address`}
								checked={word}
								onChange={(e) => setWord(e.target.checked)}
							/>
						</span>
						<span className="al-tick">
							<Button
								size="sm"
								variant="primary"
								disabled={!word || change.isPending}
								onClick={() => change.mutate({ on: true, confirm: true })}
							>
								Tell the app
							</Button>
						</span>
					</Banner>
				</div>
			) : refused ? (
				<div className="al-gap-l">
					<Banner kind="error" title="Not changed">
						{refused}
					</Banner>
				</div>
			) : null}
			{h.tellApp ? (
				<div className="al-box al-gap-l">
					<div>
						<p className="al-note">What the app gets, for example:</p>
						<dl className="al-kv al-gap-l">
							<dt>E-mail</dt>
							<dd>{guest?.email ?? "robin@example.com"}</dd>
							<dt>Short name</dt>
							<dd>{guest?.shortName ?? "robin"}</dd>
							<dt>Group</dt>
							<dd>external (also for you and your guests)</dd>
							<dt>Signed pass</dt>
							<dd>
								A proof from neod that the app can check. It works for this app
								only, for a few minutes.
							</dd>
						</dl>
					</div>
					{keysUrl && h.clientId ? (
						<details className="al-fold">
							<summary>
								For people building an app
								<span className="al-chev">
									<Icon name="chevron-right" size="sm" />
								</span>
							</summary>
							<div>
								<p className="al-note">Address of the public keys</p>
								<CopyField
									value={keysUrl}
									label="the address of the public keys"
								/>
								<p className="al-note al-gap-l">This app’s id</p>
								<CopyField value={h.clientId} label="the app id" />
							</div>
						</details>
					) : null}
				</div>
			) : null}
		</div>
	);
}

type Report = {
	kind: "success" | "warn" | "error";
	title: string;
	message: string;
	got: string;
};

/** What the answer to a visitor without a sign-in says. Only what was asked and answered. */
function reportOf(r: HostnameTestResult): Report {
	if (r.accessSignIn)
		return {
			kind: "success",
			title: "Good",
			message: "A visitor who is not signed in gets nothing of the app.",
			got: "Cloudflare’s sign-in page. Nothing reaches neod before it.",
		};
	if (r.status === null)
		return {
			kind: "warn",
			title: "Not checked",
			message: "neod could not ask the address.",
			got: r.error ?? "could not connect",
		};
	const got = `Answered ${r.status}, not with Cloudflare’s sign-in page.`;
	return r.status === 401 || r.status === 403
		? {
				kind: "warn",
				title: "Refused",
				message:
					"The address refused the visitor, in another way than expected.",
				got,
			}
		: {
				kind: "error",
				title: "Not behind Cloudflare’s sign-in",
				message: "Look at the Access application of this name in Cloudflare.",
				got,
			};
}

const MARK = {
	success: ["ok", "check"],
	warn: ["warn", "alert-triangle"],
	error: ["bad", "x"],
} as const;

function Check({
	kind,
	h,
	refresh,
}: {
	kind: Kind;
	h: PublicHostname;
	refresh: () => void;
}) {
	const check = useMutation({
		mutationFn: () => calls(kind).test(h.id),
		onSuccess: refresh,
	});
	const report = check.data ? reportOf(check.data) : null;
	return (
		<div className="al-block">
			<div className="al-checkrow">
				<Button
					size="sm"
					icon="shield"
					loading={check.isPending}
					disabled={check.isPending}
					onClick={() => check.mutate()}
				>
					{report ? "Check again" : "Check"}
				</Button>
				<span className="al-note">
					Shows what a visitor who is not signed in gets.
				</span>
			</div>
			{check.isError ? (
				<div className="al-gap-l">
					<Banner kind="error" title="Not checked">
						{errorText(check.error, "The check did not run. Try again.")}
					</Banner>
				</div>
			) : null}
			{report && !check.isPending ? (
				<div className="al-gap-l">
					<Banner kind={report.kind} title={report.title}>
						{report.message}
					</Banner>
					<ul className="al-box al-checks al-gap-l">
						<li className="al-check">
							<span className={`al-${MARK[report.kind][0]}`}>
								<Icon name={MARK[report.kind][1]} size="sm" />
							</span>
							<span>
								https://{h.hostname}
								<small>{report.got}</small>
							</span>
						</li>
					</ul>
				</div>
			) : null}
		</div>
	);
}
