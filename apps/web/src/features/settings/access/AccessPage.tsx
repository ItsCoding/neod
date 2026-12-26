import {
	APP_IDS,
	APP_LABELS,
	type AppId,
	CODE_LEVEL_GONE,
	type Level,
	MAX_EXTRA_LAN,
	NETWORK_LABELS,
	NETWORKS,
	type Network,
	type Policy,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { accessMineKey, accessPolicyKey } from "@/features/access/keys";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { PASSKEYS_QUERY_KEY } from "../PasskeysCard";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";
import "./access.css";
import { ApprovalsUpdateNote, NoPushWarning } from "./ApprovalsNotices";
import { AtAGlance } from "./AtAGlance";
import {
	changesOf,
	type Draft,
	LEVEL_LABELS,
	policyOf,
	rebase,
	warningsOf,
} from "./changes";
import { isNetworkRange } from "./cidr";
import { Presets } from "./Presets";
import { SignInBlock, signInValid } from "./SignInBlock";

/** The owner has read that the 2FA code level is gone (shown once, until dismissed). */
const CODE_GONE_KEY = "neo-access-code-level-gone";
const codeGoneSeen = () => {
	try {
		return localStorage.getItem(CODE_GONE_KEY) === "1";
	} catch {
		return false;
	}
};

/** What each app covers, in a line under its name (the spec's table). */
const COVERS: Record<AppId, string> = {
	hostTerminal: "Terminal sessions on this host and in containers",
	shells:
		"Shells in machines and in an app's dev container, the machine console, VS Code",
	files: "Browsing, downloading and changing files",
	docker: "Stacks, containers, images, volumes",
	machines: "Virtual machines, ISOs, snapshots",
	publishing:
		"Names and who may open them, desktop-only, web addresses, tunnel, DNS",
	settings:
		"Settings, this policy, API tokens, keys, updates, backups, storage",
	activity: "Activity, metrics, processes, disk",
	network: "Network devices, speed test, network flows, connectivity",
	notes: "Notes and their files",
	drop: "Drop in the panel",
	media: "Media server tools, such as the TV versions of Jellyfin",
	assistant: "Assistant chats and runs",
	serviceApps: "The apps that only the desktop opens",
	memory: "Conversations from your computers, stored and searched",
};

const LEVEL_ORDER: readonly Level[] = ["hidden", "view", "full"];

const draftOf = (policy: Policy): Draft => ({
	levels: structuredClone(policy.levels),
	extraLan: [...policy.extraLan],
	signin: structuredClone(policy.signin),
});

const sameDraft = (a: Draft, b: Draft) =>
	JSON.stringify(policyOf(a)) === JSON.stringify(policyOf(b));

/**
 * Settings > Access by network: what each app allows from the LAN, Tailscale and the Internet. The server decides everything
 * (what a network may do, what a save may take away); this page only edits the table and shows the server's sentence when a
 * save is refused. One save for the whole page (the sticky footer, which counts the unsaved changes); the password confirm that
 * follows lists them. Read only while Settings is view only from this network.
 */
export function AccessPage() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const policy = useQuery({
		queryKey: accessPolicyKey,
		queryFn: () => trpcClient.access.policy.query(),
	});
	const mine = useQuery({
		queryKey: accessMineKey,
		queryFn: () => trpcClient.access.mine.query(),
	});
	// Whether a passkey works for the RP ID decides if "Passkey only" can be chosen (the server refuses it otherwise).
	const passkeyList = useQuery({
		queryKey: PASSKEYS_QUERY_KEY,
		queryFn: () => trpcClient.passkeys.list.query(),
	});
	const passkeyFacts = {
		working: passkeyList.data?.passkeys.some((p) => p.works) ?? false,
		rpId: passkeyList.data?.rpId ?? null,
		passwordless: passkeyList.data?.account.passwordless ?? false,
	};
	// `since`: the stored policy when the first edit was made. `base`: the one the form was last edited on. Another window can
	// change the stored one under an open edit; the edits then go on top of it, and the page says what changed.
	const [draft, setDraft] = useState<{
		since: Draft;
		base: Draft;
		form: Draft;
	} | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const [goneSeen, setGoneSeen] = useState(codeGoneSeen);

	let body: ReactNode;
	if (policy.isLoadingError || mine.isLoadingError) {
		body = (
			<Banner kind="error" title="Could not load the network policy">
				{errorText(policy.error ?? mine.error)}
			</Banner>
		);
	} else if (!policy.data || !mine.data) {
		body = <Skeleton kind="rows" lines={4} />;
	} else {
		const { network, lanCidr } = policy.data;
		const stored = draftOf(policy.data.policy);
		const form = draft ? rebase(draft.base, draft.form, stored) : stored;
		const elsewhere = draft ? changesOf(draft.since, stored) : [];
		const dirty = draft !== null && !sameDraft(form, stored);
		const valid = signInValid(form.signin);
		const changes = changesOf(stored, form);
		const warnings = warningsOf(form);
		const settingsLevel = mine.data.levels.settings;
		const editable = settingsLevel === "full";

		const edit = (next: Draft) => {
			setError(undefined);
			setDraft({ since: draft?.since ?? stored, base: stored, form: next });
		};
		const setLevel = (app: AppId, net: Network, level: Level) => {
			const next = draftOf(policyOf(form));
			next.levels[app][net] = level;
			edit(next);
		};
		const setSignIn = (signin: Policy["signin"]) =>
			edit({ levels: form.levels, extraLan: form.extraLan, signin });
		const dismissGone = () => {
			try {
				localStorage.setItem(CODE_GONE_KEY, "1");
			} catch {
				// Private mode: the notice may come back on the next visit.
			}
			setGoneSeen(true);
		};
		const setRange = (index: number, text: string) =>
			edit({
				levels: form.levels,
				signin: form.signin,
				extraLan: form.extraLan.map((r, i) => (i === index ? text : r)),
			});

		const save = async () => {
			setSaving(true);
			setError(undefined);
			try {
				// A critical call: the confirm dialog opens and the save runs once more after a good password and code.
				// The dialog lists what the password is for.
				await retryAfterConfirm(
					() =>
						trpcClient.access.save.mutate({
							policy: policyOf(form),
							// what the list of changes was made against: the server refuses if it stores another by now
							base: policyOf(stored),
						}),
					{ summary: changes },
				);
				setDraft(null);
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: accessPolicyKey }),
					queryClient.invalidateQueries({ queryKey: accessMineKey }),
				]);
				toast("Access by network saved", { kind: "success" });
			} catch (cause) {
				// Changed elsewhere: read it again. The edits go on top, and the new list waits for another Save.
				if (neoCode(cause) === "CONFLICT")
					await Promise.all([
						queryClient.invalidateQueries({ queryKey: accessPolicyKey }),
						queryClient.invalidateQueries({ queryKey: accessMineKey }),
					]);
				if (!(cause instanceof ConfirmCancelledError))
					setError(errorText(cause));
			} finally {
				setSaving(false);
			}
		};

		body = (
			<>
				<p className="acc-now">
					{`This browser counts as ${NETWORK_LABELS[network]} (${mine.data.ip})`}
				</p>
				{editable ? null : (
					<Banner kind="info" title="This page is read only">
						Settings is {settingsLevel === "hidden" ? "hidden" : "view only"}{" "}
						from {NETWORK_LABELS[network]}: change the policy from a network
						that allows it.
					</Banner>
				)}
				{policy.data.hadCodeCells && !goneSeen ? (
					<Banner
						kind="info"
						title={CODE_LEVEL_GONE}
						action={
							<Button size="sm" onClick={dismissGone}>
								Got it
							</Button>
						}
					/>
				) : null}
				<ApprovalsUpdateNote editable={editable} />
				<Presets
					policy={form}
					network={network}
					editable={editable && !saving}
					onPick={edit}
				/>
				<AtAGlance policy={form} passkeyWorks={passkeyFacts.working} />
				<section className="set-lg">
					<SectionHead
						title="Sign-in"
						desc="What each network asks for before it lets a browser in. A stricter rule applies to sessions that are already open."
					/>
					<SignInBlock
						rules={form.signin}
						disabled={!editable || saving}
						onChange={setSignIn}
						passkeys={passkeyFacts}
					/>
				</section>
				<NoPushWarning rules={form.signin} />
				{warnings.map((line) => (
					<Banner key={line} kind="warn" title="Check this combination">
						{line}
					</Banner>
				))}
				<section className="set-lg">
					<SectionHead
						title="Apps"
						desc="A level per app and network: hidden, view only or full. The server checks it with every call. Browsers get in once sign-in is on for a network; API tokens follow the levels either way."
					/>
					<div className="acc-view">
						<p>
							View only is for looking: nothing of the app can be changed, and a
							stack's compose texts, hooks and file differences, the values of
							variables and build arguments, the commands of quick starts and of
							other servers' backups, login links, terminal screens and
							downloads of machine disks, exports, volume files, backups and
							Memory's export take full access. Signing in, approving a new
							browser and your desktop layout go by their own rules.
						</p>
						<p>
							Files goes by its own level. It opens this server as the login
							user sees it, and the folders of stacks, disk images and shares,
							so whoever may look at Files can read what stands in them, compose
							files and whole disks among it. The Files tabs of stacks and image
							projects go by it too. Where Terminals and consoles is not hidden,
							Files also opens the files inside machines and saved servers.
						</p>
						<p>
							Logs, the running processes with their command lines, notes,
							Assistant chats and Memory are readable at view only, with
							whatever they contain.
						</p>
					</div>
				</section>
				<div className="acc-head" aria-hidden="true">
					<span>App</span>
					{NETWORKS.map((net) => (
						<span key={net}>{NETWORK_LABELS[net]}</span>
					))}
				</div>
				{APP_IDS.map((app) => (
					<div key={app} className="acc-row">
						<div className="acc-app">
							<b>{APP_LABELS[app]}</b>
							<span>{COVERS[app]}</span>
						</div>
						{NETWORKS.map((net) => (
							<div key={net} className="acc-cell">
								<span className="acc-net" aria-hidden="true">
									{NETWORK_LABELS[net]}
								</span>
								{app === "settings" && net === "lan" ? (
									<span className="acc-locked">
										Full
										<small>Always full on your LAN</small>
									</span>
								) : (
									<Select
										aria-label={`${APP_LABELS[app]} on ${NETWORK_LABELS[net]}`}
										value={form.levels[app][net]}
										disabled={!editable || saving}
										options={LEVEL_ORDER.map((level) => ({
											value: level,
											label: LEVEL_LABELS[level],
										}))}
										onChange={(event) =>
											setLevel(app, net, event.target.value as Level)
										}
									/>
								)}
							</div>
						))}
					</div>
				))}

				<section className="set-lg">
					<SectionHead
						title="Extra LAN ranges"
						desc={`Addresses that count as your LAN besides this host's own network${lanCidr ? ` (${lanCidr})` : ""}, for example a VPN or a second subnet. Up to ${MAX_EXTRA_LAN}.`}
					/>
					<div className="acc-ranges">
						{form.extraLan.map((range, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: the list is a plain array of typed text, edited in place
							<div key={index} className="acc-range">
								<Field
									error={
										range.trim() !== "" && !isNetworkRange(range.trim())
											? "That is not a network like 10.9.0.0/16 or fd00::/64."
											: undefined
									}
								>
									<Input
										mono
										aria-label={`Extra LAN range ${index + 1}`}
										placeholder="10.9.0.0/16"
										value={range}
										disabled={!editable || saving}
										onChange={(event) => setRange(index, event.target.value)}
									/>
								</Field>
								{editable ? (
									<Button
										icon="trash"
										aria-label={`Remove range ${index + 1}`}
										onClick={() =>
											edit({
												levels: form.levels,
												signin: form.signin,
												extraLan: form.extraLan.filter((_, i) => i !== index),
											})
										}
									/>
								) : null}
							</div>
						))}
						{editable ? (
							<div>
								<Button
									icon="plus"
									disabled={form.extraLan.length >= MAX_EXTRA_LAN}
									onClick={() =>
										edit({
											levels: form.levels,
											signin: form.signin,
											extraLan: [...form.extraLan, ""],
										})
									}
								>
									Add range
								</Button>
							</div>
						) : null}
					</div>
				</section>

				{elsewhere.length > 0 ? (
					<div className="acc-elsewhere">
						<Banner
							kind="warn"
							title="This policy was changed elsewhere"
							action={
								// with own edits left, Save or Discard ends it; without them nothing else would
								dirty ? undefined : (
									<Button
										size="sm"
										onClick={() => {
											setError(undefined);
											setDraft(null);
										}}
									>
										Dismiss
									</Button>
								)
							}
						>
							{dirty
								? "Your own edits are on top of it. Changed meanwhile:"
								: "Changed meanwhile:"}
							<ul aria-label="Changed elsewhere">
								{elsewhere.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</Banner>
					</div>
				) : null}

				{dirty && changes.length > 0 ? (
					<section className="acc-changes" aria-labelledby="acc-changes-h">
						<h2 id="acc-changes-h">What Save will change</h2>
						<ul>
							{changes.map((line) => (
								<li key={line}>{line}</li>
							))}
						</ul>
					</section>
				) : null}

				{/* a refused save with nothing left to save: the notice above says it, without asking for a Save */}
				{error && (dirty || elsewhere.length === 0) ? (
					<Banner kind="error" title="Not saved">
						{error}
					</Banner>
				) : null}
				{editable ? (
					<FormFooter
						dirtyCount={dirty ? Math.max(1, changes.length) : 0}
						saving={saving}
						disabledReason={
							valid ? undefined : "Fix the numbers marked above first."
						}
						onSave={() => void save()}
						onDiscard={() => {
							setError(undefined);
							setDraft(null);
						}}
					/>
				) : null}
			</>
		);
	}

	return (
		<div className="set">
			<SettingsHead
				current="access"
				subtitle="What each app allows from your LAN, Tailscale and the Internet."
			/>
			<div className="set-sections">
				<section>{body}</section>
			</div>
		</div>
	);
}
