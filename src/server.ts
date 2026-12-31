import { homedir, networkInterfaces, hostname as osHostname } from "node:os";
import { basename, join, relative } from "node:path";
import type { Address, Hex } from "viem";
import { isAddress, isHex } from "viem";
import { existsSync, readFileSync } from "node:fs";
import type { Contract } from "./artifacts.ts";
import { findContracts } from "./artifacts.ts";
import type { Explorer } from "./blockscout.ts";
import { BLOCKSCOUT_KEY, blockscoutExplorer, blockscoutTarget, linkExplorer } from "./blockscout.ts";
import { chargesForState, CREATE2_FACTORY, redact } from "./chain.ts";
import { checkRecords } from "./check.ts";
import type { Context, Prepared, PrepareInput } from "./deploy.ts";
import { adopt, finalize, prepare } from "./deploy.ts";
import type { KeyCheck, KeyKind } from "./keycheck.ts";
import { checkKey } from "./keycheck.ts";
import { API_KEYS, globalConfigDir, globalEnvFile, maskKey, notAKey, readSettings, setGlobalEnv, writeSettings } from "./env.ts";
import { ensNamer, ensResolver } from "./ens.ts";
import type { Candidate } from "./import.ts";
import { examine, findAt, findSources, importAll, readSource as readImport, sourceIn, waitingForRpc } from "./import.ts";
import { librarySlots, sameCode } from "./link.ts";
import { logError, logWarn } from "./log.ts";
import { storageLayout } from "./storage.ts";
import { installedDocsUrl } from "./upgrade.ts";
import { bundledProxies, bundledProxyCopy, implementationOf, proxyContract } from "./proxy.ts";
import { checkLayout, prepareUpgrade } from "./proxyupgrade.ts";
import { byteLength } from "./codesize.ts";
import { deploymentDetails } from "./details.ts";
import { solarProblem } from "./solar.ts";
import { interfaceReader } from "./interfaces.ts";
import type { SelectorEntry } from "./selectors.ts";
import { selectorIndex } from "./selectors.ts";
import { lookupSignatures } from "./signatures.ts";
import { nameableVia } from "./nameable.ts";
import { chooseFolder, chooserCommand, fromProject } from "./choosefolder.ts";
import { allowedPath, fileManager, isLocalClient, reveal } from "./reveal.ts";
import type { ExportFormat } from "./export.ts";
import { exportFilename, FORMATS, renderExport } from "./export.ts";
import { QuenchError } from "./errors.ts";
import { OutWatch } from "./outwatch.ts";
import { priced, usdPrice } from "./price.ts";
import { buildUiCss } from "./ui-css.ts";
import { about } from "./about.ts";
import { contractDocs, contractSources, natspecOf, readSource } from "./sources.ts";
import { loadPending, removePending, savePending } from "./pending.ts";
import type { BatchCall, Plan, SignRequest } from "./script/engine.ts";
import { batchCalls, execute, journalBatch, liveShell, proposeToSafe, safeTransactions, ScriptError, simulate } from "./script/engine.ts";
import { transactionBuilderFile } from "./safe.ts";
import { writeTypes } from "./script/typegen.ts";
import { forgeEnv, run } from "./project.ts";
import { toJSON } from "./json.ts";
import type { StoredDeployment } from "./store.ts";
import type { Verifier, VerifyJob } from "./verify.ts";
import { cannotVerify, challengeHint, etherscanKeySource, runVerify, verifierAvailability, verifyArgs, verifyEnv, VERIFIERS } from "./verify.ts";

const UI_DIR = join(import.meta.dir, "..", "ui");
const PREPARED_TTL = 60 * 60_000;
/** how long finished (confirmed / failed) pending entries stay listed */
const PENDING_TTL = 10 * 60_000;

export type PendingDeploy = {
	/** the prepare id */
	id: string;
	contract: string;
	label: string;
	version: number;
	/** predicted address */
	address: Address;
	txHash: Hex;
	status: "pending" | "confirmed" | "failed";
	error?: string;
	/** the record, once confirmed */
	record?: ReturnType<typeof summarize>;
	submittedAt: number;
	updatedAt: number;
};

export type ServerOptions = {
	/** asks for a folder (tests): the system's dialog otherwise */
	chooseFolder?: typeof chooseFolder;
	port?: number;
	hostname?: string;
	token?: string;
	/** plan mode: the plan file, and its first simulation (from the precheck) */
	script?: { path: string; plan?: Plan; values?: Record<string, unknown> };
};

/** A live run of the plan, driven by the page: the server asks, the browser signs. */
export type RunState = {
	planId: string;
	sender: Address;
	status: "running" | "done" | "failed" | "stopped";
	/** the live plan, updated as the run progresses */
	plan: Plan;
	/** the transaction waiting for the wallet */
	request?: SignRequest;
	/**
	 * wallet_sendCalls: the plan's transactions as one batch, sent before the run. awaiting →
	 * the page should send `calls`; pending → the page follows `callsId` in the wallet; done →
	 * `recorded` of them were journaled (the run replays them).
	 */
	batch?: { id: string; calls: BatchCall[]; status: "awaiting" | "pending" | "done" | "failed"; callsId?: string; recorded?: number };
	verify: Verifier[];
	startedAt: number;
	finishedAt?: number;
	/** bumped on every change, so the page can ignore responses that arrive out of order */
	rev: number;
};

export type QuenchServer = {
	url: string;
	/** pending deployments from an earlier run, being finished */
	resumed: number;
	/** Every URL the server is reachable at (one per LAN address when listening on all interfaces). */
	urls: string[];
	port: number;
	token: string;
	stop(): Promise<void>;
};

function json(data: unknown, status = 200) {
	return new Response(toJSON(data), { status, headers: { "content-type": "application/json" } });
}

function download(body: string, filename: string) {
	return new Response(body, {
		headers: { "content-type": "application/json", "content-disposition": `attachment; filename="${filename.replace(/"/g, "")}"` },
	});
}

function fail(status: number, error: string) {
	return json({ error }, status);
}

function summarize(r: StoredDeployment) {
	return {
		label: r.label,
		version: r.version,
		address: r.address,
		artifact: r.artifact,
		args: r.args,
		deployer: r.deployer,
		method: r.method,
		libraries: r.libraries,
		// the layout is for checking upgrades, not for the page
		proxy: r.proxy && (({ layout: _, ...p }) => p)(r.proxy),
		upgrades: r.upgrades,
		/** a library's code starts with its call protection (legacy pipeline); the page also asks the build */
		library: /^0x730{40}3014/i.test(r.deployedBytecode ?? "") || undefined,
		block: r.block,
		timestamp: r.timestamp,
		transactionHash: r.transactionHash,
		adopted: r.adopted,
		imported: r.imported,
		/** imported, and nobody knows what its constructor was given */
		argsUnknown: r.argsEncoded === undefined || undefined,
		verified: r.verified,
		compiler: r.compiler?.version,
		file: r.file,
		readonly: r.readonly,
		ephemeral: r.ephemeral,
	};
}

/** A deployment that can be imported, for the page. */
function candidateView(id: string, c: Candidate) {
	const { label, address, artifact, file, block, txIndex, code, build, recorded, blocked, implementation } = c;
	return { id, label, address, artifact, file, block, txIndex, code, build, recorded, blocked, implementation, library: /^0x730{40}3014/i.test(c.deployedBytecode ?? "") || undefined };
}

function contractInfo(c: Contract, deployments: number) {
	return {
		id: c.id,
		fqn: c.fqn,
		name: c.name,
		path: c.path,
		category: c.category,
		deployable: c.deployable,
		library: c.library,
		links: c.links,
		/** bytes of code on chain (linking and immutables don't change it) */
		codeSize: byteLength(c.deployedBytecode),
		/** bytes of creation code, without constructor arguments */
		creationSize: byteLength(c.bytecode),
		/** NatSpec: the contract's @title/@notice/@dev, and its constructor's (with @param) */
		natspec: natspecOf(c),
		/** what would let someone give it an ENS name (a library has no use for one) */
		nameable: c.library ? undefined : nameableVia(c.abi),
		ctor: c.ctor ?? null,
		enums: c.enums,
		compiler: c.compiler.version,
		optimizer: c.compiler.optimizer,
		viaIR: c.compiler.viaIR,
		evmVersion: c.compiler.evmVersion ?? null,
		deployments,
	};
}

const indexes = new WeakMap<Contract[], SelectorEntry[]>();
/** The build's interfaces, functions, events and errors; read once per build. */
function selectorsOfBuild(ctx: Context): SelectorEntry[] {
	let index = indexes.get(ctx.contracts);
	if (!index) indexes.set(ctx.contracts, (index = selectorIndex(ctx.contracts, interfaceReader(ctx.project.root))));
	return index;
}

/** Deployments that could fill a param of `internalType: "contract IFoo"`. */
export function candidates(ctx: Context, type: string) {
	const name = type.replace(/^contract\s+/, "").replace(/\[\d*\]$/g, "").split(".").at(-1)!;
	const ifaces = findContracts(ctx.contracts, name);
	const all = ctx.store.all().map(summarize);
	if (!ifaces.length) return { interface: null, matched: false, deployments: all };
	const selectors = [...new Set(ifaces.flatMap((c) => c.selectors))];
	if (!selectors.length) return { interface: name, matched: false, deployments: all };
	return { interface: name, matched: true, deployments: ctx.store.implementing(selectors).map(summarize) };
}

const STATIC = new Set(["index.html", "icon.svg"]);

const DEV_RPC_METHODS = new Set([
	"eth_chainId",
	"eth_sendTransaction",
	"eth_getTransactionReceipt",
	"eth_getTransactionByHash",
	"eth_blockNumber",
	"eth_getBalance",
	"eth_getCode",
	"eth_call",
	"eth_estimateGas",
	"eth_gasPrice",
	"eth_maxPriorityFeePerGas",
]);

type Bundle = { js: string; css: string };
let bundle: Promise<Bundle> | undefined;
/** The browser UI: React bundled by Bun, Tailwind CSS compiled from ui/ sources. No build step. */
export function uiBundle(): Promise<Bundle> {
	bundle ??= (async () => {
		const [res, css] = await Promise.all([
			Bun.build({
				entrypoints: [join(UI_DIR, "main.tsx")],
				target: "browser",
				minify: true,
				tsconfig: join(UI_DIR, "..", "tsconfig.json"),
				define: { "process.env.NODE_ENV": JSON.stringify("production") },
			} as Parameters<typeof Bun.build>[0]),
			buildUiCss(UI_DIR, {
				stats(s) {
					if (!s.utilities) {
						logWarn(
							`quench: the UI stylesheet has no utility classes (${s.files} source files, ${s.candidates} class candidates, ${s.bytes} bytes); the page will look unstyled. UI folder: ${UI_DIR}`,
						);
					}
				},
			}),
		]);
		if (!res.success) throw new AggregateError(res.logs, "UI bundle failed");
		const js = res.outputs.find((o) => o.kind === "entry-point");
		return { js: await js!.text(), css };
	})();
	bundle.catch(() => (bundle = undefined));
	return bundle;
}

/** This machine's non-internal IPv4 addresses, private (LAN) ranges first. */
export function lanAddresses(): string[] {
	const addrs = Object.values(networkInterfaces())
		.flat()
		.filter((a) => a && a.family === "IPv4" && !a.internal)
		.map((a) => a!.address);
	const isPrivate = (a: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
	return [...new Set([...addrs.filter(isPrivate), ...addrs.filter((a) => !isPrivate(a))])];
}

export function isLoopback(host: string) {
	return host === "localhost" || host === "::1" || host.startsWith("127.");
}

export function startServer(ctx: Context, opts: ServerOptions = {}): QuenchServer {
	const hostname = opts.hostname ?? "127.0.0.1";
	const loopback = isLoopback(hostname);
	const token = opts.token ?? Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
	const prepared = new Map<string, Prepared>();
	/** deployments whose transaction was sent: tracked here so the page can navigate away */
	const pending = new Map<string, PendingDeploy>();

	/** Wait for the receipt and record it, whatever the page does meanwhile. */
	// saved to disk (not for throwaway anvil records) so a restart can finish them
	const persist = !ctx.store.ephemeral;

	const settle = async (p: Prepared, entry: PendingDeploy, verify: Verifier[]) => {
		try {
			// already recorded (e.g. quench stopped right after writing the record): nothing to do
			const done = ctx.store.get(p.label, p.version);
			const recorded = p.upgrade ? !!done?.upgrades?.some((u) => u.transactionHash === entry.txHash) : done?.address.toLowerCase() === p.predicted.toLowerCase() && done?.transactionHash === entry.txHash;
			const record = done && recorded ? done : await finalize(ctx, p, entry.txHash);
			// keep editor types' labels current, if the project uses them
			if (existsSync(join(ctx.project.root, ".quench"))) writeTypes(ctx.project.root, ctx.contracts);
			Object.assign(entry, { status: "confirmed", record: summarize(record), updatedAt: Date.now() });
			verifyWith(record, verify);
		} catch (err) {
			Object.assign(entry, { status: "failed", error: err instanceof QuenchError ? err.message : (err as Error).message, updatedAt: Date.now() });
			if (!(err instanceof QuenchError)) logError(err);
		} finally {
			if (persist) removePending(ctx.store.dir, p.id);
		}
	};

	/** Pending deployments saved by an earlier run: finish recording them. */
	const resumed = persist ? loadPending(ctx.store.dir) : [];
	for (const s of resumed) {
		const p = s.prepared;
		const entry: PendingDeploy = {
			id: p.id,
			contract: p.contract.id,
			label: p.label,
			version: p.version,
			address: p.predicted,
			txHash: s.txHash,
			status: "pending",
			submittedAt: s.submittedAt,
			updatedAt: Date.now(),
		};
		pending.set(p.id, entry);
		queueMicrotask(() => void settle(p, entry, s.verify.filter((v): v is Verifier => (VERIFIERS as readonly string[]).includes(v))));
	}
	const jobs = new Map<string, VerifyJob>();
	const started = Date.now();
	const outWatch = new OutWatch(ctx, {
		canBuild: !!ctx.project.build, // not with --no-build
		onChanged: (names) =>
			logWarn(`quench: ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} were` : `${names[0]} was`} rebuilt outside quench (out/ changed). The page still deploys the build quench loaded; rebuild from the page to use the new one.`),
	}).start();

	// plan mode
	const script = opts.script
		? {
			path: opts.script.path,
			/** as shown: relative to the project */
			name: relative(ctx.project.root, opts.script.path) || opts.script.path,
			plan: opts.script.plan,
			values: opts.script.values ?? {},
			/** deploy versions set in the page, by unit key */
			versions: {} as Record<string, number>,
			loadError: undefined as string | undefined,
			/** the build (outWatch.rev) the plan was simulated with */
			builtRev: 0,
		}
		: undefined;
	let simulating: Promise<unknown> = Promise.resolve();
	let simulations = 0;
	let liveRun: RunState | undefined;
	let stopping = false;
	let waiter: { id: string; resolve(hash: Hex): void; reject(err: Error): void } | undefined;
	/** Simulate the plan again with its current values; one simulation at a time, the latest request wins. */
	const resimulate = async (from: Address | undefined) => {
		const s = script!;
		simulations++;
		const next = simulating.then(async () => {
			ctx.store.reload();
			s.builtRev = outWatch.rev;
			try {
				s.plan = await simulate(ctx, s.path, { from, values: s.values, versions: s.versions });
				s.loadError = undefined;
			} catch (err) {
				s.loadError = (err as Error).message;
				if (!(err instanceof QuenchError)) logError(err);
			}
		});
		simulating = next.finally(() => simulations--);
		await simulating;
	};
	const planView = () => ({
		script: script!.name,
		plan: script!.plan ?? null,
		values: script!.values,
		versions: script!.versions,
		simulating: simulations > 0,
		loadError: script!.loadError ?? null,
		// simulated with artifacts that were rebuilt since
		stale: !!script!.plan && script!.builtRev !== outWatch.rev,
	});
	const standardJson = new Map<string, string>();

	/** An API key as the page may see it: masked, and where it's from. */
	const keyView = (name: string, source: string | undefined) => {
		const key = process.env[name];
		return {
			set: !!source,
			masked: key ? maskKey(key) : null,
			source: source ?? null,
			// set by the shell or project .env, which win over the global file
			overridden: !!key && ctx.project.envSources[name] !== globalEnvFile(),
		};
	};

	/** Save (or with "", forget) an API key in the global .env, and apply it now unless the shell or project .env sets it. */
	const saveKey = (name: string, key: string) => {
		const file = setGlobalEnv(name, key || null);
		if (ctx.project.envSources[name] !== file && process.env[name] !== undefined) return;
		if (key) {
			process.env[name] = key;
			ctx.project.envSources[name] = file;
		} else {
			delete process.env[name];
			delete ctx.project.envSources[name];
		}
	};

	/** The chain a Blockscout key matters on: this one, when its explorer takes the key; else Ethereum. */
	const keyChain = () => (blockscout?.hosted ? ctx.chain.chain.id : 1);

	const settingsView = () => {
		const file = globalEnvFile();
		const { showPrices, explorer } = readSettings();
		return {
			showPrices,
			explorer: explorer === "blockscout" ? explorer : "etherscan",
			// what each choice means on this chain (null: it has none)
			explorers: { etherscan: ctx.chain.chain.blockExplorers?.default.url ?? null, blockscout: blockscout?.url ?? null },
			globalEnvFile: file,
			home: homedir(),
			etherscan: keyView("ETHERSCAN_API_KEY", etherscanKeySource(ctx.project.config, ctx.project.envSources)),
			blockscout: keyView(BLOCKSCOUT_KEY, process.env[BLOCKSCOUT_KEY] ? (ctx.project.envSources[BLOCKSCOUT_KEY] ?? "environment") : undefined),
		};
	};
	let port = 0;

	// this chain's Blockscout explorer, looked up once (the session waits for it)
	let blockscout: Explorer | undefined;
	const blockscoutReady = ctx.anvil ? Promise.resolve() : blockscoutExplorer(ctx.chain.chain.id).then((u) => void (blockscout = u));
	const stateGas = chargesForState(ctx.chain.client);
	const docs = installedDocsUrl();
	const verifiers = () => {
		if (ctx.anvil) return Object.fromEntries(VERIFIERS.map((v) => [v, "not available on a local anvil chain"])) as Record<Verifier, string>;
		return verifierAvailability(ctx.project.config, ctx.project.envSources, process.env, { explorer: blockscout?.url, chainId: ctx.chain.chain.id });
	};

	/** Verify a new record with those of `chosen` that can take it. */
	const verifyWith = (r: StoredDeployment, chosen: readonly Verifier[]) => {
		const why = verifiers();
		for (const v of chosen) if (!why[v] && !solarProblem(v, r.compiler?.version)) startVerify(r.label, r.version, v);
	};

	const startVerify = (label: string, version: number, verifier: Verifier): VerifyJob => {
		const key = `${label}@${version}:${verifier}`;
		const existing = jobs.get(key);
		if (existing?.status === "running") return existing;
		const r = ctx.store.get(label, version)!;
		const job: VerifyJob = { label, version, verifier, status: "running", output: "", startedAt: Date.now() };
		jobs.set(key, job);
		// quench's bundled proxies aren't in the project: verify them from a copy of their own folder
		const own = bundledProxies().some((c) => c.fqn === r.artifact) ? bundledProxyCopy() : undefined;
		const root = own?.dir ?? ctx.project.root;
		const chainId = ctx.chain.chain.id;
		const target = verifier === "blockscout" && blockscout ? blockscoutTarget(chainId, blockscout, process.env[BLOCKSCOUT_KEY]) : undefined;
		const env = verifyEnv(forgeEnv(own ? "default" : ctx.project.profile), verifier, target?.key);
		void runVerify(root, verifyArgs(root, chainId, r, verifier, { verifierUrl: target?.url }), env)
			.finally(() => own?.cleanup())
			.then(({ ok, challenged, output }) => {
				job.output = output.slice(-4000);
				if (!ok && verifier === "blockscout" && blockscout) job.manual = `${blockscout.url}address/${r.address}/contract-verification`;
				if (challenged) Object.assign(job, challengeHint({ hosted: !!blockscout?.hosted, hasKey: !!target?.key }));
				job.status = ok ? "verified" : "failed";
				if (ok) {
					const cur = ctx.store.get(label, version);
					if (cur && !cur.readonly) ctx.store.update(label, version, { verified: { ...cur.verified, [verifier]: true } });
				}
			})
			.catch((err) => {
				job.output = String((err as Error).message);
				job.status = "failed";
			});
		return job;
	};

	/** what the page's last look for deployments to import found */
	let importable = new Map<string, Candidate>();
	/** how far that look, or the import after it, is */
	let importProgress: { done: number; total: number } | undefined;
	const onImportProgress = (p: { done: number; total: number }) => void (importProgress = p);

	const gc = () => {
		const now = Date.now();
		for (const [k, p] of prepared) if (now - p.createdAt > PREPARED_TTL) prepared.delete(k);
	};

	const canChoose = (local: boolean) => local && (!!opts.chooseFolder || !!chooserCommand(ctx.project.root));
	let choosing = false;

	/** `local`: the page is on this machine (see `isLocalClient`), so it may ask to show files */
	const api = async (req: Request, path: string, local: boolean): Promise<Response> => {
		const method = req.method;
		if (method === "GET" && path === "/api/ping") {
			return json({ ok: true, started, out: outWatch.status() });
		}
		if (method === "GET" && path === "/api/about") return json(await about(ctx));
		if (method === "GET" && path === "/api/session") {
			await blockscoutReady;
			const { chain } = ctx.chain;
			return json({
				chain: {
					id: chain.id,
					name: chain.name,
					nativeCurrency: chain.nativeCurrency,
					explorer: linkExplorer(readSettings().explorer, chain.blockExplorers?.default.url, blockscout?.url) ?? null,
					testnet: !!chain.testnet,
					publicRpc: chain.rpcUrls.default.http[0] ?? null,
				},
				rpc: { url: redact(ctx.chain.rpcUrl), source: ctx.chain.rpcSource },
				create2: ctx.chain.create2,
				create3: ctx.chain.create3,
				/** the chain charges for new state (EIP-8037), so CREATE3's extra contract costs more */
				stateGas: await stateGas,
				factory: CREATE2_FACTORY,
				verifiers: verifiers(),
				anvil: ctx.anvil ? { fork: ctx.anvil.fork, forkBlock: ctx.anvil.forkBlock, spawned: ctx.anvil.spawned, accounts: ctx.anvil.accounts } : null,
				script: script ? { path: script.name } : null,
				/** the folder with foundry.toml, for the page title; `id` keeps what the browser remembers apart by project */
				project: { name: basename(ctx.project.root), id: Bun.hash(ctx.project.root).toString(36) },
				/** this page is on the machine quench runs on: it can show files (POST /api/reveal) in this file manager */
				reveal: local ? fileManager() : null,
				/** …and can open its folder dialog (POST /api/import/choose) */
				chooseFolder: canChoose(local),
				/** the docs of this version, for links: a folder, ending in "/" */
				docs,
			});
		}
		if (method === "GET" && path === "/api/contracts") {
			const counts = new Map<string, number>();
			for (const r of ctx.store.all()) counts.set(r.artifact, (counts.get(r.artifact) ?? 0) + 1);
			return json(ctx.contracts.filter((c) => !c.bundled).map((c) => contractInfo(c, counts.get(c.fqn) ?? 0)));
		}
		if (method === "GET" && path === "/api/selectors") return json(selectorsOfBuild(ctx));
		if (method === "GET" && path === "/api/signatures") {
			const hex = new URL(req.url).searchParams.get("hex")?.toLowerCase() ?? "";
			if (!/^0x([0-9a-f]{8}|[0-9a-f]{64})$/.test(hex)) return fail(400, "not a selector or a topic");
			try {
				return json(await lookupSignatures(hex as Hex));
			} catch (err) {
				return fail(502, (err as Error).message);
			}
		}
		if (method === "GET" && path === "/api/deployments") {
			ctx.store.reload();
			return json(ctx.store.all().map(summarize));
		}
		if (method === "GET" && path === "/api/deployment") {
			const q = new URL(req.url).searchParams;
			ctx.store.reload();
			const r = ctx.store.get(q.get("label") ?? "", Number(q.get("version")));
			return r ? json(deploymentDetails(r, ctx.contracts)) : fail(404, `no record of ${q.get("label")} v${q.get("version")}`);
		}
		if (method === "GET" && path === "/api/check") {
			ctx.store.reload();
			return json(await checkRecords(ctx.chain.client, ctx.store.all(), ctx.contracts));
		}
		if (method === "GET" && path === "/api/settings") {
			await blockscoutReady;
			return json(settingsView());
		}
		if (method === "POST" && path === "/api/settings") {
			let body: { etherscanKey?: string | null; blockscoutKey?: string | null; showPrices?: boolean; explorer?: string };
			try {
				body = await req.json();
			} catch {
				return fail(400, "invalid JSON");
			}
			// check both (that they look right, then that they work) before saving either
			const keys = ([["etherscan", body.etherscanKey], ["blockscout", body.blockscoutKey]] as const)
				.filter(([, given]) => given !== undefined)
				.map(([kind, given]) => ({ kind, ...API_KEYS[kind], key: typeof given === "string" ? given.trim() : "" }));
			for (const k of keys) if (k.key && !k.format.test(k.key)) return fail(400, notAKey(k));
			const checks: Partial<Record<KeyKind, KeyCheck>> = {};
			await Promise.all(keys.filter((k) => k.key).map(async (k) => void (checks[k.kind] = await checkKey(k.kind, k.key, keyChain()))));
			const bad = Object.values(checks).filter((r) => r.status === "rejected");
			if (bad.length) return fail(400, `${bad.map((r) => r.message).join("; ")}. Nothing was saved.`);
			for (const k of keys) saveKey(k.name, k.key);
			if (typeof body.showPrices === "boolean") writeSettings({ showPrices: body.showPrices });
			if (body.explorer === "etherscan" || body.explorer === "blockscout") writeSettings({ explorer: body.explorer });
			return json({ ...settingsView(), checks });
		}
		if (method === "POST" && path === "/api/settings/check") {
			// the key in use, wherever it's from; the page only ever has it masked
			const { key: kind } = (await readBody<{ key?: string }>(req)) ?? {};
			if (kind !== "etherscan" && kind !== "blockscout") return fail(400, "which key?");
			const key = process.env[API_KEYS[kind].name];
			if (!key) return fail(400, `no ${API_KEYS[kind].what} is set`);
			return json(await checkKey(kind, key, keyChain()));
		}
		if (method === "GET" && path === "/api/price") {
			if (!readSettings().showPrices) return json({ disabled: true });
			const symbol = ctx.chain.chain.nativeCurrency.symbol;
			if (!priced(symbol)) return json({ unsupported: symbol });
			try {
				return json(await usdPrice(symbol));
			} catch (err) {
				return json({ error: (err as Error).message });
			}
		}
		if (method === "GET" && (path === "/api/contract" || path === "/api/source")) {
			const params = new URL(req.url).searchParams;
			const c = ctx.contracts.find((x) => x.id === params.get("contract"));
			if (!c) return fail(404, "no such contract");
			if (path === "/api/contract") {
				return json({ id: c.id, abi: c.abi, sources: contractSources(ctx.project, c), docs: contractDocs(c) });
			}
			const text = readSource(ctx.project, c, params.get("path") ?? "");
			if (text === undefined) return fail(404, "not a readable source file of this contract");
			return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
		}
		if (method === "GET" && (path === "/api/artifact" || path === "/api/standard-json" || path === "/api/abi")) {
			const id = new URL(req.url).searchParams.get("contract") ?? "";
			const c = ctx.contracts.find((x) => x.id === id);
			if (!c) return fail(404, "no such contract");
			if (path === "/api/abi") return download(JSON.stringify(c.abi, null, 2) + "\n", `${c.name}.abi.json`);
			if (path === "/api/artifact") {
				return download(readFileSync(join(ctx.project.root, c.artifactFile), "utf8"), `${c.name}.json`);
			}
			let input = standardJson.get(c.id);
			if (!input) {
				// forge builds the standard JSON input itself; the address is required but unused here
				const args = [
					"forge", "verify-contract", "0x0000000000000000000000000000000000000001", c.fqn,
					"--root", ctx.project.root, "--show-standard-json-input",
					"--compiler-version", `v${c.compiler.version.replace(/^v/, "")}`,
				];
				if (c.compiler.optimizer.enabled) args.push("--num-of-optimizations", String(c.compiler.optimizer.runs));
				if (c.compiler.evmVersion) args.push("--evm-version", c.compiler.evmVersion);
				if (c.compiler.viaIR) args.push("--via-ir");
				const { stdout, stderr, code } = await run(args, ctx.project.root, { env: forgeEnv(ctx.project.profile) });
				if (code !== 0) return fail(500, `forge couldn't produce the standard JSON input: ${stderr.trim().split("\n").at(-1)}`);
				input = JSON.stringify(JSON.parse(stdout), null, 2);
				standardJson.set(c.id, input);
			}
			return download(input, `${c.name}.standard-input.json`);
		}
		if (method === "GET" && path === "/api/verify") {
			return json([...jobs.values()]);
		}
		if (method === "POST" && path === "/api/verify") {
			let body: { label?: string; version?: number; verifier?: string };
			try {
				body = await req.json();
			} catch {
				return fail(400, "invalid JSON");
			}
			const verifier = body.verifier as Verifier;
			if (!VERIFIERS.includes(verifier)) return fail(400, `verifier must be one of ${VERIFIERS.join(", ")}`);
			const r = typeof body.label === "string" && typeof body.version === "number" ? ctx.store.get(body.label, body.version) : undefined;
			if (!r) return fail(404, "no such deployment");
			const solar = solarProblem(verifier, r.compiler?.version);
			if (solar) return fail(400, `${r.label} v${r.version} was ${solar}`);
			const why = verifiers()[verifier];
			if (why) return fail(400, why);
			const cannot = cannotVerify(r, ctx.contracts);
			if (cannot) return fail(400, cannot);
			return json(startVerify(r.label, r.version, verifier));
		}
		if (method === "POST" && path === "/api/dev/rpc") {
			// The built-in anvil wallet: forwards to quench's own anvil, whose accounts are unlocked.
			if (!ctx.anvil) return fail(404, "only available on anvil");
			let body: { method?: string; params?: unknown[] };
			try {
				body = await req.json();
			} catch {
				return fail(400, "invalid JSON");
			}
			if (!body.method || !DEV_RPC_METHODS.has(body.method)) return fail(400, `method not allowed: ${body.method}`);
			if (body.method === "eth_sendTransaction") {
				const from = String((body.params?.[0] as { from?: string })?.from ?? "").toLowerCase();
				if (!ctx.anvil.accounts.some((a) => a.toLowerCase() === from)) return fail(400, "from must be an anvil account");
			}
			try {
				return json({ result: await ctx.chain.client.request({ method: body.method, params: body.params ?? [] } as never) });
			} catch (err) {
				const e = err as { code?: number; shortMessage?: string; message?: string };
				return json({ error: { code: e.code ?? -32000, message: e.shortMessage ?? e.message ?? String(err) } });
			}
		}
		if (method === "GET" && path === "/api/code") {
			const address = new URL(req.url).searchParams.get("address") ?? "";
			if (!isAddress(address)) return fail(400, "invalid address");
			const code = await ctx.chain.client.getCode({ address });
			// EIP-7702 delegated EOAs (0xef0100…) still sign as EOAs
			return json({ contract: !!code && code !== "0x" && !code.toLowerCase().startsWith("0xef0100") });
		}
		if (method === "POST" && path === "/api/reveal") {
			if (!local) return fail(403, "files can only be shown to a browser on the machine quench runs on");
			const body = await readBody<{ path?: string }>(req);
			if (typeof body?.path !== "string") return fail(400, "path is required");
			const file = allowedPath(body.path, ctx.project.root, [ctx.project.root, ctx.store.dir, globalConfigDir()]);
			if (!file) return fail(404, "no such file in the project, its records or quench's settings");
			reveal(file);
			return json({ ok: true });
		}
		if (method === "GET" && path === "/api/storage") {
			const c = ctx.contracts.find((x) => x.id === new URL(req.url).searchParams.get("contract"));
			if (!c) return fail(404, "no such contract");
			try {
				return json(await storageLayout(ctx.project, c));
			} catch (err) {
				return fail(err instanceof QuenchError ? 422 : 500, (err as Error).message);
			}
		}
		if (method === "GET" && path === "/api/implementation") {
			// behind a proxy: the newest record of `label` with this build's code that's on chain (reused,
			// so only the proxy is sent), and which proxy contract would be deployed for UUPS
			const params = new URL(req.url).searchParams;
			const c = ctx.contracts.find((x) => x.id === params.get("contract"));
			if (!c) return fail(404, "no such contract");
			ctx.store.reload();
			const label = params.get("label") ?? `${c.name}Impl`;
			let found: { label: string; version: number; address: Address } | undefined;
			for (const r of ctx.store.versions(label).filter((r) => r.artifact === c.fqn && sameCode(r, c)).sort((a, b) => b.version - a.version)) {
				const code = await ctx.chain.client.getCode({ address: r.address });
				if (code && code !== "0x") {
					found = { label: r.label, version: r.version, address: r.address };
					break;
				}
			}
			const proxy = proxyContract(ctx.contracts);
			// `proxy`: the proxy's label; its latest record, when that's a proxy quench can upgrade here
			const p = params.get("proxy") ? ctx.store.latest(params.get("proxy")!) : undefined;
			let existing = null;
			if (p?.proxy && (!p.readonly || ctx.store.ephemeral)) {
				const implementation = (await implementationOf(ctx.chain.client, p.address).catch(() => undefined)) ?? p.proxy.implementation;
				// checked now, so a mismatch shows before the implementation is deployed
				const layout = await checkLayout(ctx, p, implementation, c);
				existing = {
					kind: p.proxy.kind,
					label: p.label,
					version: p.version,
					address: p.address,
					implementation,
					implementationLabel: p.proxy.implementationLabel,
					implementationVersion: p.proxy.implementationVersion,
					layout: { error: layout.error, warnings: layout.warnings },
				};
			}
			return json({ label, record: found ?? null, proxy: { contract: proxy.fqn, bundled: !!proxy.bundled }, existing });
		}
		if (method === "GET" && path === "/api/libraries") {
			const c = ctx.contracts.find((x) => x.id === new URL(req.url).searchParams.get("contract"));
			if (!c) return fail(404, "no such contract");
			ctx.store.reload();
			const hasCode = async (address: Address) => {
				const code = await ctx.chain.client.getCode({ address });
				return !!code && code !== "0x";
			};
			return json(await librarySlots(ctx.contracts, ctx.store.all(), c, hasCode));
		}
		if (method === "GET" && path === "/api/candidates") {
			const type = new URL(req.url).searchParams.get("type");
			if (!type) return fail(400, "missing ?type=");
			return json(candidates(ctx, type));
		}
		if (method === "POST" && path === "/api/rebuild") {
			if (liveRun?.status === "running") return fail(409, "a plan run is in progress; rebuild after it finishes");
			try {
				await outWatch.rebuild();
			} catch (err) {
				return fail(err instanceof QuenchError ? 422 : 500, (err as Error).message);
			}
			// a plan simulated before this can't run (/api/run checks); the page simulates again
			return json(outWatch.status());
		}
		if (method === "GET" && path === "/api/export") {
			// this chain's records as shown in the page (on anvil, its temporary ones)
			const params = new URL(req.url).searchParams;
			const format = (params.get("format") ?? "json") as ExportFormat;
			if (!(FORMATS as readonly string[]).includes(format)) return fail(400, `format must be one of ${FORMATS.join(", ")}`);
			const text = renderExport(format, [{ id: ctx.chain.chain.id, records: ctx.store.all() }], { all: params.has("all"), abi: params.has("abi") });
			return download(text, exportFilename(format, ctx.chain.chain.id));
		}
		if (method === "GET" && path === "/api/ens/name") {
			const address = new URL(req.url).searchParams.get("address");
			if (!address || !isAddress(address)) return fail(400, "missing or invalid ?address=");
			return json(await ensNamer(ctx)(address));
		}
		if (method === "GET" && path === "/api/ens") {
			const name = new URL(req.url).searchParams.get("name");
			if (!name) return fail(400, "missing ?name=");
			return json(await ensResolver(ctx)(name));
		}
		if (method === "POST" && path === "/api/prepare") {
			let body: PrepareInput;
			try {
				body = await req.json();
			} catch {
				return fail(400, "invalid JSON");
			}
			if (!body || typeof body.contract !== "string" || typeof body.from !== "string") {
				return fail(400, "contract and from are required");
			}
			gc();
			ctx.store.reload();
			const { result, prepared: p } = body.upgrade ? await prepareUpgrade(ctx, body) : await prepare(ctx, body);
			if (p) prepared.set(p.id, p);
			return json(result);
		}
		if (method === "GET" && path === "/api/import") {
			// folders with deployments for this chain; one that doesn't name its chain is offered too
			const here = findSources(ctx.project.root).filter((s) => s.chainId === undefined || s.chainId === ctx.chain.chain.id);
			return json(here.map(({ dir: _, ...s }) => s));
		}
		if (method === "GET" && path === "/api/import/progress") {
			return json(importProgress ? { ...importProgress, waiting: waitingForRpc() } : null);
		}
		if (method === "POST" && path === "/api/import/choose") {
			if (!canChoose(local)) return fail(403, "the folder dialog only opens for a browser on the machine quench runs on");
			if (choosing) return fail(409, "a folder dialog is open already");
			choosing = true;
			try {
				// the page closing the request (its dialog closed, or a reload) closes the system's too
				const chosen = await (opts.chooseFolder ?? chooseFolder)(ctx.project.root, req.signal);
				return json({ folder: chosen && fromProject(ctx.project.root, chosen) });
			} catch (err) {
				if (err instanceof QuenchError) return fail(500, err.message);
				throw err;
			} finally {
				choosing = false;
			}
		}
		if (method === "POST" && path === "/api/import/find") {
			importProgress = undefined;
			const body = await readBody<{ folder?: string; address?: string; tx?: string }>(req);
			try {
				let found: Candidate[];
				if (body?.address) found = await findAt(ctx, body.address.trim(), body.tx?.trim() || undefined);
				else if (body?.folder) {
					const source = sourceIn(ctx.project.root, body.folder.trim());
					if (source.chainId !== undefined && source.chainId !== ctx.chain.chain.id) return fail(409, `${source.path} is for chain ${source.chainId}; quench is on ${ctx.chain.chain.name} (${ctx.chain.chain.id})`);
					found = await examine(ctx, readImport(source, ctx.contracts), onImportProgress);
				} else return fail(400, "give a folder or an address");
				importable = new Map(found.map((c) => [crypto.randomUUID(), c]));
				return json([...importable].map(([id, c]) => candidateView(id, c)));
			} catch (err) {
				if (err instanceof QuenchError) return fail(404, err.message);
				throw err;
			}
		}
		if (method === "POST" && path === "/api/import") {
			importProgress = undefined;
			const body = await readBody<{ rows?: { id: string; label: string }[] }>(req);
			const rows = (body?.rows ?? []).map(({ id, label }) => ({ c: importable.get(id), label: String(label).trim() }));
			if (!rows.length || rows.some((r) => !r.c)) return fail(404, "that list has expired; look again");
			const results = await importAll(ctx, rows.map((r) => ({ ...r.c!, label: r.label })), onImportProgress);
			return json(results.map((r) => ({ ...r, record: r.record && summarize(r.record) })));
		}
		if (method === "POST" && path === "/api/adopt") {
			// record a CREATE2 deployment that's already on chain (prepare said onChain)
			const body = await readBody<{ prepareId?: string; verify?: string[] }>(req);
			const p = body?.prepareId ? prepared.get(body.prepareId) : undefined;
			if (!p) return fail(404, "unknown or expired prepareId; prepare again");
			try {
				const record = await adopt(ctx, p);
				prepared.delete(p.id);
				verifyWith(record, (body?.verify ?? []).filter((v): v is Verifier => (VERIFIERS as readonly string[]).includes(v)));
				return json({ record: summarize(record) });
			} catch (err) {
				if (err instanceof QuenchError) return fail(409, err.message);
				throw err;
			}
		}
		if (path === "/api/plan" || path.startsWith("/api/plan/") || path === "/api/run" || path.startsWith("/api/run/")) {
			if (!script) return fail(404, "not running a plan");
			return planApi(req, method, path);
		}
		if (method === "GET" && path === "/api/pending") {
			const cutoff = Date.now() - PENDING_TTL;
			for (const [k, e] of pending) if (e.status !== "pending" && e.updatedAt < cutoff) pending.delete(k);
			return json([...pending.values()]);
		}
		if (method === "POST" && path === "/api/submitted") {
			let body: { prepareId?: string; txHash?: string; background?: boolean; verify?: string[] };
			try {
				body = await req.json();
			} catch {
				return fail(400, "invalid JSON");
			}
			const p = body.prepareId ? prepared.get(body.prepareId) : undefined;
			if (!p) {
				const known = body.prepareId ? pending.get(body.prepareId) : undefined;
				if (known) return json({ pending: known }); // already submitted (e.g. a retry)
				return fail(404, "unknown or expired prepareId; prepare again");
			}
			if (!body.txHash || !isHex(body.txHash) || body.txHash.length !== 66) return fail(400, "invalid txHash");
			prepared.delete(p.id);
			const verify = (body.verify ?? []).filter((v): v is Verifier => (VERIFIERS as readonly string[]).includes(v));
			const entry: PendingDeploy = {
				id: p.id,
				contract: p.contract.id,
				label: p.label,
				version: p.version,
				address: p.predicted,
				txHash: body.txHash as Hex,
				status: "pending",
				submittedAt: Date.now(),
				updatedAt: Date.now(),
			};
			pending.set(p.id, entry);
			if (persist) savePending(ctx.store.dir, { prepared: p, txHash: entry.txHash, verify, submittedAt: entry.submittedAt });
			const done = settle(p, entry, verify);
			if (body.background) return json({ pending: entry });
			await done;
			return entry.status === "confirmed" ? json({ record: entry.record }) : fail(409, entry.error ?? "deployment failed");
		}
		return fail(404, "not found");
	};

	const readBody = async <T>(req: Request): Promise<T | undefined> => {
		try {
			return (await req.json()) as T;
		} catch {
			return undefined;
		}
	};

	/** Run the plan live; the page signs each request (`submit`). */
	const startRun = (state: RunState, expected: Plan, path: string, values: Record<string, unknown>) => {
		const r = execute(ctx, path, {
			expected,
			values,
			versions: script!.versions,
			batch: state.batch?.status === "done" ? state.batch.id : undefined,
			submit: (signReq) =>
				new Promise<Hex>((resolve, reject) => {
					if (stopping) return reject(new ScriptError("stopped before signing"));
					if (expected.safe) return reject(new ScriptError("this transaction has to be executed by the Safe; export the plan for it again"));
					state.request = signReq;
					state.rev++;
					waiter = { id: signReq.id, resolve, reject };
				}).finally(() => {
					state.request = undefined;
					state.rev++;
					waiter = undefined;
				}),
			onChange: () => void state.rev++,
			onRecord(record) {
				if (existsSync(join(ctx.project.root, ".quench"))) writeTypes(ctx.project.root, ctx.contracts);
				verifyWith(record, state.verify);
			},
		});
		state.plan = r.plan;
		state.rev++;
		void r.done.then(() => {
			state.status = !r.plan.error ? "done" : stopping ? "stopped" : "failed";
			state.finishedAt = Date.now();
			state.rev++;
			ctx.store.reload();
		});
	};

	const planApi = async (req: Request, method: string, path: string): Promise<Response> => {
		const s = script!;
		if (method === "GET" && path === "/api/plan") return json(planView());
		if (method === "POST" && path === "/api/plan/simulate") {
			const body = await readBody<{ from?: string; values?: Record<string, unknown>; versions?: Record<string, unknown> }>(req);
			if (!body) return fail(400, "invalid JSON");
			if (body.from !== undefined && !isAddress(body.from)) return fail(400, "invalid from");
			if (liveRun?.status === "running") return fail(409, "a run is in progress");
			if (body.values && typeof body.values === "object") s.values = body.values;
			if (body.versions && typeof body.versions === "object") {
				const bad = Object.entries(body.versions).find(([, v]) => !Number.isSafeInteger(v) || (v as number) < 1);
				if (bad) return fail(400, `invalid version for ${bad[0]}`);
				s.versions = body.versions as Record<string, number>;
			}
			await resimulate(body.from as Address | undefined);
			return json(planView());
		}
		if (method === "POST" && path === "/api/plan/safe") {
			// the reviewed plan as a Safe Transaction Builder batch; journaled as proposed
			const body = await readBody<{ planId?: string }>(req);
			if (!body) return fail(400, "invalid JSON");
			const expected = s.plan;
			if (!expected || expected.id !== body.planId) return fail(409, "the plan changed; review it again");
			if (script!.builtRev !== outWatch.rev) return fail(409, "the contracts were rebuilt since this simulation; review it again");
			if (liveRun?.status === "running") return fail(409, "a run is in progress");
			const calls = safeTransactions(expected);
			if (typeof calls === "string") return fail(400, `can't export for the Safe: ${calls}`);
			proposeToSafe(ctx, s.path, expected, calls, await ctx.chain.client.getBlockNumber({ cacheTime: 0 }));
			const file = transactionBuilderFile({
				chainId: ctx.chain.chain.id,
				safe: expected.sender,
				name: `${s.name} (quench)`,
				description: calls.map((c) => `${c.unit}: ${c.step.kind === "deploy" ? `deploy ${c.step.label}` : `${c.step.label ?? c.step.contract}.${c.step.fn}`}`).join("; "),
				transactions: calls.map((c) => c.tx),
			});
			const name = s.name.split("/").at(-1)!.replace(/\.[^.]+$/, "");
			return download(JSON.stringify(file, null, 2) + "\n", `${name}.safe.${ctx.chain.chain.id}.json`);
		}
		if (method === "GET" && path === "/api/run") return json(liveRun ?? null);
		if (method === "POST" && path === "/api/run") {
			// atomic: whether the wallet would send the batch as one transaction (unknown counts as yes)
			const body = await readBody<{ planId?: string; verify?: string[]; batch?: boolean; atomic?: boolean }>(req);
			if (!body) return fail(400, "invalid JSON");
			if (liveRun?.status === "running") return fail(409, "a run is already in progress");
			const expected = s.plan;
			if (!expected || expected.id !== body.planId) return fail(409, "the plan changed; review it again");
			if (script!.builtRev !== outWatch.rev) return fail(409, "the contracts were rebuilt since this simulation; review it again");
			if (expected.error) return fail(400, "the plan has an error");
			if (expected.safe && expected.units.some((u) => u.steps.some((st) => !st.replayed))) return fail(400, "the Safe has to execute this plan: export it for the Safe");
			const verify = (body.verify ?? []).filter((v): v is Verifier => (VERIFIERS as readonly string[]).includes(v) && !verifiers()[v as Verifier]);
			let calls: BatchCall[] | undefined;
			if (body.batch) {
				const b = batchCalls(expected, { atomic: body.atomic !== false });
				if (typeof b === "string") return fail(400, `can't batch: ${b}`);
				calls = b;
			}
			stopping = false;
			const state: RunState = {
				planId: expected.id,
				sender: expected.sender,
				status: "running",
				plan: liveShell(ctx, s.path, expected),
				verify,
				startedAt: Date.now(),
				rev: 0,
			};
			liveRun = state;
			if (calls) {
				// first the batch: the page sends it with wallet_sendCalls and reports back
				state.batch = { id: crypto.randomUUID(), calls, status: "awaiting" };
				state.plan.current = { n: calls[0]!.n, key: calls[0]!.unit, phase: "signing" };
			} else {
				startRun(state, expected, s.path, s.values);
			}
			return json(state);
		}
		if (method === "POST" && path === "/api/run/batch") {
			// the page reports on the batch: sent (wallet's id), rejected, or its final status
			const body = await readBody<{ id?: string; callsId?: string; error?: string; result?: { status: number; atomic?: boolean; receipts?: { transactionHash?: string; status?: string }[] } }>(req);
			if (!body) return fail(400, "invalid JSON");
			const state = liveRun;
			const batch = state?.batch;
			if (!state || state.status !== "running" || !batch || batch.id !== body.id) return fail(409, "no batch is waiting");
			const expected = s.plan;
			const failRun = (message: string) => {
				batch.status = "failed";
				state.status = "failed";
				state.plan.current = undefined;
				state.plan.error = { unit: batch.calls[0]!.unit, n: batch.calls[0]!.n, message };
				state.finishedAt = Date.now();
				state.rev++;
			};
			if (body.error !== undefined) {
				if (batch.status === "done") return fail(409, "the batch already finished");
				failRun(String(body.error) || "the batch wasn't sent");
				return json(state);
			}
			if (body.callsId !== undefined) {
				if (batch.status !== "awaiting") return fail(409, "the batch was already sent");
				Object.assign(batch, { status: "pending", callsId: String(body.callsId) });
				state.plan.current = { n: batch.calls[0]!.n, key: batch.calls[0]!.unit, phase: "confirming" };
				state.rev++;
				return json(state);
			}
			const result = body.result;
			if (!result || batch.status !== "pending") return fail(400, "expected callsId, error or result");
			if (!expected || expected.id !== state.planId) return fail(409, "the plan changed");
			// EIP-5792 status: 200 confirmed, 600 partly reverted; 4xx/5xx: nothing happened
			if (result.status !== 200 && result.status !== 600) {
				failRun(result.status === 500 ? "the batch reverted; nothing was changed" : `the wallet couldn't send the batch (status ${result.status}); nothing was changed`);
				return json(state);
			}
			const receipts = result.receipts ?? [];
			const ok = (r?: { status?: string }) => r?.status === "0x1" || r?.status === "success";
			const hashOf = (r?: { transactionHash?: string }) => (r?.transactionHash && isHex(r.transactionHash) && r.transactionHash.length === 66 ? (r.transactionHash as Hex) : undefined);
			// one receipt for the whole batch (sent as a single transaction), or one per call sent;
			// wallets on the first draft of EIP-5792 don't say, so one receipt means one transaction
			const single = result.atomic ?? (receipts.length === 1 && batch.calls.length > 1);
			const hashes = batch.calls.map((_, i) => {
				const r = single ? receipts[0] : receipts[i];
				return ok(r) ? hashOf(r) : undefined;
			});
			const recorded = journalBatch(ctx, s.path, expected, batch.id, batch.calls, hashes);
			Object.assign(batch, { status: "done", recorded });
			// the live run replays what the batch sent and asks for anything it didn't
			startRun(state, expected, s.path, s.values);
			return json(state);
		}
		if (method === "POST" && path === "/api/run/signed") {
			const body = await readBody<{ id?: string; hash?: string; error?: string }>(req);
			if (!body) return fail(400, "invalid JSON");
			if (!waiter || waiter.id !== body.id) return fail(409, "that transaction isn't waiting for a signature");
			if (body.error !== undefined) {
				waiter.reject(new ScriptError(String(body.error) || "not signed"));
			} else {
				if (!body.hash || !isHex(body.hash) || body.hash.length !== 66) return fail(400, "invalid hash");
				waiter.resolve(body.hash as Hex);
			}
			return json(liveRun);
		}
		if (method === "POST" && path === "/api/run/stop") {
			if (liveRun?.status !== "running") return fail(409, "nothing is running");
			stopping = true;
			const b = liveRun.batch;
			if (b?.status === "awaiting") {
				Object.assign(b, { status: "failed" });
				Object.assign(liveRun, { status: "stopped", finishedAt: Date.now() });
				liveRun.plan.current = undefined;
				liveRun.plan.error = { unit: b.calls[0]!.unit, n: b.calls[0]!.n, message: "stopped before signing" };
				liveRun.rev++;
			}
			waiter?.reject(new ScriptError("stopped before signing"));
			return json(liveRun);
		}
		return fail(404, "not found");
	};

	const fetch = async (req: Request, srv: ReturnType<typeof Bun.serve>): Promise<Response> => {
		const url = new URL(req.url);
		// DNS-rebinding guard when bound to loopback: only answer requests addressed to
		// localhost. On other interfaces the Host varies, and the token is the guard.
		if (loopback) {
			const host = req.headers.get("host") ?? "";
			if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) {
				return new Response("bad host", { status: 403 });
			}
		}
		if (url.pathname.startsWith("/api/")) {
			if (req.headers.get("authorization") !== `Bearer ${token}`) return fail(401, "missing or bad token");
			try {
				return await api(req, url.pathname, isLocalClient(srv.requestIP(req)?.address));
			} catch (err) {
				logError(err);
				return fail(500, (err as Error).message);
			}
		}
		if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
		if (url.pathname === "/main.js" || url.pathname === "/main.css") {
			try {
				const b = await uiBundle();
				return url.pathname === "/main.js"
					? new Response(b.js, { headers: { "content-type": "text/javascript; charset=utf-8" } })
					: new Response(b.css, { headers: { "content-type": "text/css; charset=utf-8" } });
			} catch (err) {
				logError(err);
				return new Response(`UI build failed: ${(err as Error).message}`, { status: 500 });
			}
		}
		const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
		if (!STATIC.has(rel)) return new Response("not found", { status: 404 });
		return new Response(Bun.file(join(UI_DIR, rel)));
	};

	let server: ReturnType<typeof Bun.serve> | undefined;
	const first = opts.port ?? 4321;
	for (let p = first; p < first + 20; p++) {
		try {
			server = Bun.serve({ hostname, port: p, fetch, idleTimeout: 0 });
			break;
		} catch (err) {
			if (opts.port === 0 || (err as { code?: string }).code !== "EADDRINUSE") throw err;
		}
	}
	if (!server) throw new QuenchError(`ports ${first}–${first + 19} are all in use; pass --port`);
	port = server.port!;
	// warm up, and say so in the terminal if the UI can't be built (the page would be blank or unstyled)
	uiBundle().catch((err) => logError(`quench: couldn't build the web UI: ${(err as Error).message}`, (err as AggregateError).errors ?? ""));
	const wildcard = hostname === "0.0.0.0" || hostname === "::";
	const hosts = loopback
		? ["127.0.0.1"]
		: wildcard
			? lanAddresses().length ? lanAddresses() : [osHostname()]
			: [hostname.includes(":") ? `[${hostname}]` : hostname];
	const urls = hosts.map((h) => `http://${h}:${port}/#t=${token}`);
	return {
		url: urls[0]!,
		resumed: resumed.length,
		urls,
		port,
		token,
		stop: () => {
			outWatch.stop();
			return server!.stop(true);
		},
	};
}
