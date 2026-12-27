import assert from "node:assert/strict";
import { test } from "node:test";
import { SERVICE_LOG_ENV } from "./config.ts";
import {
	buildServiceRestartPlan,
	escapeSystemdArg,
	escapeSystemdPath,
	formatSystemdEnv,
	launchdPlist,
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
			'ExecStart="/opt/node 24/bin/node" "/home/my user/100%%/pi \\"bridge\\"\\\\main.js" start --service',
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
	assert.ok(plist.includes("<string>--service</string>"));
	assert.ok(plist.includes("<string>a&amp;b&lt;c&gt;&quot;d&quot;</string>"));
	assert.ok(!plist.includes("<key>StandardOutPath</key>"));
	assert.ok(plist.includes("service-err.log</string>"));
});

test("buildServiceRestartPlan 为 macOS、Linux、Windows 生成各自的自重启计划", () => {
	const mac = buildServiceRestartPlan("darwin", 501);
	assert.deepEqual(mac, {
		mode: "signal",
		command: "launchctl",
		args: ["kickstart", "-k", "gui/501/dev.pi-bridge"],
	});

	const linux = buildServiceRestartPlan("linux");
	assert.deepEqual(linux, {
		mode: "signal",
		command: "systemctl",
		args: ["--user", "restart", "--no-block", "pi-bridge.service"],
	});

	const win = buildServiceRestartPlan("win32");
	assert.equal(win.mode, "detached-windows");
	assert.equal(win.command, "powershell.exe");
	assert.ok(win.args.some((arg) => arg.includes("Win32_Process")));
	assert.ok(
		win.args.some((arg) => arg.includes("schtasks /Run /TN pi-bridge")),
	);
	assert.equal(win.fallbackCommand, "cmd.exe");
	assert.ok(
		win.fallbackArgs.some((arg) => arg.includes("schtasks /Run /TN pi-bridge")),
	);
});
