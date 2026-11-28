import { networkInterfaces, hostname as osHostname } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { isAddress, isHex } from "viem";
import type { Contract } from "./artifacts.ts";
import { findContracts } from "./artifacts.ts";
import { CREATE2_FACTORY, redact } from "./chain.ts";
import type { Context, Prepared, PrepareInput } from "./deploy.ts";
import { finalize, prepare } from "./deploy.ts";
import { QuenchError } from "./errors.ts";
import { toJSON } from "./json.ts";
import type { StoredDeployment } from "./store.ts";
import type { Verifier, VerifyJob } from "./verify.ts";
import { runVerify, verifierAvailability, verifyArgs, VERIFIERS } from "./verify.ts";

const UI_DIR = join(import.meta.dir, "..", "ui");
const PREPARED_TTL = 60 * 60_000;

export type ServerOptions = {
	port?: number;
	hostname?: string;
	token?: string;
};

export type QuenchServer = {
	url: string;
	/** Every URL the server is reachable at (one per LAN address when listening on all interfaces). */
	urls: string[];
	port: number;
	token: string;
	stop(): Promise<void>;
};

function json(data: unknown, status = 200) {
	return new Response(toJSON(data), { status, headers: { "content-type": "application/json" } });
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
		block: r.block,
		timestamp: r.timestamp,
		transactionHash: r.transactionHash,
		verified: r.verified,
		file: r.file,
		readonly: r.readonly,
		ephemeral: r.ephemeral,
	};
}

function contractInfo(c: Contract, deployments: number) {
	return {
		id: c.id,
		fqn: c.fqn,
		name: c.name,
		path: c.path,
		category: c.category,
		deployable: c.deployable,
		blocked: c.blocked,
		ctor: c.ctor ?? null,
		compiler: c.compiler.version,
		deployments,
	};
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

const STATIC = new Set(["index.html", "styles.css"]);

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

let bundle: Promise<string> | undefined;
/** The browser UI, bundled from ui/main.ts on first use (Bun's bundler; no build step). */
export function uiBundle(): Promise<string> {
	bundle ??= (async () => {
		const res = await Bun.build({ entrypoints: [join(UI_DIR, "main.ts")], target: "browser", minify: true });
		if (!res.success) throw new AggregateError(res.logs, "UI bundle failed");
		return res.outputs[0]!.text();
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
	const jobs = new Map<string, VerifyJob>();
	let port = 0;

	const verifiers = () => {
		if (ctx.anvil) return Object.fromEntries(VERIFIERS.map((v) => [v, "not available on a local anvil chain"])) as Record<Verifier, string>;
		return verifierAvailability(ctx.project.config, ctx.project.envSources);
	};

	const startVerify = (label: string, version: number, verifier: Verifier): VerifyJob => {
		const key = `${label}@${version}:${verifier}`;
		const existing = jobs.get(key);
		if (existing?.status === "running") return existing;
		const r = ctx.store.get(label, version)!;
		const job: VerifyJob = { label, version, verifier, status: "running", output: "", startedAt: Date.now() };
		jobs.set(key, job);
		void runVerify(ctx.project.root, verifyArgs(ctx.project.root, ctx.chain.chain.id, r, verifier))
			.then(({ ok, output }) => {
				job.output = output.slice(-4000);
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

	const gc = () => {
		const now = Date.now();
		for (const [k, p] of prepared) if (now - p.createdAt > PREPARED_TTL) prepared.delete(k);
	};

	const api = async (req: Request, path: string): Promise<Response> => {
		const method = req.method;
		if (method === "GET" && path === "/api/session") {
			const { chain } = ctx.chain;
			return json({
				chain: {
					id: chain.id,
					name: chain.name,
					nativeCurrency: chain.nativeCurrency,
					explorer: chain.blockExplorers?.default.url ?? null,
					testnet: !!chain.testnet,
					publicRpc: chain.rpcUrls.default.http[0] ?? null,
				},
				rpc: { url: redact(ctx.chain.rpcUrl), source: ctx.chain.rpcSource },
				create2: ctx.chain.create2,
				factory: CREATE2_FACTORY,
				verifiers: verifiers(),
				anvil: ctx.anvil ? { fork: ctx.anvil.fork, forkBlock: ctx.anvil.forkBlock, spawned: ctx.anvil.spawned, accounts: ctx.anvil.accounts } : null,
			});
		}
		if (method === "GET" && path === "/api/contracts") {
			const counts = new Map<string, number>();
			for (const r of ctx.store.all()) counts.set(r.artifact, (counts.get(r.artifact) ?? 0) + 1);
			return json(ctx.contracts.map((c) => contractInfo(c, counts.get(c.fqn) ?? 0)));
		}
		if (method === "GET" && path === "/api/deployments") {
			ctx.store.reload();
			return json(ctx.store.all().map(summarize));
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
			const why = verifiers()[verifier];
			if (why) return fail(400, why);
			const r = typeof body.label === "string" && typeof body.version === "number" ? ctx.store.get(body.label, body.version) : undefined;
			if (!r) return fail(404, "no such deployment");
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
		if (method === "GET" && path === "/api/candidates") {
			const type = new URL(req.url).searchParams.get("type");
			if (!type) return fail(400, "missing ?type=");
			return json(candidates(ctx, type));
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
			const { result, prepared: p } = await prepare(ctx, body);
			if (p) prepared.set(p.id, p);
			return json(result);
		}
		if (method === "POST" && path === "/api/submitted") {
			let body: { prepareId?: string; txHash?: string };
			try {
				body = await req.json();
			} catch {
				return fail(400, "invalid JSON");
			}
			const p = body.prepareId ? prepared.get(body.prepareId) : undefined;
			if (!p) return fail(404, "unknown or expired prepareId; prepare again");
			if (!body.txHash || !isHex(body.txHash) || body.txHash.length !== 66) return fail(400, "invalid txHash");
			try {
				const record = await finalize(ctx, p, body.txHash as Hex);
				prepared.delete(p.id);
				return json({ record: summarize(record) });
			} catch (err) {
				if (err instanceof QuenchError) return fail(409, err.message);
				throw err;
			}
		}
		return fail(404, "not found");
	};

	const fetch = async (req: Request): Promise<Response> => {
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
				return await api(req, url.pathname);
			} catch (err) {
				console.error(err);
				return fail(500, (err as Error).message);
			}
		}
		if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
		if (url.pathname === "/main.js") {
			try {
				return new Response(await uiBundle(), { headers: { "content-type": "text/javascript; charset=utf-8" } });
			} catch (err) {
				console.error(err);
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
	uiBundle().catch(() => {}); // warm up; errors surface on request
	const wildcard = hostname === "0.0.0.0" || hostname === "::";
	const hosts = loopback
		? ["127.0.0.1"]
		: wildcard
			? lanAddresses().length ? lanAddresses() : [osHostname()]
			: [hostname.includes(":") ? `[${hostname}]` : hostname];
	const urls = hosts.map((h) => `http://${h}:${port}/#t=${token}`);
	return {
		url: urls[0]!,
		urls,
		port,
		token,
		stop: () => server!.stop(true),
	};
}
