import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	CLOSE_INCOMPATIBLE,
	CLOSE_REPLACED,
	CLOSE_REVOKED,
	type DeviceInfo,
	PROTOCOL_VERSION,
	WAIT_MS,
} from "../src/protocol.ts";
import {
	apiFetch,
	callMcpTool,
	connectDevice,
	connectDeviceRaw,
	createActiveUser,
	createKey,
	createUser,
	loginUser,
	mcpText,
	ORIGIN,
	startTestServer,
	type TestServer,
	waitUntil,
} from "./helpers.ts";

interface TransferEnv {
	TRANSFER_FILES: {
		list(options?: {
			prefix?: string;
			include?: ("httpMetadata" | "customMetadata")[];
		}): Promise<{
			objects: Array<{
				key: string;
				customMetadata?: Record<string, string>;
			}>;
		}>;
	};
}

async function listUserTransfers(
	server: TestServer,
	userId: string,
): Promise<string[]> {
	const env = (await server.worker.getEnv()) as TransferEnv;
	const listed = await env.TRANSFER_FILES.list({
		prefix: "transfers/",
		include: ["customMetadata"],
	});
	return listed.objects
		.filter((obj) => obj.customMetadata?.userId === userId)
		.map((obj) => obj.key);
}

describe("UserHub 与 MCP 协议集成测试", { concurrency: true }, () => {
	let srv: TestServer;

	before(async () => {
		srv = await startTestServer();
	});

	after(async () => {
		await srv.close();
	});

	test("完整闭环：建用户 → 登录改密 → 创建设备密钥与 all/selected 连接器密钥及权限隔离", async () => {
		const created = await createUser(srv.worker, "hub-lifecycle");
		assert.equal(created.user.mustChangePassword, true);

		const login = await loginUser(
			srv.worker,
			"hub-lifecycle",
			created.password,
		);
		assert.equal(login.status, 200);
		assert.ok(login.cookie);

		// 修改初始密码前不能创建密钥
		const blockedKeyRes = await apiFetch(srv.worker, "/api/me/keys", {
			cookie: login.cookie,
			body: { type: "device", name: "mac" },
		});
		assert.equal(blockedKeyRes.status, 403);

		// 修改初始密码
		const changeRes = await apiFetch(srv.worker, "/api/me/password", {
			cookie: login.cookie,
			body: { current: created.password, next: "secure-pass-1234" },
		});
		assert.equal(changeRes.status, 200);

		// 创建设备密钥并连接设备
		const devKey = await createKey(srv.worker, login.cookie, {
			type: "device",
			name: "office-mac",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "dev00001a",
			name: "Office Mac",
			platform: "darwin",
			features: "dedup",
		});
		try {
			// 创建 all 与 selected 两种范围的连接器密钥
			const allConn = await createKey(srv.worker, login.cookie, {
				type: "connector",
				name: "all-connector",
				accessMode: "all",
			});
			const selectedConn = await createKey(srv.worker, login.cookie, {
				type: "connector",
				name: "selected-connector",
				accessMode: "selected",
				deviceIds: ["dev00001a"],
			});

			// 校验权限隔离：设备密钥不能调用 /mcp，连接器密钥不能连接 /connect
			const devAsMcp = await srv.worker.fetch(`${ORIGIN}/${devKey.token}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "list_devices", arguments: {} },
				}),
			});
			assert.equal(devAsMcp.status, 403);

			const connAsDev = await connectDeviceRaw(srv.worker, allConn.token, {
				device: "dev00001b",
			});
			assert.equal(connAsDev.status, 403);

			// 两个连接器都能通过 list_devices 看到这台电脑
			const allList = await callMcpTool(
				srv.worker,
				allConn.token,
				"list_devices",
			);
			assert.match(mcpText(allList), /Office Mac（在线，macOS）/);

			const selectedList = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"list_devices",
			);
			assert.match(mcpText(selectedList), /Office Mac（在线，macOS）/);
		} finally {
			device.close();
		}
	});

	test("设备连接：重复连接收到 CLOSE_REPLACED (4001)，协议不匹配收到 CLOSE_INCOMPATIBLE (4002)", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-ws-codes");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "dev-key",
		});

		// 非法设备 ID 直接返回 400
		const badIdRes = await connectDeviceRaw(srv.worker, devKey.token, {
			device: "bad_id!",
		});
		assert.equal(badIdRes.status, 400);

		// 协议版本不匹配返回 101 后立即以 CLOSE_INCOMPATIBLE (4002) 关闭
		const incompat = await connectDevice(srv.worker, devKey.token, {
			device: "dev00002a",
			protocol: PROTOCOL_VERSION + 99,
		});
		const incompatClose = await incompat.waitForClose(5_000);
		assert.equal(incompatClose.code, CLOSE_INCOMPATIBLE);
		assert.equal(incompatClose.reason, String(PROTOCOL_VERSION));

		// 同一设备重连时，旧连接收到 CLOSE_REPLACED (4001)
		const first = await connectDevice(srv.worker, devKey.token, {
			device: "dev00002b",
			name: "Mac First",
		});
		const second = await connectDevice(srv.worker, devKey.token, {
			device: "dev00002b",
			name: "Mac Second",
		});
		try {
			const replacedClose = await first.waitForClose();
			assert.equal(replacedClose.code, CLOSE_REPLACED);
			assert.equal(replacedClose.reason, "replaced");

			const devicesRes = await srv.worker.fetch(
				`${ORIGIN}/${devKey.token}/devices`,
			);
			assert.equal(devicesRes.status, 200);
			const devices = (await devicesRes.json()) as DeviceInfo[];
			assert.equal(devices.length, 1);
			assert.equal(devices[0]?.name, "Mac Second");
			assert.equal(devices[0]?.online, true);
		} finally {
			second.close();
		}
	});

	test("list_devices 仅返回连接器授权的电脑并准确反映在线与离线状态", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-list-devices");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "shared-dev-key",
		});

		const devOnline = await connectDevice(srv.worker, devKey.token, {
			device: "dev00003a",
			name: "Mac-Online",
			platform: "darwin",
		});
		const devOffline = await connectDevice(srv.worker, devKey.token, {
			device: "dev00003b",
			name: "Linux-Offline",
			platform: "linux",
		});

		try {
			// 断开第二台设备并等待服务端感知离线
			devOffline.close();
			await waitUntil(async () => {
				const res = await srv.worker.fetch(`${ORIGIN}/${devKey.token}/devices`);
				const list = (await res.json()) as DeviceInfo[];
				return (
					list.find((d) => d.id === "dev00003b")?.online === false &&
					list.find((d) => d.id === "dev00003a")?.online === true
				);
			});

			const allConn = await createKey(srv.worker, cookie, {
				type: "connector",
				name: "all",
				accessMode: "all",
			});
			const selectedConn = await createKey(srv.worker, cookie, {
				type: "connector",
				name: "only-online",
				accessMode: "selected",
				deviceIds: ["dev00003a"],
			});

			const allResult = await callMcpTool(
				srv.worker,
				allConn.token,
				"list_devices",
			);
			const allText = mcpText(allResult);
			assert.match(allText, /Mac-Online（在线，macOS）/);
			assert.match(allText, /Linux-Offline（离线，Linux）/);

			const selectedResult = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"list_devices",
			);
			const selectedText = mcpText(selectedResult);
			assert.match(selectedText, /Mac-Online（在线，macOS）/);
			assert.doesNotMatch(selectedText, /Linux-Offline/);

			// selected 连接器尝试打开未授权电脑被拒
			const denied = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"open_session",
				{ cwd: "/tmp", device: "Linux-Offline" },
			);
			assert.equal(denied.isError, true);
			assert.match(mcpText(denied), /找不到连接器可访问的电脑/);
		} finally {
			devOnline.close();
		}
	});

	test("断线宽限重发与 dedup：支持 dedup 时 run/call 断线重连用同一 request.id 重发，旧 CLI 立即失败", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-dedup");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "dedup-key",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "dedup-conn",
			accessMode: "all",
		});

		// 1. 声明 features=dedup：run 请求发出后断开 WS，10 秒内重连，用同一 request.id 重发
		const ws1 = await connectDevice(srv.worker, devKey.token, {
			device: "dev00004a",
			name: "Dedup-Mac",
			features: "dedup",
		});
		const runPromise = callMcpTool(srv.worker, connKey.token, "run", {
			session_id: "dev00004a.s1",
			command: "echo hello-dedup",
		});
		const firstRunReq = await ws1.nextRequest();
		assert.equal(firstRunReq.op, "run");

		// 断线不回复，等待服务端感知断开后重连
		ws1.close(1000, "drop");
		await waitUntil(async () => {
			const res = await srv.worker.fetch(`${ORIGIN}/${devKey.token}/devices`);
			const list = (await res.json()) as DeviceInfo[];
			return list.find((d) => d.id === "dev00004a")?.online === false;
		});

		const ws2 = await connectDevice(srv.worker, devKey.token, {
			device: "dev00004a",
			name: "Dedup-Mac",
			features: "dedup",
		});
		try {
			const resentRunReq = await ws2.nextRequest();
			assert.equal(resentRunReq.op, "run");
			assert.equal(resentRunReq.id, firstRunReq.id);
			assert.deepEqual(resentRunReq.params, firstRunReq.params);

			ws2.respond(resentRunReq.id, {
				jobId: resentRunReq.params.jobId,
				kind: "run",
				status: "done",
				output: "hello-dedup\n",
				exitCode: 0,
				elapsedMs: 120,
			});

			const runResult = await runPromise;
			assert.notEqual(runResult.isError, true);
			assert.match(mcpText(runResult), /hello-dedup/);

			// 2. 同样验证 call 请求在断线重连后用同一 request.id 重发
			const callPromise = callMcpTool(srv.worker, connKey.token, "call", {
				session_id: "dev00004a.s1",
				tool: "read",
				args: { path: "README.md" },
			});
			const firstCallReq = await ws2.nextRequest();
			assert.equal(firstCallReq.op, "call");

			ws2.close(1000, "drop-call");
			await waitUntil(async () => {
				const res = await srv.worker.fetch(`${ORIGIN}/${devKey.token}/devices`);
				const list = (await res.json()) as DeviceInfo[];
				return list.find((d) => d.id === "dev00004a")?.online === false;
			});

			const ws3 = await connectDevice(srv.worker, devKey.token, {
				device: "dev00004a",
				name: "Dedup-Mac",
				features: "dedup",
			});
			try {
				const resentCallReq = await ws3.nextRequest();
				assert.equal(resentCallReq.op, "call");
				assert.equal(resentCallReq.id, firstCallReq.id);
				ws3.respond(resentCallReq.id, {
					jobId: resentCallReq.params.jobId,
					kind: "call",
					status: "done",
					output: "readme-content",
					elapsedMs: 40,
				});
				const callResult = await callPromise;
				assert.notEqual(callResult.isError, true);
				assert.match(mcpText(callResult), /readme-content/);
			} finally {
				ws3.close();
			}
		} finally {
			ws2.close();
		}

		// 3. 旧 CLI（未声明 dedup）：断线后立即失败，不等待 10 秒也不重发
		const legacyWs1 = await connectDevice(srv.worker, devKey.token, {
			device: "dev00004b",
			name: "Legacy-Mac",
		});
		const startedAt = Date.now();
		const legacyRunPromise = callMcpTool(srv.worker, connKey.token, "run", {
			session_id: "dev00004b.s1",
			command: "sleep 1",
		});
		const legacyReq = await legacyWs1.nextRequest();
		assert.equal(legacyReq.op, "run");

		legacyWs1.close(1000, "legacy-drop");
		const legacyResult = await legacyRunPromise;
		assert.equal(legacyResult.isError, true);
		assert.match(mcpText(legacyResult), new RegExp(legacyReq.params.jobId));
		assert.ok(
			Date.now() - startedAt < 5_000,
			"旧 CLI 断线应立即失败而不等待 10 秒宽限期",
		);

		const legacyWs2 = await connectDevice(srv.worker, devKey.token, {
			device: "dev00004b",
			name: "Legacy-Mac",
		});
		try {
			await legacyWs2.expectNoRequest();
		} finally {
			legacyWs2.close();
		}
	});

	test("Pi 委派开关：未开启时拒绝 list_models/delegate，开启后正常转发", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-delegation");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "pi-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "pi-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "dev00005a",
			name: "Pi Mac",
			features: "dedup",
		});

		try {
			// 默认关闭：list_models / list_delegations / delegate 均被拒绝且不发往设备
			const deniedModels = await callMcpTool(
				srv.worker,
				connKey.token,
				"list_models",
				{ session_id: "dev00005a.s1" },
			);
			assert.equal(deniedModels.isError, true);
			assert.match(mcpText(deniedModels), /未开启 Pi 委派/);

			const deniedDelegate = await callMcpTool(
				srv.worker,
				connKey.token,
				"delegate",
				{ session_id: "dev00005a.s1", task: "重构模块" },
			);
			assert.equal(deniedDelegate.isError, true);
			assert.match(mcpText(deniedDelegate), /未开启 Pi 委派/);

			const deniedList = await callMcpTool(
				srv.worker,
				connKey.token,
				"list_delegations",
				{ session_id: "dev00005a.s1" },
			);
			assert.equal(deniedList.isError, true);
			assert.match(mcpText(deniedList), /未开启 Pi 委派/);
			await device.expectNoRequest();

			// 开启 Pi 委派
			const toggleRes = await apiFetch(
				srv.worker,
				"/api/me/devices/dev00005a/delegation",
				{ cookie, body: { enabled: true } },
			);
			assert.equal(toggleRes.status, 200);

			// 开启后 list_models 正常转发
			const modelsPromise = callMcpTool(
				srv.worker,
				connKey.token,
				"list_models",
				{ session_id: "dev00005a.s1" },
			);
			const modelsReq = await device.nextRequest();
			assert.equal(modelsReq.op, "list_models");
			device.respond(modelsReq.id, [
				{
					id: "claude-sonnet",
					name: "Claude Sonnet",
					thinkingLevels: ["off", "medium", "high"],
				},
			]);
			const modelsResult = await modelsPromise;
			assert.notEqual(modelsResult.isError, true);
			assert.match(mcpText(modelsResult), /claude-sonnet/);

			// 开启后 delegate 默认非阻塞（waitMs: 0），wait: true 时传 WAIT_MS
			const delegatePromise = callMcpTool(
				srv.worker,
				connKey.token,
				"delegate",
				{
					session_id: "dev00005a.s1",
					task: "分析日志",
					model: "claude-sonnet",
					thinking_level: "high",
				},
			);
			const delegateReq = await device.nextRequest();
			assert.equal(delegateReq.op, "delegate");
			assert.equal(delegateReq.params.waitMs, 0);
			assert.equal(delegateReq.params.model, "claude-sonnet");
			assert.equal(delegateReq.params.thinkingLevel, "high");
			device.respond(delegateReq.id, {
				jobId: delegateReq.params.jobId,
				kind: "delegate",
				status: "running",
				output: "",
				elapsedMs: 10,
			});
			const delegateResult = await delegatePromise;
			assert.notEqual(delegateResult.isError, true);
			assert.match(
				mcpText(delegateResult),
				new RegExp(delegateReq.params.jobId),
			);

			const blockingPromise = callMcpTool(
				srv.worker,
				connKey.token,
				"delegate",
				{ session_id: "dev00005a.s1", task: "快速检查", wait: true },
			);
			const blockingReq = await device.nextRequest();
			assert.equal(blockingReq.op, "delegate");
			assert.equal(blockingReq.params.waitMs, WAIT_MS);
			device.respond(blockingReq.id, {
				jobId: blockingReq.params.jobId,
				kind: "delegate",
				status: "done",
				output: "检查完成",
				delegationId: "dlg-42",
				elapsedMs: 200,
			});
			const blockingResult = await blockingPromise;
			assert.notEqual(blockingResult.isError, true);
			assert.match(mcpText(blockingResult), /delegation_id: dlg-42/);
			assert.match(mcpText(blockingResult), /检查完成/);
		} finally {
			device.close();
		}
	});

	test("upload_file 新版 CLI 原生上传与 get_download_link / expire_file 完整生命周期", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-upload-native");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "modern-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "modern-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "dev00006a",
			name: "Modern Mac",
			features: "dedup,upload_file",
		});

		try {
			const uploadPromise = callMcpTool(
				srv.worker,
				connKey.token,
				"upload_file",
				{
					session_id: "dev00006a.s1",
					path: "reports/summary.txt",
					file_name: "报告 summary.txt",
				},
			);

			const req = await device.nextRequest();
			assert.equal(req.op, "upload_file");
			assert.equal(req.params.path, "reports/summary.txt");
			assert.ok(req.params.uploadUrl.startsWith(`${ORIGIN}/transfers/`));
			assert.match(req.params.uploadToken, /^[A-Za-z0-9]{32}$/);
			assert.equal(req.params.maxBytes, 50_000_000);

			// 模拟 CLI 用收到的 uploadUrl 和 uploadToken 执行 PUT 上传
			const fileContent = new TextEncoder().encode(
				"native-upload-payload-中文",
			);
			const putRes = await srv.worker.fetch(req.params.uploadUrl, {
				method: "PUT",
				headers: {
					Authorization: `Bearer ${req.params.uploadToken}`,
					"Content-Length": String(fileContent.byteLength),
				},
				body: fileContent,
			});
			assert.equal(putRes.status, 201);
			const uploaded = (await putRes.json()) as {
				file_id: string;
				download_url: string;
			};

			device.respond(req.id, {
				jobId: req.params.jobId,
				kind: "upload",
				status: "done",
				output: JSON.stringify(uploaded),
				elapsedMs: 150,
			});

			const mcpResult = await uploadPromise;
			assert.notEqual(mcpResult.isError, true);
			assert.match(mcpText(mcpResult), /上传完成/);
			assert.match(mcpText(mcpResult), new RegExp(uploaded.file_id));

			// 验证初始下载链接可下载原始文件
			const dlRes = await srv.worker.fetch(uploaded.download_url);
			assert.equal(dlRes.status, 200);
			assert.equal(await dlRes.text(), "native-upload-payload-中文");

			// 通过 get_download_link 签发新链接并验证可下载
			const linkResult = await callMcpTool(
				srv.worker,
				connKey.token,
				"get_download_link",
				{ file_id: uploaded.file_id },
			);
			assert.notEqual(linkResult.isError, true);
			const freshLink = JSON.parse(mcpText(linkResult)) as {
				file_id: string;
				download_url: string;
			};
			assert.equal(freshLink.file_id, uploaded.file_id);
			const dlRes2 = await srv.worker.fetch(freshLink.download_url);
			assert.equal(dlRes2.status, 200);
			assert.equal(await dlRes2.text(), "native-upload-payload-中文");

			// 通过 expire_file 删除文件，验证链接失效且重复操作报错
			const expireResult = await callMcpTool(
				srv.worker,
				connKey.token,
				"expire_file",
				{ file_id: uploaded.file_id },
			);
			assert.notEqual(expireResult.isError, true);
			assert.match(mcpText(expireResult), /已删除临时文件/);

			assert.equal((await srv.worker.fetch(uploaded.download_url)).status, 404);
			assert.equal(
				(await srv.worker.fetch(freshLink.download_url)).status,
				404,
			);

			const linkAfterExpire = await callMcpTool(
				srv.worker,
				connKey.token,
				"get_download_link",
				{ file_id: uploaded.file_id },
			);
			assert.equal(linkAfterExpire.isError, true);

			const expireAgain = await callMcpTool(
				srv.worker,
				connKey.token,
				"expire_file",
				{ file_id: uploaded.file_id },
			);
			assert.equal(expireAgain.isError, true);
		} finally {
			device.close();
		}
	});

	test("upload_file 旧版 CLI（无 upload_file 能力）降级返回上传参数且不发送未知 op", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-upload-legacy");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "old-cli",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "old-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "dev00007a",
			name: "Old CLI Mac",
			features: "dedup",
		});

		try {
			const fallbackResult = await callMcpTool(
				srv.worker,
				connKey.token,
				"upload_file",
				{ session_id: "dev00007a.s1", path: "/tmp/archive.zip" },
			);
			assert.notEqual(fallbackResult.isError, true);
			await device.expectNoRequest();

			const payload = JSON.parse(mcpText(fallbackResult)) as {
				file_id: string;
				upload_url: string;
				upload_token: string;
				max_bytes: number;
				instructions: string;
			};
			assert.ok(payload.upload_url.startsWith(`${ORIGIN}/transfers/`));
			assert.match(payload.upload_token, /^[A-Za-z0-9]{32}$/);
			assert.match(payload.instructions, /curl\.exe/);
			assert.match(payload.instructions, /pi-bridge update/);

			// 使用降级返回的 upload_url 确实能完成上传并下载
			const content = new TextEncoder().encode("fallback-upload-body");
			const putRes = await srv.worker.fetch(payload.upload_url, {
				method: "PUT",
				headers: {
					Authorization: `Bearer ${payload.upload_token}`,
					"Content-Length": String(content.byteLength),
				},
				body: content,
			});
			assert.equal(putRes.status, 201);
			const uploaded = (await putRes.json()) as { download_url: string };
			const getRes = await srv.worker.fetch(uploaded.download_url);
			assert.equal(getRes.status, 200);
			assert.equal(await getRes.text(), "fallback-upload-body");
		} finally {
			device.close();
		}
	});

	test("upload_file 无权访问、CLI 失败或设备离线时返回错误并清理 R2 占位对象", async () => {
		const { user, cookie } = await createActiveUser(
			srv.worker,
			"hub-upload-cleanup",
		);
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "cleanup-dev-key",
		});
		const allowedDev = await connectDevice(srv.worker, devKey.token, {
			device: "dev00008a",
			name: "Allowed Dev",
			features: "dedup,upload_file",
		});
		const forbiddenDev = await connectDevice(srv.worker, devKey.token, {
			device: "dev00008b",
			name: "Forbidden Dev",
			features: "dedup,upload_file",
		});

		try {
			const selectedConn = await createKey(srv.worker, cookie, {
				type: "connector",
				name: "scoped-conn",
				accessMode: "selected",
				deviceIds: ["dev00008a"],
			});

			// 1. 无权访问设备 -> 报错且 R2 占位对象被清理
			const deniedRes = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"upload_file",
				{ session_id: "dev00008b.s1", path: "secret.txt" },
			);
			assert.equal(deniedRes.isError, true);
			assert.match(mcpText(deniedRes), /无权访问/);
			assert.deepEqual(await listUserTransfers(srv, user.id), []);

			// 2. 新版 CLI 返回上传失败 -> 报错且 R2 占位对象被清理
			const failUploadPromise = callMcpTool(
				srv.worker,
				selectedConn.token,
				"upload_file",
				{ session_id: "dev00008a.s1", path: "missing.txt" },
			);
			const failReq = await allowedDev.nextRequest();
			assert.equal(failReq.op, "upload_file");
			allowedDev.respond(failReq.id, {
				jobId: failReq.params.jobId,
				kind: "upload",
				status: "done",
				output: "文件不存在",
				isError: true,
				elapsedMs: 20,
			});
			const failRes = await failUploadPromise;
			assert.equal(failRes.isError, true);
			assert.deepEqual(await listUserTransfers(srv, user.id), []);

			// 3. 设备离线 -> 等待重连超时返回不在线错误，且 R2 占位对象被清理
			allowedDev.close();
			await waitUntil(async () => {
				const res = await srv.worker.fetch(`${ORIGIN}/${devKey.token}/devices`);
				const list = (await res.json()) as DeviceInfo[];
				return list.find((d) => d.id === "dev00008a")?.online === false;
			});
			const offlineRes = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"upload_file",
				{ session_id: "dev00008a.s1", path: "offline.txt" },
			);
			assert.equal(offlineRes.isError, true);
			assert.match(mcpText(offlineRes), /不在线/);
			assert.deepEqual(await listUserTransfers(srv, user.id), []);
		} finally {
			allowedDev.close();
			forbiddenDev.close();
		}
	});

	test("upload_file 请求已发出后中途断线不误删 R2 中已上传的文件", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-upload-drop");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "drop-dev",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "drop-conn",
			accessMode: "all",
		});
		// 仅声明 upload_file 不声明 dedup，断线后立即结算以验证断线分支不误删 R2 对象
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "dev00008c",
			name: "Drop Dev",
			features: "upload_file",
		});

		try {
			const uploadPromise = callMcpTool(
				srv.worker,
				connKey.token,
				"upload_file",
				{ session_id: "dev00008c.s1", path: "keep.txt" },
			);
			const req = await device.nextRequest();
			assert.equal(req.op, "upload_file");

			// CLI 完成 PUT 后在回传 WS 响应前断开连接
			const payload = new TextEncoder().encode("must-not-be-deleted");
			const putRes = await srv.worker.fetch(req.params.uploadUrl, {
				method: "PUT",
				headers: {
					Authorization: `Bearer ${req.params.uploadToken}`,
					"Content-Length": String(payload.byteLength),
				},
				body: payload,
			});
			assert.equal(putRes.status, 201);
			const uploaded = (await putRes.json()) as { download_url: string };

			device.close();
			const lostResult = await uploadPromise;
			assert.equal(lostResult.isError, true);
			assert.match(mcpText(lostResult), /job_id:/);

			// 已上传文件未被误删，仍可正常下载
			const dlRes = await srv.worker.fetch(uploaded.download_url);
			assert.equal(dlRes.status, 200);
			assert.equal(await dlRes.text(), "must-not-be-deleted");
		} finally {
			device.close();
		}
	});

	test("call 省略 args 参数时默认 {} 正常转发", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-call-default");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "args-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "args-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "dev00009a",
			name: "Args Mac",
			features: "dedup",
		});

		try {
			const callPromise = callMcpTool(srv.worker, connKey.token, "call", {
				session_id: "dev00009a.s1",
				tool: "ls",
			});
			const req = await device.nextRequest();
			assert.equal(req.op, "call");
			assert.equal(req.params.tool, "ls");
			assert.deepEqual(req.params.args, {});

			device.respond(req.id, {
				jobId: req.params.jobId,
				kind: "call",
				status: "done",
				output: "package.json\nsrc/",
				elapsedMs: 15,
			});
			const result = await callPromise;
			assert.notEqual(result.isError, true);
			assert.match(mcpText(result), /package\.json/);
		} finally {
			device.close();
		}
	});

	test("吊销设备密钥、吊销连接器密钥及同 deviceId 换密钥重连触发 removeDeviceAccess", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-revoke");
		const devKey1 = await createKey(srv.worker, cookie, {
			type: "device",
			name: "dev-key-1",
		});
		const devKey2 = await createKey(srv.worker, cookie, {
			type: "device",
			name: "dev-key-2",
		});
		const devKey3 = await createKey(srv.worker, cookie, {
			type: "device",
			name: "dev-key-3",
		});

		const devA = await connectDevice(srv.worker, devKey1.token, {
			device: "dev00010a",
			name: "Dev-A",
			features: "dedup",
		});
		const devB = await connectDevice(srv.worker, devKey2.token, {
			device: "dev00010b",
			name: "Dev-B",
			features: "dedup",
		});

		const selectedConn = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "selected-for-swap",
			accessMode: "selected",
			deviceIds: ["dev00010a", "dev00010b"],
		});
		const revocableConn = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "revocable-conn",
			accessMode: "all",
		});

		let devAReconnected: Awaited<ReturnType<typeof connectDevice>> | undefined;
		try {
			// 1. 吊销连接器密钥应立即中断等待中的请求
			const inFlight = callMcpTool(srv.worker, revocableConn.token, "run", {
				session_id: "dev00010b.s1",
				command: "long-running",
			});
			const pendingReq = await devB.nextRequest();
			assert.equal(pendingReq.op, "run");

			const revokeConnRes = await apiFetch(
				srv.worker,
				`/api/me/keys/${revocableConn.key.id}/revoke`,
				{ cookie, body: {} },
			);
			assert.equal(revokeConnRes.status, 200);

			const interrupted = await inFlight;
			assert.equal(interrupted.isError, true);
			assert.match(mcpText(interrupted), /无权访问/);

			// 被吊销的连接器密钥再次请求 /mcp 返回 401
			const afterRevokeConn = await srv.worker.fetch(
				`${ORIGIN}/${revocableConn.token}/mcp`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "list_devices", arguments: {} },
					}),
				},
			);
			assert.equal(afterRevokeConn.status, 401);

			// 2. 同一 deviceId 换另一把设备密钥重连 -> 触发 removeDeviceAccess 移除 selected 授权
			devAReconnected = await connectDevice(srv.worker, devKey3.token, {
				device: "dev00010a",
				name: "Dev-A-Swapped",
				features: "dedup",
			});

			const afterSwapList = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"list_devices",
			);
			assert.doesNotMatch(mcpText(afterSwapList), /Dev-A/);
			assert.match(mcpText(afterSwapList), /Dev-B/);

			const deniedAfterSwap = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"run",
				{ session_id: "dev00010a.s1", command: "whoami" },
			);
			assert.equal(deniedAfterSwap.isError, true);
			assert.match(mcpText(deniedAfterSwap), /无权访问/);

			// 3. 吊销设备密钥 -> 断开对应在线设备（CLOSE_REVOKED 4003）且无法再用该密钥重连
			const revokeDevRes = await apiFetch(
				srv.worker,
				`/api/me/keys/${devKey2.key.id}/revoke`,
				{ cookie, body: {} },
			);
			assert.equal(revokeDevRes.status, 200);

			const revokedClose = await devB.waitForClose();
			assert.equal(revokedClose.code, CLOSE_REVOKED);
			assert.equal(revokedClose.reason, "revoked");

			const reconnectRes = await connectDeviceRaw(srv.worker, devKey2.token, {
				device: "dev00010b",
			});
			assert.equal(reconnectRes.status, 401);
		} finally {
			devA.close();
			devB.close();
			devAReconnected?.close();
		}
	});

	test("自动更新开关：默认关闭，CLI 与 Web 双端同步、实时推送及换密钥权限收敛", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-auto-update");
		const devKey1 = await createKey(srv.worker, cookie, {
			type: "device",
			name: "mac-auto-1",
		});
		const devKey2 = await createKey(srv.worker, cookie, {
			type: "device",
			name: "mac-auto-2",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "conn-auto",
			accessMode: "all",
		});

		// 1. 权限与参数校验：连接器密钥被拒（403），非法参数返回 400
		const connForbidden = await srv.worker.fetch(
			`${ORIGIN}/${connKey.token}/auto-update`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ deviceId: "devauto001", enabled: true }),
			},
		);
		assert.equal(connForbidden.status, 403);

		const badPayload = await srv.worker.fetch(
			`${ORIGIN}/${devKey1.token}/auto-update`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ deviceId: "bad!", enabled: true }),
			},
		);
		assert.equal(badPayload.status, 400);

		// 2. CLI 在首次 WebSocket 连接前调用 /auto-update 预先开启，后续连接保持开启状态
		const preEnableRes = await srv.worker.fetch(
			`${ORIGIN}/${devKey1.token}/auto-update`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					deviceId: "devauto001",
					name: "Auto Mac",
					platform: "darwin",
					version: "0.16.0",
					enabled: true,
				}),
			},
		);
		assert.equal(preEnableRes.status, 200);

		const modernDev = await connectDevice(srv.worker, devKey1.token, {
			device: "devauto001",
			name: "Auto Mac",
			platform: "darwin",
			version: "0.16.0",
			features: "dedup,upload_file,auto_update",
		});
		const legacyDev = await connectDevice(srv.worker, devKey1.token, {
			device: "devauto002",
			name: "Legacy Mac",
			platform: "darwin",
			version: "0.15.0",
			features: "dedup,upload_file",
		});

		try {
			const listAfterConnect = (await (
				await srv.worker.fetch(`${ORIGIN}/${devKey1.token}/devices`)
			).json()) as DeviceInfo[];
			assert.equal(
				listAfterConnect.find((d) => d.id === "devauto001")?.autoUpdateEnabled,
				true,
			);
			assert.equal(
				listAfterConnect.find((d) => d.id === "devauto002")?.autoUpdateEnabled,
				false,
			);

			// 3. Web 端切换开关：支持 auto_update 能力的在线设备实时收到事件，旧 CLI 不收到未知消息
			const webOffRes = await apiFetch(
				srv.worker,
				"/api/me/devices/devauto001/auto-update",
				{ cookie, body: { enabled: false } },
			);
			assert.equal(webOffRes.status, 200);
			const offEvent = await modernDev.nextEvent();
			assert.deepEqual(offEvent, { type: "auto_update", enabled: false });

			const webLegacyOnRes = await apiFetch(
				srv.worker,
				"/api/me/devices/devauto002/auto-update",
				{ cookie, body: { enabled: true } },
			);
			assert.equal(webLegacyOnRes.status, 200);
			await legacyDev.expectNoRequest();

			// 4. 在线设备通过 CLI 接口重新开启时也会收到实时推送
			const cliOnRes = await srv.worker.fetch(
				`${ORIGIN}/${devKey1.token}/auto-update`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						deviceId: "devauto001",
						name: "Auto Mac",
						platform: "darwin",
						version: "0.16.0",
						enabled: true,
					}),
				},
			);
			assert.equal(cliOnRes.status, 200);
			const onEvent = await modernDev.nextEvent();
			assert.deepEqual(onEvent, { type: "auto_update", enabled: true });

			// 5. 离线状态下 CLI 修改开关不篡改 lastSeen；换另一把设备密钥修改时清理该设备 selected 授权
			const selectedConn = await createKey(srv.worker, cookie, {
				type: "connector",
				name: "selected-auto",
				accessMode: "selected",
				deviceIds: ["devauto001", "devauto002"],
			});

			modernDev.close();
			await waitUntil(async () => {
				const res = await srv.worker.fetch(
					`${ORIGIN}/${devKey1.token}/devices`,
				);
				const list = (await res.json()) as DeviceInfo[];
				return list.find((d) => d.id === "devauto001")?.online === false;
			});

			const beforeOfflineToggle = (
				(await (
					await srv.worker.fetch(`${ORIGIN}/${devKey1.token}/devices`)
				).json()) as DeviceInfo[]
			).find((d) => d.id === "devauto001");
			assert.ok(beforeOfflineToggle);

			const offlineToggle = await srv.worker.fetch(
				`${ORIGIN}/${devKey1.token}/auto-update`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						deviceId: "devauto001",
						name: "Auto Mac",
						platform: "darwin",
						version: "0.16.0",
						enabled: false,
					}),
				},
			);
			assert.equal(offlineToggle.status, 200);

			const afterOfflineToggle = (
				(await (
					await srv.worker.fetch(`${ORIGIN}/${devKey1.token}/devices`)
				).json()) as DeviceInfo[]
			).find((d) => d.id === "devauto001");
			assert.equal(afterOfflineToggle?.autoUpdateEnabled, false);
			assert.equal(afterOfflineToggle?.lastSeen, beforeOfflineToggle.lastSeen);

			// 换 devKey2 操作 devauto001 -> 移除 selectedConn 对 devauto001 的授权
			const swappedKeyRes = await srv.worker.fetch(
				`${ORIGIN}/${devKey2.token}/auto-update`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						deviceId: "devauto001",
						name: "Auto Mac",
						platform: "darwin",
						version: "0.16.0",
						enabled: true,
					}),
				},
			);
			assert.equal(swappedKeyRes.status, 200);
			const allowedList = await callMcpTool(
				srv.worker,
				selectedConn.token,
				"list_devices",
			);
			assert.doesNotMatch(mcpText(allowedList), /Auto Mac/);
			assert.match(mcpText(allowedList), /Legacy Mac/);
		} finally {
			modernDev.close();
			legacyDev.close();
		}
	});

	test("read_only_call 可以读取文件，拒绝修改类工具且不发给电脑", async () => {
		const { cookie } = await createActiveUser(srv.worker, "hub-read-only");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "read-only-dev",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "read-only-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devreadonly1",
			name: "Read Only Mac",
		});
		try {
			const callReadOnly = (tool: string) =>
				callMcpTool(srv.worker, connKey.token, "read_only_call", {
					session_id: "devreadonly1.s1",
					tool,
					args: { path: "README.md" },
				});

			for (const tool of ["write", "edit", "bash"]) {
				assert.equal((await callReadOnly(tool)).isError, true);
			}

			// 电脑收到的第一个请求就是读取，说明前面的调用没有转发
			const reading = callReadOnly("read");
			const request = await device.nextRequest();
			assert.equal(request.op, "call");
			assert.equal(request.params.tool, "read");
			device.respond(request.id, {
				jobId: request.params.jobId,
				kind: "call",
				status: "done",
				output: "readme-content",
				elapsedMs: 5,
			});
			assert.match(mcpText(await reading), /readme-content/);
		} finally {
			device.close();
		}
	});
});
