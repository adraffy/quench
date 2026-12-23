// Upgrading a proxy quench recorded: point it at a new implementation with upgradeToAndCall (the
// current implementation's for UUPS, the proxy's own for an ownable one), optionally calling
// something on it (a reinitializer). The proxy keeps
// its address and record; the record takes the new implementation's ABI and notes the upgrade.

import type { AbiFunction, Address, Hex } from "viem";
import { encodeFunctionData, formatEther, getAddress, toFunctionSignature } from "viem";
import type { Contract } from "./artifacts.ts";
import { findContracts } from "./artifacts.ts";
import type { Context, Prepared, PrepareInput, PrepareResult } from "./deploy.ts";
import { describeRevert, estimateCosts, isInsufficientFunds } from "./deploy.ts";
import { ensResolver, resolveNames } from "./ens.ts";
import { QuenchError } from "./errors.ts";
import { compareLayouts, currentLayout, layoutOf } from "./layout.ts";
import { abiBehind, implementationOf, initData, initializerOf, proxyWarnings } from "./proxy.ts";
import type { SolcLayout } from "./storage.ts";
import type { StoredDeployment } from "./store.ts";
import { coerceArgs, parseInteger, ValueError, withEnums } from "./values.ts";

/** What an upgrade changes: the proxy's implementation, from one to the other, and the call made after. */
export type UpgradeInfo = {
	from: Address;
	to: Address;
	/** the new implementation's record, when quench has one */
	implementationLabel?: string;
	implementationVersion?: number;
	/** the function called on the new implementation, if any (its signature) */
	call?: string;
};

/** An upgrade as the proxy's record keeps it. */
export type UpgradeRecord = UpgradeInfo & { transactionHash: Hex; block: number; timestamp: string };

/** The proxy's upgrade function, from its record's ABI: upgradeToAndCall, or upgradeTo when there's nothing to call. */
export function upgradeFunction(abi: StoredDeployment["abi"], call: boolean): AbiFunction | undefined {
	const fns = abi.filter((x): x is AbiFunction => x.type === "function");
	return fns.find((f) => toFunctionSignature(f) === "upgradeToAndCall(address,bytes)") ?? (call ? undefined : fns.find((f) => toFunctionSignature(f) === "upgradeTo(address)"));
}

/** The upgrade function's calldata: point at `to`, then call `data` on it. */
export function upgradeCalldata(fn: AbiFunction, to: Address, data: Hex): Hex {
	return encodeFunctionData({ abi: [fn], functionName: fn.name, args: fn.inputs.length === 2 ? [to, data] : [to] });
}

/**
 * Prepare upgrading the proxy recorded as `input.upgrade.label` (its latest version, or
 * `version`) to `input.upgrade.implementation`, an already deployed `input.contract`.
 */
export async function prepareUpgrade(ctx: Context, input: PrepareInput): Promise<{ result: PrepareResult; prepared?: Prepared }> {
	const errors: PrepareResult["errors"] = [];
	const warnings: string[] = [];
	const done = (extra: Partial<PrepareResult> = {}) => ({ result: { ok: false, warnings, errors, ...extra } });
	const u = input.upgrade!;
	const { client } = ctx.chain;

	const matches = findContracts(ctx.contracts, input.contract);
	if (matches.length !== 1) {
		errors.push({ message: matches.length ? `"${input.contract}" is ambiguous: ${matches.map((c) => c.id).join(", ")}` : `no contract "${input.contract}"` });
		return done();
	}
	const impl = matches[0]!;
	let from: Address | undefined;
	try {
		from = getAddress(input.from);
	} catch {
		errors.push({ path: "from", message: "invalid sender address" });
	}

	const record = u.version !== undefined ? ctx.store.get(u.label, u.version) : ctx.store.latest(u.label);
	const which = `${u.label}${u.version !== undefined ? ` v${u.version}` : ""}`;
	if (!record) errors.push({ path: "upgrade.label", message: `nothing recorded as ${which} on ${ctx.chain.chain.name}` });
	else if (!record.proxy) errors.push({ path: "upgrade.label", message: `${record.label} v${record.version} isn't a proxy quench deployed` });
	else if (record.readonly && !ctx.store.ephemeral) errors.push({ path: "upgrade.label", message: `${record.label} v${record.version} is read-only here` });
	if (!record?.proxy || (record.readonly && !ctx.store.ephemeral)) return done();

	let to: Address | undefined;
	try {
		to = getAddress(u.implementation);
		const code = await client.getCode({ address: to });
		if (!code || code === "0x") errors.push({ path: "upgrade.implementation", message: `no code at ${to}: deploy ${impl.name} first` });
	} catch (err) {
		if (err instanceof QuenchError) throw err;
		errors.push({ path: "upgrade.implementation", message: "invalid implementation address" });
	}
	const current = (await implementationOf(client, record.address).catch(() => undefined)) ?? record.proxy.implementation;
	if (to && current.toLowerCase() === to.toLowerCase()) errors.push({ message: `${record.label} v${record.version} already points at ${to}` });
	if (current.toLowerCase() !== record.proxy.implementation.toLowerCase()) {
		warnings.push(`${record.label} v${record.version} points at ${current} on chain, not ${record.proxy.implementation} as recorded: it was upgraded some other way`);
	}

	// the call made on the new implementation once the proxy points at it (a reinitializer, say)
	let fn: AbiFunction | undefined;
	if (u.call) {
		try {
			fn = initializerOf(impl, u.call);
		} catch (err) {
			if (!(err instanceof QuenchError)) throw err;
			errors.push({ path: "upgrade.call", message: err.message });
		}
	}
	let data: Hex = u.data ?? "0x";
	if (!u.data && fn) {
		try {
			data = initData(fn, coerceArgs(withEnums(fn.inputs, impl.enums), await resolveNames(fn.inputs, u.args ?? [], ensResolver(ctx))));
		} catch (err) {
			if (!(err instanceof ValueError)) throw err;
			errors.push({ path: `init.${err.path}`, message: err.message });
		}
	}
	// the record's ABI is what answers at the proxy: the current implementation's functions (UUPS), or its own (ownable)
	const upgradeFn = upgradeFunction(record.abi, data !== "0x");
	if (!upgradeFn) errors.push({ message: `${record.label} v${record.version} has no upgradeToAndCall(address,bytes)${data === "0x" ? " or upgradeTo(address)" : ""}: is its implementation UUPS?` });

	warnings.push(...proxyWarnings(record.proxy.kind, impl));

	// the new implementation must read the proxy's storage the way the old one wrote it
	const layout = await checkLayout(ctx, record, current, impl);
	warnings.push(...layout.warnings);
	if (layout.error && u.unsafeSkipStorageCheck) warnings.push(`Storage layout check skipped: ${layout.error}`);
	else if (layout.error) errors.push({ path: "layout", message: layout.error });

	let value = 0n;
	if (input.value !== undefined && input.value !== "") {
		try {
			value = parseInteger(input.value);
		} catch (err) {
			errors.push({ path: "value", message: `invalid value: ${(err as Error).message}` });
		}
	}
	if (errors.length || !from || !to || !upgradeFn) return done({ label: record.label, version: record.version });

	const implRecord = ctx.store.all().find((r) => r.address.toLowerCase() === to!.toLowerCase());
	const info: UpgradeInfo = {
		from: current,
		to,
		...(implRecord ? { implementationLabel: implRecord.label, implementationVersion: implRecord.version } : {}),
		...(fn ? { call: toFunctionSignature(fn) } : {}),
	};
	const tx: Prepared["tx"] = { to: record.address, data: upgradeCalldata(upgradeFn, to, data), value };
	const call = { account: from, to: record.address, data: tx.data, value };
	// errors from either side: the old implementation (authorizing) or the new one (the call)
	const through: Contract = { ...impl, abi: [...record.abi, ...impl.abi] };
	try {
		await client.call(call);
	} catch (err) {
		if (isInsufficientFunds(err)) {
			const symbol = ctx.chain.chain.nativeCurrency.symbol;
			const has = await client.getBalance({ address: from }).catch(() => undefined);
			errors.push({ message: `the sender has ${has === undefined ? "less" : `${formatEther(has)} ${symbol}, less`} than the ${formatEther(value)} ${symbol} this sends` });
		} else errors.push({ message: `simulation: ${describeRevert(err, through)}` });
	}
	const costs = errors.length ? {} : await estimateCosts(client, call, tx, from, through, errors, warnings);
	const base = { label: record.label, version: record.version, upgrade: info, tx, predictedAddress: record.address, ...costs };
	if (errors.length) return done(base);

	const prepared: Prepared = {
		id: crypto.randomUUID(),
		contract: impl,
		args: [],
		argsEncoded: "0x",
		initcode: "0x",
		label: record.label,
		version: record.version,
		method: record.method ?? "create",
		from,
		tx,
		predicted: record.address,
		upgrade: info,
		...(layout.next ? { layout: layout.next } : {}),
		createdAt: Date.now(),
	};
	return { prepared, result: { ok: true, prepareId: prepared.id, warnings, errors, ...base } };
}

/**
 * Would `impl` read the storage of `proxy` (pointing at `current`) the way it was written? `error`
 * says what it would read wrong; `next` is `impl`'s layout, for the record once upgraded.
 */
export async function checkLayout(ctx: Context, proxy: StoredDeployment, current: Address, impl: Contract): Promise<{ error?: string; warnings: string[]; next?: SolcLayout }> {
	const warnings: string[] = [];
	const next = await layoutOf(ctx, impl);
	if (!next.layout) return { warnings: [`The storage layout wasn't checked: ${next.why}`] };
	if (next.edited) warnings.push(`${impl.name}'s sources were edited since the build: its storage layout (from forge inspect) may not be the built code's`);
	const now = await currentLayout(ctx, proxy, current);
	if (!now.layout) return { warnings: [`The storage layout wasn't checked: ${now.why}`, ...warnings], next: next.layout };
	const check = compareLayouts(now.layout, next.layout);
	warnings.unshift(...check.warnings.map((w) => `Storage layout: ${w}`));
	if (!check.errors.length) return { warnings, next: next.layout };
	const list = check.errors.length > 4 ? [...check.errors.slice(0, 4), `${check.errors.length - 4} more`] : check.errors;
	return { error: `${impl.name} would read ${proxy.label}'s storage wrong: ${list.join("; ")}`, warnings, next: next.layout };
}

/** Wait for an upgrade's transaction, check the proxy points at the new implementation, and update its record. */
export async function finalizeUpgrade(ctx: Context, p: Prepared, hash: Hex, { timeout = 15 * 60_000 } = {}): Promise<StoredDeployment> {
	const { client } = ctx.chain;
	const u = p.upgrade!;
	let receipt;
	try {
		receipt = await client.waitForTransactionReceipt({ hash, timeout });
	} catch (err) {
		throw new QuenchError(`no receipt for ${hash}: ${(err as Error).message.split("\n")[0]}`);
	}
	if (receipt.status !== "success") throw new QuenchError(`transaction ${hash} reverted`);
	const now = await implementationOf(client, p.predicted);
	if (now?.toLowerCase() !== u.to.toLowerCase()) throw new QuenchError(`after ${hash}, ${p.label} v${p.version} points at ${now ?? "nothing"}, not ${u.to}`);
	const r = ctx.store.get(p.label, p.version);
	if (!r?.proxy) throw new QuenchError(`no proxy recorded as ${p.label} v${p.version}`);
	const block = await client.getBlock({ blockNumber: receipt.blockNumber });
	const upgrade: UpgradeRecord = { ...u, transactionHash: hash, block: Number(receipt.blockNumber), timestamp: new Date(Number(block.timestamp) * 1000).toISOString() };
	// the old implementation's layout no longer applies; the new one's, when known
	const { layout: _, ...was } = r.proxy;
	ctx.store.update(p.label, p.version, {
		abi: abiBehind(r.proxy.kind, p.contract.abi),
		enums: p.contract.enums,
		proxy: {
			...was,
			implementation: u.to,
			implementationLabel: u.implementationLabel,
			implementationVersion: u.implementationVersion,
			...(p.layout ? { layout: p.layout } : {}),
		},
		upgrades: [...(r.upgrades ?? []), upgrade],
	});
	return ctx.store.get(p.label, p.version)!;
}
