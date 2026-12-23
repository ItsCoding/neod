import type {
	BoxView,
	HwCpuResult,
	HwDiskResult,
	HwMemoryResult,
	HwNetworkResult,
	HwPlan,
	HwProgress,
	HwRun,
} from "@neo/shared";

export const HOUR = 3_600_000;
export const NOW = Date.UTC(2026, 11, 22, 12, 0);

export const LOCAL: BoxView = {
	id: "local",
	name: "neo-host",
	color: "blue",
	address: "192.168.1.10",
	link: "online",
	since: NOW - 5 * HOUR,
	reason: null,
	release: "0.9.4",
	memoryBytes: 32_000_000_000,
	memoryFreeBytes: 12_000_000_000,
	diskBytes: 1_000_000_000_000,
	diskFreeBytes: 500_000_000_000,
	threads: 8,
	terminalEnabled: true,
	canWake: false,
};

export const SECOND: BoxView = {
	...LOCAL,
	id: "box-00000b02",
	name: "box-2",
	color: "green",
	address: "192.168.1.11",
	memoryBytes: 31_000_000_000,
	// one machine holds 28 of the 31 GB
	memoryFreeBytes: 3_000_000_000,
	canWake: true,
};

export const GB = 1_000_000_000;

export const memory = (over: Partial<HwMemoryResult> = {}): HwMemoryResult => ({
	verdict: "good",
	summary: "No faults. Tested 10.6 GB of 15.6 GB (68 %).",
	totalBytes: 16 * GB,
	availableBytes: 12 * GB,
	testedBytes: 10 * GB,
	testedShare: 0.68,
	speedMTs: 4800,
	slotsUsed: 2,
	slotsTotal: 2,
	faults: 0,
	note: "This test cannot reach memory that is in use. For a new machine, also run Memtest86+ from a USB stick or the boot menu.",
	...over,
});

export const disk = (over: Partial<HwDiskResult> = {}): HwDiskResult => ({
	verdict: "good",
	summary:
		"The part that was tested (10 GB) is fine: every test file came back right.",
	mode: "quick",
	drives: [
		{
			device: "/dev/nvme0n1",
			model: "Example NVMe 1 TB",
			kind: "nvme",
			sizeBytes: 1000 * GB,
			health: "passed",
			wearPercent: 4,
			powerOnHours: 1200,
			temperatureC: 41,
			badBlocks: 0,
			verdict: "good",
			note: "",
		},
	],
	fileSystemBytes: 953 * GB,
	freeBytesBefore: 900 * GB,
	plannedBytes: 10 * GB,
	writtenBytes: 10 * GB,
	verifiedBytes: 10 * GB,
	readBack: "ok",
	rereadOk: 0,
	skipReason: null,
	problem: null,
	badAtBytes: null,
	holdsAboutBytes: null,
	stoppedEarly: false,
	coversAllFreeSpace: false,
	readMBps: 3100,
	writeMBps: 2400,
	note: "The quick test checks only the part of the disk that was written. It cannot tell whether the whole disk holds what it claims; only the full test can.",
	...over,
});

export const cpu = (over: Partial<HwCpuResult> = {}): HwCpuResult => ({
	verdict: "good",
	summary:
		"1180 events/s with one thread, 4411 with all. Peak 68 °C, no throttling.",
	model: "Example 8-core processor",
	cores: 8,
	threads: 16,
	singleScore: 1180,
	multiScore: 4411,
	clockStartMHz: 4400,
	clockEndMHz: 3800,
	temperatureMaxC: 68,
	throttled: false,
	hasSensors: true,
	note: "",
	...over,
});

export const network = (
	over: Partial<HwNetworkResult> = {},
): HwNetworkResult => ({
	verdict: "good",
	summary: "940 Mbit/s up and 930 down.",
	peer: "box-2",
	upMbps: 940,
	downMbps: 930,
	seconds: 10,
	via: "ssh",
	note: "Measured through the ssh connection between the boxes, so it can be lower than what the network itself can do.",
	...over,
});

export const run = (over: Partial<HwRun> = {}): HwRun => ({
	id: "a1b2c3d4e5f60718",
	box: "local",
	boxName: "neo-host",
	state: "succeeded",
	parts: ["memory", "disk", "cpu"],
	disk: "quick",
	startedAt: NOW - HOUR,
	endedAt: NOW - HOUR + 24 * 60_000,
	verdict: "good",
	result: { memory: memory(), disk: disk(), cpu: cpu() },
	message: null,
	...over,
});

export const plan = (over: Partial<HwPlan> = {}): HwPlan => ({
	box: "local",
	boxName: "neo-host",
	parts: ["memory", "disk", "cpu", "network"],
	disk: "quick",
	minutes: 24,
	memoryTestBytes: 8 * GB,
	memoryAvailableBytes: 12 * GB,
	memoryEstimated: false,
	diskWriteBytes: 10 * GB,
	diskFreeBytes: 500 * GB,
	installPackages: [],
	runningMachines: 0,
	peer: null,
	refusal: null,
	...over,
});

export const progress = (over: Partial<HwProgress> = {}): HwProgress => ({
	id: "a1b2c3d4e5f60718",
	box: "local",
	state: "running",
	part: "memory",
	percent: 20,
	message: "Testing memory: 5 of 18 tests done",
	installing: false,
	cancelling: false,
	startedAt: NOW - 10 * 60_000,
	...over,
});
