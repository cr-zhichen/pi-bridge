import assert from "node:assert/strict";
import { test } from "node:test";
import { SERVICE_LOG_ENV } from "./config.ts";
import {
	escapeSystemdArg,
	escapeSystemdPath,
	formatSystemdEnv,
	isWindowsTaskRunningOutput,
	launchdPlist,
	restartService,
	serviceEnvironment,
	systemdUnit,
} from "./service.ts";

test("serviceEnvironment 保留合法变量并过滤非法 key 与含 NUL 的值", () => {
	const input: NodeJS.ProcessEnv = {
		PATH: "/usr/local/bin:/usr/bin",
		CUSTOM_TOKEN: "abc=123",
		EMPTY: "",
		MULTILINE: "line1\nline2",
		UNDEF: undefined,
		"": "empty-key",
		"BAD=KEY": "val",
		"BAD\0KEY": "val",
		"BAD\nKEY": "val",
		"BAD\rKEY": "val",
		NUL_VALUE: "abc\0def",
	};

	const result = serviceEnvironment(input, "linux");
	assert.deepEqual(result, {
		PATH: "/usr/local/bin:/usr/bin",
		CUSTOM_TOKEN: "abc=123",
		EMPTY: "",
		MULTILINE: "line1\nline2",
	});
});

test("serviceEnvironment 按平台设置 LANG 与 PI_BRIDGE_SERVICE_LOG", () => {
	const macDefault = serviceEnvironment({ PATH: "/bin" }, "darwin");
	assert.equal(macDefault.LANG, "en_US.UTF-8");
	assert.equal(macDefault[SERVICE_LOG_ENV], "1");

	const macWithLang = serviceEnvironment(
		{ PATH: "/bin", LANG: "zh_CN.UTF-8" },
		"darwin",
	);
	assert.equal(macWithLang.LANG, "zh_CN.UTF-8");
	assert.equal(macWithLang[SERVICE_LOG_ENV], "1");

	const macWithLcAll = serviceEnvironment(
		{ PATH: "/bin", LC_ALL: "C.UTF-8" },
		"darwin",
	);
	assert.equal(macWithLcAll.LANG, undefined);
	assert.equal(macWithLcAll.LC_ALL, "C.UTF-8");
	assert.equal(macWithLcAll[SERVICE_LOG_ENV], "1");

	const linux = serviceEnvironment(
		{ PATH: "/bin", [SERVICE_LOG_ENV]: "1" },
		"linux",
	);
	assert.equal(linux.LANG, undefined);
	assert.equal(linux[SERVICE_LOG_ENV], undefined);

	const win = serviceEnvironment({ PATH: "C:\\Windows" }, "win32");
	assert.equal(win.LANG, undefined);
	assert.equal(win[SERVICE_LOG_ENV], "1");
});

test("formatSystemdEnv 正确转义反斜杠、双引号并保留多行值", () => {
	assert.equal(formatSystemdEnv({}), "");

	const formatted = formatSystemdEnv({
		PLAIN: "hello",
		ESCAPED: 'a\\b"c\nd\r\ne\rf',
	});
	assert.equal(formatted, 'PLAIN="hello"\nESCAPED="a\\\\b\\"c\nd\ne\nf"\n');
});

test("escapeSystemdArg、escapeSystemdPath 与 systemdUnit 正确转义并使用 EnvironmentFile", () => {
	assert.equal(
		escapeSystemdArg('/opt/my dir/100% "a"\\b'),
		'/opt/my dir/100%% \\"a\\"\\\\b',
	);
	assert.equal(
		escapeSystemdPath('/home/my user/100% "env"\\service.env'),
		'/home/my user/100%% "env"\\service.env',
	);

	const unit = systemdUnit(
		"/opt/node 24/bin/node",
		'/home/my user/100%/pi "bridge"\\main.js',
		'/home/my user/.pi-bridge/100% "env"\\service.env',
	);
	const lines = unit.split("\n");
	assert.ok(
		lines.includes(
			'ExecStart="/opt/node 24/bin/node" "/home/my user/100%%/pi \\"bridge\\"\\\\main.js" start',
		),
	);
	assert.ok(
		lines.includes(
			'EnvironmentFile=/home/my user/.pi-bridge/100%% "env"\\service.env',
		),
	);
	assert.equal(
		lines.some((line) => line.startsWith("Environment=")),
		false,
	);
});

test("launchdPlist 对路径和环境变量进行 XML 转义且使用独立 stderr 日志文件", () => {
	const plist = launchdPlist(
		{ SPECIAL: 'a&b<c>"d"' },
		"/opt/a&b/node",
		"/opt/<pi>/main.js",
	);
	assert.ok(plist.includes("<string>/opt/a&amp;b/node</string>"));
	assert.ok(plist.includes("<string>/opt/&lt;pi&gt;/main.js</string>"));
	assert.ok(plist.includes("<string>a&amp;b&lt;c&gt;&quot;d&quot;</string>"));
	assert.ok(!plist.includes("<key>StandardOutPath</key>"));
	assert.ok(plist.includes("service-err.log</string>"));
});

test("restartService 在服务未安装或不支持的平台上报错", () => {
	assert.throws(
		() => restartService({ platform: "linux", installed: false }),
		/尚未开启开机自动运行/,
	);
	assert.throws(
		() => restartService({ platform: "freebsd", installed: true }),
		/暂不支持在 freebsd 上重启后台服务/,
	);
});

test("restartService 按平台执行重启命令并忽略停止时的未运行错误", () => {
	const darwinCalls: [string, readonly string[]][] = [];
	restartService({
		platform: "darwin",
		installed: true,
		domain: "gui/501",
		plistPath: "/tmp/dev.pi-bridge.plist",
		exec: (file, args) => {
			darwinCalls.push([file, args]);
			if (args[0] === "bootout") {
				throw new Error("not loaded");
			}
		},
	});
	assert.deepEqual(darwinCalls, [
		["launchctl", ["bootout", "gui/501/dev.pi-bridge"]],
		["launchctl", ["bootstrap", "gui/501", "/tmp/dev.pi-bridge.plist"]],
	]);

	const linuxCalls: [string, readonly string[]][] = [];
	restartService({
		platform: "linux",
		installed: true,
		exec: (file, args) => {
			linuxCalls.push([file, args]);
		},
	});
	assert.deepEqual(linuxCalls, [
		["systemctl", ["--user", "restart", "pi-bridge.service"]],
	]);

	const winCalls: [string, readonly string[]][] = [];
	let queryCount = 0;
	let sleeps = 0;
	restartService({
		platform: "win32",
		installed: true,
		waitPollMs: 1,
		waitMaxAttempts: 5,
		sleep: () => {
			sleeps++;
		},
		exec: (file, args) => {
			winCalls.push([file, args]);
			if (args[0] === "/End") {
				throw new Error("not running");
			}
			if (args[0] === "/Query") {
				queryCount++;
				return queryCount === 1
					? '"\\pi-bridge","N/A","Running"'
					: '"\\pi-bridge","N/A","Ready"';
			}
			return "";
		},
	});
	assert.equal(sleeps, 1);
	assert.deepEqual(winCalls, [
		["schtasks", ["/End", "/TN", "pi-bridge"]],
		["schtasks", ["/Query", "/TN", "pi-bridge", "/FO", "CSV", "/NH"]],
		["schtasks", ["/Query", "/TN", "pi-bridge", "/FO", "CSV", "/NH"]],
		["schtasks", ["/Run", "/TN", "pi-bridge"]],
	]);
	assert.equal(
		isWindowsTaskRunningOutput('"\\pi-bridge","N/A","正在运行"'),
		true,
	);
	assert.equal(isWindowsTaskRunningOutput('"\\pi-bridge","N/A","就绪"'), false);
});
