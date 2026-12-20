import { LanAddInput, LanDeviceKind, LanMac } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { KIND_LABEL } from "./devices-model";
import { useAddDevice } from "./queries";

const KIND_OPTIONS = [
	{ value: "", label: "Not set" },
	...LanDeviceKind.options.map((value) => ({
		value,
		label: KIND_LABEL[value],
	})),
];

const MAC_HELP = "Six pairs of hex digits, for example 02:00:00:00:00:99";

/** What is wrong with a typed MAC address, or null. */
export function macProblem(text: string): string | null {
	if (text.trim() === "") return "Enter the MAC address";
	return LanMac.safeParse(text).success
		? null
		: "That is not the MAC address of a device";
}

/** Adds a device by hand (name, MAC address, kind), so that it can be woken before it was ever seen. The server's refusal shows in the dialog. */
export function AddDeviceDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const add = useAddDevice();
	const toast = useToast();
	const [name, setName] = useState("");
	const [mac, setMac] = useState("");
	const [kind, setKind] = useState("");
	const [touched, setTouched] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);

	const nameProblem = name.trim() === "" ? "Enter a name" : null;
	const addressProblem = macProblem(mac);
	const reset = () => {
		setName("");
		setMac("");
		setKind("");
		setTouched(false);
		setRefusal(null);
	};
	const close = (next: boolean) => {
		if (!next) reset();
		onOpenChange(next);
	};
	const submit = () => {
		setTouched(true);
		setRefusal(null);
		if (nameProblem || addressProblem) return;
		const parsed = LanAddInput.safeParse({
			name,
			mac,
			...(kind ? { kind } : {}),
		});
		if (!parsed.success) {
			setRefusal("Check the name and the address.");
			return;
		}
		add.mutate(parsed.data, {
			onSuccess: (device) => {
				toast(`${device.displayName} added`, { kind: "success" });
				close(false);
			},
			onError: (error) => setRefusal(error.message),
		});
	};

	return (
		<Dialog
			open={open}
			onOpenChange={close}
			title="Add a device"
			subtitle="By its MAC address, to wake it or to name it before it shows up on the network."
			icon="plus"
			size="sm"
			footer={
				<>
					<Button onClick={() => close(false)}>Cancel</Button>
					<Button
						type="submit"
						form="net-add-device"
						variant="primary"
						loading={add.isPending}
					>
						Add device
					</Button>
				</>
			}
		>
			<form
				id="net-add-device"
				className="stack-16"
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				{refusal ? (
					<Banner kind="error" title="The device was not added">
						{refusal}
					</Banner>
				) : null}
				<Field
					label="Name"
					htmlFor="net-add-name"
					error={touched ? (nameProblem ?? undefined) : undefined}
				>
					<Input
						id="net-add-name"
						value={name}
						maxLength={63}
						invalid={touched && nameProblem !== null}
						onChange={(e) => setName(e.currentTarget.value)}
					/>
				</Field>
				<Field
					label="MAC address"
					htmlFor="net-add-mac"
					help={MAC_HELP}
					error={touched ? (addressProblem ?? undefined) : undefined}
				>
					<Input
						id="net-add-mac"
						mono
						autoComplete="off"
						value={mac}
						invalid={touched && addressProblem !== null}
						onChange={(e) => setMac(e.currentTarget.value)}
					/>
				</Field>
				<Field label="Kind" htmlFor="net-add-kind" optional>
					<Select
						id="net-add-kind"
						value={kind}
						options={KIND_OPTIONS}
						onChange={(e) => setKind(e.currentTarget.value)}
					/>
				</Field>
			</form>
		</Dialog>
	);
}
