import type { Abi, AbiFunction, Address, Hex } from "viem";
import {
	BaseError,
	concat,
	decodeErrorResult,
	encodeAbiParameters,
	encodeDeployData,
	formatEther,
	getAddress,
	getContractAddress,
	isHex,
	keccak256,
	RpcError,
	toFunctionSignature,
	zeroAddress,
	InvalidAddressError,
} from "viem";
import type { Contract } from "./artifacts.ts";
import { findContracts } from "./artifacts.ts";
import type { ChainContext } from "./chain.ts";
import { CREATE2_FACTORY } from "./chain.ts";
import { codeHash } from "./codehash.ts";
import { create3Addresses, create3Data, CREATEX, guardSalt, lockedSalt, OPEN_SALT, returningProxy } from "./createx.ts";
import type { CodeSize } from "./codesize.ts";
import { byteLength, sizeProblems } from "./codesize.ts";
import { QuenchError } from "./errors.ts";
import type { Project } from "./project.ts";
import type { DeploymentRecord, StoredDeployment } from "./store.ts";
import { Store } from "./store.ts";
import { ensResolver, resolveNames } from "./ens.ts";
import { l1Fee, lineaGasPrice } from "./l1fee.ts";
import type { Libraries } from "./link.ts";
import { LIBRARY_SALT, libraryContract, librarySlots, linkContract } from "./link.ts";
import { codeMatches } from "./check.ts";
import type { Creator } from "./owner.ts";
import { factoryOwnership } from "./owner.ts";
import type { ProxyInfo } from "./proxy.ts";
import { layoutOf } from "./layout.ts";
import type { SolcLayout } from "./storage.ts";
import type { UpgradeInfo } from "./proxyupgrade.ts";
import { finalizeUpgrade } from "./proxyupgrade.ts";
import { abiBehind, initData, initializerOf, proxyArgs, proxyContract, proxyWarnings } from "./proxy.ts";
import { quenchVersion } from "./upgrade.ts";
import type { Enums } from "./values.ts";
import { coerceArgs, parseInteger, ValueError, withEnums } from "./values.ts";

export type Method = "create2" | "create3" | "create";

export type PrepareInput = {
	contract: string;
	args?: unknown;
	value?: string;
	label?: string;
	version?: number;
	method?: Method;
	salt?: Hex;
	/** an address for each library the contract links (fully qualified name → address); any left out get their default */
	libraries?: Record<string, string>;
	/**
	 * deploy behind an ERC-1967 proxy: `contract` is the implementation, already deployed at
	 * `implementation`; the proxy calls `initializer` (a name or signature; default `initialize`
	 * when it has one, "" for none) with `args`, or `data` when it's encoded already. With an
	 * `owner`, it's an ownable proxy: the owner upgrades it, instead of the implementation (UUPS)
	 */
	proxy?: { implementation: string; owner?: string; initializer?: string; args?: unknown[]; data?: Hex };
	/**
	 * upgrade the proxy recorded as `label` (latest, or `version`) to `implementation`, an already
	 * deployed `contract`, then call `call` (a name or signature) with `args`; see prepareUpgrade
	 */
	upgrade?: {
		label: string;
		version?: number;
		implementation: string;
		call?: string;
		args?: unknown[];
		data?: Hex;
		/** upgrade even though the new implementation's storage layout doesn't match the proxy's */
		unsafeSkipStorageCheck?: boolean;
	};
	from: Address;
};

export type Prepared = {
	id: string;
	contract: Contract;
	args: unknown[];
	argsEncoded: Hex;
	initcode: Hex;
	label: string;
	version: number;
	method: Method;
	salt?: Hex;
	/** linked into `contract` (whose code is already linked) */
	libraries?: Libraries;
	/** behind a proxy: `contract` is the proxy, and `abi` is what answers at its address (see abiBehind) */
	proxy?: ProxyInfo;
	abi?: Abi;
	/** …and its enums' member names (the implementation's) */
	enums?: Enums;
	/** an upgrade of the recorded proxy `label` v`version` (at `predicted`), not a deployment */
	upgrade?: UpgradeInfo;
	/** an upgrade: the new implementation's storage layout, for the proxy's record */
	layout?: SolcLayout;
	from: Address;
	tx: { to: Address | null; data: Hex; value: bigint };
	predicted: Address;
	createdAt: number;
};

export type PrepareResult = {
	ok: boolean;
	prepareId?: string;
	label?: string;
	version?: number;
	method?: Method;
	salt?: Hex;
	/** the libraries it would be linked to */
	libraries?: Libraries;
	/** behind a proxy: the proxy contract, and what it points at and calls */
	proxy?: ProxyInfo & { contract: string };
	/** an upgrade: the proxy's implementation, from and to */
	upgrade?: UpgradeInfo;
	tx?: Prepared["tx"];
	/** Creation code + ABI-encoded constructor args (what the factory or CREATE runs). */
	initcode?: Hex;
	argsEncoded?: Hex;
	predictedAddress?: Address;
	gas?: bigint;
	fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas?: bigint; baseFeePerGas?: bigint };
	/** cost includes it; on Arbitrum it's already in `gas` (eth_estimateGas counts it), so it's shown, not added */
	cost?: { max: bigint; likely: bigint };
	/** rollups: the L1 data fee, in wei of the gas token */
	l1Fee?: { wei: bigint; inGas: boolean };
	warnings: string[];
	/** CREATE2 and CREATE3: what the constructor would hand to the factory (also in `warnings`) */
	ownership?: string[];
	/** bytes of code the contract would have on chain, and of init code the deployment runs */
	size?: CodeSize;
	/** CREATE2: this exact deployment is already at the address with no record; `adopt` records it */
	onChain?: boolean;
	/** when `version` is taken: one to use instead */
	nextVersion?: number;
	/** `title`: what's wrong in a few words, when the message needs one */
	errors: { path?: string; title?: string; message: string }[];
};

export type AnvilInfo = {
	url: string;
	/** Name of the forked chain, or null for a fresh chain. */
	fork: string | null;
	forkBlock: number | null;
	/** quench started this anvil (`--anvil`), vs. found one at --rpc. */
	spawned: boolean;
	accounts: Address[];
};

export type Context = {
	project: Project;
	chain: ChainContext;
	store: Store;
	contracts: Contract[];
	/** Set when quench started its own anvil (`--anvil`). */
	anvil?: AnvilInfo;
};

/** Default CREATE2 salt: keccak256(abi.encode(label, version)). */
export function defaultSalt(label: string, version: number): Hex {
	return keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }], [label, BigInt(version)]));
}

/** Hex revert data from a viem error, if any. */
function revertData(err: unknown): Hex | undefined {
	let found: Hex | undefined;
	const visit = (e: unknown) => {
		const d = (e as { data?: unknown })?.data;
		if (typeof d === "string" && isHex(d) && d.length >= 10) found ??= d;
		else if (d && typeof d === "object") {
			const dd = (d as { data?: unknown }).data;
			if (typeof dd === "string" && isHex(dd) && dd.length >= 10) found ??= dd;
		}
	};
	if (err instanceof BaseError) err.walk((e) => (visit(e), false));
	else visit(err);
	return found;
}

export function describeRevert(err: unknown, contract?: Contract): string {
	const data = revertData(err);
	if (data) {
		try {
			const r = decodeErrorResult({ abi: contract?.abi ?? [], data });
			if (r.errorName === "Error") return `reverted: ${r.args?.[0]}`;
			if (r.errorName === "Panic") return `panicked: code 0x${(r.args?.[0] as bigint).toString(16)}`;
			return `reverted: ${r.errorName}(${(r.args ?? []).map(String).join(", ")})`;
		} catch {
			return `reverted with data ${data.slice(0, 74)}${data.length > 74 ? "…" : ""}`;
		}
	}
	if (isInsufficientFunds(err)) return "the sender doesn't have enough ether for this transaction";
	return `reverted: ${rpcMessage(err)}`;
}

/** What the node said: viem shortens some RPC errors to a generic message (-32003 is "Transaction creation failed."). */
function rpcMessage(err: unknown): string {
	if (!(err instanceof BaseError)) return (err as Error)?.message ?? String(err);
	const rpc = err.walk((e) => e instanceof RpcError) as RpcError | null;
	return rpc?.details || err.shortMessage;
}

/** The node refused the transaction because the sender can't pay for gas and value. */
export function isInsufficientFunds(err: unknown): boolean {
	return /insufficient funds/i.test(err instanceof BaseError ? `${rpcMessage(err)} ${err.details}` : String((err as Error)?.message));
}

function isEoaCode(code: Hex | undefined) {
	return !code || code === "0x" || code.toLowerCase().startsWith("0xef0100"); // EIP-7702 delegation
}

/** Gas (an estimate failing is an error), fees, cost (with the rollup L1 fee) for sending `tx` as `call`. */
export async function estimateCosts(
	client: Context["chain"]["client"],
	call: { account: Address; to?: Address; data: Hex; value: bigint },
	tx: Prepared["tx"],
	from: Address,
	errorsFrom: Contract,
	errors: PrepareResult["errors"],
	warnings: string[],
): Promise<Pick<PrepareResult, "gas" | "fees" | "cost" | "l1Fee">> {
	let gas: bigint | undefined;
	let fees: PrepareResult["fees"];
	let cost: PrepareResult["cost"];
	let l1Cost: PrepareResult["l1Fee"];
	try {
		gas = await client.estimateGas(call);
	} catch (err) {
		errors.push({ message: `gas estimate: ${describeRevert(err, errorsFrom)}` });
	}
	try {
		const block = await client.getBlock();
		const linea = await lineaGasPrice(client, block.baseFeePerGas ?? 0n);
		if (linea !== undefined) {
			// Linea: the L1 data part of its priority fee is the L1 fee below
			fees = { maxFeePerGas: linea, maxPriorityFeePerGas: linea - (block.baseFeePerGas ?? 0n), baseFeePerGas: block.baseFeePerGas ?? 0n };
		} else {
			try {
				const f = await client.estimateFeesPerGas();
				fees = { maxFeePerGas: f.maxFeePerGas!, maxPriorityFeePerGas: f.maxPriorityFeePerGas, baseFeePerGas: block.baseFeePerGas ?? undefined };
			} catch {
				fees = { maxFeePerGas: await client.getGasPrice() };
			}
		}
		if (gas) {
			const likelyPrice = fees.baseFeePerGas !== undefined ? fees.baseFeePerGas + (fees.maxPriorityFeePerGas ?? 0n) : fees.maxFeePerGas;
			cost = { max: gas * fees.maxFeePerGas, likely: gas * likelyPrice };
			const l1 = await l1Fee(client, { ...tx, gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, from }, likelyPrice);
			if (l1) {
				l1Cost = { wei: l1.wei, inGas: l1.kind === "arbitrum" };
				if (l1.kind !== "arbitrum") cost = { max: cost.max + l1.wei, likely: cost.likely + l1.wei };
			}
		}
	} catch (err) {
		warnings.push(`could not fetch fees: ${(err as Error).message.split("\n")[0]}`);
	}
	return { gas, fees, cost, l1Fee: l1Cost };
}

/**
 * Behind a proxy: the proxy contract, what it points at (and its owner), and the initializer call
 * its constructor makes. Problems go in `errors` (paths under `proxy.`, the initializer's arguments under `init.`).
 */
async function proxyCall(ctx: Context, impl: Contract, p: NonNullable<PrepareInput["proxy"]>, errors: PrepareResult["errors"]) {
	const kind = p.owner === undefined ? "erc1967" : "ownable";
	const proxy = proxyContract(ctx.contracts, kind);
	let owner: Address | undefined;
	if (p.owner !== undefined) {
		const param = [{ name: "owner", type: "address" }];
		try {
			owner = coerceArgs(param, await resolveNames(param, [p.owner], ensResolver(ctx)))[0] as Address;
			if (owner === zeroAddress) errors.push({ path: "proxy.owner", message: "the zero address can't upgrade the proxy: give it an owner" });
		} catch (err) {
			if (!(err instanceof ValueError)) throw err;
			errors.push({ path: "proxy.owner", message: `the proxy's owner: ${err.message}` });
		}
	}
	let implementation: Address = zeroAddress;
	try {
		implementation = getAddress(p.implementation);
		const code = await ctx.chain.client.getCode({ address: implementation });
		if (!code || code === "0x") errors.push({ path: "proxy.implementation", message: `no code at ${implementation}: deploy ${impl.name} first` });
	} catch (err) {
		if (err instanceof BaseError && !(err instanceof InvalidAddressError)) throw err;
		errors.push({ path: "proxy.implementation", message: "invalid implementation address" });
	}
	let fn: AbiFunction | undefined;
	try {
		fn = initializerOf(impl, p.initializer);
	} catch (err) {
		if (!(err instanceof QuenchError)) throw err;
		errors.push({ path: "proxy.initializer", message: err.message });
	}
	let data: Hex = "0x";
	if (p.data) data = p.data;
	else if (fn) {
		try {
			data = initData(fn, coerceArgs(withEnums(fn.inputs, impl.enums), await resolveNames(fn.inputs, p.args ?? [], ensResolver(ctx))));
		} catch (err) {
			if (!(err instanceof ValueError)) throw err;
			errors.push({ path: `init.${err.path}`, message: err.message });
		}
	}
	const record = ctx.store.all().find((r) => r.address.toLowerCase() === implementation.toLowerCase());
	const info: ProxyInfo = {
		kind,
		implementation,
		...(owner ? { owner } : {}),
		...(record ? { implementationLabel: record.label, implementationVersion: record.version } : {}),
		...(fn ? { initializer: toFunctionSignature(fn) } : {}),
	};
	return { proxy, data, info };
}

/** Each library `c` links: the address given, else its default (see `librarySlots`), checked against the chain. */
export async function resolveLibraries(ctx: Context, c: Contract, given: Record<string, string> = {}) {
	const errors: PrepareResult["errors"] = [];
	const warnings: string[] = [];
	const libraries = await chooseLibraries(ctx, c, given, errors, warnings);
	return { libraries, errors, warnings };
}

async function chooseLibraries(
	ctx: Context,
	c: Contract,
	given: Record<string, string>,
	errors: PrepareResult["errors"],
	warnings: string[],
): Promise<Libraries> {
	if (!c.links?.length) return {};
	const { client } = ctx.chain;
	const hasCode = async (address: Address) => {
		const code = await client.getCode({ address });
		return !!code && code !== "0x";
	};
	const libraries: Libraries = {};
	for (const slot of await librarySlots(ctx.contracts, ctx.store.all(), c, hasCode)) {
		const path = `libraries.${slot.fqn}`;
		const text = given[slot.fqn]?.trim();
		if (!text && !slot.default) {
			errors.push({ path, message: `${slot.name} isn't deployed on ${ctx.chain.chain.name}: deploy it first, or give the address of one` });
			continue;
		}
		let address: Address;
		try {
			address = getAddress(text || slot.default!);
		} catch {
			errors.push({ path, message: `${slot.name}: invalid address` });
			continue;
		}
		const choice = slot.choices.find((x) => x.address.toLowerCase() === address.toLowerCase());
		const code = choice?.onChain === false ? "0x" : await client.getCode({ address });
		if (!code || code === "0x") {
			errors.push({ path, message: `no code at ${address}` });
			continue;
		}
		const lib = libraryContract(ctx.contracts, slot.fqn, c);
		const built = choice?.deterministic || choice?.records.some((r) => r.sameCode) || (lib && !lib.links?.length && codeMatches(code, lib.deployedBytecode));
		if (!built) warnings.push(`the ${slot.name} at ${address} isn't the ${slot.name} in this build`);
		libraries[slot.fqn] = address;
	}
	return libraries;
}

export async function prepare(ctx: Context, input: PrepareInput): Promise<{ result: PrepareResult; prepared?: Prepared }> {
	const errors: PrepareResult["errors"] = [];
	const warnings: string[] = [];
	const done = (extra: Partial<PrepareResult> = {}) => ({ result: { ok: false, warnings, errors, ...extra } });

	const matches = findContracts(ctx.contracts, input.contract);
	if (matches.length !== 1) {
		errors.push({
			message: matches.length
				? `"${input.contract}" is ambiguous: ${matches.map((c) => c.id).join(", ")}`
				: `no contract "${input.contract}"`,
		});
		return done();
	}
	const found = matches[0]!;
	if (!found.deployable) errors.push({ message: `${found.id} is abstract or an interface` });
	// behind a proxy, `found` is the implementation and the proxy is what's deployed
	const behind = input.proxy ? await proxyCall(ctx, found, input.proxy, errors) : undefined;
	const libraries = behind ? {} : await chooseLibraries(ctx, found, input.libraries ?? {}, errors, warnings);
	// linked, the code is what goes on chain (and in the record)
	const contract = behind ? behind.proxy : errors.length ? found : linkContract(found, libraries);
	// errors and owner() are the implementation's, reached through the proxy
	const through: Contract = behind ? { ...contract, abi: [...contract.abi, ...found.abi] } : contract;
	// the record keeps the implementation's storage layout, to check upgrades against
	const layout = behind ? (await layoutOf(ctx, found)).layout : undefined;
	const proxied = behind ? { proxy: { ...behind.info, ...(layout ? { layout } : {}) }, abi: abiBehind(behind.info.kind, found.abi), enums: found.enums } : {};
	if (behind) warnings.push(...proxyWarnings(behind.info.kind, found, behind.proxy));
	const shown = behind ? { ...behind.info, contract: behind.proxy.id } : undefined;

	let from: Address | undefined;
	try {
		from = getAddress(input.from);
	} catch {
		errors.push({ path: "from", message: "invalid sender address" });
	}

	let args: unknown[] = [];
	if (behind) args = proxyArgs(behind.info, behind.data);
	else {
		try {
			const params = contract.ctor?.inputs ?? [];
			args = coerceArgs(withEnums(params, contract.enums), await resolveNames(params, input.args ?? [], ensResolver(ctx)));
		} catch (err) {
			if (!(err instanceof ValueError)) throw err;
			errors.push({ path: err.path, message: err.message });
		}
	}

	let value = 0n;
	if (input.value !== undefined && input.value !== "") {
		try {
			value = parseInteger(input.value);
			if (value < 0n) throw new Error("negative");
		} catch (err) {
			errors.push({ path: "value", message: `invalid value: ${(err as Error).message}` });
		}
		if (value > 0n && contract.ctor?.stateMutability !== "payable") {
			errors.push({ path: "value", message: "constructor is not payable" });
		}
	}

	const label = input.label?.trim() || found.name;
	const version = input.version ?? ctx.store.nextVersion(label);
	const recorded = ctx.store.get(label, version);
	const versionError = ctx.store.checkNewVersion(label, version);
	if (versionError) errors.push({ path: "version", message: versionError });

	const method: Method = input.method ?? "create2";
	if (method === "create2" && !ctx.chain.create2) {
		errors.push({ path: "method", message: `the CREATE2 factory (${CREATE2_FACTORY}) isn't deployed on ${ctx.chain.chain.name}` });
	}
	if (method === "create3" && !ctx.chain.create3) {
		errors.push({ path: "method", message: `CreateX (${CREATEX}), which CREATE3 needs, isn't deployed on ${ctx.chain.chain.name}` });
	}
	let salt: Hex | undefined;
	let create3: ReturnType<typeof create3Addresses> | undefined;
	if (method === "create3" && from) {
		salt = input.salt ?? lockedSalt(from, defaultSalt(label, version));
		const guard = guardSalt(salt, from, ctx.chain.chain.id);
		if ("error" in guard) errors.push({ path: "salt", message: guard.error });
		else {
			create3 = create3Addresses(guard.guarded);
			if (guard.open) warnings.push(OPEN_SALT);
		}
	}
	if (method === "create2") {
		// a library goes where forge script would put it: salt 0, the same address on every chain
		salt = input.salt ?? (contract.library ? LIBRARY_SALT : defaultSalt(label, version));
		if (!isHex(salt) || salt.length !== 66) errors.push({ path: "salt", message: "salt must be 32 bytes of hex" });
	}

	const libs = contract.links?.length ? libraries : undefined;
	// a version that can't be used still has an address to show (and maybe the reason: it's the recorded one)
	if (errors.some((e) => e.path !== "version") || !from) return done({ label, version, method, salt, libraries: libs });

	const initcode = encodeDeployData({ abi: contract.abi, bytecode: contract.bytecode, args } as Parameters<typeof encodeDeployData>[0]);
	const argsEncoded = `0x${initcode.slice(contract.bytecode.length)}` as Hex;
	const { client } = ctx.chain;

	let tx: Prepared["tx"];
	let predicted: Address;
	if (create3) {
		tx = { to: CREATEX, data: create3Data(salt!, initcode), value };
		predicted = create3.address;
	} else if (method === "create2") {
		tx = { to: CREATE2_FACTORY, data: concat([salt!, initcode]), value };
		predicted = getContractAddress({ opcode: "CREATE2", from: CREATE2_FACTORY, salt: salt!, bytecode: initcode });
	} else {
		const code = await client.getCode({ address: from });
		if (!isEoaCode(code)) {
			errors.push({ path: "method", message: "CREATE needs an EOA sender; this account is a smart contract. Use CREATE2 or CREATE3." });
			return done({ label, version, method });
		}
		const nonce = await client.getTransactionCount({ address: from, blockTag: "pending" });
		tx = { to: null, data: initcode, value };
		predicted = getContractAddress({ from, nonce: BigInt(nonce) });
		warnings.push("the address depends on your account's nonce; sending any other transaction first changes it");
	}

	if (errors.length) {
		if (recorded) {
			const here = recorded.address.toLowerCase() === predicted.toLowerCase();
			errors.splice(0, errors.length, {
				path: "version",
				title: here ? "Address in use" : "Version in use",
				message: here ? `${label} v${version} is already deployed here.` : `${label} v${version} is already deployed, at ${recorded.address}.`,
			});
		}
		return done({ label, version, nextVersion: ctx.store.latest(label) && ctx.store.nextVersion(label), method, salt, libraries: libs, proxy: shown, initcode, predictedAddress: predicted });
	}

	const existing = await client.getCode({ address: predicted });
	if (existing && existing !== "0x") {
		// a CREATE2 address commits to the salt and the exact init code (constructor args included),
		// so code there is this deployment: it can be recorded (adopted) instead of sent again
		if (method === "create2") {
			const prepared: Prepared = { id: crypto.randomUUID(), contract, args, argsEncoded, initcode, label, version, method, salt, libraries: libs, ...proxied, from, tx, predicted, createdAt: Date.now() };
			return { prepared, result: { ok: true, prepareId: prepared.id, warnings, errors, onChain: true, label, version, method, salt, libraries: libs, proxy: shown, tx, initcode, argsEncoded, predictedAddress: predicted } };
		}
		errors.push({
			title: "Address in use",
			message: create3
				? `this salt was already used: there's code at ${predicted}, and quench has no record of it. A CREATE3 address doesn't prove what was deployed there. ${codeMatches(existing, contract.deployedBytecode) ? `It looks like this build's ${contract.name}, so you can import it by its address; or use` : "Use"} another version, or another salt`
				: `${predicted} already has code but quench has no record of it`,
		});
		// the default salt has the version in it
		return done({ label, version, nextVersion: create3 && !input.salt ? version + 1 : undefined, method, salt, predictedAddress: predicted, tx });
	}

	const call = { account: from, to: tx.to ?? undefined, data: tx.data, value: tx.value };
	const creator: Creator | undefined = create3
		? { address: create3.proxy, name: "CREATE3 proxy (made for this deployment only)", data: initcode, override: returningProxy(create3.proxy) }
		: method === "create2"
			? { address: CREATE2_FACTORY, name: "CREATE2 factory", data: tx.data }
			: undefined;
	// The factories drop revert data, so when one fails, replay the plain creation
	// with the same msg.sender the constructor would see, for a reason.
	const whyFactoryFailed = async (by: Creator) => {
		try {
			await client.call({ account: by.address, data: initcode, value, ...(create3 && value ? { stateOverride: [{ address: by.address, balance: value }] } : {}) });
			return create3 ? "CreateX can't deploy with this salt; if it was used before, take another version or salt" : "constructor failed";
		} catch (err) {
			return describeRevert(err, through);
		}
	};
	try {
		const res = await client.call(call);
		if (creator) {
			const returned = res.data && res.data.length >= 42 ? getAddress(`0x${res.data.slice(-40)}`) : undefined;
			if (returned !== predicted) errors.push({ message: `simulation: ${await whyFactoryFailed(creator)}` });
		}
	} catch (err) {
		if (isInsufficientFunds(err)) {
			const symbol = ctx.chain.chain.nativeCurrency.symbol;
			const has = from ? await client.getBalance({ address: from }).catch(() => undefined) : undefined;
			errors.push({ message: `the sender has ${has === undefined ? "less" : `${formatEther(has)} ${symbol}, less`} than the ${formatEther(value)} ${symbol} this sends` });
			return done({ label, version, method, salt, predictedAddress: predicted, tx });
		}
		// (CreateX always reverts with its own error)
		const reason = creator && (create3 || !revertData(err)) ? await whyFactoryFailed(creator) : describeRevert(err, through);
		errors.push({ message: `simulation: ${reason}` });
	}

	// too big fails as "constructor failed"; say why first. Some chains allow more: the simulation decides.
	const size: CodeSize = { code: byteLength(contract.deployedBytecode), initcode: byteLength(initcode) };
	const tooBig = sizeProblems(size);
	if (tooBig.length && errors.length) errors.unshift(...tooBig.map((message) => ({ message })));
	else warnings.push(...tooBig.map((m) => `${m}, but ${ctx.chain.chain.name} accepted it in the simulation`));

	let ownership: string[] | undefined;
	if (!errors.length && creator) {
		ownership = await factoryOwnership(client, through.abi, creator, value, from);
		warnings.push(...ownership);
	}
	const { gas, fees, cost, l1Fee: l1Cost } = errors.length ? {} : await estimateCosts(client, call, tx, from, through, errors, warnings);

	const base = { size, label, version, method, salt, libraries: libs, proxy: shown, tx, initcode, argsEncoded, predictedAddress: predicted, gas, fees, cost, l1Fee: l1Cost, ownership };
	if (errors.length) return done(base);

	const prepared: Prepared = {
		id: crypto.randomUUID(),
		contract,
		args,
		argsEncoded,
		initcode,
		label,
		version,
		method,
		salt,
		libraries: libs,
		...proxied,
		from,
		tx,
		predicted,
		createdAt: Date.now(),
	};
	return { prepared, result: { ok: true, prepareId: prepared.id, warnings, errors, ...base } };
}

/**
 * Record a CREATE2 deployment that's already on chain (`prepare` said `onChain`). The address
 * proves the code and arguments; quench also looks for the transaction that created it (the first
 * block with code, then a transaction there that called the factory with this salt + init code),
 * so the record can be complete. Without archive state, or when the factory was called from inside
 * another contract (a smart account), the record has no transaction.
 */
export async function adopt(ctx: Context, p: Prepared, { findTx = true } = {}): Promise<StoredDeployment> {
	const { client } = ctx.chain;
	if (p.method !== "create2") throw new QuenchError("only a CREATE2 deployment can be adopted (its address proves its code)");
	const code = await client.getCode({ address: p.predicted });
	if (!code || code === "0x") throw new QuenchError(`no code at ${p.predicted}`);
	const created = findTx ? await creationBlock(client, p.predicted) : undefined;
	if (created !== undefined) {
		const block = await client.getBlock({ blockNumber: created, includeTransactions: true }).catch(() => undefined);
		const tx = block?.transactions.find((t) => t.to?.toLowerCase() === CREATE2_FACTORY.toLowerCase() && t.input.toLowerCase() === p.tx.data.toLowerCase());
		if (tx) return finalize(ctx, { ...p, from: getAddress(tx.from) }, tx.hash, { adopted: true });
	}
	const block = await client.getBlock(created !== undefined ? { blockNumber: created } : {});
	const c = p.contract;
	return ctx.store.write({
		address: p.predicted,
		abi: p.abi ?? c.abi,
		args: p.args,
		bytecode: c.bytecode,
		deployedBytecode: c.deployedBytecode,
		metadata: c.rawMetadata,
		quench: quenchVersion(),
		label: p.label,
		version: p.version,
		artifact: c.fqn,
		chainId: ctx.chain.chain.id,
		block: Number(block.number),
		txIndex: 0,
		timestamp: new Date(Number(block.timestamp) * 1000).toISOString(),
		adopted: true,
		method: p.method,
		salt: p.salt,
		...(p.libraries ? { libraries: p.libraries } : {}),
		...enumsFor(p),
		...(p.proxy ? { proxy: p.proxy } : {}),
		codeHash: codeHash(c.bytecode, c.deployedBytecode),
		argsEncoded: p.argsEncoded,
		compiler: c.compiler,
		verified: {},
	});
}

/** The record's `enums`: those of the ABI it gets (behind a proxy, the implementation's). */
function enumsFor(p: Prepared): { enums?: Enums } {
	const enums = p.abi ? p.enums : p.contract.enums;
	return enums ? { enums } : {};
}

/** The first block with code at `address` (binary search over historical state), or undefined if the RPC can't say. */
export async function creationBlock(client: Context["chain"]["client"], address: Address): Promise<bigint | undefined> {
	try {
		const has = async (n: bigint) => {
			const code = await client.getCode({ address, blockNumber: n });
			return !!code && code !== "0x";
		};
		// cacheTime 0: viem caches the block number for a few seconds, which can predate the deployment
		let hi = await client.getBlockNumber({ cacheTime: 0 });
		if (!(await has(hi))) return undefined;
		let lo = 0n;
		if (await has(lo)) return lo;
		while (hi - lo > 1n) {
			const mid = (lo + hi) / 2n;
			if (await has(mid)) hi = mid;
			else lo = mid;
		}
		return hi;
	} catch {
		return undefined; // no archive state
	}
}

/** Wait for the deployment tx, check it did what was prepared, and record it. */
export async function finalize(ctx: Context, p: Prepared, hash: Hex, { timeout = 15 * 60_000, adopted = false } = {}): Promise<StoredDeployment> {
	if (p.upgrade) return finalizeUpgrade(ctx, p, hash, { timeout });
	const { client } = ctx.chain;
	let receipt;
	try {
		receipt = await client.waitForTransactionReceipt({ hash, timeout });
	} catch (err) {
		throw new QuenchError(`no receipt for ${hash}: ${(err as Error).message.split("\n")[0]}`);
	}
	if (receipt.status !== "success") throw new QuenchError(`transaction ${hash} reverted`);

	const tx = await client.getTransaction({ hash });
	if (p.method === "create") {
		const same =
			tx.from.toLowerCase() === p.from.toLowerCase() &&
			tx.to === null &&
			tx.input.toLowerCase() === p.tx.data.toLowerCase() &&
			tx.value === p.tx.value;
		if (!same) throw new QuenchError(`transaction ${hash} isn't the prepared deployment`);
		if (receipt.contractAddress?.toLowerCase() !== p.predicted.toLowerCase()) {
			throw new QuenchError(`deployed to ${receipt.contractAddress}, expected ${p.predicted} (nonce changed?)`);
		}
	}
	// For CREATE2 the address commits to the exact initcode + salt, so code at the
	// predicted address (which was empty when prepared) proves the deployment. This also
	// works for smart-account wallets, whose tx goes through the account, not the factory.
	// (at that block when the node keeps old state; otherwise now, e.g. a Safe batch executed days ago)
	const code = await client.getCode({ address: p.predicted, blockNumber: receipt.blockNumber }).catch(() => client.getCode({ address: p.predicted }));
	if (!code || code === "0x") throw new QuenchError(`no code at ${p.predicted} after ${hash}`);

	const c = p.contract;
	// a CREATE3 address says nothing about the code: it's proven by the transaction prepared here having
	// made it, or (a smart account's, inside another transaction) by the code itself
	if (p.method === "create3") {
		const sent = tx.to?.toLowerCase() === CREATEX.toLowerCase() && tx.input.toLowerCase() === p.tx.data.toLowerCase();
		if (!sent && !codeMatches(code, c.deployedBytecode)) throw new QuenchError(`the code at ${p.predicted} after ${hash} isn't ${c.name}'s`);
	}

	const block = await client.getBlock({ blockNumber: receipt.blockNumber });
	const record: DeploymentRecord = {
		address: p.predicted,
		abi: p.abi ?? c.abi,
		args: p.args,
		transactionHash: hash,
		receipt: {
			from: receipt.from,
			to: receipt.to,
			contractAddress: receipt.contractAddress ?? null,
			transactionIndex: receipt.transactionIndex,
			gasUsed: receipt.gasUsed.toString(),
			effectiveGasPrice: receipt.effectiveGasPrice.toString(),
			blockHash: receipt.blockHash,
			blockNumber: Number(receipt.blockNumber),
			status: 1,
		},
		bytecode: c.bytecode,
		deployedBytecode: c.deployedBytecode,
		metadata: c.rawMetadata,
		quench: quenchVersion(),
		label: p.label,
		version: p.version,
		artifact: c.fqn,
		chainId: ctx.chain.chain.id,
		block: Number(receipt.blockNumber),
		txIndex: receipt.transactionIndex,
		timestamp: new Date(Number(block.timestamp) * 1000).toISOString(),
		deployer: p.from,
		method: p.method,
		salt: p.salt,
		value: p.tx.value ? p.tx.value.toString() : undefined,
		...(p.libraries ? { libraries: p.libraries } : {}),
		...enumsFor(p),
		...(p.proxy ? { proxy: p.proxy } : {}),
		codeHash: codeHash(c.bytecode, c.deployedBytecode),
		argsEncoded: p.argsEncoded,
		compiler: c.compiler,
		verified: {},
		...(adopted ? { adopted: true as const } : {}),
	};
	return ctx.store.write(record);
}
