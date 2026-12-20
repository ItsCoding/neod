import type { Registry } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, SecretField } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { registriesKey, useRegistries } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

function RegistryDialog({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [host, setHost] = useState("");
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const added = await retryAfterConfirm(() =>
				trpcClient.docker.registries.add.mutate({
					host: host.trim(),
					username: username.trim(),
					password,
					note: "",
				}),
			);
			// The password is not kept in the browser; the server stores it encrypted and never sends it back.
			setPassword("");
			void queryClient.invalidateQueries({ queryKey: registriesKey });
			toast(`${added.host} added`, { kind: "success" });
			onClose();
		} catch (cause) {
			setError(messageOf(cause, "The registry could not be added."));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Add registry"
			subtitle="Stored encrypted, injected at pull time"
			icon="key"
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={
							busy ||
							host.trim() === "" ||
							username.trim() === "" ||
							password === ""
						}
						onClick={() => void save()}
					>
						Add registry
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field label="Registry host" htmlFor="reg-host">
					<Input
						id="reg-host"
						mono
						value={host}
						placeholder="registry.example.com"
						onChange={(e) => setHost(e.target.value)}
					/>
				</Field>
				<Field label="Username" htmlFor="reg-user">
					<Input
						id="reg-user"
						value={username}
						onChange={(e) => setUsername(e.target.value)}
					/>
				</Field>
				<Field label="Access token" htmlFor="reg-token">
					<SecretField
						id="reg-token"
						label="Access token"
						copy={false}
						value={password}
						placeholder="Personal access token"
						onChange={(e) => setPassword(e.target.value)}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="Could not add">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** Registry logins for private images. The password is write-only: the list shows host and user, never a secret. */
export function RegistriesCard() {
	const registries = useRegistries();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<Registry | null>(null);
	const list = registries.data ?? [];
	const test = async (r: Registry) => {
		try {
			const checked = await trpcClient.docker.registries.test.mutate({
				id: r.id,
			});
			toast(
				checked.lastCheck?.ok
					? `${r.host}: login works`
					: `${r.host}: login failed`,
				{
					kind: checked.lastCheck?.ok ? "success" : "error",
					sub: checked.lastCheck?.error ?? undefined,
				},
			);
			void queryClient.invalidateQueries({ queryKey: registriesKey });
		} catch (error) {
			toast.error(`Could not test the login to ${r.host}`, error);
		}
	};
	return (
		<>
			<Card
				title="Registries"
				subtitle="Credentials used when pulling private images"
				flush
				actions={
					<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
						Add registry
					</Button>
				}
			>
				<div className="list">
					{list.length ? (
						list.map((r) => (
							<div className="lrow" key={r.id}>
								<Tile icon="key" />
								<div className="name-2">
									<b className="mono" style={{ fontSize: 13 }}>
										{r.host}
									</b>
									<span>
										{r.username}
										{r.note ? ` · ${r.note}` : ""}
									</span>
								</div>
								{r.lastCheck ? (
									<Badge kind={r.lastCheck.ok ? "running" : "error"} dot>
										{r.lastCheck.ok ? "Signed in" : "Login failed"}
									</Badge>
								) : null}
								<Button size="sm" variant="ghost" onClick={() => void test(r)}>
									Test
								</Button>
								<Button
									variant="ghost"
									size="sm"
									iconOnly
									icon="trash"
									aria-label={`Remove ${r.host}`}
									onClick={() => setRemoving(r)}
								/>
							</div>
						))
					) : (
						<div className="empty" style={{ padding: 24 }}>
							<p>
								No registries yet. Public images from Docker Hub need no
								credentials.
							</p>
						</div>
					)}
				</div>
			</Card>
			{adding ? <RegistryDialog onClose={() => setAdding(false)} /> : null}
			{removing ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					title={`Remove ${removing.host}?`}
					icon="trash"
					tone="bad"
					size="sm"
					footer={
						<>
							<Button onClick={() => setRemoving(null)}>Cancel</Button>
							<Button
								variant="danger"
								solid
								onClick={() => {
									const r = removing;
									setRemoving(null);
									void retryAfterConfirm(() =>
										trpcClient.docker.registries.remove.mutate({ id: r.id }),
									)
										.then(() => {
											void queryClient.invalidateQueries({
												queryKey: registriesKey,
											});
											toast(`${r.host} removed`, { kind: "success" });
										})
										.catch((e) => toast.error(`Could not remove ${r.host}`, e));
								}}
							>
								Remove
							</Button>
						</>
					}
				>
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						neod forgets the stored credentials. Images already pulled from it
						stay on disk.
					</p>
				</Dialog>
			) : null}
		</>
	);
}
