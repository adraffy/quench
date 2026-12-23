// Example deployment plan. From the quench repo:
//   bun run try test/example/deploy/example.ts --anvil --dry
//   bun run try test/example/deploy/example.ts --anvil --dry --set symbol=EXX
import { namehash, parseEther, plan } from "quench";

export default plan()
	.prompt("symbol", "string", { label: "Token symbol", default: "EX" })
	.deploy("token", "Token", ({ symbol, wallet }) => ["Example", symbol, 18, parseEther("1000000"), wallet])
	.deploy("vault", "Vault", ({ token, wallet }) => [token, wallet, parseEther("1000")])
	.call("fund", async ({ token, vault, log }) => {
		await token.approve(vault, parseEther("100"));
		await vault.deposit(parseEther("100"));
		log("deposited 100", await token.symbol());
	})
	.compute("held", ({ vault }) => vault.totalDeposits())
	.deploy("registry", "Registry", ({ wallet }) => [wallet, namehash("example.eth"), "Allowlist", ["admin", "root"]]);
