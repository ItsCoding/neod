import type { InternalName } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import { Tabs } from "@/components/ui/tabs";
import { signInListKey, useAppLogin } from "@/features/app-access/queries";
import { SignInPanel } from "@/features/app-access/SignInPanel";
import { useSignInDraft } from "@/features/app-access/useSignInDraft";
import { useWidening } from "@/features/app-access/widening";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { refreshPublishing } from "@/features/docker/tunnel";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";
import { type ServiceTarget, targetValue } from "./targets";

const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** The value of the target choice that stands for "a service and a port typed here". */
const OTHER = "*";

export const ACCESS_OPTIONS = [
	{ value: "any", label: "Any (Tailscale and LAN devices)" },
	{ value: "lan", label: "LAN only" },
	{ value: "tailnet", label: "Tailscale only" },
	{ value: "cidrs", label: "Custom networks…" },
];

/** Who may open an internal name, as a sentence. */
export function accessText(access: InternalName["access"]): string {
	if (access.kind === "cidrs") return access.cidrs.join(", ");
	return (
		ACCESS_OPTIONS.find((o) => o.value === access.kind)?.label ?? access.kind
	);
}

/**
 * The label suggested for a new internal name: the stack's name for the first one, `<stack>-<service>` after it. Made
 * into a DNS label (lower case, other characters replaced by hyphens).
 */
export function suggestLabel(...parts: string[]): string {
	return parts
		.join("-")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

type Props = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	stackName: string;
	/** The ports the stack's services declare (`ports` or `expose`): the choices of the target. */
	targets: ServiceTarget[];
	/**
	 * The services that can be published (those with an address of their own). The compose file need not name the port an
	 * image listens on, so any of them can be given a port by hand.
	 */
	services?: string[];
	/** The label of a new name (ignored when editing). */
	suggest?: string;
	/** The neo desktop is available: the "Only through the neo desktop" switch is shown and sent. */
	desktop: boolean;
	edit?: InternalName;
};

/**
 * Add or edit an internal name of a stack: the `.lab` name the gateway serves on the private network, the service and port
 * it forwards to, who may open it and (with the desktop on) whether only the neo desktop may. With sign-in for apps, a
 * name that is served has a second tab for it.
 */
export function InternalNameDialog({
	open,
	onOpenChange,
	stackName,
	targets,
	services = [],
	suggest = "",
	desktop,
	edit,
}: Props) {
	const appLogin = useAppLogin();
	const routeId = appLogin && edit?.enabled ? edit.routeId : null;
	const draft = useSignInDraft(routeId);
	/** The sign-in of the name, where it has one to set. */
	const sign = routeId ? draft : undefined;
	const queryClient = useQueryClient();
	const [tab, setTab] = useState("address");
	const widening = useWidening();
	const [label, setLabel] = useState(edit?.label ?? suggest);
	const [target, setTarget] = useState(
		edit
			? `${edit.service}:${edit.port}`
			: targets[0]
				? targetValue(targets[0])
				: services.length > 0
					? OTHER
					: "",
	);
	// a port the compose file does not name: chosen by hand (the only way when the file names none)
	const [otherService, setOtherService] = useState(services[0] ?? "");
	const [otherPort, setOtherPort] = useState("");
	const [kind, setKind] = useState<string>(edit?.access.kind ?? "any");
	const [cidrs, setCidrs] = useState(
		edit?.access.kind === "cidrs" ? edit.access.cidrs.join(", ") : "",
	);
	const [desktopOnly, setDesktopOnly] = useState(edit?.auth === "neo");
	// sign-in with neod is not one of the two choices of the switch: a save of such a name sends neither
	const signIn = edit?.auth === "login";
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const labelError =
		label === "" || LABEL_RE.test(label)
			? undefined
			: "Use only a-z, 0-9 and hyphens (no dots or spaces).";
	const cidrList = cidrs.split(/[\s,]+/).filter(Boolean);
	const byHand = target === OTHER;
	const handPort = Number(otherPort);
	const handOk =
		otherService !== "" &&
		/^\d+$/.test(otherPort) &&
		handPort >= 1 &&
		handPort <= 65535;
	const ready =
		label !== "" &&
		!labelError &&
		target !== "" &&
		(!byHand || handOk) &&
		(kind !== "cidrs" || cidrList.length > 0);
	// the target of a name that the compose file no longer publishes stays selectable, so the dialog shows what is stored
	const options: { value: string; label: string; disabled?: boolean }[] =
		targets.map((t) => ({
			value: targetValue(t),
			label: `${t.service} : ${t.port}`,
		}));
	if (target !== "" && !byHand && !options.some((o) => o.value === target))
		options.push({ value: target, label: target.split(":").join(" : ") });
	if (services.length > 0)
		options.push({ value: OTHER, label: "Another port…" });
	if (options.length === 0)
		options.push({
			value: "",
			label: "No service can be published",
			disabled: true,
		});

	/** Something on the address tab differs from the stored name. */
	const addressChanged =
		!edit ||
		label !== edit.label ||
		(byHand
			? `${otherService}:${handPort}` !== `${edit.service}:${edit.port}`
			: target !== `${edit.service}:${edit.port}`) ||
		kind !== edit.access.kind ||
		(edit.access.kind === "cidrs" &&
			cidrList.join() !== edit.access.cidrs.join());

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!ready || busy || sign?.needsTick) return;
		const at = target.lastIndexOf(":");
		const service = byHand ? otherService : target.slice(0, at);
		const port = byHand ? handPort : Number(target.slice(at + 1));
		const access =
			kind === "cidrs"
				? { kind: "cidrs" as const, cidrs: cidrList }
				: { kind: kind as "any" | "lan" | "tailnet" };
		const auth: "neo" | "none" = desktopOnly ? "neo" : "none";
		setBusy(true);
		setError(undefined);
		try {
			// the sign-in first: nothing of the address is saved unless that went through
			if (sign) {
				const result = await sign.save();
				if (result !== "saved" && result !== "unchanged") {
					setTab("signin");
					return;
				}
			}
			if (edit) {
				if (!sign || addressChanged)
					await widening((extra) =>
						trpcClient.stacks.publishing.updateInternal.mutate({
							...extra,
							name: stackName,
							id: edit.id,
							label,
							service,
							port,
							access,
							// with sign-in for apps, who may open it is only ever set on its own tab; else the stored
							// choice stays without the switch (no desktop, or a name that asks for sign-in)
							...(desktop && !signIn && !appLogin ? { auth } : {}),
						}),
					);
			} else {
				await widening((extra) =>
					trpcClient.stacks.publishing.addInternal.mutate({
						...extra,
						name: stackName,
						label,
						service,
						port,
						access,
						auth: desktop ? auth : "none",
					}),
				);
			}
			void refreshPublishing(queryClient, { stack: stackName });
			void queryClient.invalidateQueries({ queryKey: signInListKey });
			onOpenChange(false);
		} catch (cause) {
			// the owner's own cancel is no error: the dialog stays as it was
			if (cause instanceof ConfirmCancelledError) return;
			setError(messageOf(cause, "The name could not be saved."));
			setTab("address");
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title={edit ? `Edit ${edit.label}` : "Add internal name"}
			subtitle="Private network · the gateway serves it over HTTPS"
			icon="lock"
			size="md"
			phone="full"
			footer={
				<>
					{sign?.needsTick ? (
						<span className="muted mr-auto" style={{ fontSize: 12 }}>
							Tick the box to save
						</span>
					) : null}
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button
						variant="primary"
						type="submit"
						form="internal-name-form"
						disabled={!ready || busy || sign?.needsTick}
						loading={busy}
					>
						{edit ? "Save changes" : "Add name"}
					</Button>
				</>
			}
		>
			{sign ? (
				<Tabs
					label="Name settings"
					className="mb-4"
					items={[
						{ id: "address", label: "Address" },
						{ id: "signin", label: "Sign-in" },
					]}
					value={tab}
					onValueChange={setTab}
				/>
			) : null}
			{sign && tab === "signin" ? (
				<SignInPanel sign={sign} onClose={() => onOpenChange(false)} />
			) : null}
			{/* kept while the other tab shows: the Save button submits it from there too */}
			<form
				id="internal-name-form"
				className="stack-16"
				hidden={Boolean(sign) && tab !== "address"}
				onSubmit={submit}
			>
				<Field
					label="Name"
					htmlFor="in-label"
					error={labelError}
					help="The gateway serves this name on the private network."
				>
					<Input
						id="in-label"
						mono
						value={label}
						placeholder="app"
						invalid={Boolean(labelError)}
						onChange={(e) => setLabel(e.target.value.toLowerCase())}
					/>
				</Field>
				<Field
					label="Service"
					htmlFor="in-target"
					help="The ports this stack's compose file names. The gateway reaches them over the internal network."
				>
					<Select
						id="in-target"
						value={target}
						options={options}
						onChange={(e) => setTarget(e.target.value)}
					/>
				</Field>
				{byHand ? (
					<>
						<Field
							label="Container"
							htmlFor="in-other-service"
							help="A service that shares another's network cannot be chosen: name the one it shares."
						>
							<Select
								id="in-other-service"
								value={otherService}
								options={services}
								onChange={(e) => setOtherService(e.target.value)}
							/>
						</Field>
						<Field
							label="Port"
							htmlFor="in-other-port"
							help="The port the app listens on inside the container."
						>
							<Input
								id="in-other-port"
								mono
								inputMode="numeric"
								value={otherPort}
								placeholder="3000"
								onChange={(e) => setOtherPort(e.target.value)}
							/>
						</Field>
					</>
				) : null}
				<Field label="Allowed networks" htmlFor="in-access">
					<Select
						id="in-access"
						value={kind}
						options={ACCESS_OPTIONS}
						onChange={(e) => setKind(e.target.value)}
					/>
				</Field>
				{kind === "cidrs" ? (
					<Field
						label="Networks"
						htmlFor="in-cidrs"
						help="CIDR ranges, separated by commas."
					>
						<Input
							id="in-cidrs"
							mono
							value={cidrs}
							placeholder="192.168.1.0/24, 100.64.0.0/10"
							onChange={(e) => setCidrs(e.target.value)}
						/>
					</Field>
				) : null}
				{appLogin && edit ? (
					// who may open it is on the sign-in tab, which a name without a route does not have
					sign ? null : (
						<p className="muted" style={{ margin: 0, fontSize: 13 }}>
							{edit.enabled
								? "Deploy the stack to set its sign-in."
								: "Switch the name on to set its sign-in."}
						</p>
					)
				) : signIn ? (
					<p className="muted" style={{ margin: 0, fontSize: 13 }}>
						This address asks for sign-in with neod.
					</p>
				) : desktop ? (
					<Switch
						label="Only through the neod desktop"
						desc="The gateway lets a request through only for a signed-in neod desktop, WebSockets included."
						checked={desktopOnly}
						onChange={(e) => setDesktopOnly(e.target.checked)}
					/>
				) : null}
				{appLogin && !edit ? (
					<p className="muted" style={{ margin: 0, fontSize: 13 }}>
						You can choose how visitors sign in once the name exists.
					</p>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not save">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
