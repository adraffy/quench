import type { AbiParameter, Address, Hex } from "viem";

// Read per request: a restarted quench has a new token, and pasting its URL
// into an open tab only changes the hash.
const token = () => new URLSearchParams(location.hash.slice(1)).get("t") ?? "";
window.addEventListener("hashchange", () => location.reload());

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
	const res = await fetch(path, {
		signal,
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data = await res.json().catch(() => {
		// cut off part-way (quench stopped, say): a failed request, not data
		if (res.ok) throw new ApiError(res.status, "quench's reply was cut off");
		return { error: res.statusText };
	});
	if (res.status === 401) throw new ApiError(401, "this page's access token is out of date; open the URL quench printed in your terminal");
	if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
	return data as T;
}

export const hasToken = () => token().length > 0;

/** A file from the server: GET, or POST with `body`. */
export async function apiBlob(path: string, body?: unknown): Promise<Blob> {
	const res = await fetch(path, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (!res.ok) {
		const data = await res.json().catch(() => ({ error: res.statusText }));
		throw new ApiError(res.status, data.error ?? res.statusText);
	}
	return res.blob();
}

export type Settings = {
	showPrices: boolean;
	/** where address and transaction links go */
	explorer: "etherscan" | "blockscout";
	/** each choice's explorer on this chain (null: it has none); a few chains' main one isn't Etherscan's */
	explorers: { etherscan: string | null; blockscout: string | null };
	globalEnvFile: string;
	/** the server's home folder, to show paths as ~/… */
	home: string;
	etherscan: KeyInfo;
	blockscout: KeyInfo;
};

export type KeyKind = "etherscan" | "blockscout";

/** whether a key works (src/keycheck.ts) */
export type KeyCheck = { status: "ok" | "rejected" | "refused" | "unchecked"; message: string };

/** an API key: masked, and where it's from; `overridden` when that's the shell or the project's .env */
export type KeyInfo = { set: boolean; masked: string | null; source: string | null; overridden: boolean };

/** USD price of the chain's gas token (src/price.ts) */
export type Price = { usd: number; symbol: string; source: string; at: number } | { disabled: true } | { unsupported: string } | { error: string };

export type Session = {
	chain: {
		id: number;
		name: string;
		nativeCurrency: { name: string; symbol: string; decimals: number };
		explorer: string | null;
		testnet: boolean;
		publicRpc: string | null;
	};
	rpc: { url: string; source: "flag" | "foundry" | "saved" | "default" };
	create2: boolean;
	/** CreateX is on this chain, for CREATE3 */
	create3: boolean;
	/** the chain charges for new state (EIP-8037), so CREATE3's extra contract costs more */
	stateGas: boolean;
	factory: Address;
	/** null = available, otherwise why not. */
	verifiers: Record<Verifier, string | null>;
	anvil: { fork: string | null; forkBlock: number | null; spawned: boolean; accounts: Address[] } | null;
	/** plan mode: the plan being run */
	script: { path: string } | null;
	/** the Foundry project's folder; `id` tells it from others in what the browser remembers */
	project: { name: string; id: string };
	/** the page is on the machine quench runs on, so "Show file" works: the file manager's name ("Finder"), else null */
	reveal: string | null;
	/** …and quench can open the system's folder dialog there */
	chooseFolder: boolean;
	/** this quench version's docs on GitHub: a folder, ending in "/" (see lib/docs.ts) */
	docs: string;
};

export type Verifier = "sourcify" | "etherscan" | "blockscout";

export type VerifyJob = {
	label: string;
	version: number;
	verifier: Verifier;
	status: "running" | "verified" | "failed";
	/** what forge printed, as plain text */
	output: string;
	/** why it failed and what to do, when quench knows */
	hint?: string;
	/** a Blockscout API key would get past it */
	needsKey?: boolean;
	/** the explorer's own page for verifying it by hand */
	manual?: string;
	startedAt: number;
};

export type ContractInfo = {
	id: string;
	fqn: string;
	name: string;
	path: string;
	category: "src" | "lib" | "test" | "script" | "other";
	deployable: boolean;
	/** a Solidity library: deployed on its own (salt 0 by default) and linked into the contracts that call it */
	library?: boolean;
	/** libraries this contract links, by fully qualified name */
	links?: string[];
	/** bytes of code it would have on chain */
	codeSize: number;
	/** bytes of its creation code, without constructor arguments */
	creationSize: number;
	/** NatSpec: the contract's @title, @notice and @dev, and its constructor's (@param by name) */
	natspec?: {
		title?: string;
		notice?: string;
		details?: string;
		/** the constructor's */
		ctor?: { notice?: string; details?: string; params?: Record<string, string> };
	};
	/** what lets someone give it an ENS name ("Ownable", …); empty: nothing; absent: a library, or the ABI can't tell */
	nameable?: string[];
	ctor: { inputs: readonly AbiParameter[]; stateMutability: string } | null;
	/** member names of the enums in its ABI ("Registry.Mode" → ["Open", …]), where the source has them */
	enums?: Record<string, string[]>;
	compiler: string;
	optimizer: { enabled: boolean; runs: number };
	viaIR: boolean;
	evmVersion: string | null;
	deployments: number;
};

/** GET /api/check: a record against the chain, and (each label's latest) against the build. */
export type CheckResult = {
	label: string;
	version: number;
	address: Address;
	artifact: string;
	code: "ok" | "missing" | "different" | "error";
	error?: string;
	build?: "same" | "changed" | "gone";
	/** a proxy pointing at another implementation than recorded */
	implementation?: string;
};

/** "erc1967": UUPS, the implementation upgrades itself; "ownable": the proxy's owner upgrades it. */
export type ProxyKind = "erc1967" | "ownable";
/** An ERC-1967 proxy's record: which implementation it points at, what it called on deploying, and an ownable one's first owner. */
export type ProxyInfo = { kind: ProxyKind; owner?: Address; implementation: Address; implementationLabel?: string; implementationVersion?: number; initializer?: string };

/** A proxy's upgrade: its implementation from and to, and the function called on the new one. */
export type UpgradeInfo = { from: Address; to: Address; implementationLabel?: string; implementationVersion?: number; call?: string };
export type UpgradeRecord = UpgradeInfo & { transactionHash: Hex; block: number; timestamp: string };

export type Deployment = {
	label: string;
	version: number;
	address: Address;
	artifact: string;
	args: unknown[];
	deployer?: Address;
	/** absent on an imported one that a contract created */
	method?: "create2" | "create3" | "create";
	/** the libraries linked into it (fully qualified name → address) */
	libraries?: Record<string, Address>;
	/** its code is a library's (the page also checks the build, for via-IR libraries) */
	library?: boolean;
	/** an ERC-1967 proxy: its ABI is the implementation's */
	proxy?: ProxyInfo;
	/** a proxy's upgrades, oldest first (`proxy` and the ABI follow the latest) */
	upgrades?: UpgradeRecord[];
	block: number;
	/** absent on an imported one whose block isn't known */
	timestamp?: string;
	transactionHash?: Hex;
	/** recorded from code already at its CREATE2 address, not from a deployment quench sent */
	adopted?: boolean;
	/** deployed by something else and imported (src/import.ts) */
	imported?: { from: "hardhat-deploy" | "forge" | "address"; file?: string };
	/** imported, and nobody knows what its constructor was given */
	argsUnknown?: boolean;
	verified: Record<string, boolean>;
	/** compiler version string, e.g. "0.8.38+commit.…" or "…solar.0.3.1" */
	compiler?: string;
	file: string;
	readonly?: boolean;
	ephemeral?: boolean;
};

/** Arguments as recorded, with their names and types when they're known */
export type RecordedArgs = { params?: Param[]; args: unknown[]; encoded: Hex };

/** GET /api/deployment?label=&version= */
export type DeploymentDetails = {
	/** absent on an import whose constructor arguments aren't known */
	ctor?: RecordedArgs;
	/** a proxy's call on deploying (no `signature`: a function that isn't known) */
	initializer?: RecordedArgs & { signature?: string };
	/** wei sent to the constructor */
	value?: string;
	salt?: Hex;
};

/** GET /api/import: a folder with deployments for this chain */
export type ImportSource = { kind: "hardhat-deploy" | "forge"; path: string; chainId?: number; files: number };

/** POST /api/import/find: a deployment that can be imported, or why not (`blocked`) */
export type ImportCandidate = {
	id: string;
	label: string;
	address: Address;
	artifact: string;
	file?: string;
	block?: number;
	txIndex?: number;
	/** ok: the file's code is on chain · unknown: the file has none to compare */
	code: "ok" | "unknown" | "missing" | "different" | "error";
	build: "same" | "changed" | "gone";
	recorded?: { label: string; version: number };
	blocked?: string;
	/** it's a proxy, pointing here */
	implementation?: Address;
	library?: boolean;
};

/** GET /api/import/progress: how far a look or an import is, in contracts (null before it knows how many) */
export type ImportProgress = { done: number; total: number; waiting: boolean };

/** POST /api/import */
export type ImportResult = { label: string; address: Address; record?: Deployment; error?: string };

export type PendingDeploy = {
	id: string;
	contract: string;
	label: string;
	version: number;
	address: Address;
	txHash: Hex;
	status: "pending" | "confirmed" | "failed";
	error?: string;
	record?: Deployment;
	submittedAt: number;
	updatedAt: number;
};

/** out/ compared with the build quench loaded (src/outwatch.ts); GET /api/ping, POST /api/rebuild */
export type OutStatus = { rev: number; changed: string[]; at: number | null; rebuilding: boolean; error: string | null; canBuild: boolean };

export type Ping = { ok: true; started: number; out: OutStatus };

/** GET /api/ens/name?address= (src/ens.ts): the primary name */
export type PrimaryName = { address: Address; name: string | null; via: string; error?: string };

/** GET /api/ens?name= (src/ens.ts) */
export type EnsResult = { name: string; address: Address | null; via: string; error?: string };

export type Candidates = { interface: string | null; matched: boolean; deployments: Deployment[] };

/** GET /api/storage: a contract's state variables, by slot (mirrors src/storage.ts). */
export type StorageLayout = {
	variables: { name: string; slot: string; offset: number; type: string; bytes: number; contract: string }[];
	from: "artifact" | "forge inspect";
	/** a source file compiled for the contract was edited since the build (and the layout reflects the edit) */
	edited?: boolean;
};

/** GET /api/libraries: a library a contract links, and the deployments of it the form can choose from. */
export type LibrarySlot = {
	fqn: string;
	name: string;
	/** the build's library, to deploy it from the form */
	contract?: string;
	choices: {
		address: Address;
		onChain: boolean;
		/** where quench (and forge script) deploy this build's library: CREATE2 with salt 0 */
		deterministic?: boolean;
		records: { label: string; version: number; sameCode: boolean }[];
	}[];
	/** used when nothing is chosen */
	default?: Address;
};

export type PrepareInput = {
	contract: string;
	args: unknown[];
	value?: string;
	label?: string;
	version?: number;
	method?: "create2" | "create3" | "create";
	salt?: string;
	/** fully qualified name → address, for libraries chosen in the form (the rest get their default) */
	libraries?: Record<string, string>;
	/** deploy behind an ERC-1967 proxy: `contract` is the implementation, at `implementation`; with an `owner`, an ownable one */
	proxy?: { implementation: string; owner?: string; initializer?: string; args?: unknown[] };
	/** upgrade the proxy recorded as `label` (latest, or `version`) to `implementation`, an already deployed `contract`, calling `call` with `args` */
	upgrade?: { label: string; version?: number; implementation: string; call?: string; args?: unknown[]; unsafeSkipStorageCheck?: boolean };
	from: Address;
};

export type PrepareResult = {
	ok: boolean;
	prepareId?: string;
	label?: string;
	version?: number;
	method?: "create2" | "create3" | "create";
	salt?: Hex;
	libraries?: Record<string, Address>;
	/** behind a proxy: the proxy contract deployed, what it points at and calls */
	proxy?: ProxyInfo & { contract: string };
	/** an upgrade of the proxy `label` v`version` (at `predictedAddress`), not a deployment */
	upgrade?: UpgradeInfo;
	/** bytes of code on chain, and of init code the deployment runs */
	size?: { code: number; initcode: number };
	tx?: { to: Address | null; data: Hex; value: string };
	initcode?: Hex;
	argsEncoded?: Hex;
	predictedAddress?: Address;
	gas?: string;
	fees?: { maxFeePerGas: string; maxPriorityFeePerGas?: string; baseFeePerGas?: string };
	cost?: { max: string; likely: string };
	/** CREATE2: this exact deployment is already at the address with no record (POST /api/adopt records it) */
	onChain?: boolean;
	/** rollups: the L1 data fee (wei); in `cost`, or on Arbitrum already in `gas` */
	l1Fee?: { wei: string; inGas: boolean };
	warnings: string[];
	/** CREATE2 and CREATE3: what the constructor would hand to the factory (also in warnings) */
	ownership?: string[];
	/** when `version` is taken: one to use instead */
	nextVersion?: number;
	errors: { path?: string; /** what's wrong in a few words */ title?: string; message: string }[];
};

// plan mode: same shapes as src/script/engine.ts (JSON)

export type Param = { name: string; type: string; components?: Param[]; /** an enum's member names */ members?: string[] };

export type PlanStep = {
	kind: "deploy" | "call";
	contract?: string;
	label?: string;
	/** deploy: the record's version and method */
	version?: number;
	method?: "create2" | "create3" | "create";
	address: Address;
	fn?: string;
	args?: unknown[];
	/** the args' names and types */
	params?: Param[];
	value?: string;
	gas: string;
	tx: { to: Address | null; data: Hex; value: string };
	/** rollups: L1 data fee (wei), on top of gas × price */
	l1Fee?: string;
	hash?: Hex;
	replayed?: boolean;
	batched?: boolean;
	/** executed by the Safe, in the batch exported for it */
	safe?: boolean;
	/** the events it emitted, decoded where quench has the ABI */
	events?: StepEvent[];
	/** events beyond the ones sent */
	moreEvents?: number;
};

/** src/script/events.ts */
export type StepEvent = {
	address: Address;
	/** the emitting contract's label or name, when known */
	contract?: string;
	name?: string;
	signature?: string;
	args?: unknown[];
	params?: Param[];
	/** not decoded: the first topic */
	topic?: Hex;
};

export type UnitStatus = "deployed" | "adopted" | "reused" | "done" | "skipped" | "failed" | "not run";

export type PlanUnit = {
	n: number;
	key: string;
	kind: "prompt" | "deploy" | "use" | "at" | "call" | "compute" | "upgrade";
	status: UnitStatus;
	deps: string[];
	contract?: string;
	label?: string;
	version?: number;
	address?: Address;
	method?: "create2" | "create3" | "create";
	args?: unknown[];
	/** deploy: the constructor's parameter names and types */
	params?: Param[];
	/** deploy: one past the label's highest recorded version */
	nextVersion?: number;
	/** deploy: the version was set in the page */
	versionSet?: boolean;
	/** deploy: this version is recorded with other code or args */
	conflict?: boolean;
	/** e.g. the CREATE2 factory would own the contract */
	warnings?: string[];
	/** deploy: the libraries linked in, by name */
	libraries?: Record<string, Address>;
	/** deploy behind a proxy: the implementation it points at (deployed or reused first), and the call it made */
	implementation?: { label: string; version: number; address: Address; status: PlanUnit["status"] };
	proxy?: ProxyInfo;
	/** upgrade: the proxy's implementation, from and to (label, version and address are the proxy's) */
	upgrade?: UpgradeInfo;
	value?: unknown;
	source?: "set" | "default";
	steps: PlanStep[];
	logs: string[];
	gas?: string;
};

export type PromptInfo = { key: string; type: string; label: string; description?: string; default?: unknown; value?: unknown; source?: "set" | "default" };

export type Plan = {
	id: string;
	script: string;
	chain: { id: number; name: string };
	sender: Address;
	senderSource: "flag" | "env" | "records" | "placeholder";
	/** the ENS name the sender was given as */
	senderName?: string;
	units: PlanUnit[];
	prompts: PromptInfo[];
	error?: { unit: string; n: number; message: string; at?: string };
	gas: string;
	gasPrice?: string;
	/** includes l1Fee */
	cost?: string;
	/** rollups: the transactions' L1 data fees (wei) */
	l1Fee?: string;
	resumed?: { steps: number; startedAt: string };
	/** the sender has less than the plan needs (gas, unless it's a Safe, and value), in wei */
	funds?: { balance: string; needed: string };
	/** the sender is a Safe: the plan is exported for it (Transaction Builder) instead of signed here */
	safe?: {
		version: string;
		threshold: number;
		owners: Address[];
		nonce: number;
		/** the batch last exported for it; `executed` once quench found the Safe's transaction */
		proposed?: { at: string; nonce: number; transactions: number; executed?: Hex };
	};
	current?: { n: number; key: string; phase: "running" | "signing" | "confirming"; hash?: Hex };
};

export type PlanState = { script: string; plan: Plan | null; values: Record<string, unknown>; versions: Record<string, number>; simulating: boolean; loadError: string | null; stale: boolean };

export type SignRequest = {
	id: string;
	unit: string;
	n: number;
	index: number;
	step: Omit<PlanStep, "gas" | "hash" | "replayed" | "batched" | "events" | "moreEvents">;
	tx: { to: Address | null; data: Hex; value: string; gas?: string };
};

export type BatchCall = { unit: string; n: number; index: number; step: SignRequest["step"]; tx: { to: Address; data: Hex; value: string } };

export type RunState = {
	planId: string;
	sender: Address;
	status: "running" | "done" | "failed" | "stopped";
	plan: Plan;
	request?: SignRequest;
	batch?: { id: string; calls: BatchCall[]; status: "awaiting" | "pending" | "done" | "failed"; callsId?: string; recorded?: number };
	verify: Verifier[];
	startedAt: number;
	finishedAt?: number;
	rev: number;
};

export type About = {
	quench: { version: string; commit: string | null; dir: string };
	/** forge's version (anvil and cast ship with it) */
	foundry: string | null;
	/** solc (or Solar) builds of the project's contracts */
	compilers: string[];
	project: { root: string; profile: string };
	/** null on anvil (records are temporary) */
	records: string | null;
	configDir: string;
	rpc: { url: string };
};
