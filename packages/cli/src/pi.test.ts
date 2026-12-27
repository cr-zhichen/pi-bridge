import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { findPi, parseWrapperPackageDirs, piProblem } from "./pi.ts";

test("parseWrapperPackageDirs 解析 pnpm POSIX shell wrapper 中的 $basedir 与 NODE_PATH", () => {
	const scriptDir = resolve("/opt/pnpm-home");
	const wrapper = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
if [ -z "$NODE_PATH" ]; then
  export NODE_PATH="/opt/pnpm-home/global/5/.pnpm/@earendil-works+pi-coding-agent@1.5.2/node_modules/@earendil-works/pi-coding-agent/dist/node_modules:/opt/pnpm-home/global/5/.pnpm/node_modules"
else
  export NODE_PATH="/opt/pnpm-home/global/5/.pnpm/@earendil-works+pi-coding-agent@1.5.2/node_modules/@earendil-works/pi-coding-agent/dist/node_modules:$NODE_PATH"
fi
NODE_PATH=/opt/extra/node_modules/@earendil-works/pi-coding-agent/dist:/opt/other
echo "$UNKNOWN_ROOT/@earendil-works/pi-coding-agent/dist/cli.js"
exec node "$basedir/global/5/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" "$@"
`;

	const dirs = parseWrapperPackageDirs(wrapper, scriptDir);
	assert.deepEqual(dirs, [
		resolve(
			"/opt/pnpm-home/global/5/.pnpm/@earendil-works+pi-coding-agent@1.5.2/node_modules/@earendil-works/pi-coding-agent",
		),
		resolve("/opt/extra/node_modules/@earendil-works/pi-coding-agent"),
		resolve(
			scriptDir,
			"global",
			"5",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		),
	]);
});

test("parseWrapperPackageDirs 解析 Windows cmd wrapper 中的 %~dp0 与盘符路径", () => {
	const scriptDir = resolve("/opt/win-pnpm");
	const wrapper = `@ECHO off
SETLOCAL
SET "NODE_PATH=C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@earendil-works+pi-coding-agent@1.5.2\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\node_modules;%NODE_PATH%"
echo "%CUSTOM_DIR%\\@earendil-works\\pi-coding-agent\\dist\\cli.js"
"%_prog%" "%~dp0\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*
`;

	const dirs = parseWrapperPackageDirs(wrapper, scriptDir);
	assert.deepEqual(dirs, [
		"C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@earendil-works+pi-coding-agent@1.5.2\\node_modules\\@earendil-works\\pi-coding-agent",
		resolve(
			scriptDir,
			"global",
			"5",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		),
	]);
});

test("findPi 通过 PI_BRIDGE_PI_PATH 命中模拟 Pi 包目录及 wrapper 启动脚本", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-bridge-find-pi-"));
	const pkgDir = join(
		root,
		"store",
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
	const binDir = join(root, "bin");
	mkdirSync(pkgDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({
			name: "@earendil-works/pi-coding-agent",
			version: "1.5.2",
			bin: { pi: "dist/cli.js" },
		}),
	);
	const wrapperPath = join(binDir, "pi");
	writeFileSync(
		wrapperPath,
		`#!/bin/sh
exec node "$basedir/../store/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" "$@"
`,
	);

	const prevPiPath = process.env.PI_BRIDGE_PI_PATH;
	try {
		// 1. 直接指向 Pi 包目录
		process.env.PI_BRIDGE_PI_PATH = pkgDir;
		assert.deepEqual(findPi(), {
			dir: realpathSync(pkgDir),
			version: "1.5.2",
		});

		// 2. 指向 pnpm 风格的 wrapper 启动脚本
		process.env.PI_BRIDGE_PI_PATH = wrapperPath;
		assert.deepEqual(findPi(), {
			dir: realpathSync(pkgDir),
			version: "1.5.2",
		});
	} finally {
		if (prevPiPath === undefined) {
			delete process.env.PI_BRIDGE_PI_PATH;
		} else {
			process.env.PI_BRIDGE_PI_PATH = prevPiPath;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("findPi 在 PATH 未包含 Pi 时回退检查 PI_CODING_AGENT_DIR 托管目录", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-bridge-managed-pi-"));
	const agentDir = join(root, "agent");
	const binDir = join(agentDir, "bin");
	const installDir = join(agentDir, "install");
	const pkgDir = join(
		installDir,
		"releases",
		"1.5.2",
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
	mkdirSync(binDir, { recursive: true });
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(installDir, "current-version"), "1.5.2\n");
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({
			name: "@earendil-works/pi-coding-agent",
			version: "1.5.2",
			bin: { pi: "dist/cli.js" },
		}),
	);
	const binName = process.platform === "win32" ? "pi.cmd" : "pi";
	writeFileSync(join(binDir, binName), "#!/bin/sh\n");

	const prevPath = process.env.PATH;
	const prevPiPath = process.env.PI_BRIDGE_PI_PATH;
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PATH = "";
		delete process.env.PI_BRIDGE_PI_PATH;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		assert.deepEqual(findPi(), {
			dir: realpathSync(pkgDir),
			version: "1.5.2",
		});
	} finally {
		if (prevPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = prevPath;
		}
		if (prevPiPath === undefined) {
			delete process.env.PI_BRIDGE_PI_PATH;
		} else {
			process.env.PI_BRIDGE_PI_PATH = prevPiPath;
		}
		if (prevAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("piProblem 未找到 Pi 时按平台给出对应官方安装命令", () => {
	assert.equal(
		piProblem(undefined, "darwin"),
		"这台电脑上没有找到 Pi。请先运行 curl -fsSL https://pi.dev/install.sh | sh 安装 Pi",
	);
	assert.equal(
		piProblem(undefined, "linux"),
		"这台电脑上没有找到 Pi。请先运行 curl -fsSL https://pi.dev/install.sh | sh 安装 Pi",
	);
	assert.equal(
		piProblem(undefined, "win32"),
		'这台电脑上没有找到 Pi。请先运行 powershell -c "irm https://pi.dev/install.ps1 | iex" 安装 Pi',
	);
});
