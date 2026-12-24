import {
	classifyUrl,
	type DesktopApp,
	type DesktopAppCheckResult,
	type DesktopAppRouteInput,
	type IconRef,
	type OpenIn,
	type UrlContext,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	Checkbox,
	Field,
	Input,
	RadioCards,
	Select,
} from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { AddressBadges } from "@/features/app-access/AddressBadges";
import { useAppLogin, useSignInList } from "@/features/app-access/queries";
import { SignInDialog } from "@/features/app-access/SignInDialog";
import { useWidening } from "@/features/app-access/widening";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { servicesKey, useServiceFeatures } from "@/features/services/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import {
	describeCheck,
	describeUrl,
	labelProblem,
	slugLabel,
} from "./app-dialog-model";
import { iconOf } from "./app-registry";
import { candidatesKey, customAppsKey } from "./apps-api";
import { IconPicker, OpenInField } from "./CustomizeDialog";
import { LIMITS } from "./placement";

/** The access choices the dialog offers (a list of networks is for the Publishing tab). */
type SimpleAccess = "any" | "lan" | "tailnet";

const messageOf = (error: unknown) =>
	errorText(error, "That did not work. Try again.");

const ACCESS: { value: SimpleAccess; label: string }[] = [
	{ value: "any", label: "Any network that reaches neod" },
	{ value: "lan", label: "Home network only" },
	{ value: "tailnet", label: "Tailscale only" },
];

const defaultLabel = (stack: string) =>
	slugLabel(stack.replace(/_/g, "-")) || "app";

/**
 * "Make available in the desktop" for stack services that listen on a web port but have no internal address
 * (spec 9.5): the same call as the Publishing tab, with `auth: "neo"`, so the same guards apply as there.
 */
function Candidates() {
	const widening = useWidening();
	const toast = useToast();
	const client = useQueryClient();
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const query = useQuery({
		queryKey: candidatesKey,
		queryFn: () => trpcClient.desktop.sources.list.query({ candidates: true }),
		staleTime: 30_000,
	});
	const list = query.data?.candidates ?? [];
	if (list.length === 0) return null;

	async function make(c: (typeof list)[number]) {
		const key = `${c.stack}/${c.service}`;
		setBusy(key);
		setError(null);
		try {
			await widening((extra) =>
				trpcClient.stacks.publishing.addInternal.mutate({
					...extra,
					name: c.stack,
					label: defaultLabel(c.stack),
					service: c.service,
					port: c.port,
					access: { kind: "any" },
					auth: "neo",
				}),
			);
			toast(`${c.stack} is available in the desktop`, {
				kind: "success",
				sub: "If the stack is running, redeploy it once so the service gets its address.",
			});
			await Promise.all([
				client.invalidateQueries({ queryKey: servicesKey }),
				client.invalidateQueries({ queryKey: candidatesKey }),
			]);
		} catch (cause) {
			setError(
				cause instanceof ConfirmCancelledError
					? "Confirm your password to make this service available."
					: messageOf(cause),
			);
		} finally {
			setBusy(null);
		}
	}

	return (
		<section className="ap-cand" aria-label="From your stacks">
			<h4>From your stacks</h4>
			<p className="muted">
				These services listen on a web port but have no name in the desktop yet.
				The new name asks for your neod login; the service's own port stays
				reachable as before.
			</p>
			<ul>
				{list.map((c) => (
					<li key={`${c.stack}/${c.service}`}>
						<span>
							<b>{c.stack}</b> · {c.service} :{c.port}
						</span>
						<Button
							size="sm"
							loading={busy === `${c.stack}/${c.service}`}
							disabled={busy !== null}
							onClick={() => void make(c)}
						>
							Make available in the desktop
						</Button>
					</li>
				))}
			</ul>
			{error ? (
				<Banner kind="error" title="Not changed">
					{error}
				</Banner>
			) : null}
		</section>
	);
}

/**
 * The "Add app" dialog and, with `app`, its Edit twin (spec 9.5, 9.11). The address is classified as it is typed with the
 * shared classifier (the same one that decides, again, what opening the app does). A device on the home network can be
 * routed through neo: the server resolves the name once, checks the target and shows where it would point before anything
 * is saved; that check and the save need a signed-in session, so the confirm dialog opens first when it is older.
 */
export function AppDialog({
	app,
	url: context,
	onClose,
	onSaved,
	openIn: initialOpenIn = "window",
}: {
	/** The app to edit; null adds one. */
	app: DesktopApp | null;
	url: UrlContext;
	onClose: () => void;
	onSaved: (app: DesktopApp, pin: boolean, openIn: OpenIn) => void;
	/** Where the app starts now (the preference of its ref); a new app starts in a window. */
	openIn?: OpenIn;
}) {
	const retry = useRetryAfterConfirm();
	const widening = useWidening();
	const client = useQueryClient();
	const serviceFeatures = useServiceFeatures();
	const [title, setTitle] = useState(app?.title ?? "");
	const [address, setAddress] = useState(app?.url ?? "");
	const [icon, setIcon] = useState(iconOf(app?.icon, "globe"));
	// The app's own icon is the default (milestone AI). A stored built-in icon, the globe included, is the owner's choice
	// (migration 0022 turned the old default globe into the favicon marker), so the box starts off exactly then.
	const [ownIcon, setOwnIcon] = useState(
		app?.icon.kind !== "builtin" || iconOf(app.icon, "globe") !== app.icon.name,
	);
	const [pin, setPin] = useState(app === null);
	const [openIn, setOpenIn] = useState<OpenIn>(initialOpenIn);
	const [routed, setRouted] = useState(app ? app.route !== null : true);
	const [label, setLabel] = useState(app?.route?.label ?? "");
	const [labelTouched, setLabelTouched] = useState(app?.route != null);
	// an address with `login` is sent back as it is: it is not taken off the sign-in here
	const signIn = app?.route?.auth === "login";
	const [auth, setAuth] = useState<DesktopAppRouteInput["auth"]>(
		app?.route?.auth ?? "neo",
	);
	const [access, setAccess] = useState<SimpleAccess>(
		app?.route && app.route.access.kind !== "cidrs"
			? app.route.access.kind
			: "any",
	);
	const [selfSigned, setSelfSigned] = useState(
		app?.route?.tlsInsecure ?? false,
	);
	const [checked, setChecked] = useState<{
		url: string;
		result: DesktopAppCheckResult;
	} | null>(null);
	const [checking, setChecking] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// with sign-in for apps, who may open a saved route is set in its own dialog, not here
	const appLogin = useAppLogin();
	const signInRoute =
		appLogin && app?.route ? app.route.routeId : (null as string | null);
	const signInStored = useSignInList()?.addresses.find(
		(a) => a.id === signInRoute,
	);
	const [signInOpen, setSignInOpen] = useState(false);
	const shownAuth = signInStored?.auth ?? auth;

	const trimmed = address.trim();
	const cls = useMemo(
		() => (trimmed === "" ? null : classifyUrl(trimmed, context)),
		[trimmed, context],
	);
	const note = describeUrl(cls);
	const canRoute = Boolean(note?.routable) && serviceFeatures;
	const wantsRoute = canRoute && routed;
	const taken = useMemo(
		() =>
			new Set(
				context.routes
					.filter((r) => r.routeId !== app?.route?.routeId)
					.map((r) => r.label),
			),
		[context.routes, app],
	);
	const suggested = label === "" && !labelTouched ? slugLabel(title) : label;
	const labelError = wantsRoute ? labelProblem(suggested, taken) : null;
	const verified =
		app?.route && trimmed === app.url
			? true
			: checked !== null && checked.url === trimmed;
	const result = checked && checked.url === trimmed ? checked.result : null;
	const checkNote = result ? describeCheck(result) : null;

	// Only a routed app has an icon of its own to find (neo asks the device through the route): it has the box. A plain link
	// keeps the picker, and "the globe" there means "no choice", so it stays the favicon marker (a later route finds its icon).
	const iconChoice = (): IconRef =>
		(wantsRoute ? ownIcon : icon === "globe")
			? { kind: "favicon" }
			: { kind: "builtin", name: icon };

	const routeInput = (): DesktopAppRouteInput => ({
		label: suggested,
		auth,
		access: { kind: access },
		tlsInsecure: selfSigned,
	});

	const problem = (): string | null => {
		if (title.trim() === "") return "Give the app a name";
		if (trimmed === "") return "Enter an address";
		if (!cls || cls.kind === "refused" || cls.kind === "panel")
			return note?.text ?? "That address cannot be used";
		if (wantsRoute && labelError) return labelError;
		return null;
	};

	async function check() {
		setChecking(true);
		setError(null);
		try {
			const found = await retry(() =>
				trpcClient.desktop.apps.check.mutate({ url: trimmed }),
			);
			setChecked({ url: trimmed, result: found });
		} catch (cause) {
			setChecked(null);
			setError(
				cause instanceof ConfirmCancelledError
					? "Confirm your password to check this address."
					: messageOf(cause),
			);
		} finally {
			setChecking(false);
		}
	}

	async function save() {
		setSaving(true);
		setError(null);
		try {
			const input = wantsRoute ? routeInput() : undefined;
			const saved = await widening(async (extra) => {
				// the sign-in may have been set in its own dialog since this one opened: an earlier choice is never sent back
				const route =
					input && signInRoute
						? {
								...input,
								auth: (
									await trpcClient.network.gateway.route.get.query({
										id: signInRoute,
									})
								).auth,
							}
						: input;
				return app === null
					? trpcClient.desktop.apps.create.mutate({
							...extra,
							title: title.trim(),
							url: trimmed,
							icon: iconChoice(),
							...(route ? { route } : {}),
						})
					: trpcClient.desktop.apps.update.mutate({
							...extra,
							id: app.id,
							title: title.trim(),
							icon: iconChoice(),
							...(trimmed !== app.url ? { url: trimmed } : {}),
							// an object sets or changes the route; null stops routing a routed app; nothing leaves it
							...(route ? { route } : app.route ? { route: null } : {}),
						});
			});
			await Promise.all([
				client.invalidateQueries({ queryKey: customAppsKey }),
				client.invalidateQueries({ queryKey: servicesKey }),
			]);
			onSaved(saved, pin, wantsRoute ? openIn : "window");
			onClose();
		} catch (cause) {
			setError(
				cause instanceof ConfirmCancelledError
					? "Confirm your password to route this address through neod."
					: messageOf(cause),
			);
		} finally {
			setSaving(false);
		}
	}

	const blocked = problem();
	const needsCheck = wantsRoute && !verified;
	/** This save would take the address away, or point it somewhere else. */
	const movesRoute =
		Boolean(app?.route) && (!wantsRoute || trimmed !== app?.url);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={app ? `Edit ${app.title}` : "Add app"}
			subtitle={
				app
					? undefined
					: "A shortcut to a website or a device. Routed devices open inside the desktop."
			}
			size="lg"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					{needsCheck ? (
						<Button
							variant="primary"
							loading={checking}
							disabled={blocked !== null}
							onClick={() => void check()}
						>
							Check address
						</Button>
					) : (
						<Button
							variant="primary"
							loading={saving}
							disabled={blocked !== null}
							onClick={() => void save()}
						>
							{app ? "Save" : "Add app"}
						</Button>
					)}
				</>
			}
		>
			<div className="ap-form">
				<Field label="Name" htmlFor="ap-title">
					<Input
						id="ap-title"
						value={title}
						maxLength={LIMITS.appTitle}
						placeholder="Home Assistant"
						onChange={(event) => setTitle(event.target.value)}
					/>
				</Field>
				<Field
					label="Address"
					htmlFor="ap-url"
					error={note?.tone === "bad" ? note.text : undefined}
					help={note && note.tone !== "bad" ? note.text : undefined}
				>
					<Input
						id="ap-url"
						value={address}
						maxLength={2048}
						placeholder="http://192.168.1.50:8123"
						inputMode="url"
						invalid={note?.tone === "bad"}
						onChange={(event) => setAddress(event.target.value)}
					/>
				</Field>
				<Field label="Icon">
					{wantsRoute ? (
						<Checkbox
							label="Use the app's own icon"
							desc="neod asks the device for its icon through the route. The globe shows until it has one."
							checked={ownIcon}
							onChange={(event) => setOwnIcon(event.target.checked)}
						/>
					) : null}
					{wantsRoute && ownIcon ? null : (
						<IconPicker value={icon} onChange={setIcon} />
					)}
				</Field>

				{canRoute ? (
					<fieldset className="ap-route">
						<legend>How should it open?</legend>
						<RadioCards
							name="ap-how"
							value={routed ? "route" : "tab"}
							onValueChange={(value) => setRouted(value === "route")}
							options={[
								{
									value: "route",
									title: "Route through neod",
									desc: "Opens inside the desktop, at its own name under your zone.",
									icon: "monitor",
								},
								{
									value: "tab",
									title: "Open in a browser tab",
									desc: "Plain shortcut. neod does not touch the device.",
									icon: "external-link",
								},
							]}
						/>
						{routed ? (
							<>
								<Field
									label="Name of the address"
									htmlFor="ap-label"
									error={labelError ?? undefined}
									help={
										labelError
											? undefined
											: `https://${suggested || "name"}.${context.zone ?? "lab.example"}`
									}
								>
									<Input
										id="ap-label"
										mono
										value={suggested}
										maxLength={63}
										onChange={(event) => {
											setLabelTouched(true);
											setLabel(event.target.value.toLowerCase());
										}}
									/>
								</Field>
								<OpenInField value={openIn} onChange={setOpenIn} />
								{signInRoute ? (
									<div className="field">
										<span className="label">Who may open it</span>
										<AddressBadges routeId={signInRoute} />
										<div>
											<Button size="sm" onClick={() => setSignInOpen(true)}>
												Sign-in settings
											</Button>
										</div>
										<SignInDialog
											routeId={signInRoute}
											open={signInOpen}
											onOpenChange={setSignInOpen}
										/>
									</div>
								) : (
									<Field
										label="Who may open it"
										htmlFor="ap-auth"
										help={
											signIn
												? "Visitors sign in with neod. This is not changed here."
												: "“Only through the neod desktop” makes the gateway ask neod about every request. The device stays reachable at its own address on your network either way."
										}
									>
										<Select
											id="ap-auth"
											value={auth}
											disabled={signIn}
											options={[
												...(signIn
													? [{ value: "login", label: "Sign in with neod" }]
													: []),
												{
													value: "neo",
													label: "Only through the neod desktop",
												},
												{
													value: "none",
													label: "Anyone who can reach the address",
												},
											]}
											onChange={(event) =>
												setAuth(event.target.value === "none" ? "none" : "neo")
											}
										/>
									</Field>
								)}
								{shownAuth === "none" ? (
									<Field label="From which networks" htmlFor="ap-access">
										<Select
											id="ap-access"
											value={access}
											options={ACCESS}
											onChange={(event) =>
												setAccess(event.target.value as SimpleAccess)
											}
										/>
									</Field>
								) : null}
								{/^https:/i.test(trimmed) ? (
									<Checkbox
										label="Accept a self-signed certificate"
										desc="For devices with their own certificate. neod then does not verify who the device is."
										checked={selfSigned}
										onChange={(event) => setSelfSigned(event.target.checked)}
									/>
								) : null}
								{checkNote ? (
									<Banner kind={checkNote.tone === "ok" ? "success" : "warn"}>
										{checkNote.text}
										{checkNote.suggestSelfSigned && !selfSigned ? (
											<>
												{" "}
												<button
													type="button"
													className="dw-link"
													onClick={() => setSelfSigned(true)}
												>
													Accept it
												</button>
											</>
										) : null}
									</Banner>
								) : (
									<p className="muted">
										Check the address first: neod looks up the name once, makes
										sure it is a device on your home network and shows where the
										route would point.
									</p>
								)}
							</>
						) : null}
					</fieldset>
				) : null}

				{app === null ? (
					<Checkbox
						label="Pin to the Dock"
						checked={pin}
						onChange={(event) => setPin(event.target.checked)}
					/>
				) : null}
				{error ? (
					<Banner kind="error" title="Not saved">
						{error}
					</Banner>
				) : null}
				{/* the server does not take an address off its sign-in by the way; the way on is on this dialog */}
				{error && signInStored?.auth === "login" && movesRoute ? (
					<p className="muted">
						To do that, first choose “No sign-in at neod” under Sign-in
						settings.
					</p>
				) : null}
				{app === null && serviceFeatures ? <Candidates /> : null}
			</div>
		</Dialog>
	);
}
