import type { Stack } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { stackDetailKey, stacksKey } from "@/features/docker/queries";
import { encodeStackIcon } from "@/features/docker/stack-icon-encode";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/** The owner's own picture of a stack: upload one, have neo fetch one, or take it away again. */
export function StackIconDialog({
	stack,
	open,
	onOpenChange,
}: {
	stack: Pick<Stack, "name" | "icon">;
	open: boolean;
	onOpenChange(open: boolean): void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [address, setAddress] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const own = stack.icon?.kind === "own";

	const change = async (done: string, call: () => Promise<unknown>) => {
		setBusy(true);
		setError(undefined);
		try {
			await call();
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			void queryClient.invalidateQueries({
				queryKey: stackDetailKey(stack.name),
			});
			toast(done, { kind: "success" });
			onOpenChange(false);
		} catch (cause) {
			setError(messageOf(cause, "The icon could not be changed."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="Stack icon"
			subtitle={stack.name}
			icon="layers"
			size="md"
			footer={
				<>
					<Button
						variant="danger"
						icon="trash"
						disabled={busy || !own}
						onClick={() =>
							void change("Icon removed", () =>
								trpcClient.stacks.icon.remove.mutate({ name: stack.name }),
							)
						}
					>
						Remove my icon
					</Button>
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field label="Upload image" htmlFor="stack-icon-file">
					<input
						id="stack-icon-file"
						className="input"
						type="file"
						accept="image/*"
						disabled={busy}
						onChange={(event) => {
							const file = event.target.files?.[0];
							// so that the same file can be chosen again after an error
							event.target.value = "";
							if (file)
								void change("Icon saved", async () =>
									trpcClient.stacks.icon.upload.mutate({
										name: stack.name,
										png: await encodeStackIcon(file),
									}),
								);
						}}
					/>
				</Field>
				<form
					className="dkr-icon-address"
					onSubmit={(event) => {
						event.preventDefault();
						const url = address.trim();
						if (url)
							void change("Icon saved", () =>
								trpcClient.stacks.icon.fromAddress.mutate({
									name: stack.name,
									url,
								}),
							);
					}}
				>
					<Field
						label="From an address"
						htmlFor="stack-icon-address"
						help="An https address on port 443 with a host name, not an IP address. The picture is fetched once."
					>
						<Input
							id="stack-icon-address"
							mono
							inputMode="url"
							value={address}
							placeholder="https://example.org/icon.png"
							onChange={(event) => setAddress(event.target.value)}
						/>
					</Field>
					<Button type="submit" loading={busy} disabled={busy || !address}>
						Use this address
					</Button>
				</form>
				{error ? (
					<Banner kind="error" title="The icon was not changed">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
