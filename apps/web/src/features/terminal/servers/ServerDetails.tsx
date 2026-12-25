import {
	type BoxColor,
	SshServerAddress,
	type SshServerKeep,
	SshServerName,
	SshServerPort,
	type SshServerUpdateInput,
	SshServerUser,
	type SshServerView,
} from "@neo/shared";
import { type FormEvent, useState } from "react";
import { ColourField } from "@/components/ColourField";
import { DONE, type GoState } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";
import { useVsCodeFeature } from "../vscode";
import { ClaudeSection } from "./ClaudeSection";
import { HostKeySection } from "./HostKeySection";
import { useRefreshServers } from "./queries";
import { RemoveServerDialog } from "./RemoveServerDialog";
import { SignInSection } from "./SignInSection";
import { serverState } from "./server-state";
import { VsCodeSection } from "./VsCodeSection";
import { addressOf } from "./words";

const fieldsOf = (server: SshServerView) => ({
	name: server.name,
	colour: server.colour as BoxColor,
	group: server.group ?? "",
	address: server.address,
	port: String(server.port),
	user: server.user,
	jumpId: server.jumpId ?? "",
	keep: server.keep as SshServerKeep,
});
type Fields = ReturnType<typeof fieldsOf>;

/** What neod forgets when these changes are saved, in the words of design section 6; null when nothing. */
function clearedBy(server: SshServerView, fields: Fields): string | null {
	const moved =
		fields.address.trim() !== server.address ||
		Number(fields.port) !== server.port;
	const password =
		server.signIn.kind === "password" && server.signIn.savedAt !== null;
	if (moved && server.hostKey)
		return password
			? `The saved password and the trusted host key of ${server.name} are cleared; check the server again.`
			: `The trusted host key of ${server.name} is cleared; check the server again.`;
	if (password && (moved || fields.user.trim() !== server.user))
		return `The saved password of ${server.name} is cleared.`;
	return null;
}

/** What saving these changes does to the server's running sessions; null when it leaves them alone. */
function endedBy(server: SshServerView, fields: Fields): string | null {
	if (server.sessions === 0) return null;
	// another way there: neod's own shells end, and tmux is looked for where the settings now point
	const reconnects =
		fields.address.trim() !== server.address ||
		Number(fields.port) !== server.port ||
		fields.user.trim() !== server.user ||
		fields.jumpId !== (server.jumpId ?? "");
	const unlisted = server.keep !== "neod" && fields.keep === "neod";
	if (reconnects)
		return `Saving ends the sessions neod keeps itself on ${server.name}. Sessions in tmux keep running on the server${unlisted ? ", but neod no longer lists them" : "; neod stops listing any it does not find with the new settings"}.`;
	return unlisted
		? `Sessions in tmux on ${server.name} keep running there, but neod no longer lists them. Sessions neod keeps itself go on.`
		: null;
}

/** The details of one saved server: its fields, how it signs in, its host key and how its sessions are kept. */
export function ServerDetails({
	server,
	servers,
	now,
	onClose,
	onOpen,
}: {
	server: SshServerView;
	servers: readonly SshServerView[];
	now: number;
	/** With `DONE` once the server is removed: what is typed here goes with it. */
	onClose: (state?: GoState) => void;
	/** Shows the details of another server. */
	onOpen: (id: string) => void;
}) {
	const toast = useToast();
	const refresh = useRefreshServers();
	const [fields, setFields] = useState(() => fieldsOf(server));
	const [problems, setProblems] = useState<
		Partial<Record<keyof Fields, string>>
	>({});
	const [failure, setFailure] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [removing, setRemoving] = useState(false);
	const vscodeOn = useVsCodeFeature();
	const state = serverState(server, servers, now);
	// This server's key changed, as seen by its own last try or by one of a server behind it.
	const met = servers.filter((s) => {
		const other = serverState(s, servers, now);
		return (
			other.condition === "host-key-changed" && other.subject === server.id
		);
	});

	const set = (patch: Partial<Fields>) => {
		setFields((current) => ({ ...current, ...patch }));
		setProblems({});
	};
	const before = fieldsOf(server);
	const dirty = (Object.keys(before) as (keyof Fields)[]).some(
		(key) => before[key] !== fields[key],
	);
	useKeepMounted(dirty);
	const warning = [clearedBy(server, fields), endedBy(server, fields)]
		.filter(Boolean)
		.join(" ");

	const save = async (event: FormEvent) => {
		event.preventDefault();
		const found: Partial<Record<keyof Fields, string>> = {};
		const checks = {
			name: SshServerName.safeParse(fields.name),
			address: SshServerAddress.safeParse(fields.address.trim()),
			port: SshServerPort.safeParse(Number(fields.port)),
			user: SshServerUser.safeParse(fields.user.trim()),
		};
		for (const [key, result] of Object.entries(checks))
			if (!result.success)
				found[key as keyof Fields] = result.error.issues[0]?.message;
		setProblems(found);
		if (Object.keys(found).length > 0) return;
		const patch: SshServerUpdateInput = { id: server.id };
		if (fields.name !== before.name) patch.name = fields.name.trim();
		if (fields.colour !== before.colour) patch.colour = fields.colour;
		if (fields.group !== before.group)
			patch.group = fields.group.trim() || null;
		if (fields.address !== before.address)
			patch.address = fields.address.trim();
		if (fields.port !== before.port) patch.port = Number(fields.port);
		if (fields.user !== before.user) patch.user = fields.user.trim();
		if (fields.jumpId !== before.jumpId) patch.jumpId = fields.jumpId || null;
		if (fields.keep !== before.keep) patch.keep = fields.keep;
		setSaving(true);
		setFailure(undefined);
		try {
			const result = await trpcClient.sshServers.update.mutate(patch);
			toast(`Saved ${result.server.name}`, {
				kind: result.message ? "warn" : "success",
				...(result.message ? { sub: result.message } : {}),
			});
			setFields(fieldsOf(result.server));
			await refresh();
		} catch (error) {
			setFailure(errorText(error));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={server.name}
			subtitle={addressOf(server)}
			icon="server"
			size="md"
			drawer
			phone="full"
			footer={
				<>
					<Button variant="danger" onClick={() => setRemoving(true)}>
						Remove…
					</Button>
					<span className="srv-grow" />
					<Button variant="ghost" onClick={() => onClose()}>
						Close
					</Button>
					<Button
						variant="primary"
						type="submit"
						form="srv-edit"
						loading={saving}
						disabled={saving || !dirty}
					>
						Save
					</Button>
				</>
			}
		>
			{state.text ? (
				<Banner
					kind={state.dot === "warn" ? "warn" : "error"}
					title={state.line}
				>
					{state.text}
				</Banner>
			) : null}
			<SignInSection
				server={server}
				servers={servers}
				state={state}
				onOpen={onOpen}
			/>
			<HostKeySection
				// another server or another trusted key starts the section afresh
				key={server.hostKey?.fingerprint ?? "none"}
				server={server}
				met={met}
			/>
			<ClaudeSection server={server} />
			{vscodeOn ? <VsCodeSection server={server} /> : null}
			<form id="srv-edit" className="srv-sec" onSubmit={save} noValidate>
				<h3>Server</h3>
				{failure ? (
					<Banner kind="error" title="Not saved">
						{failure}
					</Banner>
				) : null}
				<Field label="Name" htmlFor="srv-e-name" error={problems.name}>
					<Input
						id="srv-e-name"
						value={fields.name}
						invalid={!!problems.name}
						onChange={(e) => set({ name: e.target.value })}
					/>
				</Field>
				<ColourField
					value={fields.colour}
					sample={fields.name.trim() || server.name}
					onChange={(colour) => set({ colour })}
				/>
				<div className="srv-row2">
					<Field
						label="Address"
						htmlFor="srv-e-address"
						error={problems.address}
					>
						<Input
							id="srv-e-address"
							mono
							value={fields.address}
							invalid={!!problems.address}
							onChange={(e) => set({ address: e.target.value })}
						/>
					</Field>
					<Field label="Port" htmlFor="srv-e-port" error={problems.port}>
						<Input
							id="srv-e-port"
							mono
							inputMode="numeric"
							value={fields.port}
							invalid={!!problems.port}
							onChange={(e) => set({ port: e.target.value })}
						/>
					</Field>
				</div>
				<div className="srv-row2">
					<Field label="User" htmlFor="srv-e-user" error={problems.user}>
						<Input
							id="srv-e-user"
							mono
							value={fields.user}
							invalid={!!problems.user}
							onChange={(e) => set({ user: e.target.value })}
						/>
					</Field>
					<Field label="Jump host" htmlFor="srv-e-jump">
						<Select
							id="srv-e-jump"
							value={fields.jumpId}
							// a jump host has no jump host of its own
							disabled={server.usedAsJumpBy.length > 0}
							onChange={(e) => set({ jumpId: e.target.value })}
							options={[
								{ value: "", label: "None" },
								...servers
									.filter((s) => s.id !== server.id && s.jumpId === null)
									.map((s) => ({ value: s.id, label: s.name })),
							]}
						/>
					</Field>
				</div>
				<Field label="Group" htmlFor="srv-e-group" optional>
					<Input
						id="srv-e-group"
						maxLength={40}
						value={fields.group}
						onChange={(e) => set({ group: e.target.value })}
					/>
				</Field>
				<Field label="Sessions" htmlFor="srv-e-keep">
					<Select
						id="srv-e-keep"
						value={fields.keep}
						onChange={(e) => set({ keep: e.target.value as SshServerKeep })}
						options={[
							{
								value: "auto",
								label: "Keep sessions in tmux on the server when it has tmux",
							},
							{ value: "neod", label: "Keep sessions in neod" },
						]}
					/>
				</Field>
				{warning ? <Banner kind="warn">{warning}</Banner> : null}
			</form>
			{removing ? (
				<RemoveServerDialog
					server={server}
					servers={servers}
					onClose={() => setRemoving(false)}
					onRemoved={() => onClose(DONE)}
				/>
			) : null}
		</Dialog>
	);
}
