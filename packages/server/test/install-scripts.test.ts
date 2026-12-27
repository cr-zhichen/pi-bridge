import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { INSTALL_PS1, INSTALL_SH } from "../src/install-scripts.ts";
import { ORIGIN, startTestServer, type TestServer } from "./helpers.ts";

describe("一键安装脚本路由", () => {
	let srv: TestServer;

	before(async () => {
		srv = await startTestServer();
	});

	after(async () => {
		await srv.close();
	});

	test("GET/HEAD 返回安装脚本与文本响应头，非 GET/HEAD 返回 404", async () => {
		const shRes = await srv.worker.fetch(`${ORIGIN}/install.sh`);
		assert.equal(shRes.status, 200);
		assert.match(shRes.headers.get("Content-Type") ?? "", /^text\/plain/);
		assert.equal(shRes.headers.get("X-Content-Type-Options"), "nosniff");
		const shBody = await shRes.text();
		assert.equal(shBody, INSTALL_SH);
		assert.equal(shBody.includes("\r"), false);

		const psRes = await srv.worker.fetch(`${ORIGIN}/install.ps1`);
		assert.equal(psRes.status, 200);
		assert.match(psRes.headers.get("Content-Type") ?? "", /^text\/plain/);
		const psBody = await psRes.text();
		assert.equal(psBody, INSTALL_PS1);

		const headRes = await srv.worker.fetch(`${ORIGIN}/install.sh`, {
			method: "HEAD",
		});
		assert.equal(headRes.status, 200);
		assert.equal(await headRes.text(), "");

		const postRes = await srv.worker.fetch(`${ORIGIN}/install.sh`, {
			method: "POST",
		});
		assert.equal(postRes.status, 404);
	});
});

if (process.platform !== "win32") {
	function runShell(
		args: string[],
		options: { input: string; env: NodeJS.ProcessEnv },
	): Promise<{ code: number | null; stdout: string; stderr: string }> {
		return new Promise((resolve, reject) => {
			const child = spawn("sh", args, {
				env: options.env,
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout, stderr }));
			child.stdin.end(options.input);
		});
	}

	describe("install.sh 语法与本地沙盒端到端执行", () => {
		test("sh -n 静态语法检查通过", () => {
			execFileSync("sh", ["-n"], { input: INSTALL_SH, stdio: "pipe" });
		});

		test("裸机安装 Node/Pi/pi-bridge、透传登录与后台服务，且重复运行幂等", async () => {
			const work = mkdtempSync(join(tmpdir(), "pi-bridge-install-test-"));
			const home = join(work, "home");
			const fixtureRoot = join(work, "fixture");
			const fakeCallsLog = join(work, "bridge-calls.jsonl");
			const piInstallCounter = join(work, "pi-install-count.txt");
			mkdirSync(home, { recursive: true });
			mkdirSync(fixtureRoot, { recursive: true });

			// 构造一个假 Node 22.20.0 归档，内部 bin/node 转发到当前真实 node，
			// bin/npm 模拟安装 @zgccrui/pi-bridge 到 --prefix 目录
			const platform = process.platform === "darwin" ? "darwin" : "linux";
			const arch =
				process.arch === "arm64"
					? "arm64"
					: process.arch === "x64"
						? "x64"
						: process.arch;
			const nodeDirName = `node-v22.20.0-${platform}-${arch}`;
			const archiveName = `${nodeDirName}.tar.gz`;
			const nodeStageBin = join(fixtureRoot, nodeDirName, "bin");
			mkdirSync(nodeStageBin, { recursive: true });

			const fakeNodePath = join(nodeStageBin, "node");
			writeFileSync(
				fakeNodePath,
				`#!/bin/sh
exec "${process.execPath}" "$@"
`,
			);
			chmodSync(fakeNodePath, 0o755);

			const fakeNpmPath = join(nodeStageBin, "npm");
			writeFileSync(
				fakeNpmPath,
				`#!/bin/sh
set -eu
prefix=""
while [ "$#" -gt 0 ]; do
	case "$1" in
		--prefix) prefix="$2"; shift 2 ;;
		root) echo "/nonexistent-global-root"; exit 0 ;;
		*) shift ;;
	esac
done
[ -n "$prefix" ] || exit 1
pkg_dir="$prefix/lib/node_modules/@zgccrui/pi-bridge"
mkdir -p "$pkg_dir"
cat >"$pkg_dir/main.js" <<'JS'
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") {
	console.log("0.15.0-test");
	process.exit(0);
}
appendFileSync(${JSON.stringify(fakeCallsLog)}, JSON.stringify(args) + "\\n");
JS
`,
			);
			chmodSync(fakeNpmPath, 0o755);

			const archivePath = join(fixtureRoot, archiveName);
			execFileSync("tar", [
				"-czf",
				archivePath,
				"-C",
				fixtureRoot,
				nodeDirName,
			]);
			const archiveBytes = readFileSync(archivePath);
			const archiveSha = createHash("sha256")
				.update(archiveBytes)
				.digest("hex");
			const shasumsText = `${archiveSha}  ${archiveName}\n`;

			// 模拟 pi.dev/install.sh：断言脱离 /dev/tty 且 stdout 非 TTY，随后写入 releases-v1 布局
			const fakePiInstaller = `#!/bin/sh
set -eu
if [ -t 1 ]; then
	echo "expected non-tty stdout" >&2
	exit 98
fi
if ( : <>/dev/tty ) 2>/dev/null; then
	echo "expected detached tty" >&2
	exit 99
fi
echo 1 >> ${JSON.stringify(piInstallCounter)}
agent_dir="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
pkg_dir="$agent_dir/install/releases/1.5.2/node_modules/@earendil-works/pi-coding-agent"
mkdir -p "$agent_dir/bin" "$pkg_dir"
printf '1.5.2\\n' >"$agent_dir/install/current-version"
cat >"$pkg_dir/package.json" <<'JSON'
{"name":"@earendil-works/pi-coding-agent","version":"1.5.2","bin":{"pi":"dist/cli.js"}}
JSON
cat >"$agent_dir/bin/pi" <<'SH'
#!/bin/sh
echo "1.5.2"
SH
chmod 755 "$agent_dir/bin/pi"
`;

			let nodeDownloads = 0;
			let corruptArchive = false;
			const server = createServer((req, res) => {
				if (req.url === "/node/SHASUMS256.txt") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end(shasumsText);
					return;
				}
				if (req.url === `/node/${archiveName}`) {
					nodeDownloads += 1;
					res.writeHead(200, { "Content-Type": "application/octet-stream" });
					res.end(
						corruptArchive
							? Buffer.concat([archiveBytes, Buffer.from("tampered")])
							: archiveBytes,
					);
					return;
				}
				if (req.url === "/pi/install.sh") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end(fakePiInstaller);
					return;
				}
				res.writeHead(404);
				res.end("not found");
			});

			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const { port } = server.address() as AddressInfo;
			const baseUrl = `http://127.0.0.1:${port}`;
			// 不含系统 node/pi 的最小系统 PATH
			const minimalPath = "/usr/bin:/bin:/usr/sbin:/sbin";

			try {
				const baseEnv = {
					HOME: home,
					PATH: minimalPath,
					SHELL: "/bin/zsh",
					TMPDIR: tmpdir(),
					PI_BRIDGE_NODE_DIST_URL: `${baseUrl}/node`,
					PI_BRIDGE_PI_INSTALL_URL: `${baseUrl}/pi/install.sh`,
				};

				// 用例 A：首次裸机安装 + 登录 + 自动更新 + 后台服务
				const firstRun = await runShell(
					[
						"-s",
						"--",
						"--server",
						"https://bridge.test",
						"--token",
						"tok_abc",
						"--name",
						"Office Mac",
						"--service",
						"--auto-update",
					],
					{
						input: INSTALL_SH,
						env: baseEnv,
					},
				);
				assert.equal(
					firstRun.code,
					0,
					`首次安装失败：\nstdout:\n${firstRun.stdout}\nstderr:\n${firstRun.stderr}`,
				);

				assert.equal(nodeDownloads, 1);
				assert.equal(
					existsSync(
						join(home, ".pi-bridge", "node", "current", "bin", "node"),
					),
					true,
				);
				assert.equal(
					lstatSync(
						join(home, ".local", "share", "pi-node", "current"),
					).isSymbolicLink(),
					true,
				);

				// 生成的 launcher 在无全局 node 的最小 PATH 下可直接运行
				const launcher = join(home, ".pi-bridge", "bin", "pi-bridge");
				const versionOut = execFileSync(launcher, ["--version"], {
					env: { HOME: home, PATH: minimalPath },
					encoding: "utf8",
				}).trim();
				assert.equal(versionOut, "0.15.0-test");

				const recordedCalls = readFileSync(fakeCallsLog, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as string[]);
				assert.deepEqual(recordedCalls, [
					["login", "https://bridge.test", "tok_abc", "--name", "Office Mac"],
					["auto-update", "on"],
					["service", "install"],
				]);

				const zshrcPath = join(home, ".zshrc");
				const zshrcFirst = readFileSync(zshrcPath, "utf8");
				assert.equal(
					zshrcFirst.includes('export PATH="$HOME/.pi-bridge/bin:$PATH"'),
					true,
				);
				assert.equal(
					zshrcFirst.includes('export PATH="$HOME/.pi/agent/bin:$PATH"'),
					true,
				);
				assert.equal(
					zshrcFirst.includes(
						'export PATH="$PATH:$HOME/.pi-bridge/node/current/bin"',
					),
					true,
				);

				// 用例 B：重复运行应幂等（不重下 Node、不重跑 Pi 安装器、不重复写 .zshrc）
				const secondRun = await runShell([], {
					input: INSTALL_SH,
					env: baseEnv,
				});
				assert.equal(
					secondRun.code,
					0,
					`重复安装失败：\nstdout:\n${secondRun.stdout}\nstderr:\n${secondRun.stderr}`,
				);
				assert.equal(nodeDownloads, 1);
				assert.equal(
					readFileSync(piInstallCounter, "utf8").trim().split("\n").length,
					1,
				);
				assert.equal(readFileSync(zshrcPath, "utf8"), zshrcFirst);

				// 用例 C：--auto-update 未配合 --service 时参数校验失败
				const badFlagRun = await runShell(
					[
						"-s",
						"--",
						"--server",
						"https://bridge.test",
						"--token",
						"tok_abc",
						"--start",
						"--auto-update",
					],
					{
						input: INSTALL_SH,
						env: baseEnv,
					},
				);
				assert.notEqual(badFlagRun.code, 0);
				assert.match(badFlagRun.stderr, /--auto-update 需要配合 --service/);

				// 用例 D：SHA-256 不匹配时拒绝安装并保持未激活状态
				const corruptHome = join(work, "corrupt-home");
				mkdirSync(corruptHome, { recursive: true });
				corruptArchive = true;
				const corruptRun = await runShell([], {
					input: INSTALL_SH,
					env: { ...baseEnv, HOME: corruptHome },
				});
				assert.notEqual(corruptRun.code, 0);
				assert.equal(
					existsSync(join(corruptHome, ".pi-bridge", "node", "current")),
					false,
				);
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				rmSync(work, { recursive: true, force: true });
			}
		});
	});
}
