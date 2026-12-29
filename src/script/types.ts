import type { Abi, Address, Hex } from "viem";

/** Transaction options for a deploy or a call. */
export type TxOpts = { value?: bigint | string | number; gas?: bigint | string | number };

export type DeployOpts = TxOpts & {
	/** record label (default: the contract name) */
	as?: string;
	/** version to deploy or reuse (default 1) */
	version?: number;
	salt?: Hex;
	method?: "create2" | "create3" | "create";
	/**
	 * the libraries it links, by name ("Stats") or fully qualified name: an address or a handle.
	 * Any left out are found as in the picker: deployed at salt 0 (by an earlier unit, say), or recorded with this code.
	 */
	libraries?: Record<string, Address | { readonly address: Address }>;
	/**
	 * deploy behind an ERC-1967 proxy: the contract (with `args`) is the implementation, deployed or
	 * reused first as `<label>Impl`; the proxy calls `initializer` (default `initialize`, when it has
	 * one) with `args`. The unit's value is the proxy, with the implementation's functions. `true`,
	 * or without an `owner`, is a UUPS proxy: the implementation has the upgrade function.
	 */
	proxy?: true | ProxyOpts;
};

export type ProxyOpts = {
	/**
	 * makes it an ownable proxy: the proxy has the upgrade function, for this owner (an address, a
	 * handle or an ENS name) to call, so the implementation needs none
	 */
	owner?: string | { readonly address: Address };
	/** the function the proxy calls once, by name or signature (default: initialize; "" for none) */
	initializer?: string;
	args?: readonly unknown[];
	/** the implementation's record (default: `<label>Impl`, the version recorded with this code, else the next) */
	implementation?: { as?: string; version?: number };
};

export type UpgradeOpts = TxOpts & {
	/** the proxy's version (default: its latest) */
	version?: number;
	/** a function to call on the new implementation as the proxy switches to it (a reinitializer), by name or signature */
	call?: string;
	/** its arguments */
	args?: readonly unknown[];
	/**
	 * the new implementation's record (default: `<label>Impl`, the version recorded with this code,
	 * else the next) and its constructor's arguments
	 */
	implementation?: { as?: string; version?: number; args?: readonly unknown[] };
	method?: "create2" | "create3" | "create";
	libraries?: DeployOpts["libraries"];
	/** upgrade even though the new implementation's storage layout doesn't match the proxy's (you migrate the data in `call`, say) */
	unsafeSkipStorageCheck?: boolean;
};

export type Receipt = { hash: Hex; gasUsed: bigint; status: "success" | "reverted"; block: bigint };

/** A contract on chain. Its ABI's functions are available as methods. Usable anywhere an address is. */
export type HandleBase = {
	readonly address: Address;
	readonly abi: Abi;
	/** label and version, when the contract is in the deployment records */
	readonly label?: string;
	readonly version?: number;
	/** the same contract, with options for the next transaction */
	with(opts: TxOpts): AnyHandle;
	toString(): Address;
};

export type AnyHandle = HandleBase & { [fn: string]: (...args: any[]) => Promise<any> };

/** Always available to unit functions, next to the values of earlier units. */
export type Builtins = {
	/** the sender: the connected wallet (or the simulated sender) */
	wallet: Address;
	chain: { id: number; name: string };
	/** process environment (also .env files) */
	env: Record<string, string | undefined>;
	/** add a line to the plan */
	log(...parts: unknown[]): void;
};

export const BUILTINS = ["wallet", "chain", "env", "log"] as const;

type MaybePromise<T> = T | Promise<T>;
type Fn<E, T> = (env: E) => MaybePromise<T>;
type Arg<E, T> = T | Fn<E, T>;

export type PromptOpts<T = unknown> = {
	/** shown in the form (default: the key) */
	label?: string;
	description?: string;
	default?: T;
};

export type UnitKind = "prompt" | "deploy" | "use" | "at" | "call" | "compute" | "upgrade";

/** One unit of a plan, as declared. */
export type UnitDef = {
	key: string;
	kind: UnitKind;
	// prompt
	type?: string;
	prompt?: PromptOpts;
	// deploy / at / upgrade
	contract?: string;
	args?: Arg<any, unknown[] | null>;
	opts?: Arg<any, DeployOpts | UpgradeOpts>;
	// use / upgrade
	label?: string;
	version?: number;
	// at
	address?: Arg<any, string>;
	// call / compute
	fn?: Fn<any, unknown>;
};

/**
 * A deployment plan: named units, run in order. Each unit's function gets the values of the
 * units before it (by key), plus `wallet`, `chain`, `env` and `log`.
 */
export interface Plan<E = Builtins> {
	readonly units: readonly UnitDef[];
	/** A value supplied when running (`--set key=value`, or the form in the browser). `type` is an ABI type. */
	prompt<K extends string, T = string>(key: K, type: string, opts?: PromptOpts<T>): Plan<E & { [P in K]: T }>;
	/** Deploy a contract, or reuse it if that label + version is already deployed identically. Return `null` args to skip. */
	deploy<K extends string>(key: K, contract: string, args?: Arg<E, unknown[] | null>, opts?: Arg<E, DeployOpts>): Plan<E & { [P in K]: AnyHandle }>;
	/** An existing deployment from the records (latest version, or `{ version }`). */
	use<K extends string>(key: K, label: string, opts?: { version?: number }): Plan<E & { [P in K]: AnyHandle }>;
	/**
	 * Upgrade the ERC-1967 proxy (UUPS or ownable) recorded as `label` to `contract`: the new implementation is
	 * deployed or reused as `<label>Impl`, then the proxy's upgradeToAndCall is sent. Nothing is sent
	 * if the proxy already points at it. The value is the proxy, with the new implementation's functions.
	 */
	upgrade<K extends string>(key: K, label: string, contract: string, opts?: Arg<E, UpgradeOpts>): Plan<E & { [P in K]: AnyHandle }>;
	/** Any contract by artifact name (ABI) and address. */
	at<K extends string>(key: K, artifact: string, address: Arg<E, string>): Plan<E & { [P in K]: AnyHandle }>;
	/** Transactions: the function calls contract methods; each transaction is a step. */
	call<K extends string, T>(key: K, fn: Fn<E, T>): Plan<E & { [P in K]: Awaited<T> }>;
	/** A computed value (reads, fetches, math); no transactions. */
	compute<K extends string, T>(key: K, fn: Fn<E, T>): Plan<E & { [P in K]: Awaited<T> }>;
}
