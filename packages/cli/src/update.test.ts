import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNpmUpdatePlan, isNewer } from "./update.ts";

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

test("buildNpmUpdatePlan 识别 POSIX 托管前缀并前置当前 node 目录到 PATH", () => {
	const plan = buildNpmUpdatePlan("0.16.0", {
		platform: "darwin",
		dataDir: "/Users/me/.pi-bridge",
		mainPath:
			"/Users/me/.pi-bridge/prefix/lib/node_modules/@zgccrui/pi-bridge/main.js",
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

test("buildNpmUpdatePlan 识别 Windows 托管前缀且大小写不敏感", () => {
	const plan = buildNpmUpdatePlan("0.16.0", {
		platform: "win32",
		dataDir: "C:\\Users\\My Name\\.pi-bridge",
		mainPath:
			"c:\\users\\my name\\.pi-bridge\\prefix\\node_modules\\@zgccrui\\pi-bridge\\main.js",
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
		"C:\\Users\\My Name\\.pi-bridge\\prefix",
		"@zgccrui/pi-bridge@0.16.0",
	]);
	assert.equal(plan.envPath, "C:\\Program Files\\nodejs;C:\\Windows\\System32");
});

test("buildNpmUpdatePlan 不误判普通全局安装与名称相似的兄弟目录", () => {
	const globalPlan = buildNpmUpdatePlan("0.16.0", {
		platform: "linux",
		dataDir: "/home/me/.pi-bridge",
		mainPath: "/usr/local/lib/node_modules/@zgccrui/pi-bridge/main.js",
		execPath: "/usr/local/bin/node",
		pathEnv: "/usr/bin:/bin",
	});
	assert.deepEqual(globalPlan.args, [
		"install",
		"-g",
		"@zgccrui/pi-bridge@0.16.0",
	]);

	const siblingPlan = buildNpmUpdatePlan("0.16.0", {
		platform: "linux",
		dataDir: "/home/me/.pi-bridge",
		mainPath:
			"/home/me/.pi-bridge/prefix-other/lib/node_modules/@zgccrui/pi-bridge/main.js",
		execPath: "/usr/local/bin/node",
		pathEnv: "/usr/bin:/bin",
	});
	assert.deepEqual(siblingPlan.args, [
		"install",
		"-g",
		"@zgccrui/pi-bridge@0.16.0",
	]);
});
