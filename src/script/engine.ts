// Runs a deployment plan (named units) against a simulation: an anvil fork of the target chain.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Abi, AbiFunction, AbiParameter, Address, Hex } from "viem";
import {
	decodeAbiParameters,
	decodeFunctionResult,
	encodeDeployData,
	encodeFunctionData,
	getAddress,
	isAddress,
	numberToHex,
	toFunctionSignature,
} from "viem";
import type { AppContext } from "../app.ts";
import type { Contract } from "../artifacts.ts";
import { findContracts } from "../artifacts.ts";
import { spawnAnvil } from "../anvil.ts";
import { resolveChain } from "../chain.ts";
import { codeHash } from "../codehash.ts";
import type { Context, Method } from "../deploy.ts";
import { describeRevert, finalize, prepare } from "../deploy.ts";
import { QuenchError } from "../errors.ts";
import { Store } from "../store.ts";
import { coerceArgs, coerceValue, parseInteger, ValueError } from "../values.ts";
import { loadScript } from "./load.ts";
import type { AnyHandle, Builtins, DeployOpts, Receipt, TxOpts, UnitDef, UnitKind } from "./types.ts";

/** A transaction a unit sends. */
export type Step = {
	kind: "deploy" | "call";
	contract?: string;
	label?: string;
	address: Address;
	/** call: function signature */
	fn?: string;
	/** decoded args, JSON-safe */
	args?: unknown[];
	value?: string;
	gas: string;
	/** what was sent, for comparing with the live run */
	tx: { to: Address | null; data: Hex; value: string };
};

export type UnitStatus = "deployed" | "reused" | "done" | "skipped" | "failed" | "not run";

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
	script: string;
	chain: { id: number; name: string };
	sender: Address;
	senderSource: "flag" | "records" | "placeholder";
	units: UnitPlan[];
	prompts: PromptInfo[];
	error?: PlanError;
	gas: string;
	gasPrice?: string;
	cost?: string;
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
	/** sender to simulate as (default: the last deployer on record, else a funded placeholder) */
	from?: Address;
	/** prompt values by key (`--set key=value`) */
	values?: Record<string, unknown>;
};

/** Run the plan in `scriptPath` against a fork of `target`'s chain. */
export async function simulate(target: AppContext, scriptPath: string, opts: SimulateOptions = {}): Promise<Plan> {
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
		if (opts.from) {
			sender = getAddress(opts.from);
			senderSource = "flag";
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

		const plan: Plan = {
			script: relative(target.project.root, scriptPath) || scriptPath,
			chain: { id, name: target.chain.chain.name },
			sender,
			senderSource,
			units: units.map((u, i) => ({ n: i + 1, key: u.key, kind: u.kind, status: "not run", deps: [], steps: [], logs: [] })),
			prompts: units
				.filter((u) => u.kind === "prompt")
				.map((u) => ({ key: u.key, type: u.type!, label: u.prompt?.label ?? u.key, description: u.prompt?.description, default: jsonSafe(u.prompt?.default) })),
			gas: "0",
		};
		await new Runner(sim, sender, plan, units, opts.values ?? {}, scriptPath).run();

		const gas = plan.units.reduce((sum, u) => sum + BigInt(u.gas ?? 0), 0n);
		plan.gas = gas.toString();
		try {
			const real = target.chain.client;
			const [block, tip] = await Promise.all([real.getBlock(), real.estimateMaxPriorityFeePerGas().catch(() => 0n)]);
			const price = block.baseFeePerGas !== null && block.baseFeePerGas !== undefined ? block.baseFeePerGas + tip : await real.getGasPrice();
			plan.gasPrice = price.toString();
			plan.cost = (gas * price).toString();
		} catch {}
		return plan;
	} finally {
		fork.stop();
		rmSync(tmp, { recursive: true, force: true });
	}
}

type HandleInfo = { address: Address; abi: Abi; name: string; label?: string; version?: number };

class Runner {
	private values = new Map<string, unknown>();
	/** the unit being evaluated: its steps and logs are attributed to it */
	private current!: UnitPlan;
	/** label@version → unit key, for deploys in this plan */
	private deployedHere = new Map<string, string>();

	constructor(
		private sim: Context,
		private sender: Address,
		private plan: Plan,
		private defs: UnitDef[],
		private supplied: Record<string, unknown>,
		private scriptPath: string,
	) {}

	private get client() {
		return this.sim.chain.client;
	}

	async run() {
		for (const [i, def] of this.defs.entries()) {
			const up = this.plan.units[i]!;
			this.current = up;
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
					value = coerceValue({ name: def.key, type: def.type! } as AbiParameter, raw, def.key);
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
				return this.deploy(def.contract!, unwrap(args) as unknown[], opts, up);
			}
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
				return this.handle({ address: r.address, abi: r.abi, name, label: r.label, version: r.version });
			}
			case "at": {
				const c = this.contract(def.contract!, { deployable: false });
				const addr = unwrap(await resolve(def.address)) as string;
				if (typeof addr !== "string" || !isAddress(addr, { strict: false })) throw new ScriptError(`at("${def.contract}"): not an address: ${String(addr)}`);
				const a = getAddress(addr);
				Object.assign(up, { contract: c.name, address: a, value: a });
				return this.handle({ address: a, abi: c.abi, name: c.name });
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

	private coerce(params: readonly AbiParameter[], args: unknown[], what: string) {
		try {
			return coerceArgs(params, unwrap(args));
		} catch (err) {
			if (err instanceof ValueError) throw new ScriptError(`${what}: ${err.message}`);
			throw err;
		}
	}

	private async sendTx(tx: { to?: Address | null; data: Hex; value?: bigint; gas?: bigint }, abi?: Abi) {
		let hash: Hex;
		try {
			hash = (await this.client.request({
				method: "eth_sendTransaction",
				params: [{
					from: this.sender,
					...(tx.to ? { to: tx.to } : {}),
					data: tx.data,
					...(tx.value ? { value: numberToHex(tx.value) } : {}),
					...(tx.gas ? { gas: numberToHex(tx.gas) } : {}),
				}],
			} as never)) as Hex;
		} catch (err) {
			throw new ScriptError(describeRevert(err, abi ? ({ abi } as Contract) : undefined));
		}
		const r = await this.client.waitForTransactionReceipt({ hash });
		if (r.status !== "success") throw new ScriptError(`transaction reverted (${hash})`);
		return { hash, gasUsed: r.gasUsed, status: r.status, block: r.blockNumber } satisfies Receipt;
	}

	private async deploy(name: string, args: unknown[], opts: DeployOpts, up: UnitPlan): Promise<AnyHandle> {
		const store = this.sim.store;
		const c = this.contract(name);
		const label = opts.as ?? c.name;
		const version = opts.version ?? 1;
		if (!Number.isSafeInteger(version) || version < 1) throw new ScriptError(`${label}: version must be a positive integer`);
		const other = this.deployedHere.get(`${label}@${version}`);
		if (other) throw new ScriptError(`"${other}" already deploys ${label} v${version}; give this one its own label: { as: "…" }`);
		this.deployedHere.set(`${label}@${version}`, up.key);

		const values = this.coerce(c.ctor?.inputs ?? [], args, `deploy("${name}")`);
		const initcode = encodeDeployData({ abi: c.abi, bytecode: c.bytecode, args: values } as never);
		const argsEncoded = `0x${initcode.slice(c.bytecode.length)}` as Hex;
		const hash = codeHash(c.bytecode, c.deployedBytecode);
		Object.assign(up, { contract: c.name, label, version, args: jsonSafe(values) });

		const existing = store.get(label, version);
		if (existing) {
			const sameCode = existing.codeHash?.toLowerCase() === hash.toLowerCase();
			const sameArgs = existing.argsEncoded?.toLowerCase() === argsEncoded.toLowerCase();
			if (!sameCode || !sameArgs) throw new ScriptError(this.versionDiff(c, label, version, existing, sameCode, argsEncoded));
			const code = await this.client.getCode({ address: existing.address });
			if (!code || code === "0x") throw new ScriptError(`${label} v${version} is recorded at ${existing.address} (${existing.file}), but there's no code there`);
			Object.assign(up, { status: "reused", address: existing.address, method: existing.method, value: existing.address });
			return this.handle({ address: existing.address, abi: c.abi, name: c.name, label, version });
		}

		const bad = store.checkNewVersion(label, version);
		if (bad) throw new ScriptError(bad);
		const value = opts.value !== undefined ? parseInteger(opts.value as string) : 0n;
		const { result, prepared } = await prepare(this.sim, {
			contract: c.id,
			args: values,
			value: value ? value.toString() : undefined,
			label,
			version,
			method: opts.method,
			salt: opts.salt,
			from: this.sender,
		});
		if (!prepared) {
			const why = result.errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join("; ");
			throw new ScriptError(`${label} v${version}: ${why}`);
		}
		const r = await this.sendTx({ to: prepared.tx.to, data: prepared.tx.data, value: prepared.tx.value }, c.abi);
		const record = await finalize(this.sim, prepared, r.hash);
		up.steps.push({
			kind: "deploy",
			contract: c.name,
			label,
			address: record.address,
			args: jsonSafe(values) as unknown[],
			value: value ? value.toString() : undefined,
			gas: r.gasUsed.toString(),
			tx: { to: prepared.tx.to, data: prepared.tx.data, value: prepared.tx.value.toString() },
		});
		Object.assign(up, { status: "deployed", address: record.address, method: prepared.method, value: record.address });
		return this.handle({ address: record.address, abi: c.abi, name: c.name, label, version });
	}

	private handle(info: HandleInfo, txOpts: TxOpts = {}): AnyHandle {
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
		const values = this.coerce(f.inputs, args, `${who}.${sig}`);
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
		let r;
		try {
			r = await this.sendTx({ to: info.address, data, value, gas }, info.abi);
		} catch (err) {
			throw new ScriptError(`${who}.${sig}: ${(err as Error).message}`);
		}
		up.steps.push({
			kind: "call",
			contract: info.name,
			label: info.label,
			address: info.address,
			fn: sig,
			args: jsonSafe(values) as unknown[],
			value: value ? value.toString() : undefined,
			gas: r.gasUsed.toString(),
			tx: { to: info.address, data, value: value.toString() },
		});
		return r;
	}

	/** "Token v1 is already deployed … but differs: args[1] symbol_ "EX" → "EXX"" */
	private versionDiff(
		c: Contract,
		label: string,
		version: number,
		existing: { address: Address; timestamp: string; argsEncoded: Hex; artifact: string },
		sameCode: boolean,
		argsEncoded: Hex,
	) {
		const lines: string[] = [];
		if (!sameCode) lines.push(existing.artifact !== c.fqn ? `contract  ${existing.artifact} → ${c.fqn}` : "code      changed");
		if (existing.argsEncoded?.toLowerCase() !== argsEncoded.toLowerCase()) {
			const inputs = c.ctor?.inputs ?? [];
			try {
				const was = decodeAbiParameters(inputs, existing.argsEncoded);
				const now = decodeAbiParameters(inputs, argsEncoded);
				inputs.forEach((p, i) => {
					const a = JSON.stringify(jsonSafe(was[i]));
					const b = JSON.stringify(jsonSafe(now[i]));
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
