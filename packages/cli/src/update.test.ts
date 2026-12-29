import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildNpmUpdatePlan,
	canSelfUpdate,
	createAutoUpdater,
	installVersionAsync,
	isNewer,
} from "./update.ts";

test("按数值比较各段版本号", () => {
	assert.equal(isNewer("0.10.0", "0.9.0"), true);
	assert.equal(isNewer("0.9.0", "0.10.0"), false);
	assert.equal(isNewer("1.0.0", "0.99.99"), true);
	assert.equal(isNewer("0.2.1", "0.2.0"), true);
});

test("版本相同时不算更新", () => {
	assert.equal(isNewer("0.2.0", "0.2.0"), false);
});

test("正式版比同号的预发布版新，反之不成立", () => {
	assert.equal(isNewer("0.2.0", "0.2.0-rc.1"), true);
	assert.equal(isNewer("0.2.0-rc.1", "0.2.0"), false);
	assert.equal(isNewer("0.2.0", "0.3.0-rc.1"), false);
});

test("buildNpmUpdatePlan 安装到用户目录并前置当前 node 目录到 PATH", () => {
	const plan = buildNpmUpdatePlan("0.16.0", {
		platform: "darwin",
		dataDir: "/Users/me/.pi-bridge",
		execPath: "/Users/me/.pi-bridge/node/current/bin/node",
		pathEnv: "/usr/bin:/bin",
	});
	assert.equal(plan.command, "npm");
	assert.equal(plan.shell, false);
	assert.deepEqual(plan.args, [
		"install",
		"-g",
		"--ignore-scripts",
		"--no-fund",
		"--no-audit",
		"--prefix",
		"/Users/me/.pi-bridge/prefix",
		"@zgccrui/pi-bridge@0.16.0",
	]);
	assert.equal(
		plan.envPath,
		"/Users/me/.pi-bridge/node/current/bin:/usr/bin:/bin",
	);
});

test("buildNpmUpdatePlan 在 Windows 上为含空格的安装路径加引号", () => {
	const plan = buildNpmUpdatePlan("0.16.0", {
		platform: "win32",
		dataDir: "C:\\Users\\My Name\\.pi-bridge",
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		pathEnv: "C:\\Windows\\System32",
	});
	assert.equal(plan.command, "npm");
	assert.equal(plan.shell, true);
	assert.deepEqual(plan.args, [
		"install",
		"-g",
		"--ignore-scripts",
		"--no-fund",
		"--no-audit",
		"--prefix",
		'"C:\\Users\\My Name\\.pi-bridge\\prefix"',
		"@zgccrui/pi-bridge@0.16.0",
	]);
	assert.equal(plan.envPath, "C:\\Program Files\\nodejs;C:\\Windows\\System32");
});

test("canSelfUpdate 仅允许打包后的 JS 入口，拒绝源码 .ts 入口和空路径", () => {
	assert.equal(
		canSelfUpdate(
			"/Users/me/.pi-bridge/prefix/lib/node_modules/@zgccrui/pi-bridge/main.js",
		),
		true,
	);
	assert.equal(canSelfUpdate("/repo/packages/cli/src/main.ts"), false);
	assert.equal(canSelfUpdate("/repo/packages/cli/src/main.mts"), false);
	assert.equal(canSelfUpdate(""), false);
});

if (process.platform !== "win32") {
	test("installVersionAsync 异步执行 npm 并在失败时附带错误输出", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bridge-update-test-"));
		const fakeNpm = join(dir, "npm");
		const fakeNode = join(dir, "node");
		try {
			writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
			chmodSync(fakeNode, 0o755);

			// 成功路径
			writeFileSync(
				fakeNpm,
				`#!/bin/sh
echo "installed $*"
exit 0
`,
			);
			chmodSync(fakeNpm, 0o755);
			await installVersionAsync("0.17.0", {
				platform: "darwin",
				dataDir: join(dir, ".pi-bridge"),
				execPath: fakeNode,
				pathEnv: "/usr/bin:/bin",
			});

			// 失败路径：捕获 stderr
			writeFileSync(
				fakeNpm,
				`#!/bin/sh
echo "EACCES permission denied" >&2
exit 23
`,
			);
			chmodSync(fakeNpm, 0o755);
			await assert.rejects(
				installVersionAsync("0.17.0", {
					platform: "darwin",
					dataDir: join(dir, ".pi-bridge"),
					execPath: fakeNode,
					pathEnv: "/usr/bin:/bin",
				}),
				/退出码 23：EACCES permission denied/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("createAutoUpdater 前台模式或开关关闭时只记录提示日志，不执行安装", async () => {
	const logs: string[] = [];
	let installCalls = 0;
	let restartCalls = 0;

	const foreground = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: false,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => true,
		install: async () => {
			installCalls++;
		},
		isBusy: () => false,
		restart: () => {
			restartCalls++;
		},
		log: (msg) => logs.push(msg),
	});
	await foreground.check();
	assert.equal(installCalls, 0);
	assert.equal(restartCalls, 0);
	assert.deepEqual(logs, ["发现新版本 0.17.0，运行 pi-bridge update 更新"]);

	logs.length = 0;
	const disabled = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => false,
		install: async () => {
			installCalls++;
		},
		isBusy: () => false,
		restart: () => {
			restartCalls++;
		},
		log: (msg) => logs.push(msg),
	});
	await disabled.check();
	assert.equal(installCalls, 0);
	assert.equal(restartCalls, 0);
	assert.deepEqual(logs, ["发现新版本 0.17.0，运行 pi-bridge update 更新"]);
});

test("createAutoUpdater 后台开启时：空闲立即安装重启，忙碌时安装后等 onIdle 重启", async () => {
	// 1. 空闲场景
	const installed: string[] = [];
	let restarts = 0;
	const idleUpdater = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => true,
		install: async (v) => {
			installed.push(v);
		},
		isBusy: () => false,
		restart: () => {
			restarts++;
		},
		log: () => {},
	});
	await idleUpdater.check();
	assert.deepEqual(installed, ["0.17.0"]);
	assert.equal(restarts, 1);

	// 2. 忙碌场景：安装完不立即重启，等 onIdle 后重启且只重启一次
	let busy = true;
	let busyRestarts = 0;
	const busyLogs: string[] = [];
	const busyUpdater = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => true,
		install: async () => {},
		isBusy: () => busy,
		restart: () => {
			busyRestarts++;
		},
		log: (msg) => busyLogs.push(msg),
	});
	await busyUpdater.check();
	assert.equal(busyRestarts, 0);
	assert.ok(busyLogs.some((line) => line.includes("等待当前任务完成后重启")));

	// 仍忙碌时触发 onIdle 不会重启
	busyUpdater.onIdle();
	assert.equal(busyRestarts, 0);

	// 变为空闲后触发 onIdle 立即重启，重复触发不重复重启
	busy = false;
	busyUpdater.onIdle();
	busyUpdater.onIdle();
	assert.equal(busyRestarts, 1);
});

test("createAutoUpdater 同一版本安装失败后定时检查跳过，远程重新开启开关可立即重试", async () => {
	let attempts = 0;
	let shouldFail = true;
	let restarts = 0;
	const updater = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => true,
		install: async () => {
			attempts++;
			if (shouldFail) {
				throw new Error("network error");
			}
		},
		isBusy: () => false,
		restart: () => {
			restarts++;
		},
		log: () => {},
	});

	await updater.check();
	assert.equal(attempts, 1);
	assert.equal(restarts, 0);

	// 同一版本的下一次定时检查不重复尝试
	await updater.check();
	assert.equal(attempts, 1);

	// 远端重新开启自动更新开关时清掉失败标记并立即重试成功
	shouldFail = false;
	await updater.onRemoteToggle(true);
	assert.equal(attempts, 2);
	assert.equal(restarts, 1);
});

test("createAutoUpdater 并发开关：检查期间开启不丢失，检查期间关闭不被覆盖", async () => {
	// 1. 定时 check 正在查询 isAutoUpdateEnabled（返回旧值 false）期间，远端开启自动更新
	let resolveEnabled!: (value: boolean) => void;
	const enabledPromise = new Promise<boolean>((resolve) => {
		resolveEnabled = resolve;
	});
	const installedA: string[] = [];
	let restartsA = 0;
	const updaterA = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: () => enabledPromise,
		install: async (v) => {
			installedA.push(v);
		},
		isBusy: () => false,
		restart: () => {
			restartsA++;
		},
		log: () => {},
	});
	const checkPromise = updaterA.check();
	await new Promise<void>((resolve) => setImmediate(resolve));
	await updaterA.onRemoteToggle(true);
	resolveEnabled(false);
	await checkPromise;
	assert.deepEqual(installedA, ["0.17.0"]);
	assert.equal(restartsA, 1);

	// 2. 远端开启触发 getLatestVersion 期间又被关闭，不应继续安装
	let resolveLatest!: (value: string) => void;
	const latestPromise = new Promise<string>((resolve) => {
		resolveLatest = resolve;
	});
	let installedB = 0;
	let restartsB = 0;
	const updaterB = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: () => latestPromise,
		isAutoUpdateEnabled: async () => true,
		install: async () => {
			installedB++;
		},
		isBusy: () => false,
		restart: () => {
			restartsB++;
		},
		log: () => {},
	});
	const toggleOnPromise = updaterB.onRemoteToggle(true);
	await updaterB.onRemoteToggle(false);
	resolveLatest("0.17.0");
	await toggleOnPromise;
	assert.equal(installedB, 0);
	assert.equal(restartsB, 0);
});

test("createAutoUpdater 请求重启：忙碌时等到空闲，安装更新期间等到安装结束", async () => {
	// 1. 没有新版本也能重启，忙碌时等 onIdle
	let busy = true;
	let restarts = 0;
	const updater = createAutoUpdater({
		currentVersion: "0.17.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => false,
		install: async () => {},
		isBusy: () => busy,
		restart: () => {
			restarts++;
		},
		log: () => {},
	});
	updater.restartWhenIdle();
	assert.equal(restarts, 0);
	busy = false;
	updater.onIdle();
	assert.equal(restarts, 1);

	// 2. 正在安装更新时不重启，避免留下不完整的安装
	let finishInstall!: () => void;
	const events: string[] = [];
	const installing = createAutoUpdater({
		currentVersion: "0.16.0",
		canAutoUpdate: true,
		getLatestVersion: async () => "0.17.0",
		isAutoUpdateEnabled: async () => true,
		install: () =>
			new Promise<void>((resolve) => {
				events.push("开始安装");
				finishInstall = () => {
					events.push("安装完成");
					resolve();
				};
			}),
		isBusy: () => false,
		restart: () => {
			events.push("重启");
		},
		log: () => {},
	});
	const check = installing.check();
	await new Promise<void>((resolve) => setImmediate(resolve));
	installing.restartWhenIdle();
	installing.onIdle();
	assert.deepEqual(events, ["开始安装"]);
	finishInstall();
	await check;
	assert.deepEqual(events, ["开始安装", "安装完成", "重启"]);
});
