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

export async function api<T>(path: string, body?: unknown): Promise<T> {
	const res = await fetch(path, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data = await res.json().catch(() => ({ error: res.statusText }));
	if (res.status === 401) throw new ApiError(401, "this page's access token is out of date; open the URL quench printed in your terminal");
	if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
	return data as T;
}

export const hasToken = () => token().length > 0;

/** GET a file from the API (with the token) as a Blob. */
export async function apiBlob(path: string): Promise<Blob> {
	const res = await fetch(path, { headers: { authorization: `Bearer ${token()}` } });
	if (!res.ok) {
		const data = await res.json().catch(() => ({ error: res.statusText }));
		throw new ApiError(res.status, data.error ?? res.statusText);
	}
	return res.blob();
}

export type Settings = {
	showPrices: boolean;
	globalEnvFile: string;
	/** the server's home folder, to show paths as ~/… */
	home: string;
	etherscan: { set: boolean; masked: string | null; source: string | null; overridden: boolean };
};

export type Price = { usd: number; source: string; at: number } | { disabled: true } | { unsupported: string } | { error: string };

export type Session = {
	chain: {
		id: number;
		name: string;
		nativeCurrency: { name: string; symbol: string; decimals: number };
		explorer: string | null;
		testnet: boolean;
		publicRpc: string | null;
	};
	rpc: { url: string; source: "flag" | "foundry" | "default" };
	create2: boolean;
	factory: Address;
	/** null = available, otherwise why not. */
	verifiers: Record<Verifier, string | null>;
	anvil: { fork: string | null; forkBlock: number | null; spawned: boolean; accounts: Address[] } | null;
};

export type Verifier = "etherscan" | "sourcify";

export type VerifyJob = {
	label: string;
	version: number;
	verifier: Verifier;
	status: "running" | "verified" | "failed";
	output: string;
	startedAt: number;
};

export type ContractInfo = {
	id: string;
	fqn: string;
	name: string;
	path: string;
	category: "src" | "lib" | "test" | "script" | "other";
	deployable: boolean;
	blocked?: string;
	ctor: { inputs: readonly AbiParameter[]; stateMutability: string } | null;
	compiler: string;
	optimizer: { enabled: boolean; runs: number };
	viaIR: boolean;
	evmVersion: string | null;
	deployments: number;
};

export type Deployment = {
	label: string;
	version: number;
	address: Address;
	artifact: string;
	args: unknown[];
	deployer: Address;
	method: "create2" | "create";
	block: number;
	timestamp: string;
	transactionHash: Hex;
	verified: Record<string, boolean>;
	/** compiler version string, e.g. "0.8.38+commit.…" or "…solar.0.3.1" */
	compiler?: string;
	file: string;
	readonly?: boolean;
	ephemeral?: boolean;
};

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

export type Candidates = { interface: string | null; matched: boolean; deployments: Deployment[] };

export type PrepareInput = {
	contract: string;
	args: unknown[];
	value?: string;
	label?: string;
	version?: number;
	method?: "create2" | "create";
	salt?: string;
	from: Address;
};

export type PrepareResult = {
	ok: boolean;
	prepareId?: string;
	label?: string;
	version?: number;
	method?: "create2" | "create";
	salt?: Hex;
	tx?: { to: Address | null; data: Hex; value: string };
	initcode?: Hex;
	argsEncoded?: Hex;
	predictedAddress?: Address;
	gas?: string;
	fees?: { maxFeePerGas: string; maxPriorityFeePerGas?: string; baseFeePerGas?: string };
	cost?: { max: string; likely: string };
	warnings: string[];
	errors: { path?: string; message: string }[];
};
