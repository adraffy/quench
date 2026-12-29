// Runs a deployment plan (named units): simulated on an anvil fork of the target chain, or live,
// with each transaction signed in the browser.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Abi, AbiFunction, AbiParameter, Address, Hex, Log } from "viem";
import {
	concat,
	decodeAbiParameters,
	decodeFunctionResult,
	encodeDeployData,
	encodeFunctionData,
	formatEther,
	getAddress,
	isAddress,
	numberToHex,
	toFunctionSignature,
} from "viem";
import type { Contract } from "../artifacts.ts";
import { findContracts } from "../artifacts.ts";
import { spawnAnvil } from "../anvil.ts";
import { resolveChain } from "../chain.ts";
import { codeHash } from "../codehash.ts";
import type { Libraries } from "../link.ts";
import { libraryName, linkContract, sameCode } from "../link.ts";
import type { ProxyInfo } from "../proxy.ts";
import { abiBehind, implementationOf, initData, initializerOf, proxyArgs, proxyContract, proxyWarnings } from "../proxy.ts";
import type { UpgradeInfo } from "../proxyupgrade.ts";
import { prepareUpgrade, upgradeFunction } from "../proxyupgrade.ts";
import { create3Data, lockedSalt, OPEN_SALT, readCreate3 } from "../createx.ts";
import type { Context, Method, Prepared } from "../deploy.ts";
import { adopt, defaultSalt, describeRevert, finalize, isInsufficientFunds, prepare, resolveLibraries } from "../deploy.ts";
import { fromVar } from "../env.ts";
import { QuenchError } from "../errors.ts";
import type { StoredDeployment } from "../store.ts";
import { Store } from "../store.ts";
import type { Resolver } from "../ens.ts";
import { ensResolver, resolveNames, resolveValue } from "../ens.ts";
import type { Enums } from "../values.ts";
import { coerceArgs, coerceValue, looksLikeName, memberOf, parseInteger, ValueError, withEnums } from "../values.ts";
import type { JournalStep, SentStep } from "./journal.ts";
import { Journal, sameTx, sentStep } from "./journal.ts";
import { l1Fee, lineaGasPrice } from "../l1fee.ts";
import type { SafeInfo } from "../safe.ts";
import { findExecution, safeInfo } from "../safe.ts";
import { oversizedBatch, TX_GAS_CAP } from "./batch.ts";
import type { EventParam, StepEvent } from "./events.ts";
import { EventDecoder, paramsOf } from "./events.ts";
import { loadScript } from "./load.ts";
import type { AnyHandle, Builtins, DeployOpts, Receipt, TxOpts, UnitDef, UnitKind, UpgradeOpts } from "./types.ts";

/** A transaction a unit sends. */
export type Step = {
	kind: "deploy" | "call";
	contract?: string;
	label?: string;
	/** deploy: the record's version and how it's deployed (a unit's steps can be two deployments: an implementation, then its proxy) */
	version?: number;
	method?: Method;
	address: Address;
	/** call: function signature */
	fn?: string;
	/** decoded args, JSON-safe */
	args?: unknown[];
	/** the args' names and types, from the ABI */
	params?: Param[];
	value?: string;
	gas: string;
	/** what was sent, for comparing with the live run */
	tx: { to: Address | null; data: Hex; value: string };
	/** rollups: the L1 data fee in wei (simulation; on top of `gas` × price, which leaves it out) */
	l1Fee?: string;
	/** live: the transaction hash */
	hash?: Hex;
	/** sent by an earlier, unfinished run of this plan (not sent again) */
	replayed?: boolean;
	/** sent with the others in one wallet_sendCalls batch (gas is then the batch's) */
	batched?: boolean;
	/** executed by the Safe, in the batch exported for it */
	safe?: boolean;
	/** the events it emitted (in the simulation, or a live receipt), decoded where quench has the ABI */
	events?: StepEvent[];
	/** events beyond the ones kept */
	moreEvents?: number;
};

/** A transaction about to be sent: a step without its outcome. */
/** an ABI parameter's name and type; a tuple's fields and an enum's member names too, to label values */
export type Param = EventParam;

export type StepDraft = Omit<Step, "gas" | "hash" | "replayed" | "batched" | "l1Fee" | "safe" | "events" | "moreEvents">;

/** One transaction of a batch: a step of the reviewed plan that hasn't been sent yet. */
export type BatchCall = {
	unit: string;
	n: number;
	index: number;
	step: StepDraft;
	tx: { to: Address; data: Hex; value: string };
};

/**
 * The reviewed plan's unsent transactions, in order, to send as one wallet_sendCalls batch;
 * or why they can't be.
 */
export function batchCalls(plan: Plan, { atomic = true }: { atomic?: boolean } = {}): BatchCall[] | string {
	if (plan.error) return "the plan has an error";
	const big = atomic ? oversizedBatch(plan) : undefined;
	if (big) return `one transaction would need ${big}`;
	const calls: BatchCall[] = [];
	for (const u of plan.units) {
		for (const [index, s] of u.steps.entries()) {
			if (s.replayed) continue;
			if (!s.tx.to) return "a CREATE deployment can't be batched";
			const { gas, hash, replayed, batched, l1Fee: _, safe: __, events: ___, moreEvents: ____, ...step } = s;
			calls.push({ unit: u.key, n: u.n, index, step, tx: { to: s.tx.to, data: s.tx.data, value: s.tx.value } });
		}
	}
	if (calls.length < 2) return "fewer than two transactions to send";
	return calls;
}

/**
 * Record a confirmed batch in the plan's journal, so the live run that follows replays its
 * transactions instead of asking for them again. `hashes[i]` is the transaction that carried
 * `calls[i]` (one hash for all of them when the wallet sent the batch as one transaction);
 * a missing hash ends what's recorded (that call and the rest are asked for one by one).
 */
/** What the journal keeps about a batched deploy step: the step's own record (an implementation's, behind a proxy), else its unit's. */
function deployOf(call: BatchCall, u: UnitPlan) {
	const method = call.step.method ?? u.method;
	return {
		address: call.step.address,
		label: call.step.label ?? u.label,
		version: call.step.version ?? u.version,
		method,
		salt: method === "create2" ? (call.tx.data.slice(0, 66) as Hex) : method === "create3" ? readCreate3(call.tx.data)?.salt : undefined,
	};
}

export function journalBatch(target: Context, scriptPath: string, plan: Plan, batchId: string, calls: BatchCall[], hashes: (Hex | undefined)[]) {
	const journal = Journal.openWritable(target.store.dir, scriptName(target, scriptPath), target.chain.chain.id, plan.sender);
	let recorded = 0;
	for (const [i, call] of calls.entries()) {
		const hash = hashes[i];
		if (!hash) break;
		const u = plan.units[call.n - 1]!;
		const deploy = call.step.kind === "deploy"
			? deployOf(call, u)
			: {};
		journal.set(call.unit, call.index, { kind: call.step.kind, tx: call.tx, hash, status: "sent", batch: batchId, ...deploy });
		recorded++;
	}
	return recorded;
}

/** What the browser is asked to sign during a live run. */
export type SignRequest = {
	id: string;
	unit: string;
	n: number;
	/** the transaction's position within its unit */
	index: number;
	step: StepDraft;
	tx: { to: Address | null; data: Hex; value: string; gas?: string };
};

/** Deploying behind a proxy: what the proxy's constructor gets, and what to show and record (`abi` is what answers at the proxy). */
type Behind = { impl: Contract; abi: Abi; implementation: Address; data: Hex; fn?: AbiFunction; initArgs: unknown[]; info: ProxyInfo };

export type UnitStatus = "deployed" | "adopted" | "reused" | "done" | "skipped" | "failed" | "not run";

export type UnitPlan = {
	n: number;
	key: string;
	kind: UnitKind;
	status: UnitStatus;
	/** units (and builtins like `wallet`) this unit read */
	deps: string[];
	contract?: string;
	label?: string;
	version?: number;
	address?: Address;
	method?: Method;
	/** deploy: decoded constructor args */
	args?: unknown[];
	/** deploy: the constructor's parameter names and types */
	params?: Param[];
	/** deploy: the next version the label can take (one past the highest recorded) */
	nextVersion?: number;
	/** deploy: the version was set in the page, not by the plan file */
	versionSet?: boolean;
	/** deploy: this version is recorded with other code or args */
	conflict?: boolean;
	/** things to know before sending, e.g. the CREATE2 factory would own the contract */
	warnings?: string[];
	/** deploy: the libraries linked in, by name */
	libraries?: Record<string, Address>;
	/** deploy behind a proxy: the proxy (this unit's address) points at this implementation, deployed or reused first */
	implementation?: { label: string; version: number; address: Address; status: UnitStatus };
	proxy?: ProxyInfo;
	/** upgrade: the proxy's implementation, from and to (this unit's label, version and address are the proxy's) */
	upgrade?: UpgradeInfo;
	/** the unit's value, JSON-safe (handles as addresses) */
	value?: unknown;
	/** prompt: where the value came from */
	source?: "set" | "default";
	steps: Step[];
	logs: string[];
	gas?: string;
};

export type PromptInfo = { key: string; type: string; label: string; description?: string; default?: unknown; value?: unknown; source?: "set" | "default" };

export type PlanError = { unit: string; n: number; message: string; at?: string };

export type Plan = {
	/** identifies this simulation, so a live run executes the plan that was reviewed */
	id: string;
	script: string;
	chain: { id: number; name: string };
	sender: Address;
	/** the ENS name the sender was given as (--from or QUENCH_FROM_<chainId>) */
	senderName?: string;
	/** flag: --from (or the page); env: QUENCH_FROM_<chainId>; records: the last deployer on record */
	senderSource: "flag" | "env" | "records" | "placeholder";
	units: UnitPlan[];
	prompts: PromptInfo[];
	error?: PlanError;
	gas: string;
	gasPrice?: string;
	cost?: string;
	/** rollups: the transactions' L1 data fees (wei), included in `cost` */
	l1Fee?: string;
	/** the most gas one transaction can use on the target chain: the block gas limit, or EIP-7825's 2^24 if lower */
	txGasLimit?: string;
	/** the sender has less than the plan needs (gas, unless it's a Safe, and value), in wei */
	funds?: { balance: string; needed: string };
	/** an earlier run of this plan by this sender didn't finish: its transactions are reused */
	resumed?: { steps: number; startedAt: string };
	/** the sender is a Safe: the plan is exported for it instead of signed here */
	safe?: SafeInfo & {
		/** the batch last exported for it, and the transaction that executed it once that's found */
		proposed?: { at: string; nonce: number; transactions: number; executed?: Hex };
	};
	/** live: where the run is */
	current?: { n: number; key: string; phase: "running" | "signing" | "confirming"; hash?: Hex };
};

/** An error in how the plan uses quench (shown without a stack trace). */
export class ScriptError extends QuenchError {
	override name = "ScriptError";
}

export const jsonSafe = (v: unknown): unknown =>
	typeof v === "bigint"
		? v.toString()
		: Array.isArray(v)
			? v.map(jsonSafe)
			: v && typeof v === "object"
				? handles.has(v)
					? (v as AnyHandle).address
					: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]))
				: v;

/** Every handle created, so they can be told apart from plain objects and passed as addresses. */
const handles = new WeakSet<object>();

/** Replace handles with their addresses, deeply (so `deploy(…, [token])` works). */
function unwrap(v: unknown): unknown {
	if (v && typeof v === "object") {
		if (handles.has(v)) return (v as AnyHandle).address;
		if (Array.isArray(v)) return v.map(unwrap);
		if (Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unwrap(x)]));
	}
	return v;
}

export type SimulateOptions = {
	/** sender to simulate as: an address or an ENS name (default: QUENCH_FROM_<chainId>, else the last deployer on record, else a funded placeholder) */
	from?: string;
	/** prompt values by key (`--set key=value`) */
	values?: Record<string, unknown>;
	/** deploy versions set in the page, by unit key; they win over the plan file's */
	versions?: Record<string, number>;
	/** looks up ENS names (default: on Ethereum, or Sepolia when deploying there) */
	ens?: Resolver;
};

/** A sender given as an address or an ENS name (resolved like names in arguments: on Ethereum, or Sepolia). */
async function senderAddress(ens: Resolver, value: string, what: string): Promise<{ address: Address; name?: string }> {
	if (isAddress(value, { strict: false })) return { address: getAddress(value) };
	if (!looksLikeName(value)) throw new QuenchError(`${what} is not an address or an ENS name: ${value}`);
	const r = await ens(value);
	if (!r.address) throw new QuenchError(`${what}: ${r.error ? `${value}: ${r.error}` : `${r.name} has no address`}`);
	return { address: getAddress(r.address), name: r.name };
}

/** The plan's file relative to the project, which also names its journal. */
const scriptName = (target: Context, scriptPath: string) => relative(target.project.root, scriptPath) || scriptPath;

function emptyPlan(target: Context, scriptPath: string, units: UnitDef[], sender: Address, senderSource: Plan["senderSource"]): Plan {
	return {
		id: crypto.randomUUID(),
		script: scriptName(target, scriptPath),
		chain: { id: target.chain.chain.id, name: target.chain.chain.name },
		sender,
		senderSource,
		units: units.map((u, i) => ({ n: i + 1, key: u.key, kind: u.kind, status: "not run", deps: [], steps: [], logs: [] })),
		prompts: units
			.filter((u) => u.kind === "prompt")
			.map((u) => ({ key: u.key, type: u.type!, label: u.prompt?.label ?? u.key, description: u.prompt?.description, default: jsonSafe(u.prompt?.default) })),
		gas: "0",
	};
}

/** Run the plan in `scriptPath` against a fork of `target`'s chain. */
export async function simulate(target: Context, scriptPath: string, opts: SimulateOptions = {}): Promise<Plan> {
	const { units } = await loadScript(scriptPath);
	const fork = await spawnAnvil({ forkUrl: target.chain.rpcUrl });
	const tmp = mkdtempSync(join(tmpdir(), "quench-sim-"));
	try {
		const forkChain = await resolveChain({ rpc: fork.url });
		forkChain.chain = target.chain.chain; // same id; keep the target's name
		const id = target.chain.chain.id;
		const store = new Store(target.project.root, id, {
			dir: join(tmp, String(id)),
			baseDir: [target.store.dir, ...target.store.baseDirs],
			ephemeral: true,
		});
		const sim: Context = { project: target.project, chain: forkChain, store, contracts: target.contracts };
		const client = forkChain.client;

		let sender: Address;
		let senderSource: Plan["senderSource"];
		const ens = opts.ens ?? ensResolver(target);
		let senderName: string | undefined;
		const env = process.env[fromVar(id)]?.trim();
		const fromEnv = env ? await senderAddress(ens, env, fromVar(id)) : undefined;
		if (opts.from) {
			const given = await senderAddress(ens, opts.from, "--from");
			sender = given.address;
			senderName = given.name;
			// the page passes a Safe back as `from`: still the one QUENCH_FROM_<id> named
			senderSource = fromEnv && fromEnv.address === sender ? "env" : "flag";
			senderName ??= senderSource === "env" ? fromEnv?.name : undefined;
		} else if (fromEnv) {
			sender = fromEnv.address;
			senderName = fromEnv.name;
			senderSource = "env";
		} else {
			const last = target.store.all().at(-1)?.deployer;
			if (last) {
				sender = getAddress(last);
				senderSource = "records";
			} else {
				// anvil funds its dev accounts, also on a fork
				sender = getAddress(((await client.request({ method: "eth_accounts" } as never)) as string[])[0]!);
				senderSource = "placeholder";
			}
		}
		await client.request({ method: "anvil_impersonateAccount", params: [sender] } as never);

		const plan = emptyPlan(target, scriptPath, units, sender, senderSource);
		if (senderName) plan.senderName = senderName;
		const safe = await safeInfo(target.chain.client, sender);
		if (safe) plan.safe = { ...safe, proposed: await safeProposal(target, plan.script, sender) };
		// an unfinished live run of this plan: what it sent is replayed, not simulated again
		const journal = Journal.open(target.store.dir, plan.script, id, sender);
		if (journal.size) plan.resumed = { steps: journal.size, startedAt: journal.startedAt };
		// A Safe pays no gas (whoever executes its batch does), and a sender without ether for gas is
		// still worth simulating: their transactions run at no fee, and the review says what's missing
		let gasless = !!safe;
		const send = async (req: SignRequest) => {
			if (gasless) await client.request({ method: "anvil_setNextBlockBaseFeePerGas", params: ["0x0"] } as never);
			return (await client.request({
				method: "eth_sendTransaction",
				params: [{
					from: sender,
					...(req.tx.to ? { to: req.tx.to } : {}),
					data: req.tx.data,
					...(BigInt(req.tx.value) ? { value: numberToHex(BigInt(req.tx.value)) } : {}),
					...(req.tx.gas ? { gas: numberToHex(BigInt(req.tx.gas)) } : {}),
					...(gasless ? { gasPrice: "0x0" } : {}),
				}],
			} as never)) as Hex;
		};
		const submit = async (req: SignRequest, abi?: Abi) => {
			try {
				try {
					return await send(req);
				} catch (err) {
					if (gasless || !isInsufficientFunds(err)) throw err;
					gasless = true;
					return await send(req);
				}
			} catch (err) {
				if (isInsufficientFunds(err)) {
					const symbol = target.chain.chain.nativeCurrency.symbol;
					const has = await client.getBalance({ address: sender });
					throw new ScriptError(`the sender has ${formatEther(has)} ${symbol}, less than the ${formatEther(BigInt(req.tx.value))} ${symbol} this sends`);
				}
				throw new ScriptError(describeRevert(err, abi ? ({ abi } as Contract) : undefined));
			}
		};
		await new Runner({ ctx: sim, versions: opts.versions, ens, sender, live: false, submit, journal }, plan, units, opts.values ?? {}, scriptPath).run();

		const gas = plan.units.reduce((sum, u) => sum + BigInt(u.gas ?? 0), 0n);
		plan.gas = gas.toString();
		try {
			const real = target.chain.client;
			const [block, tip] = await Promise.all([real.getBlock(), real.estimateMaxPriorityFeePerGas().catch(() => 0n)]);
			const base = block.baseFeePerGas ?? undefined;
			// Linea: without the L1 data part of its priority fee, which is each step's l1Fee
			const linea = await lineaGasPrice(real, base ?? 0n);
			const price = linea ?? (base !== undefined ? base + tip : await real.getGasPrice());
			plan.gasPrice = price.toString();
			// rollups: each unsent transaction's L1 data fee, which the fork's gasUsed leaves out
			const steps = plan.units.flatMap((u) => u.steps).filter((s) => !s.replayed);
			const fees = await Promise.all(steps.map((s) => l1Fee(real, { to: s.tx.to, data: s.tx.data, value: BigInt(s.tx.value), gas: BigInt(s.gas), from: plan.sender }, price)));
			let l1 = 0n;
			fees.forEach((f, i) => {
				if (!f) return;
				steps[i]!.l1Fee = f.wei.toString();
				l1 += f.wei;
			});
			if (fees.some(Boolean)) plan.l1Fee = l1.toString();
			plan.cost = (gas * price + l1).toString();
			await checkFunds(plan, real, steps);
			plan.txGasLimit = (block.gasLimit < TX_GAS_CAP ? block.gasLimit : TX_GAS_CAP).toString();
		} catch {}
		return plan;
	} finally {
		fork.stop();
		rmSync(tmp, { recursive: true, force: true });
	}
}

/** Whether the sender can pay for what's left to send (gas, unless a Safe's, and value); if not, `plan.funds`. */
async function checkFunds(plan: Plan, client: Context["chain"]["client"], unsent: Step[]) {
	if (plan.error) return;
	const value = unsent.reduce((sum, s) => sum + BigInt(s.tx.value || 0), 0n);
	const needed = value + (plan.safe ? 0n : BigInt(plan.cost ?? 0));
	if (!needed) return;
	const balance = await client.getBalance({ address: plan.sender });
	if (balance < needed) plan.funds = { balance: balance.toString(), needed: needed.toString() };
}

/**
 * The batch last exported for the Safe running this plan, and whether it's been executed: when it
 * hasn't been seen yet, look for the execution, and journal its transaction as the steps' own.
 */
async function safeProposal(target: Context, script: string, safe: Address): Promise<NonNullable<Plan["safe"]>["proposed"]> {
	const journal = Journal.open(target.store.dir, script, target.chain.chain.id, safe);
	const p = journal.safe;
	if (!p) return;
	let executed = p.executed?.hash;
	if (!executed) {
		const client = target.chain.client;
		const found = await findExecution(client, safe, BigInt(p.block), p.transactions).catch(() => undefined);
		if (found) {
			const receipt = await client.getTransactionReceipt({ hash: found.hash });
			Journal.openWritable(target.store.dir, script, target.chain.chain.id, safe).confirmProposed(found.hash, found.block, receipt.gasUsed);
			executed = found.hash;
		}
	}
	return { at: p.exportedAt, nonce: p.nonce, transactions: p.transactions.length, ...(executed ? { executed } : {}) };
}

/** The reviewed plan's unsent transactions, for the Safe to execute as one batch; or why they can't be. */
export function safeTransactions(plan: Plan): BatchCall[] | string {
	if (plan.error) return "the plan has an error";
	if (!plan.safe) return "the plan's sender isn't a Safe";
	const calls: BatchCall[] = [];
	for (const u of plan.units) {
		for (const [index, s] of u.steps.entries()) {
			if (s.replayed) continue;
			if (!s.tx.to) return `${u.key} deploys with CREATE, which a Safe can't do in a batch; use CREATE2 or CREATE3`;
			const { gas, hash, replayed, batched, l1Fee: _, safe: __, events: ___, moreEvents: ____, ...step } = s;
			calls.push({ unit: u.key, n: u.n, index, step, tx: { to: s.tx.to, data: s.tx.data, value: s.tx.value } });
		}
	}
	if (!calls.length) return "nothing to send";
	return calls;
}

/**
 * Journal the batch exported for the Safe: its steps are proposed, so the next simulation knows to
 * look for the Safe's execution (from `block`) and then treats them as sent.
 */
export function proposeToSafe(target: Context, scriptPath: string, plan: Plan, calls: BatchCall[], block: bigint) {
	const journal = Journal.openWritable(target.store.dir, scriptName(target, scriptPath), target.chain.chain.id, plan.sender);
	journal.propose(
		calls.map((call) => {
			const u = plan.units[call.n - 1]!;
			const deploy = call.step.kind === "deploy"
				? deployOf(call, u)
				: {};
			return { unit: call.unit, index: call.index, step: { kind: call.step.kind, tx: call.tx, status: "proposed" as const, ...deploy } };
		}),
		{ exportedAt: new Date().toISOString(), block: block.toString(), nonce: plan.safe?.nonce ?? 0, transactions: calls.map((c) => c.tx) },
	);
}

export type ExecuteOptions = {
	/** the simulated plan the user reviewed; the run stops if it would send anything else */
	expected: Plan;
	/** prompt values (as simulated) */
	values?: Record<string, unknown>;
	/** deploy versions set in the page (as simulated) */
	versions?: Record<string, number>;
	/** ask the wallet to sign and send; resolves with the transaction hash */
	submit(req: SignRequest): Promise<Hex>;
	/** the wallet_sendCalls batch this run sent first (journaled with journalBatch) */
	batch?: string;
	/** a deployment was recorded */
	onRecord?(record: StoredDeployment): void;
	/** the plan's progress changed */
	onChange?(): void;
};

/**
 * Run the plan for real on `target`'s chain, as `expected.sender`. Each transaction is signed by
 * `submit` (the browser); deployments are recorded as they confirm. Returns the live plan,
 * updated as the run progresses, and a promise for its end (it never rejects: see `plan.error`).
 */
export function execute(target: Context, scriptPath: string, opts: ExecuteOptions): { plan: Plan; done: Promise<void> } {
	const { expected } = opts;
	const plan = liveShell(target, scriptPath, expected);
	const done = (async () => {
		const fail = (message: string) => {
			plan.error = { unit: plan.units[0]?.key ?? "", n: 1, message };
		};
		if (expected.error) return fail("the plan has an error; fix it and simulate again");
		let units: UnitDef[];
		try {
			({ units } = await loadScript(scriptPath));
		} catch (err) {
			return fail((err as Error).message);
		}
		const shape = (us: { key: string; kind: string }[]) => us.map((u) => `${u.key}:${u.kind}`).join(",");
		if (shape(units) !== shape(expected.units)) return fail(`${plan.script} changed since it was simulated; simulate again and review the plan`);
		const journal = Journal.open(target.store.dir, plan.script, target.chain.chain.id, expected.sender, { writable: true });
		if (journal.size) plan.resumed = { steps: journal.size, startedAt: journal.startedAt };
		await new Runner(
			{ ctx: target, versions: opts.versions, ens: ensResolver(target), sender: expected.sender, live: true, submit: (req) => opts.submit(req), journal, expected, batch: opts.batch, onRecord: opts.onRecord, onChange: opts.onChange },
			plan,
			units,
			opts.values ?? {},
			scriptPath,
		).run();
		plan.gas = plan.units.reduce((sum, u) => sum + BigInt(u.gas ?? 0), 0n).toString();
		if (!plan.error) journal.finish();
	})().finally(() => {
		plan.current = undefined;
		opts.onChange?.();
	});
	return { plan, done };
}

/** A live run's plan before it starts: the reviewed plan's units, none run yet. */
export function liveShell(target: Context, scriptPath: string, expected: Plan): Plan {
	return {
		...emptyPlan(target, scriptPath, [], expected.sender, expected.senderSource),
		id: expected.id,
		units: expected.units.map((u) => ({ n: u.n, key: u.key, kind: u.kind, status: "not run", deps: [], steps: [], logs: [] })),
		prompts: expected.prompts.map((p) => ({ ...p })),
	};
}

type Backend = {
	/** where transactions go and reads come from (the fork, or the real chain) */
	ctx: Context;
	/** deploy versions set in the page, by unit key */
	versions?: Record<string, number>;
	/** ENS names in address slots resolve against the real chain, in the simulation too */
	ens: Resolver;
	sender: Address;
	live: boolean;
	submit(req: SignRequest, abi?: Abi): Promise<Hex>;
	journal: Journal;
	/** live: the reviewed plan */
	expected?: Plan;
	/** live: the batch this run sent; its journaled steps belong to this run */
	batch?: string;
	onRecord?(record: StoredDeployment): void;
	onChange?(): void;
};

type HandleInfo = { address: Address; abi: Abi; enums?: Enums; name: string; label?: string; version?: number };

class Runner {
	private values = new Map<string, unknown>();
	/** the unit being evaluated: its steps and logs are attributed to it */
	private current!: UnitPlan;
	/** label@version → unit key, for deploys in this plan */
	private deployedHere = new Map<string, string>();
	private decoder?: EventDecoder;

	constructor(
		private b: Backend,
		private plan: Plan,
		private defs: UnitDef[],
		private supplied: Record<string, unknown>,
		private scriptPath: string,
	) {}

	private get sim() {
		return this.b.ctx;
	}
	private get sender() {
		return this.b.sender;
	}
	private get client() {
		return this.b.ctx.chain.client;
	}
	private get journal() {
		return this.b.journal;
	}
	/** decodes steps' events: knows the chain's records, then each contract the plan handles */
	private get events() {
		if (!this.decoder) {
			this.decoder = new EventDecoder(this.sim.contracts);
			for (const r of this.sim.store.all()) this.decoder.know(r.address, r.abi, r.label, r.enums);
		}
		return this.decoder;
	}

	private progress(up: UnitPlan, phase: NonNullable<Plan["current"]>["phase"], hash?: Hex) {
		if (!this.b.live) return;
		this.plan.current = { n: up.n, key: up.key, phase, hash };
		this.b.onChange?.();
	}

	async run() {
		for (const [i, def] of this.defs.entries()) {
			const up = this.plan.units[i]!;
			this.current = up;
			this.progress(up, "running");
			try {
				this.values.set(def.key, await this.evaluate(def, up, this.env(up, i)));
				if (up.status === "not run") up.status = "done";
				up.gas = up.steps.reduce((s, x) => s + BigInt(x.gas), 0n).toString();
			} catch (err) {
				up.status = "failed";
				up.gas = up.steps.reduce((s, x) => s + BigInt(x.gas), 0n).toString();
				this.plan.error = { unit: up.key, n: up.n, ...this.describe(err) };
				return;
			}
		}
	}

	/** The values a unit's function sees: earlier units by key, plus the builtins. Reads are recorded. */
	private env(up: UnitPlan, index: number): Builtins & Record<string, unknown> {
		const builtins: Builtins = {
			wallet: this.sender,
			chain: this.plan.chain,
			env: process.env,
			log: (...parts) => {
				up.logs.push(parts.map((p) => (typeof p === "string" ? p : typeof p === "bigint" ? p.toString() : JSON.stringify(jsonSafe(p)))).join(" "));
			},
		};
		const later = new Set(this.defs.slice(index).map((d) => d.key));
		const dep = (k: string) => !up.deps.includes(k) && up.deps.push(k);
		return new Proxy({} as Builtins & Record<string, unknown>, {
			get: (_, k) => {
				if (typeof k !== "string" || k === "then") return undefined;
				if (k in builtins) {
					if (k === "wallet" || k === "chain") dep(k);
					return builtins[k as keyof Builtins];
				}
				if (this.values.has(k)) {
					dep(k);
					return this.values.get(k);
				}
				if (later.has(k)) throw new ScriptError(k === up.key ? `"${k}" uses its own value` : `"${up.key}" uses "${k}", which comes later in the plan`);
				throw new ScriptError(`"${up.key}" uses "${k}", but there's no unit by that name`);
			},
			has: (_, k) => typeof k === "string" && (k in builtins || this.values.has(k)),
		});
	}

	private async evaluate(def: UnitDef, up: UnitPlan, env: Record<string, unknown>): Promise<unknown> {
		const resolve = async <T>(x: T | ((e: unknown) => T | Promise<T>)): Promise<T> => (typeof x === "function" ? await (x as (e: unknown) => T)(env) : x);
		switch (def.kind) {
			case "prompt": {
				const has = Object.hasOwn(this.supplied, def.key);
				const raw = has ? this.supplied[def.key] : def.prompt?.default;
				if (raw === undefined) throw new ScriptError(`prompt "${def.key}" (${def.type}) needs a value: --set ${def.key}=…`);
				let value;
				try {
					const param = { name: def.key, type: def.type! } as AbiParameter;
					value = coerceValue(param, await resolveValue(param, raw, def.key, this.b.ens), def.key);
				} catch (err) {
					throw new ScriptError(err instanceof ValueError ? err.message : String(err));
				}
				up.source = has ? "set" : "default";
				up.value = jsonSafe(value);
				const info = this.plan.prompts.find((p) => p.key === def.key);
				if (info) Object.assign(info, { value: up.value, source: up.source });
				return value;
			}
			case "deploy": {
				const args = await resolve(def.args ?? []);
				if (args === null) {
					up.status = "skipped";
					return undefined;
				}
				const opts = (await resolve(def.opts ?? {})) as DeployOpts;
				if (opts.proxy) return this.deployBehindProxy(def.contract!, unwrap(args) as unknown[], opts, up);
				return this.deploy(def.contract!, unwrap(args) as unknown[], opts, up);
			}
			case "upgrade":
				return this.upgrade(def.label!, def.contract!, (await resolve(def.opts ?? {})) as UpgradeOpts, up);
			case "use": {
				const store = this.sim.store;
				const r = def.version !== undefined ? store.get(def.label!, def.version) : store.latest(def.label!);
				if (!r) {
					const known = store.versions(def.label!).map((x) => `v${x.version}`);
					throw new ScriptError(
						def.version !== undefined && known.length
							? `${def.label} v${def.version} isn't recorded on ${this.plan.chain.name} (has ${known.join(", ")})`
							: `nothing recorded as "${def.label}" on ${this.plan.chain.name}; deploy it first, or use at() for a contract quench didn't deploy`,
					);
				}
				const name = r.artifact.split(":").at(-1)!;
				Object.assign(up, { contract: name, label: r.label, version: r.version, address: r.address, value: r.address });
				return this.handle({ address: r.address, abi: r.abi, enums: r.enums ?? this.enumsOf(r), name, label: r.label, version: r.version });
			}
			case "at": {
				const c = this.contract(def.contract!, { deployable: false });
				let addr = unwrap(await resolve(def.address)) as string;
				if (looksLikeName(addr)) {
					const r = await this.b.ens(addr);
					if (!r.address) throw new ScriptError(`at("${def.contract}"): ${r.error ? `${addr}: ${r.error}` : `${r.name} has no address`}`);
					addr = r.address;
				}
				if (typeof addr !== "string" || !isAddress(addr, { strict: false })) throw new ScriptError(`at("${def.contract}"): not an address: ${String(addr)}`);
				const a = getAddress(addr);
				Object.assign(up, { contract: c.name, address: a, value: a });
				return this.handle({ address: a, abi: c.abi, enums: c.enums, name: c.name });
			}
			case "call":
			case "compute": {
				const value = await def.fn!(env);
				up.value = jsonSafe(value);
				return value;
			}
		}
	}

	/** The error that stopped the plan, pointing at the script's line when possible. */
	private describe(err: unknown): { message: string; at?: string } {
		const message = err instanceof Error ? err.message : String(err);
		const stack = err instanceof Error ? (err.stack ?? "") : "";
		const file = this.scriptPath.split("/").at(-1)!;
		const line = stack.split("\n").find((l) => l.includes(file));
		const at = line?.match(/\(?([^()\s]+:\d+:\d+)\)?\s*$/)?.[1];
		return { message, at: at ? relative(process.cwd(), at.replace(/\?t=\d+/, "")) : undefined };
	}

	private contract(ref: string, { deployable = true } = {}): Contract {
		const all = findContracts(this.sim.contracts, ref);
		const matches = deployable ? all.filter((c) => c.deployable) : all;
		if (matches.length === 1) return matches[0]!;
		if (!all.length) throw new ScriptError(`no contract "${ref}" in this project`);
		if (!matches.length) throw new ScriptError(`"${ref}" is abstract or an interface; it can't be deployed`);
		throw new ScriptError(`"${ref}" is ambiguous: ${matches.map((c) => c.id).join(", ")}; use the full name`);
	}

	/** Enum names for a record without its own (written by an older quench, say): the build's, if it's the same code. */
	private enumsOf(r: StoredDeployment): Enums | undefined {
		return this.sim.contracts.find((c) => c.fqn === r.artifact && sameCode(r, c))?.enums;
	}

	private async coerce(params: readonly AbiParameter[], args: unknown[], what: string, enums?: Enums) {
		try {
			return coerceArgs(withEnums(params, enums), await resolveNames(params, unwrap(args), this.b.ens));
		} catch (err) {
			if (err instanceof ValueError) throw new ScriptError(`${what}: ${err.message}`);
			throw err;
		}
	}

	/** Live: stop before sending anything the reviewed plan doesn't have. */
	private checkExpected(up: UnitPlan, index: number, draft: StepDraft) {
		const plan = this.b.expected;
		if (!plan) return;
		const s = plan.units[up.n - 1]?.steps[index];
		if (s && sameTx(s.tx, draft.tx)) return;
		const what = draft.kind === "deploy" ? `deploy ${draft.label}` : `${draft.label ?? draft.contract}.${draft.fn}`;
		throw new ScriptError(
			`${s ? `transaction ${index + 1} (${what}) differs from` : `${what} isn't in`} the plan you reviewed, so it wasn't sent. ` +
				"Something the plan reads changed since the simulation; simulate again and review it.",
		);
	}

	/**
	 * Send a unit's next transaction, or reuse it if an earlier run of this plan already sent it.
	 * Records it in the journal (live), waits for the receipt, and adds the step to the unit.
	 */
	private async sendStep(up: UnitPlan, draft: StepDraft, opts: { gas?: bigint; abi?: Abi; enums?: Enums; deploy?: Pick<JournalStep, "address" | "label" | "version" | "method" | "salt"> } = {}) {
		const index = up.steps.length;
		const prior = sentStep(this.journal.get(up.key, index));
		let hash: Hex;
		let gasUsed: bigint;
		let block: bigint;
		let replayed = false;
		let batched = false;
		let safe = false;
		let logs: Log[] | undefined;
		if (prior && prior.kind === draft.kind && sameTx(prior.tx, draft.tx)) {
			// sent by this run's batch, or by an earlier run (or executed by the Safe)
			batched = this.inBatch(prior);
			replayed = !batched;
			safe = prior.batch === "safe";
			hash = prior.hash;
			if (prior.status === "confirmed" || !this.b.live) {
				gasUsed = BigInt(prior.gasUsed ?? 0);
				block = BigInt(prior.block ?? 0);
			} else {
				this.progress(up, "confirming", hash);
				({ gasUsed, block, logs } = await this.receipt(up, index, hash));
			}
		} else {
			this.checkExpected(up, index, draft);
			this.progress(up, "signing");
			const req: SignRequest = {
				id: crypto.randomUUID(),
				unit: up.key,
				n: up.n,
				index,
				step: draft,
				tx: { ...draft.tx, ...(opts.gas !== undefined ? { gas: opts.gas.toString() } : {}) },
			};
			hash = await this.b.submit(req, opts.abi);
			this.journal.set(up.key, index, { kind: draft.kind, tx: draft.tx, hash, status: "sent", ...opts.deploy });
			this.progress(up, "confirming", hash);
			({ gasUsed, block, logs } = await this.receipt(up, index, hash));
		}
		// a constructor's events come from the address being deployed
		if (draft.kind === "deploy" && opts.abi) this.events.know(draft.address, opts.abi, draft.label ?? draft.contract ?? "", opts.enums);
		const decoded = logs?.length ? this.events.decode(logs) : undefined;
		up.steps.push({
			...draft,
			gas: gasUsed.toString(),
			...(this.b.live || replayed ? { hash } : {}),
			...(replayed ? { replayed } : {}),
			...(batched ? { batched } : {}),
			...(safe ? { safe } : {}),
			...(decoded ? { events: decoded.events } : {}),
			...(decoded?.more ? { moreEvents: decoded.more } : {}),
		});
		return { hash, gasUsed, block, status: "success" as const } satisfies Receipt;
	}

	/** A journaled step this run's batch sent (as opposed to an earlier run). */
	private inBatch(prior: SentStep) {
		return this.b.live && !!this.b.batch && prior.batch === this.b.batch;
	}

	/** Wait for a transaction's receipt; a revert drops it from the journal (so a rerun sends it again). */
	private async receipt(up: UnitPlan, index: number, hash: Hex) {
		let r;
		try {
			r = await this.client.waitForTransactionReceipt({ hash, timeout: this.b.live ? 60 * 60_000 : undefined });
		} catch (err) {
			throw new ScriptError(`no receipt for ${hash}: ${(err as Error).message.split("\n")[0]}`);
		}
		if (r.status !== "success") {
			this.journal.drop(up.key, index);
			throw new ScriptError(`transaction reverted (${hash})`);
		}
		const prior = sentStep(this.journal.get(up.key, index));
		if (prior) this.journal.set(up.key, index, { ...prior, status: "confirmed", gasUsed: r.gasUsed.toString(), block: r.blockNumber.toString() });
		return { gasUsed: r.gasUsed, block: r.blockNumber, logs: r.logs };
	}

	/**
	 * Deploy `name` behind an ERC-1967 proxy, as two steps of one unit: the implementation (deployed
	 * or reused like any deploy, as `<label>Impl` unless named), then the proxy, which calls the
	 * initializer with `opts.proxy.args`. With an `opts.proxy.owner`, it's an ownable proxy. The unit
	 * is the proxy: its label, address and a handle with the implementation's ABI (and an ownable
	 * proxy's own functions).
	 */
	private async deployBehindProxy(name: string, args: unknown[], opts: DeployOpts, up: UnitPlan): Promise<AnyHandle> {
		const p = opts.proxy === true ? {} : opts.proxy!;
		const impl = this.contract(name);
		const label = opts.as ?? impl.name;
		const implLabel = p.implementation?.as ?? `${label}Impl`;
		// `owner: undefined` is a mistake to report, not a proxy of the other kind
		const kind = "owner" in p ? "ownable" : "erc1967";
		if (kind === "ownable" && !p.owner) throw new ScriptError(`${label}: the proxy's owner is ${p.owner === undefined ? "undefined" : "empty"}`);
		const [owner] = (kind === "ownable" ? await this.coerce([{ name: "owner", type: "address" }], unwrap([p.owner]) as unknown[], `${label}'s proxy`) : []) as [Address?];
		// its own view of the unit (label, version, status), sharing the unit's steps, deps and logs
		const implUp = { ...up, steps: up.steps, deps: up.deps, logs: up.logs, warnings: undefined } as UnitPlan;
		const implementation = await this.deploy(name, args, { as: implLabel, version: p.implementation?.version, method: opts.method, libraries: opts.libraries }, implUp, {
			pageVersion: false,
			autoVersion: p.implementation?.version === undefined,
		});
		if (implUp.warnings) up.warnings = [...(up.warnings ?? []), ...implUp.warnings];
		up.implementation = { label: implLabel, version: implUp.version!, address: implementation.address, status: implUp.status };

		let fn: AbiFunction | undefined;
		try {
			fn = initializerOf(impl, p.initializer);
		} catch (err) {
			throw new ScriptError(`${label}: ${(err as Error).message}`);
		}
		if (!fn && p.args?.length) throw new ScriptError(`${label}: ${impl.name} has no initialize(); name the function to call: { proxy: { initializer: "…", args } }`);
		const initArgs = fn ? await this.coerce(fn.inputs, [...(p.args ?? [])], `${label}.${fn.name}`, impl.enums) : [];
		const info: ProxyInfo = {
			kind,
			...(owner ? { owner } : {}),
			implementation: implementation.address,
			implementationLabel: implLabel,
			implementationVersion: implUp.version,
			...(fn ? { initializer: toFunctionSignature(fn) } : {}),
		};
		up.proxy = info;
		return this.deploy(name, [], { ...opts, libraries: undefined, proxy: undefined }, up, {
			behind: { impl, abi: abiBehind(kind, impl.abi), implementation: implementation.address, data: initData(fn, initArgs), fn, initArgs, info },
		});
	}

	/**
	 * Upgrade the proxy recorded as `label` to `name`: deploy or reuse the implementation (as
	 * `<label>Impl`), then send the proxy's upgradeToAndCall, unless it already points there. The
	 * unit is the proxy: its label, address and a handle with the new implementation's ABI (and an
	 * ownable proxy's own functions).
	 */
	private async upgrade(label: string, name: string, opts: UpgradeOpts, up: UnitPlan): Promise<AnyHandle> {
		const store = this.sim.store;
		const which = `${label}${opts.version !== undefined ? ` v${opts.version}` : ""}`;
		const r = opts.version !== undefined ? store.get(label, opts.version) : store.latest(label);
		if (!r) throw new ScriptError(`nothing recorded as ${which} on ${this.plan.chain.name}: deploy it behind a proxy first ({ proxy: true })`);
		if (!r.proxy) throw new ScriptError(`${r.label} v${r.version} isn't a proxy quench deployed (deploy one with { proxy: true })`);
		const proxy = r.address;
		const deployer = this.plan.units.find((u) => u !== up && u.address?.toLowerCase() === proxy.toLowerCase());
		if (deployer && !up.deps.includes(deployer.key)) up.deps.push(deployer.key);
		const impl = this.contract(name);
		const i = opts.implementation ?? {};
		const implLabel = i.as ?? `${r.label}Impl`;

		// the implementation: its own view of the unit (label, version, status), sharing its steps, deps and logs
		const implUp = { ...up, steps: up.steps, deps: up.deps, logs: up.logs, warnings: undefined } as UnitPlan;
		const implementation = await this.deploy(name, unwrap([...(i.args ?? [])]) as unknown[], { as: implLabel, version: i.version, method: opts.method, libraries: opts.libraries }, implUp, {
			pageVersion: false,
			autoVersion: i.version === undefined,
		});
		if (implUp.warnings) up.warnings = [...(up.warnings ?? []), ...implUp.warnings];
		if (implUp.libraries) up.libraries = implUp.libraries;
		const to = implementation.address;
		up.implementation = { label: implLabel, version: implUp.version!, address: to, status: implUp.status };

		let fn: AbiFunction | undefined;
		try {
			fn = opts.call ? initializerOf(impl, opts.call) : undefined;
		} catch (err) {
			throw new ScriptError(`${r.label}: ${(err as Error).message}`);
		}
		if (!fn && opts.args?.length) throw new ScriptError(`${r.label}: args without a function to call; name it: { call: "…", args }`);
		const callArgs = fn ? await this.coerce(fn.inputs, [...(opts.args ?? [])], `${r.label}.${fn.name}`, impl.enums) : [];
		const data = initData(fn, callArgs);
		Object.assign(up, { contract: impl.name, label: r.label, version: r.version, address: proxy, value: proxy, args: jsonSafe(callArgs), params: paramsOf(fn?.inputs ?? [], impl.enums) });
		const abi = abiBehind(r.proxy.kind, impl.abi);
		const handle = () => this.handle({ address: proxy, abi, enums: impl.enums, name: impl.name, label: r.label, version: r.version });

		const current = await implementationOf(this.client, proxy);
		const info: UpgradeInfo = {
			from: current ?? r.proxy.implementation,
			to,
			implementationLabel: implLabel,
			implementationVersion: implUp.version,
			...(fn ? { call: toFunctionSignature(fn) } : {}),
		};
		up.upgrade = info;
		const upgradeFn = upgradeFunction(r.abi, data !== "0x");
		const value = opts.value !== undefined ? parseInteger(opts.value as string) : 0n;
		const draft = (tx: Step["tx"]): StepDraft => ({
			kind: "call",
			contract: impl.name,
			label: r.label,
			address: proxy,
			fn: upgradeFn ? toFunctionSignature(upgradeFn) : "upgradeToAndCall(address,bytes)",
			args: jsonSafe(upgradeFn?.inputs.length === 1 ? [to] : [to, data]) as unknown[],
			params: paramsOf(upgradeFn?.inputs ?? []),
			value: value ? value.toString() : undefined,
			tx,
		});

		if (current?.toLowerCase() === to.toLowerCase()) {
			const prior = sentStep(this.journal.get(up.key, up.steps.length));
			if (prior?.kind === "call" && prior.tx.to?.toLowerCase() === proxy.toLowerCase()) {
				// this plan sent the upgrade, in a run that stopped later on (or before recording it)
				let gas = prior.gasUsed ?? "0";
				if (r.proxy.implementation.toLowerCase() !== to.toLowerCase()) {
					info.from = r.proxy.implementation;
					const p: Prepared = {
						id: crypto.randomUUID(),
						contract: impl,
						args: [],
						argsEncoded: "0x",
						initcode: "0x",
						label: r.label,
						version: r.version,
						method: r.method ?? "create",
						from: this.sender,
						tx: { to: proxy, data: prior.tx.data, value: BigInt(prior.tx.value) },
						predicted: proxy,
						upgrade: info,
						createdAt: Date.now(),
					};
					this.progress(up, "confirming", prior.hash);
					const record = await finalize(this.sim, p, prior.hash);
					if (this.b.live) this.b.onRecord?.(record);
				}
				if (this.b.live && prior.status !== "confirmed") {
					const receipt = await this.client.getTransactionReceipt({ hash: prior.hash });
					gas = receipt.gasUsed.toString();
					this.journal.set(up.key, up.steps.length, { ...prior, status: "confirmed", gasUsed: gas, block: receipt.blockNumber.toString() });
				}
				up.steps.push({ ...draft(prior.tx), gas, hash: prior.hash, ...(this.inBatch(prior) ? { batched: true } : { replayed: true }), ...(prior.batch === "safe" ? { safe: true } : {}) });
				return handle();
			}
			if (r.proxy.implementation.toLowerCase() !== to.toLowerCase()) {
				up.warnings = [...(up.warnings ?? []), `${r.label} v${r.version} already points at ${to} on chain, but its record says ${r.proxy.implementation}: it was upgraded some other way`];
			}
			up.status = "reused";
			return handle();
		}

		const { result, prepared } = await prepareUpgrade(this.sim, {
			contract: impl.id,
			from: this.sender,
			value: value ? value.toString() : undefined,
			upgrade: { label: r.label, version: r.version, implementation: to, call: info.call, data, unsafeSkipStorageCheck: opts.unsafeSkipStorageCheck },
		});
		if (!prepared) {
			const why = result.errors
				.map((e) =>
					e.path === "layout" ? `${e.message} (to upgrade anyway: { unsafeSkipStorageCheck: true })`
					: e.path && !e.path.startsWith("upgrade.") ? `${e.path}: ${e.message}`
					: e.message,
				)
				.join("; ");
			throw new ScriptError(`${r.label} v${r.version}: ${why}`);
		}
		if (result.warnings.length) up.warnings = [...(up.warnings ?? []), ...result.warnings];
		const tx = { to: prepared.tx.to, data: prepared.tx.data, value: prepared.tx.value.toString() };
		const receipt = await this.sendStep(up, draft(tx), { abi: [...r.abi, ...impl.abi] });
		const record = await finalize(this.sim, prepared, receipt.hash);
		if (this.b.live) this.b.onRecord?.(record);
		return handle();
	}

	/**
	 * Deploy `name` as `opts.as` v`opts.version`, or reuse it if that's recorded identically.
	 * `autoVersion`: the version recorded with this code and args, else the next (an implementation's).
	 */
	private async deploy(
		name: string,
		args: unknown[],
		opts: DeployOpts,
		up: UnitPlan,
		{ behind, pageVersion = true, autoVersion = false }: { behind?: Behind; pageVersion?: boolean; autoVersion?: boolean } = {},
	): Promise<AnyHandle> {
		const store = this.sim.store;
		// behind a proxy, the proxy is what's deployed; it's shown (and used) as the implementation
		const c = behind ? proxyContract(this.sim.contracts, behind.info.kind) : this.contract(name);
		const shown = behind?.impl ?? c;
		const label = opts.as ?? shown.name;
		const set = pageVersion ? this.b.versions?.[up.key] : undefined;
		let version = set ?? opts.version ?? 1;
		const nextVersion = Math.max(0, ...store.versions(label).map((r) => r.version)) + 1;
		const params = paramsOf((behind ? behind.fn?.inputs : c.ctor?.inputs) ?? [], shown.enums);
		Object.assign(up, { label, version, nextVersion, params, ...(set !== undefined ? { versionSet: true } : {}) });
		if (!Number.isSafeInteger(version) || version < 1) throw new ScriptError(`${label}: version must be a positive integer`);

		// libraries: the plan's choice, else where they are (deployed at salt 0, by an earlier unit say,
		// or recorded with this code); the linked code is what's compared, sent and recorded
		const { libraries, linked: lc } = behind ? { libraries: {}, linked: c } : await this.libraries(c, label, opts, up);
		const values = behind ? proxyArgs(behind.info, behind.data) : await this.coerce(c.ctor?.inputs ?? [], args, `deploy("${name}")`, c.enums);
		const initcode = encodeDeployData({ abi: lc.abi, bytecode: lc.bytecode, args: values } as never);
		const argsEncoded = `0x${initcode.slice(lc.bytecode.length)}` as Hex;
		const hash = codeHash(lc.bytecode, lc.deployedBytecode);
		let same = false;
		if (autoVersion) {
			const found = store.versions(label).findLast((r) => r.codeHash?.toLowerCase() === hash.toLowerCase() && r.argsEncoded?.toLowerCase() === argsEncoded.toLowerCase());
			same = !!found;
			version = found?.version ?? nextVersion;
			up.version = version;
		}
		const other = this.deployedHere.get(`${label}@${version}`);
		// reusing what an earlier unit deployed is fine; deploying the same label and version twice isn't
		if (other && !same) throw new ScriptError(`"${other}" already deploys ${label} v${version}; give this one its own label: { as: "…" }`);
		if (!other) this.deployedHere.set(`${label}@${version}`, up.key);
		const shownArgs = jsonSafe(behind ? behind.initArgs : values) as unknown[];
		Object.assign(up, { contract: shown.name, label, version, args: shownArgs });

		const value = opts.value !== undefined ? parseInteger(opts.value as string) : 0n;
		const method: Method = opts.method ?? "create2";
		const base = { kind: "deploy" as const, contract: shown.name, label, version, method, args: shownArgs, value: value ? value.toString() : undefined };
		const handle = (address: Address) => this.handle({ address, abi: behind?.abi ?? shown.abi, enums: shown.enums, name: shown.name, label, version });
		// the record of a proxy says which implementation it has, and carries what answers at its address
		const proxied = behind ? { proxy: behind.info, abi: behind.abi, enums: shown.enums } : {};
		// sent by an earlier, unfinished run of this plan (or executed by the Safe)?
		const prior = sentStep(this.journal.get(up.key, up.steps.length));

		const existing = store.get(label, version);
		if (existing) {
			const sameCode = existing.codeHash?.toLowerCase() === hash.toLowerCase();
			const sameArgs = existing.argsEncoded?.toLowerCase() === argsEncoded.toLowerCase();
			if (!sameCode || !sameArgs) {
				up.conflict = true;
				throw new ScriptError(this.versionDiff(c, label, version, existing, sameCode, argsEncoded, libraries));
			}
			const code = await this.client.getCode({ address: existing.address });
			if (!code || code === "0x") throw new ScriptError(`${label} v${version} is recorded at ${existing.address} (${existing.file}), but there's no code there`);
			if (prior?.kind === "deploy" && prior.address?.toLowerCase() === existing.address.toLowerCase()) {
				// this plan deployed it, in a run that stopped later on
				if (this.b.live && prior.status !== "confirmed") this.journal.set(up.key, up.steps.length, { ...prior, status: "confirmed", gasUsed: existing.receipt?.gasUsed });
				up.steps.push({ ...base, address: existing.address, gas: prior.gasUsed ?? existing.receipt?.gasUsed ?? "0", tx: prior.tx, hash: prior.hash, ...(this.inBatch(prior) ? { batched: true } : { replayed: true }) });
				Object.assign(up, { status: "deployed", address: existing.address, method: existing.method, value: existing.address });
			} else {
				Object.assign(up, { status: "reused", address: existing.address, method: existing.method, value: existing.address });
			}
			return handle(existing.address);
		}

		const bad = store.checkNewVersion(label, version);
		if (bad) throw new ScriptError(bad);

		if (prior?.kind === "deploy" && prior.address && prior.label === label && prior.version === version && prior.method === method) {
			const data =
				method === "create2" ? concat([prior.salt ?? defaultSalt(label, version), initcode])
				: method === "create3" ? create3Data(prior.salt ?? lockedSalt(this.sender, defaultSalt(label, version)), initcode)
				: initcode;
			if (prior.tx.data.toLowerCase() === data.toLowerCase()) {
				// sent, but not recorded: quench stopped while it was confirming
				let gas = prior.gasUsed ?? "0";
				if (this.b.live) {
					this.progress(up, "confirming", prior.hash);
					const p: Prepared = {
						id: crypto.randomUUID(),
						contract: lc,
						args: values,
						argsEncoded,
						initcode,
						label,
						version,
						method,
						salt: prior.salt,
						...(c.links?.length ? { libraries } : {}),
						...proxied,
						from: this.sender,
						tx: { to: prior.tx.to, data: prior.tx.data, value: BigInt(prior.tx.value) },
						predicted: prior.address,
						createdAt: Date.now(),
					};
					const record = await finalize(this.sim, p, prior.hash);
					gas = record.receipt?.gasUsed ?? gas;
					this.journal.set(up.key, up.steps.length, { ...prior, status: "confirmed", gasUsed: gas });
					this.b.onRecord?.(record);
				}
				up.steps.push({ ...base, address: prior.address, gas, tx: prior.tx, hash: prior.hash, ...(this.inBatch(prior) ? { batched: true } : { replayed: true }), ...(prior.batch === "safe" ? { safe: true } : {}) });
				Object.assign(up, { status: "deployed", address: prior.address, method, value: prior.address });
				return handle(prior.address);
			}
		}

		const { result, prepared } = await prepare(this.sim, {
			contract: behind ? behind.impl.id : c.id,
			args: behind ? [] : values,
			...(behind ? { proxy: { implementation: behind.implementation, owner: behind.info.owner, initializer: behind.info.initializer ?? "", data: behind.data } } : {}),
			value: value ? value.toString() : undefined,
			label,
			version,
			method: opts.method,
			salt: opts.salt,
			libraries: behind ? undefined : libraries,
			from: this.sender,
		});
		if (!prepared) {
			const why = result.errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join("; ");
			throw new ScriptError(`${label} v${version}: ${why}`);
		}
		if (result.onChain) {
			// already at its CREATE2 address with no record (deployed earlier, or by someone else): the
			// address proves the code and arguments, so record it instead of sending it again
			const record = await adopt(this.sim, prepared, { findTx: this.b.live });
			if (this.b.live) this.b.onRecord?.(record);
			Object.assign(up, { status: "adopted", address: record.address, method: prepared.method, value: record.address });
			return handle(record.address);
		}
		const warnings = [...result.warnings.filter((w) => w === OPEN_SALT), ...(result.ownership ?? []), ...(behind ? proxyWarnings(behind.info.kind, behind.impl, c) : [])];
		if (warnings.length) up.warnings = [...(up.warnings ?? []), ...warnings];
		const tx = { to: prepared.tx.to, data: prepared.tx.data, value: prepared.tx.value.toString() };
		const r = await this.sendStep(up, { ...base, address: prepared.predicted, tx }, {
			abi: behind ? [...c.abi, ...shown.abi] : c.abi,
			enums: shown.enums,
			deploy: { address: prepared.predicted, label, version, method: prepared.method, salt: prepared.salt },
		});
		const record = await finalize(this.sim, prepared, r.hash);
		if (this.b.live) this.b.onRecord?.(record);
		Object.assign(up, { status: "deployed", address: record.address, method: prepared.method, value: record.address });
		return handle(record.address);
	}

	/**
	 * The libraries `c` links, resolved (the plan's `libraries`, else where each is: at its salt-0
	 * address, as an earlier unit would have put it, or recorded with this code), and `c` linked to them.
	 * Shown on the unit; an earlier unit that deployed one becomes a dependency.
	 */
	private async libraries(c: Contract, label: string, opts: DeployOpts, up: UnitPlan): Promise<{ libraries: Libraries; linked: Contract }> {
		if (!c.links?.length) {
			if (opts.libraries && Object.keys(opts.libraries).length) throw new ScriptError(`${label}: ${c.name} doesn't link any library`);
			return { libraries: {}, linked: c };
		}
		const given: Record<string, string> = {};
		for (const [k, v] of Object.entries(opts.libraries ?? {})) {
			const fqn = c.links.find((l) => l === k || libraryName(l) === k);
			if (!fqn) throw new ScriptError(`${label}: ${c.name} doesn't link "${k}"; it links ${c.links.map(libraryName).join(", ")}`);
			given[fqn] = typeof v === "string" ? v : v.address;
		}
		const r = await resolveLibraries(this.sim, c, given);
		if (r.errors.length) {
			const why = r.errors.map((e) => {
				const fqn = e.path?.replace(/^libraries\./, "");
				const name = fqn ? libraryName(fqn) : "";
				return fqn && / isn't deployed /.test(e.message)
					? `${name} isn't deployed on ${this.plan.chain.name}: deploy it in an earlier unit (.deploy("${name[0]!.toLowerCase()}${name.slice(1)}", "${name}")), or give its address ({ libraries: { ${name}: "0x…" } })`
					: e.message;
			});
			throw new ScriptError(`${label}: ${why.join("; ")}`);
		}
		if (r.warnings.length) up.warnings = [...(up.warnings ?? []), ...r.warnings];
		up.libraries = Object.fromEntries(Object.entries(r.libraries).map(([fqn, a]) => [libraryName(fqn), a]));
		for (const a of Object.values(r.libraries)) {
			const from = this.plan.units.find((u) => u !== up && u.address?.toLowerCase() === a.toLowerCase());
			if (from && !up.deps.includes(from.key)) up.deps.push(from.key);
		}
		return { libraries: r.libraries, linked: linkContract(c, r.libraries) };
	}

	private handle(info: HandleInfo, txOpts: TxOpts = {}): AnyHandle {
		this.events.know(info.address, info.abi, info.label ?? info.name, info.enums);
		const base: Record<string, unknown> = {
			address: info.address,
			abi: info.abi,
			label: info.label,
			version: info.version,
			with: (o: TxOpts) => this.handle(info, { ...txOpts, ...o }),
			toString: () => info.address,
			toJSON: () => info.address,
			[Symbol.toPrimitive]: () => info.address,
		};
		const h = new Proxy(base, {
			get: (t, prop) => {
				if (prop in t) return t[prop as string];
				// not a thenable: only ABI function names become methods
				if (typeof prop !== "string" || prop === "then") return undefined;
				return (...args: unknown[]) => this.call(info, prop, args, txOpts);
			},
		}) as AnyHandle;
		handles.add(h);
		return h;
	}

	private resolveFn(info: HandleInfo, ref: string, argc: number): AbiFunction {
		const fns = info.abi.filter((x): x is AbiFunction => x.type === "function");
		const who = info.label ?? info.name;
		if (ref.includes("(")) {
			const f = fns.find((x) => toFunctionSignature(x) === ref.replace(/\s+/g, ""));
			if (!f) throw new ScriptError(`${who} has no function ${ref}`);
			return f;
		}
		const named = fns.filter((x) => x.name === ref);
		if (!named.length) {
			const names = [...new Set(fns.map((x) => x.name))].sort();
			throw new ScriptError(`${who} has no function "${ref}"${names.length ? ` (has: ${names.join(", ")})` : ""}`);
		}
		const byArity = named.filter((x) => x.inputs.length === argc);
		if (byArity.length === 1) return byArity[0]!;
		if (!byArity.length) throw new ScriptError(`${who}.${ref} takes ${named.map((x) => x.inputs.length).join(" or ")} argument(s), got ${argc}`);
		throw new ScriptError(`${who}.${ref} is overloaded; call it by signature, e.g. ${ref === "then" ? "" : "handle"}["${toFunctionSignature(named[0]!)}"](…)`);
	}

	private async call(info: HandleInfo, ref: string, args: unknown[], txOpts: TxOpts) {
		const f = this.resolveFn(info, ref, args.length);
		const sig = toFunctionSignature(f);
		const who = info.label ?? info.name;
		const values = await this.coerce(f.inputs, args, `${who}.${sig}`, info.enums);
		const data = encodeFunctionData({ abi: [f], functionName: f.name, args: values } as never);
		if (f.stateMutability === "view" || f.stateMutability === "pure") {
			let res;
			try {
				res = await this.client.call({ account: this.sender, to: info.address, data });
			} catch (err) {
				throw new ScriptError(`${who}.${sig}: ${describeRevert(err, { abi: info.abi } as Contract)}`);
			}
			return decodeFunctionResult({ abi: [f], functionName: f.name, data: res.data ?? "0x" } as never);
		}
		const up = this.current;
		if (up.kind !== "call") {
			throw new ScriptError(`${who}.${sig} sends a transaction; do that in a call() unit, not in "${up.key}" (a ${up.kind})`);
		}
		const value = txOpts.value !== undefined ? parseInteger(txOpts.value as string) : 0n;
		const gas = txOpts.gas !== undefined ? parseInteger(txOpts.gas as string) : undefined;
		const draft: StepDraft = {
			kind: "call",
			contract: info.name,
			label: info.label,
			address: info.address,
			fn: sig,
			args: jsonSafe(values) as unknown[],
			params: paramsOf(f.inputs, info.enums),
			value: value ? value.toString() : undefined,
			tx: { to: info.address, data, value: value.toString() },
		};
		try {
			return await this.sendStep(up, draft, { gas, abi: info.abi });
		} catch (err) {
			throw new ScriptError(`${who}.${sig}: ${(err as Error).message}`);
		}
	}

	/** "Token v1 is already deployed … but differs: args[1] symbol_ "EX" → "EXX"" */
	private versionDiff(
		c: Contract,
		label: string,
		version: number,
		existing: { address: Address; timestamp?: string; argsEncoded?: Hex; artifact: string; libraries?: Record<string, Address> },
		sameCode: boolean,
		argsEncoded: Hex,
		libraries: Libraries = {},
	) {
		const lines: string[] = [];
		const relinked = (c.links ?? []).filter((l) => existing.libraries?.[l]?.toLowerCase() !== libraries[l]?.toLowerCase());
		if (!sameCode && existing.artifact === c.fqn && relinked.length) {
			for (const l of relinked) lines.push(`library ${libraryName(l)}  ${existing.libraries?.[l] ?? "(none)"} → ${libraries[l]}`);
		} else if (!sameCode) lines.push(existing.artifact !== c.fqn ? `contract  ${existing.artifact} → ${c.fqn}` : "code      changed");
		if (!existing.argsEncoded) lines.push("args      not known (it was imported without them)");
		else if (existing.argsEncoded.toLowerCase() !== argsEncoded.toLowerCase()) {
			const inputs = c.ctor?.inputs ?? [];
			try {
				const was = decodeAbiParameters(inputs, existing.argsEncoded);
				const now = decodeAbiParameters(inputs, argsEncoded);
				withEnums(inputs, c.enums).forEach((p, i) => {
					const a = memberOf(was[i], p.members) ?? JSON.stringify(jsonSafe(was[i]));
					const b = memberOf(now[i], p.members) ?? JSON.stringify(jsonSafe(now[i]));
					if (a !== b) lines.push(`args[${i}]${p.name ? ` ${p.name}` : ""}  ${a} → ${b}`);
				});
			} catch {
				lines.push("args      changed (the constructor changed too)");
			}
		}
		const date = existing.timestamp?.slice(0, 10);
		return (
			`${label} v${version} is already deployed on ${this.plan.chain.name} (${existing.address}${date ? `, ${date}` : ""}) but differs:\n` +
			lines.map((l) => `    ${l}`).join("\n") +
			`\n  bump it with { version: ${version + 1} }, or take the existing one with use("…", "${label}")`
		);
	}
}
