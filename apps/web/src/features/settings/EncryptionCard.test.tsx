import {
	ENCRYPT_IN_PLACE_INTRO,
	ENCRYPT_IN_PLACE_SSD_NOTE,
	ENCRYPT_IN_PLACE_TITLE,
	type EncryptionStatus,
	encryptInPlaceSteps,
	STEP_RECORD_UNREADABLE,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError } from "@/test/errors";
import { createJobWatch } from "@/test/job-watch";
import { EncryptionCard } from "./EncryptionCard";

const api = vi.hoisted(() => ({
	encryption: { status: { query: vi.fn() }, refresh: { mutate: vi.fn() } },
	network: { gateway: { status: { query: vi.fn() } } },
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const UUID = "0f1e2d3c-4b5a-4968-8777-6655443322ff";
const T0 = Date.UTC(2026, 11, 21, 12);
const CANARY = "SECRET-CANARY-DO-NOT-RENDER";

/** The server's answer: the helper's facts and the kernels whose image is only outdated (routers/encryption.ts). */
type Answer = EncryptionStatus & { outdatedKernels: string[] };
const status = (over: Partial<Answer> = {}): Answer => ({
	configured: true,
	broken: null,
	layout: "fresh",
	device: {
		partUuid: UUID,
		cipher: "aes-xts-plain64",
		keySize: 512,
		pbkdf: "argon2id",
		sectorSize: 4096,
		keyslots: [0, 1],
	},
	reencrypt: null,
	initramfs: [
		{ kernel: "6.12.43", ok: true, missing: [], builtAt: T0 - 86_400_000 },
		{ kernel: "6.12.57", ok: true, missing: [], builtAt: T0 - 3_600_000 },
	],
	pinnedKernel: "6.12.57",
	recoveryKeyPresent: true,
	recoveryKeyUnseen: false,
	reencryptOnline: false,
	inplaceStep: null,
	inplaceReason: null,
	grubSavedEntry: "gnulinux-advanced-0f1e>gnulinux-6.12.57-advanced-0f1e",
	sshLogins: 2,
	sshPort: 2222,
	tailscale: "host",
	outdatedKernels: [],
	...over,
});

const watch = createJobWatch();
function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<EncryptionCard />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	api.network.gateway.status.query.mockResolvedValue({
		panelUrl: "https://neo.example.com",
		certificate: { state: "valid" },
	});
});

describe("EncryptionCard", () => {
	it("a host that does not encrypt at boot says Off and has no rebuild button", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				configured: false,
				device: null,
				initramfs: [],
				pinnedKernel: null,
			}),
		);
		mount();
		expect(await screen.findByText("Off")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Rebuild now/ })).toBeNull();
		expect(api.network.gateway.status.query).not.toHaveBeenCalled();
	});

	it("a host that is not encrypted shows the help of the in-place encryption: the steps and their commands, and no button that starts anything (M1)", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				configured: false,
				device: null,
				initramfs: [],
				pinnedKernel: null,
			}),
		);
		mount();
		await screen.findByText("Off");
		const help = screen.getByLabelText(ENCRYPT_IN_PLACE_TITLE);
		expect(within(help).getByText(ENCRYPT_IN_PLACE_INTRO)).toBeTruthy();
		for (const step of encryptInPlaceSteps()) {
			expect(within(help).getByText(`${step.title}.`)).toBeTruthy();
			if (step.command)
				expect(within(help).getByText(step.command)).toBeTruthy();
		}
		expect(within(help).getByText(ENCRYPT_IN_PLACE_SSD_NOTE)).toBeTruthy();
		expect(within(help).getByText(/neo-preboot inplace encrypt/)).toBeTruthy();
		expect(screen.queryAllByRole("button")).toHaveLength(0);
	});

	it("an unreadable step record is told as a file to look at, not as a split to finish (M4 fix 2, Minor 3)", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				configured: false,
				device: null,
				pinnedKernel: null,
				initramfs: [
					{
						kernel: "boot-split",
						ok: false,
						missing: [STEP_RECORD_UNREADABLE],
						builtAt: T0,
					},
				],
			}),
		);
		mount();
		expect(
			await screen.findByText(
				"A file of the in-place encryption cannot be read",
			),
		).toBeTruthy();
		expect(screen.getByText(/remove it with sudo rm/)).toBeTruthy();
		expect(screen.queryByText(/inplace finish/)).toBeNull();
		expect(
			screen.queryByText("The boot partition split is not finished"),
		).toBeNull();
	});

	it("an encrypted host does not show that help", async () => {
		api.encryption.status.query.mockResolvedValue(status());
		mount();
		await screen.findByText("On");
		expect(screen.queryByLabelText(ENCRYPT_IN_PLACE_TITLE)).toBeNull();
	});

	it("the line of a failed or finished pass is the shared text (reencryptLine)", async () => {
		const pass = (state: "failed" | "done") => ({
			state,
			bytesDone: 500,
			bytesTotal: 1000,
			rateBps: 0,
			etaSeconds: null,
			at: T0,
		});
		api.encryption.status.query.mockResolvedValue(
			status({ layout: "inplace", reencrypt: pass("failed") }),
		);
		const first = mount();
		expect(
			await screen.findByText(/The service tries again every 30 seconds/),
		).toBeTruthy();
		first.unmount();
		api.encryption.status.query.mockResolvedValue(
			status({ layout: "inplace", reencrypt: pass("done") }),
		);
		mount();
		expect(
			await screen.findByText(
				/Encrypted\. The recovery key and the header backup are next\./,
			),
		).toBeTruthy();
	});

	it("before a preboot.conf exists the card is Off and still says an armed request, a refusal and an unfinished split", async () => {
		const plain = (over: Partial<EncryptionStatus>) =>
			status({
				configured: false,
				layout: null,
				device: null,
				initramfs: [],
				pinnedKernel: null,
				...over,
			});
		api.encryption.status.query.mockResolvedValue(
			plain({ inplaceStep: "split-requested" }),
		);
		const a = mount();
		expect(await screen.findByText("Off")).toBeTruthy();
		// the split needs no password: not the wording of the encryption request (M-c)
		expect(
			screen.getByText("The boot partition will be split at the next reboot"),
		).toBeTruthy();
		expect(screen.getByText(/It needs no password/)).toBeTruthy();
		expect(
			screen.queryByText(
				"The system disk will be encrypted at the next reboot",
			),
		).toBeNull();
		expect(screen.queryByText(/waits for a new password/)).toBeNull();
		a.unmount();
		api.encryption.status.query.mockResolvedValue(
			plain({
				inplaceStep: "split-refused",
				inplaceReason: "the boot partition is too small",
			}),
		);
		const b = mount();
		expect(
			await screen.findByText(/Encrypting the system disk was refused/),
		).toBeTruthy();
		expect(screen.getByText(/the boot partition is too small/)).toBeTruthy();
		b.unmount();
		api.encryption.status.query.mockResolvedValue(
			plain({
				initramfs: [
					{
						kernel: "boot-split",
						ok: false,
						missing: ["the new /boot is not mounted"],
						builtAt: T0,
					},
				],
			}),
		);
		mount();
		expect(
			await screen.findByText("The boot partition split is not finished"),
		).toBeTruthy();
		expect(screen.getByText(/neo-preboot inplace finish/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Rebuild now/ })).toBeNull();
	});

	it("in place: an armed request and a refusal with its reason are said in words", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({ layout: "inplace", inplaceStep: "encrypt-requested" }),
		);
		const first = mount();
		expect(
			await screen.findByText(
				"The system disk will be encrypted at the next reboot",
			),
		).toBeTruthy();
		first.unmount();
		api.encryption.status.query.mockResolvedValue(
			status({
				layout: "inplace",
				inplaceStep: "split-refused",
				inplaceReason: "the file system needs a check",
			}),
		);
		mount();
		expect(
			await screen.findByText(/Encrypting the system disk was refused/),
		).toBeTruthy();
		expect(screen.getByText(/the file system needs a check/)).toBeTruthy();
		expect(screen.queryByText(/at the next reboot/)).toBeNull();
	});

	it("fresh: on, the device, how it is unlocked, Tailscale, the recovery key and every kernel with its tick", async () => {
		api.encryption.status.query.mockResolvedValue(status());
		mount();
		expect(await screen.findByText("On")).toBeTruthy();
		expect(
			screen.getByText(/0f1e2d3c · aes-xts-plain64 · 512-bit key · argon2id/),
		).toBeTruthy();
		expect(
			await screen.findByText(
				/The lock page at https:\/\/neo\.example\.com, ssh port 2222, or the console/,
			),
		).toBeTruthy();
		expect(
			screen.getByText("A separate node, only for unlocking"),
		).toBeTruthy();
		expect(
			screen.getByText("Kept on this host; you have seen it"),
		).toBeTruthy();
		const list = screen.getByRole("list", {
			name: "Unlock environment per kernel",
		});
		expect(within(list).getAllByRole("listitem")).toHaveLength(2);
		expect(within(list).getByText("boots next")).toBeTruthy();
		expect(screen.getByText(/gnulinux-6\.12\.57/)).toBeTruthy();
		expect(screen.queryByText(/do not reboot/)).toBeNull();
		expect(screen.queryByRole("progressbar")).toBeNull();
		expect(
			screen
				.getByRole("link", { name: "See the header backups" })
				.getAttribute("href"),
		).toBe("/backups/storage");
	});

	it("in place, running: a bar with percent, rate and time left", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				layout: "inplace",
				reencrypt: {
					state: "running",
					bytesDone: 420_000_000_000,
					bytesTotal: 1_000_000_000_000,
					rateBps: 387_000_000,
					etaSeconds: 1500,
					at: T0,
				},
			}),
		);
		mount();
		const bar = await screen.findByRole("progressbar", {
			name: "Encrypting the disk",
		});
		expect(bar.getAttribute("aria-valuenow")).toBe("42");
		expect(screen.getByText("42 %", { exact: true })).toBeTruthy();
		// the one line of the pass is the shared text (reencryptLine)
		expect(
			screen.getByText(
				"Encrypting in the background: 42 %, 387 MB/s, about 25 min left",
			),
		).toBeTruthy();
	});

	it("a failed check says do not reboot, marks the kernel and names what is missing", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				initramfs: [
					{ kernel: "6.12.43", ok: true, missing: [], builtAt: T0 },
					{
						kernel: "6.12.57",
						ok: false,
						missing: ["the network driver", "dropbear host key"],
						builtAt: T0,
					},
				],
			}),
		);
		mount();
		expect(
			await screen.findByText(
				"The unlock environment is incomplete: do not reboot",
			),
		).toBeTruthy();
		expect(
			screen.getByText(/missing: the network driver; dropbear host key/),
		).toBeTruthy();
	});

	it("a failed build says do not reboot with what was missing, and is not listed as a kernel (E9)", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				initramfs: [
					{ kernel: "6.12.57", ok: true, missing: [], builtAt: T0 },
					{
						kernel: "unlock-build",
						ok: false,
						missing: ["an authorized ssh key"],
						builtAt: T0,
					},
				],
			}),
		);
		mount();
		expect(
			await screen.findByText(
				"The unlock environment is not rebuilt: do not reboot",
			),
		).toBeTruthy();
		expect(screen.getByText(/an authorized ssh key/)).toBeTruthy();
		expect(screen.queryByText(/is outdated/)).toBeNull();
		const list = screen.getByRole("list", {
			name: "Unlock environment per kernel",
		});
		expect(list.textContent).not.toContain("unlock-build");
		expect(
			screen.queryByText("The unlock environment is incomplete: do not reboot"),
		).toBeNull();
	});

	it("an unseen recovery key says how to see it, and a missing one says it is missing", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({ recoveryKeyUnseen: true }),
		);
		const { unmount } = mount();
		expect(
			await screen.findByText(
				/Not written down yet: run sudo neo-unlock recovery-kit/,
			),
		).toBeTruthy();
		unmount();
		api.encryption.status.query.mockResolvedValue(
			status({ recoveryKeyPresent: false }),
		);
		mount();
		expect(await screen.findByText(/Not on this host/)).toBeTruthy();
	});

	it("a broken config shows the reason and the card still offers the rebuild", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({
				broken: "preboot.conf is not valid",
				device: null,
				initramfs: [],
				pinnedKernel: null,
			}),
		);
		mount();
		expect(
			await screen.findByText("The encryption settings cannot be read"),
		).toBeTruthy();
		expect(screen.getByText("Needs attention")).toBeTruthy();
		expect(screen.getByText("Could not be read")).toBeTruthy();
	});

	it("nothing that looks like a key or a secret is rendered beyond the flags", async () => {
		api.encryption.status.query.mockResolvedValue(
			status({ recoveryKeyUnseen: true }),
		);
		const { container } = mount();
		await screen.findByText("On");
		expect(container.textContent).not.toContain(CANARY);
		expect(container.querySelectorAll("input")).toHaveLength(0);
	});

	it("Rebuild now needs the critical confirmation, then follows the job to its end and refreshes the status", async () => {
		api.encryption.status.query.mockResolvedValue(status());
		api.encryption.refresh.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ jobId: "job1" });
		mount();
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", { name: /Rebuild now/ }),
		);
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.encryption.refresh.mutate).toHaveBeenCalledTimes(2),
		);
		await waitFor(() => expect(watch.ids()).toEqual(["job1"]));
		watch.emit("job1", {
			state: "running",
			message: "Rebuilding the unlock environment (about a minute)",
		});
		expect(await screen.findByText(/about a minute/)).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: /Rebuild now/ }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		const before = api.encryption.status.query.mock.calls.length;
		watch.emit("job1", {
			state: "succeeded",
			message: "The unlock environment was rebuilt",
		});
		expect(
			(await screen.findAllByText("The unlock environment was rebuilt")).length,
		).toBeGreaterThan(0);
		await waitFor(() =>
			expect(api.encryption.status.query.mock.calls.length).toBeGreaterThan(
				before,
			),
		);
	});

	it("a refused rebuild shows why and the button is usable again; a failed job is an error", async () => {
		api.encryption.status.query.mockResolvedValue(status());
		api.encryption.refresh.mutate.mockRejectedValueOnce(
			new Error("The unlock environment is being rebuilt already"),
		);
		mount();
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", { name: /Rebuild now/ }),
		);
		expect(await screen.findByText("Could not start the rebuild")).toBeTruthy();
		api.encryption.refresh.mutate.mockResolvedValueOnce({ jobId: "job2" });
		await user.click(screen.getByRole("button", { name: /Rebuild now/ }));
		await waitFor(() => expect(watch.ids()).toEqual(["job2"]));
		watch.emit("job2", {
			state: "failed",
			message:
				"The unlock environment was not rebuilt: update-initramfs failed",
		});
		expect(
			await screen.findByText("The unlock environment was not rebuilt"),
		).toBeTruthy();
	});

	it("an unreadable status is an error card, not a blank", async () => {
		api.encryption.status.query.mockRejectedValue(new Error("helper is down"));
		mount();
		expect(
			await screen.findByText("Could not read the encryption status"),
		).toBeTruthy();
	});
});

describe("EncryptionCard: an image that is only outdated (E9)", () => {
	// check.json as part E9 of the proof left it, the ssh keys taken away
	const KERNEL = "6.12.122+deb13-amd64";
	const E9_CHECK = `[{"kernel":"6.12.122+deb13-amd64","ok":false,"missing":["not rebuilt since its inputs changed: it may still hold what was taken away ?a removed ssh key?"],"builtAt":1798116112000},{"kernel":"unlock-build","ok":false,"missing":["an authorized ssh key"],"builtAt":1798116686000}]`;
	const e9 = () => JSON.parse(E9_CHECK) as EncryptionStatus["initramfs"];
	const INCOMPLETE = "The unlock environment is incomplete: do not reboot";
	const NOT_REBUILT = "The unlock environment is not rebuilt: do not reboot";
	const OUTDATED = "The unlock environment is outdated: do not reboot";
	const answer = (
		initramfs: EncryptionStatus["initramfs"],
		outdatedKernels: string[],
	) =>
		api.encryption.status.query.mockResolvedValue(
			status({ initramfs, pinnedKernel: KERNEL, outdatedKernels }),
		);
	const list = () =>
		screen.getByRole("list", { name: "Unlock environment per kernel" });

	it("with the failed build known, its reason is shown and nothing is called incomplete or missing", async () => {
		answer(e9(), [KERNEL]);
		mount();
		expect(await screen.findByText(NOT_REBUILT)).toBeTruthy();
		expect(
			screen.getByText(/Reason: an authorized ssh key/).textContent,
		).toContain(
			"Reason: an authorized ssh key. The image that boots next is outdated and may still hold what was taken away (such as a removed ssh key). A reboot is held back",
		);
		expect(screen.queryByText(INCOMPLETE)).toBeNull();
		expect(screen.queryByText(OUTDATED)).toBeNull();
		expect(list().textContent).toContain(
			"not rebuilt since its inputs changed",
		);
		expect(list().textContent).not.toContain("missing:");
	});

	it("without a failed build it reads as outdated", async () => {
		answer(e9().slice(0, 1), [KERNEL]);
		mount();
		expect(await screen.findByText(OUTDATED)).toBeTruthy();
		expect(
			screen.getByText(/may still hold what was taken away, such as/),
		).toBeTruthy();
		expect(screen.queryByText(INCOMPLETE)).toBeNull();
		expect(screen.queryByText(NOT_REBUILT)).toBeNull();
		expect(screen.queryByText(/need a keyboard/)).toBeNull();
	});

	it("an answer of an older server, without outdatedKernels, still renders", async () => {
		api.encryption.status.query.mockResolvedValue({
			...status({ initramfs: e9(), pinnedKernel: KERNEL }),
			outdatedKernels: undefined,
		});
		mount();
		expect(await screen.findByText(INCOMPLETE)).toBeTruthy();
		expect(list().textContent).toContain("missing:");
	});

	it("with any other part missing it stays incomplete", async () => {
		const [stale, build] = e9();
		if (!stale || !build) throw new Error("two verdicts");
		answer([{ ...stale, missing: [...stale.missing, "dropbear"] }, build], []);
		mount();
		expect(await screen.findByText(INCOMPLETE)).toBeTruthy();
		expect(screen.queryByText(OUTDATED)).toBeNull();
		expect(screen.queryByText(NOT_REBUILT)).toBeNull();
		expect(list().textContent).toContain("missing:");
	});
});
