import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type {
	JobResult,
	OpName,
	Ops,
	Request,
	Response,
	ThinkingLevel,
} from "../../server/src/protocol.ts";
import { Bridge } from "./bridge.ts";
import { JOBS_DIR, SERVICE_LOG_ENV } from "./config.ts";
import type { PiSdk } from "./pi.ts";

interface MockModel {
	provider: string;
	id: string;
	name: string;
}

interface MockToolOutcome {
	result: {
		content: Array<
			| { type: "text"; text: string }
			| { type: "image"; data: string; mimeType: string }
		>;
		details?: unknown;
		structuredContent?: unknown;
		usage?: unknown;
	};
	isError: boolean;
	durationMs: number;
}

interface MockPiOptions {
	models?: MockModel[];
	defaultModel?: MockModel;
	defaultThinkingLevel?: ThinkingLevel;
	thinkingLevels?: ThinkingLevel[];
	createSessionDelayMs?: number;
	onCreateSession?: (options?: { noTools?: string }) => void;
	onEmit?: (event: {
		type: string;
		[key: string]: unknown;
	}) => Promise<void> | void;
	hasHandlers?: (event: string) => boolean;
	runToolCall?: (
		toolCall: { id: string; name: string; arguments: Record<string, unknown> },
		options: { signal?: AbortSignal },
	) => Promise<MockToolOutcome>;
	bashExec?: (
		command: string,
		cwd: string,
		options: { onData: (data: Buffer) => void; signal?: AbortSignal },
	) => Promise<{ exitCode: number | null }>;
}

const DEFAULT_MODEL: MockModel = {
	provider: "anthropic",
	id: "claude-sonnet",
	name: "Claude Sonnet",
};

function createMockPi(options: MockPiOptions = {}): PiSdk {
	const models = options.models ?? [DEFAULT_MODEL];
	const defaultModel =
		"defaultModel" in options ? options.defaultModel : DEFAULT_MODEL;
	const defaultThinkingLevel = options.defaultThinkingLevel ?? "medium";
	const thinkingLevels = options.thinkingLevels ?? [
		"off",
		"low",
		"medium",
		"high",
	];

	class MockResourceLoader {
		async reload(): Promise<void> {}
		getAgentsFiles() {
			return { agentsFiles: [] as Array<{ path: string }> };
		}
		getSkills() {
			return {
				skills: [] as Array<{
					name: string;
					description: string;
					filePath: string;
					disableModelInvocation?: boolean;
				}>,
			};
		}
	}

	const modelRuntime = {
		async refresh(): Promise<void> {},
		async getAvailable() {
			return models;
		},
		getAvailableSnapshot() {
			return models;
		},
		getModel(provider: string, id: string) {
			return models.find((m) => m.provider === provider && m.id === id);
		},
		async settleCredentialWrites(): Promise<void> {},
	};

	const makeSession = (resourceLoader = new MockResourceLoader()) => ({
		resourceLoader,
		model: defaultModel,
		thinkingLevel: defaultThinkingLevel,
		modelRuntime,
		async bindExtensions(): Promise<void> {},
		dispose(): void {},
		getAllTools() {
			return [
				{
					name: "mock_tool",
					description: "Mock tool",
					parameters: { type: "object", properties: {} },
					exposure: "visible",
				},
			];
		},
		getToolDefinition(name: string) {
			if (name !== "mock_tool") {
				return undefined;
			}
			return {
				name: "mock_tool",
				label: "Mock Tool",
				description: "Mock tool",
				parameters: { type: "object", properties: {} },
				execute: async () => ({
					content: [{ type: "text" as const, text: "ok" }],
					details: {},
				}),
			};
		},
		settingsManager: {
			getShellCommandPrefix: () => undefined,
			getShellPath: () => undefined,
		},
		extensionRunner: {
			hasHandlers: (event: string) => options.hasHandlers?.(event) ?? false,
			emit: async (event: { type: string; [key: string]: unknown }) => {
				await options.onEmit?.(event);
			},
			emitToolCall: async () => undefined,
			emitToolResult: async () => undefined,
			createToolContext: () => ({}),
		},
	});

	const sdk = {
		DefaultResourceLoader: MockResourceLoader,
		getAgentDir: () => join(tmpdir(), "pi-bridge-mock-agent"),
		createCodemodeExtension: () => () => {},
		createToolSearchExtension: () => () => {},
		createMcpExtension: () => () => {},
		SessionManager: {
			inMemory: () => ({}),
			findById: () => undefined,
			open: () => ({
				buildSessionContext: () => ({}),
				appendModelChange: () => {},
				appendThinkingLevelChange: () => {},
			}),
			list: async () => [],
		},
		createAgentSession: async (sessionOptions?: {
			resourceLoader?: MockResourceLoader;
			noTools?: string;
		}) => {
			options.onCreateSession?.(sessionOptions);
			if (options.createSessionDelayMs && sessionOptions?.noTools !== "all") {
				await sleep(options.createSessionDelayMs);
			}
			return { session: makeSession(sessionOptions?.resourceLoader) };
		},
		createLocalBashOperations: () => ({
			exec: async (
				command: string,
				cwd: string,
				execOptions: { onData: (data: Buffer) => void; signal?: AbortSignal },
			) => {
				if (options.bashExec) {
					return options.bashExec(command, cwd, execOptions);
				}
				return { exitCode: 0 };
			},
		}),
	};

	const core = {
		runToolCall: async (
			toolCall: {
				id: string;
				name: string;
				arguments: Record<string, unknown>;
			},
			callOptions: { signal?: AbortSignal },
		): Promise<MockToolOutcome> => {
			if (options.runToolCall) {
				return options.runToolCall(toolCall, callOptions);
			}
			return {
				result: { content: [{ type: "text", text: "ok" }] },
				isError: false,
				durationMs: 1,
			};
		},
	};

	return {
		sdk: sdk as unknown as PiSdk["sdk"],
		core: core as unknown as PiSdk["core"],
		ai: {
			getSupportedThinkingLevels: () => thinkingLevels,
		},
		cliPath: join(tmpdir(), "nonexistent-pi-cli.js"),
	};
}

let reqSeq = 0;

function makeJobId(tag: string): string {
	return `devtest.${tag}-${randomBytes(4).toString("hex")}`;
}

function send<K extends OpName>(
	bridge: Bridge,
	op: K,
	params: Ops[K]["params"],
): Promise<Response> {
	return bridge.handle({
		type: "request",
		id: `req-${++reqSeq}`,
		op,
		params,
	} as Request);
}

function expectOk<K extends OpName>(response: Response): Ops[K]["result"] {
	assert.equal(
		response.ok,
		true,
		response.ok ? undefined : `预期成功，但返回错误：${response.error}`,
	);
	return response.result as Ops[K]["result"];
}

function createTempDir(prefix = "pi-bridge-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function cleanupJobLogs(...jobIds: string[]): void {
	for (const id of jobIds) {
		rmSync(join(JOBS_DIR, `${id}.log`), { force: true });
	}
}

async function withHttpServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
	run: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const server = createServer(handler);
	await once(server.listen(0, "127.0.0.1"), "listening");
	const { port } = server.address() as AddressInfo;
	try {
		await run(`http://127.0.0.1:${port}`);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolveClose) =>
			server.close(() => resolveClose()),
		);
	}
}

test("非阻塞 delegate（waitMs=0）在模型无效、思考等级不支持或无默认模型时同步报错", async () => {
	const dir = createTempDir();
	const bridge = new Bridge("devtest", createMockPi());
	const noDefaultBridge = new Bridge(
		"devtest",
		createMockPi({ models: [], defaultModel: undefined }),
	);
	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);

		const unknownJob = makeJobId("delegate-unknown");
		const unknownRes = await send(bridge, "delegate", {
			sessionId,
			task: "检查项目",
			model: "anthropic/missing-model",
			jobId: unknownJob,
			waitMs: 0,
		});
		assert.equal(unknownRes.ok, false);
		assert.match(unknownRes.error, /不可用/);
		assert.equal(bridge.jobs.has(unknownJob), false);

		const badThinkingJob = makeJobId("delegate-thinking");
		const badThinkingRes = await send(bridge, "delegate", {
			sessionId,
			task: "检查项目",
			model: "anthropic/claude-sonnet",
			thinkingLevel: "max",
			jobId: badThinkingJob,
			waitMs: 0,
		});
		assert.equal(badThinkingRes.ok, false);
		assert.match(badThinkingRes.error, /不支持思考等级 max/);
		assert.equal(bridge.jobs.has(badThinkingJob), false);

		const { sessionId: noDefaultSessionId } = expectOk<"open_session">(
			await send(noDefaultBridge, "open_session", { cwd: dir }),
		);
		const noModelJob = makeJobId("delegate-no-default");
		const noModelRes = await send(noDefaultBridge, "delegate", {
			sessionId: noDefaultSessionId,
			task: "检查项目",
			jobId: noModelJob,
			waitMs: 0,
		});
		assert.equal(noModelRes.ok, false);
		assert.match(noModelRes.error, /没有选中的 Pi 模型/);
		assert.equal(noDefaultBridge.jobs.has(noModelJob), false);
	} finally {
		await bridge.shutdown();
		await noDefaultBridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("call 异常兜底：runToolCall 与 extensionRunner.emit 抛错（含超时后异步抛错）不产生未捕获 rejection", async () => {
	const dir = createTempDir();
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);

	let failStartEmit = false;
	let deferEndEmit = false;
	let rejectEndEmit: ((error: Error) => void) | undefined;
	let rejectToolCall: ((error: Error) => void) | undefined;
	let deferToolCall = false;

	const bridge = new Bridge(
		"devtest",
		createMockPi({
			onEmit: async (event) => {
				if (event.type === "tool_execution_start" && failStartEmit) {
					throw new Error("start-hook-boom");
				}
				if (event.type === "tool_execution_end" && deferEndEmit) {
					await new Promise<void>((_, reject) => {
						rejectEndEmit = reject;
					});
				}
			},
			runToolCall: async () => {
				if (deferToolCall) {
					return await new Promise<MockToolOutcome>((_, reject) => {
						rejectToolCall = reject;
					});
				}
				return {
					result: { content: [{ type: "text", text: "tool-ok" }] },
					isError: false,
					durationMs: 1,
				};
			},
		}),
		30,
	);

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);

		// 1. tool_execution_start 立即抛错
		failStartEmit = true;
		const startErrJob = makeJobId("call-start-err");
		const startErr = expectOk<"call">(
			await send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId: startErrJob,
			}),
		);
		assert.equal(startErr.status, "done");
		assert.equal(startErr.isError, true);
		assert.equal(startErr.output, "start-hook-boom");
		failStartEmit = false;

		// 2. runToolCall 在 waitMs 超时后异步 reject
		deferToolCall = true;
		const lateToolJob = makeJobId("call-late-tool-err");
		const running1 = expectOk<"call">(
			await send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId: lateToolJob,
			}),
		);
		assert.equal(running1.status, "running");
		assert.ok(rejectToolCall);
		bridge.waitMs = 2_000;
		rejectToolCall(new Error("tool-crashed-after-timeout"));
		const done1 = expectOk<"wait">(
			await send(bridge, "wait", { jobId: lateToolJob }),
		);
		assert.equal(done1.status, "done");
		assert.equal(done1.isError, true);
		assert.equal(done1.output, "tool-crashed-after-timeout");
		deferToolCall = false;

		// 3. tool_execution_end 在 waitMs 超时后异步抛错
		bridge.waitMs = 30;
		deferEndEmit = true;
		const lateEndJob = makeJobId("call-late-end-err");
		const running2 = expectOk<"call">(
			await send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId: lateEndJob,
			}),
		);
		assert.equal(running2.status, "running");
		assert.ok(rejectEndEmit);
		bridge.waitMs = 2_000;
		rejectEndEmit(new Error("end-hook-crashed-after-timeout"));
		const done2 = expectOk<"wait">(
			await send(bridge, "wait", { jobId: lateEndJob }),
		);
		assert.equal(done2.status, "done");
		assert.equal(done2.isError, true);
		assert.equal(done2.output, "end-hook-crashed-after-timeout");

		await sleep(10);
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("run 在 tool_execution_start 抛错时清理任务记录且不锁死会话释放", async () => {
	const dir = createTempDir();
	const jobId = makeJobId("run-start-fail");
	const bridge = new Bridge(
		"devtest",
		createMockPi({
			onEmit: async (event) => {
				if (event.type === "tool_execution_start") {
					throw new Error("bash-start-failed");
				}
			},
		}),
	);

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);
		const res = await send(bridge, "run", {
			sessionId,
			command: "echo hi",
			jobId,
		});
		assert.equal(res.ok, false);
		assert.equal(res.error, "bash-start-failed");
		assert.equal(bridge.jobs.has(jobId), false);

		const session = bridge.sessions.get(sessionId);
		assert.ok(session);
		assert.equal(session.jobs.has(jobId), false);

		// 验证会话没有被僵尸任务锁死：空闲超 30 分钟后可被 sweep 正常释放
		session.lastUsed = Date.now() - 31 * 60_000;
		(bridge as unknown as { sweep(): void }).sweep();
		assert.equal(bridge.sessions.has(sessionId), false);
	} finally {
		await bridge.shutdown();
		cleanupJobLogs(jobId);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cancel 对忽略 AbortSignal 的慢 call 任务在 waitMs 内返回 running 与 cancelled", async () => {
	const dir = createTempDir();
	const jobId = makeJobId("call-ignore-abort");
	let signalAborted = false;
	let releaseTool: (() => void) | undefined;

	const bridge = new Bridge(
		"devtest",
		createMockPi({
			runToolCall: async (_toolCall, { signal }) => {
				signal?.addEventListener("abort", () => {
					signalAborted = true;
				});
				await new Promise<void>((resolve) => {
					releaseTool = resolve;
				});
				return {
					result: { content: [{ type: "text", text: "eventually-done" }] },
					isError: false,
					durationMs: 100,
				};
			},
		}),
		40,
	);

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);
		const running = expectOk<"call">(
			await send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId,
			}),
		);
		assert.equal(running.status, "running");

		const startedAt = Date.now();
		const cancelled = expectOk<"cancel">(
			await send(bridge, "cancel", { jobId }),
		);
		const elapsed = Date.now() - startedAt;

		assert.equal(signalAborted, true);
		assert.equal(cancelled.status, "running");
		assert.equal(cancelled.cancelled, true);
		assert.ok(elapsed < 1_000, `cancel 等待过久：${elapsed}ms`);
	} finally {
		releaseTool?.();
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("对同一目录并发调用两次 open_session 去重，只创建一次 AgentSession", async () => {
	const dir = createTempDir();
	let createSessionCalls = 0;
	const bridge = new Bridge(
		"devtest",
		createMockPi({
			createSessionDelayMs: 30,
			onCreateSession: () => {
				createSessionCalls++;
			},
		}),
	);

	try {
		const [res1, res2] = await Promise.all([
			send(bridge, "open_session", { cwd: dir }),
			send(bridge, "open_session", { cwd: dir }),
		]);
		const first = expectOk<"open_session">(res1);
		const second = expectOk<"open_session">(res2);
		assert.equal(createSessionCalls, 1);
		assert.equal(first.sessionId, second.sessionId);
		assert.equal(bridge.sessions.size, 1);
	} finally {
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("shutdown 期间及之后，open_session / run / call / upload_file 均被拦截", async () => {
	const dir = createTempDir();
	writeFileSync(join(dir, "sample.txt"), "hello");
	let releaseShutdown: (() => void) | undefined;
	let shutdownHookEntered!: () => void;
	const shutdownHookStarted = new Promise<void>((resolve) => {
		shutdownHookEntered = resolve;
	});

	const bridge = new Bridge(
		"devtest",
		createMockPi({
			hasHandlers: (event) => event === "session_shutdown",
			onEmit: async (event) => {
				if (event.type === "session_shutdown") {
					shutdownHookEntered();
					await new Promise<void>((resolve) => {
						releaseShutdown = resolve;
					});
				}
			},
		}),
	);

	const assertRejectedWhileShuttingDown = async (sessionId: string) => {
		const responses = await Promise.all([
			send(bridge, "open_session", { cwd: dir }),
			send(bridge, "run", {
				sessionId,
				command: "echo hi",
				jobId: makeJobId("sd-run"),
			}),
			send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId: makeJobId("sd-call"),
			}),
			send(bridge, "upload_file", {
				sessionId,
				path: "sample.txt",
				uploadUrl: "http://127.0.0.1:1/transfers/x",
				uploadToken: "tok",
				maxBytes: 1024,
				jobId: makeJobId("sd-upload"),
			}),
		]);
		for (const res of responses) {
			assert.equal(res.ok, false);
			assert.match(res.error, /正在退出/);
		}
	};

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);

		const shutdownPromise = bridge.shutdown();
		await shutdownHookStarted;
		await assertRejectedWhileShuttingDown(sessionId);

		releaseShutdown?.();
		await shutdownPromise;
		await assertRejectedWhileShuttingDown(sessionId);
	} finally {
		releaseShutdown?.();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("活跃会话内存回收：call 结果投递后清空内存，sweep 清理超 30 分钟的已结束任务并保持会话存活", async () => {
	const dir = createTempDir();
	const oldJobId = makeJobId("call-old");
	const recentJobId = makeJobId("call-recent");
	const bridge = new Bridge(
		"devtest",
		createMockPi({
			runToolCall: async () => ({
				result: {
					content: [
						{ type: "text", text: "large-text-result" },
						{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
					],
				},
				isError: false,
				durationMs: 2,
			}),
		}),
	);

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);

		// 首次返回含文本与图片，投递后内存中文本/图片即被清空，再次 wait 返回空输出
		const first = expectOk<"call">(
			await send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId: oldJobId,
			}),
		);
		assert.equal(first.status, "done");
		assert.equal(first.output, "large-text-result");
		assert.deepEqual(first.images, [
			{ data: "iVBORw0KGgo=", mimeType: "image/png" },
		]);

		const oldJob = bridge.jobs.get(oldJobId);
		assert.ok(oldJob);
		assert.equal(oldJob.result?.text, "");
		assert.equal(oldJob.result?.images, undefined);

		const secondWait = expectOk<"wait">(
			await send(bridge, "wait", { jobId: oldJobId }),
		);
		assert.equal(secondWait.status, "done");
		assert.equal(secondWait.output, "");
		assert.equal(secondWait.images, undefined);

		// 再创建一个最近刚结束的任务作为对照
		expectOk<"call">(
			await send(bridge, "call", {
				sessionId,
				tool: "mock_tool",
				args: {},
				jobId: recentJobId,
			}),
		);

		const session = bridge.sessions.get(sessionId);
		assert.ok(session);
		const recentJob = bridge.jobs.get(recentJobId);
		assert.ok(recentJob);

		const now = Date.now();
		session.lastUsed = now;
		oldJob.endedAt = now - 31 * 60_000;
		recentJob.endedAt = now - 5 * 60_000;

		(bridge as unknown as { sweep(): void }).sweep();

		assert.equal(bridge.jobs.has(oldJobId), false);
		assert.equal(session.jobs.has(oldJobId), false);
		assert.equal(bridge.jobs.has(recentJobId), true);
		assert.equal(session.jobs.has(recentJobId), true);
		assert.equal(bridge.sessions.has(sessionId), true);

		const caps = expectOk<"list_capabilities">(
			await send(bridge, "list_capabilities", { sessionId }),
		);
		assert.ok(caps.tools.some((tool) => tool.name === "mock_tool"));
	} finally {
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Windows ~ 路径兼容（~ / ~/ / ~\\）与 run 命令日志 Bearer 脱敏", async () => {
	const fakeHome = createTempDir("pi-bridge-home-");
	const projectDir = join(fakeHome, "proj");
	mkdirSync(projectDir, { recursive: true });
	const uploadPayload = Buffer.from("home-upload-content");
	writeFileSync(join(fakeHome, "note.txt"), uploadPayload);

	const prevHome = process.env.HOME;
	const prevUserProfile = process.env.USERPROFILE;
	const prevServiceLog = process.env[SERVICE_LOG_ENV];
	const originalConsoleLog = console.log;
	const logs: string[] = [];
	const runJobId = makeJobId("run-redact");
	const bridge = new Bridge("devtest", createMockPi());

	process.env.HOME = fakeHome;
	process.env.USERPROFILE = fakeHome;
	delete process.env[SERVICE_LOG_ENV];
	console.log = (...args: unknown[]) => {
		logs.push(args.map(String).join(" "));
	};

	try {
		const rootSession = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: "~" }),
		);
		assert.equal(rootSession.cwd, resolve(fakeHome));

		const posixHome = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: "~/proj" }),
		);
		const winHome = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: "~\\proj" }),
		);
		assert.equal(posixHome.cwd, resolve(projectDir));
		assert.equal(winHome.cwd, resolve(projectDir));
		assert.equal(winHome.sessionId, posixHome.sessionId);

		// 校验 ~/ 与 ~\ 路径上传均能正确定位到主目录文件
		const receivedBodies: Buffer[] = [];
		await withHttpServer(
			(req, res) => {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					receivedBodies.push(Buffer.concat(chunks));
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true }));
				});
			},
			async (baseUrl) => {
				for (const homePath of ["~/note.txt", "~\\note.txt"]) {
					const uploaded = expectOk<"upload_file">(
						await send(bridge, "upload_file", {
							sessionId: posixHome.sessionId,
							path: homePath,
							uploadUrl: `${baseUrl}/transfers/home`,
							uploadToken: "tok-home",
							maxBytes: 1024,
							jobId: makeJobId("upload-home"),
						}),
					);
					assert.equal(uploaded.status, "done");
					assert.equal(uploaded.isError, undefined);
				}
			},
		);
		assert.equal(receivedBodies.length, 2);
		for (const body of receivedBodies) {
			assert.deepEqual(body, uploadPayload);
		}

		// 校验 run 命令日志对 Bearer 密钥大小写不敏感地脱敏
		logs.length = 0;
		const runRes = expectOk<"run">(
			await send(bridge, "run", {
				sessionId: posixHome.sessionId,
				command:
					"curl -H 'Authorization: Bearer secret-token-1' -H 'X-Alt: bearer secret-token-2' https://example.com",
				jobId: runJobId,
			}),
		);
		assert.equal(runRes.status, "done");
		const commandLog = logs.find((line) => line.includes("运行 "));
		assert.ok(commandLog);
		assert.match(commandLog, /Authorization: Bearer \*\*\*/);
		assert.match(commandLog, /X-Alt: Bearer \*\*\*/);
		assert.doesNotMatch(commandLog, /secret-token-1/);
		assert.doesNotMatch(commandLog, /secret-token-2/);
	} finally {
		console.log = originalConsoleLog;
		if (prevHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = prevHome;
		}
		if (prevUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = prevUserProfile;
		}
		if (prevServiceLog === undefined) {
			delete process.env[SERVICE_LOG_ENV];
		} else {
			process.env[SERVICE_LOG_ENV] = prevServiceLog;
		}
		await bridge.shutdown();
		cleanupJobLogs(runJobId);
		rmSync(fakeHome, { recursive: true, force: true });
	}
});

test("upload_file 流式上传成功路径、幂等 wait、边界前置失败与 HTTP 403 失败", async () => {
	const dir = createTempDir();
	const subDir = join(dir, "artifacts");
	mkdirSync(subDir, { recursive: true });
	const payload = Buffer.concat([
		Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]),
		Buffer.from("pi-bridge-upload-body"),
	]);
	writeFileSync(join(subDir, "report.bin"), payload);
	writeFileSync(join(dir, "too-big.bin"), Buffer.alloc(64, 0x61));

	const recorded: Array<{
		method: string | undefined;
		url: string | undefined;
		authorization: string | undefined;
		contentLength: string | undefined;
		body: Buffer;
	}> = [];
	const successPayload = JSON.stringify({
		url: "https://bridge.example.com/d/t1",
		filename: "report.bin",
	});

	const bridge = new Bridge("devtest", createMockPi());

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);

		await withHttpServer(
			(req, res) => {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					recorded.push({
						method: req.method,
						url: req.url,
						authorization: req.headers.authorization,
						contentLength: req.headers["content-length"],
						body: Buffer.concat(chunks),
					});
					if (req.url === "/transfers/forbidden") {
						res.writeHead(403, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: "上传令牌已过期" }));
						return;
					}
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(successPayload);
				});
			},
			async (baseUrl) => {
				// 1. 边界失败：前置同步报错，不发送 HTTP 请求
				const missingRes = await send(bridge, "upload_file", {
					sessionId,
					path: "artifacts/missing.bin",
					uploadUrl: `${baseUrl}/transfers/never`,
					uploadToken: "tok",
					maxBytes: 1024,
					jobId: makeJobId("up-missing"),
				});
				assert.equal(missingRes.ok, false);
				assert.match(missingRes.error, /文件不存在/);

				const dirRes = await send(bridge, "upload_file", {
					sessionId,
					path: "artifacts",
					uploadUrl: `${baseUrl}/transfers/never`,
					uploadToken: "tok",
					maxBytes: 1024,
					jobId: makeJobId("up-dir"),
				});
				assert.equal(dirRes.ok, false);
				assert.match(dirRes.error, /只能上传普通文件/);

				const tooBigRes = await send(bridge, "upload_file", {
					sessionId,
					path: "too-big.bin",
					uploadUrl: `${baseUrl}/transfers/never`,
					uploadToken: "tok",
					maxBytes: 32,
					jobId: makeJobId("up-big"),
				});
				assert.equal(tooBigRes.ok, false);
				assert.match(tooBigRes.error, /无法上传/);
				assert.equal(recorded.length, 0);

				// 2. 成功路径：相对路径上传并校验请求头、字节内容与重复 wait 幂等
				const okJobId = makeJobId("up-ok");
				const uploaded = expectOk<"upload_file">(
					await send(bridge, "upload_file", {
						sessionId,
						path: "artifacts/report.bin",
						uploadUrl: `${baseUrl}/transfers/t1`,
						uploadToken: "upload-secret-123",
						maxBytes: 1024,
						jobId: okJobId,
					}),
				);
				assert.equal(uploaded.kind, "upload");
				assert.equal(uploaded.status, "done");
				assert.equal(uploaded.isError, undefined);
				assert.equal(uploaded.output, successPayload);

				assert.equal(recorded.length, 1);
				const reqRecord = recorded[0];
				assert.ok(reqRecord);
				assert.equal(reqRecord.method, "PUT");
				assert.equal(reqRecord.url, "/transfers/t1");
				assert.equal(reqRecord.authorization, "Bearer upload-secret-123");
				assert.equal(reqRecord.contentLength, String(payload.length));
				assert.deepEqual(reqRecord.body, payload);

				const repeated = expectOk<"wait">(
					await send(bridge, "wait", { jobId: okJobId }),
				);
				assert.equal(repeated.status, "done");
				assert.equal(repeated.output, successPayload);

				// 3. HTTP 失败（403 JSON { error }）
				const forbiddenJobId = makeJobId("up-403");
				const forbidden = expectOk<"upload_file">(
					await send(bridge, "upload_file", {
						sessionId,
						path: "artifacts/report.bin",
						uploadUrl: `${baseUrl}/transfers/forbidden`,
						uploadToken: "expired-token",
						maxBytes: 1024,
						jobId: forbiddenJobId,
					}),
				);
				assert.equal(forbidden.kind, "upload");
				assert.equal(forbidden.status, "done");
				assert.equal(forbidden.isError, true);
				assert.equal(forbidden.output, "上传失败（HTTP 403）：上传令牌已过期");
			},
		);
	} finally {
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("upload_file 慢上传超时返回 running，后续 cancel 中止上传并结束任务", async () => {
	const dir = createTempDir();
	writeFileSync(join(dir, "slow.bin"), Buffer.alloc(1024, 0x42));

	let notifyStarted!: () => void;
	const requestStarted = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	let notifyAborted!: () => void;
	let abortedBeforeCancel = false;
	let cancelStarted = false;
	const requestAborted = new Promise<void>((resolve) => {
		notifyAborted = resolve;
	});

	const bridge = new Bridge("devtest", createMockPi(), 50);

	try {
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);

		await withHttpServer(
			(req, res) => {
				req.resume();
				notifyStarted();
				res.on("close", () => {
					if (!res.writableEnded) {
						if (!cancelStarted) {
							abortedBeforeCancel = true;
						}
						notifyAborted();
					}
				});
			},
			async (baseUrl) => {
				const jobId = makeJobId("up-slow");
				const running: JobResult = expectOk<"upload_file">(
					await send(bridge, "upload_file", {
						sessionId,
						path: "slow.bin",
						uploadUrl: `${baseUrl}/transfers/slow`,
						uploadToken: "slow-token",
						maxBytes: 10_000,
						jobId,
					}),
				);
				assert.equal(running.kind, "upload");
				assert.equal(running.status, "running");
				assert.equal(running.jobId, jobId);

				await requestStarted;
				assert.equal(abortedBeforeCancel, false);

				bridge.waitMs = 2_000;
				cancelStarted = true;
				const cancelled = expectOk<"cancel">(
					await send(bridge, "cancel", { jobId }),
				);
				assert.equal(cancelled.kind, "upload");
				assert.equal(cancelled.status, "done");
				assert.equal(cancelled.cancelled, true);

				const abortWait = new AbortController();
				const timedOut = await Promise.race([
					requestAborted.then(() => false),
					sleep(2_000, true, { signal: abortWait.signal }).catch(() => false),
				]);
				abortWait.abort();
				assert.equal(timedOut, false, "服务端未收到上传中止信号");
				assert.equal(bridge.jobs.get(jobId)?.finished, true);
				rmSync(join(dir, "slow.bin"));
			},
		);
	} finally {
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hasPendingWork 与 onIdle：短任务结束立即空闲；后台长任务需等 wait 取走最终结果才空闲", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bridge-idle-"));
	let finishSlowRun!: () => void;
	const slowRunGate = new Promise<void>((resolve) => {
		finishSlowRun = resolve;
	});
	const pi = createMockPi({
		bashExec: async (command, _cwd, { onData }) => {
			if (command === "fast") {
				onData(Buffer.from("ok\n"));
				return { exitCode: 0 };
			}
			await slowRunGate;
			onData(Buffer.from("slow-done\n"));
			return { exitCode: 0 };
		},
	});
	const bridge = new Bridge("dev1", pi, 30);
	let idleCount = 0;
	bridge.onIdle = () => {
		idleCount++;
	};

	try {
		assert.equal(bridge.hasPendingWork(), false);
		const { sessionId } = expectOk<"open_session">(
			await send(bridge, "open_session", { cwd: dir }),
		);
		assert.equal(bridge.hasPendingWork(), false);
		await new Promise<void>((resolve) => setImmediate(resolve));
		const idleAfterOpen = idleCount;

		// 1. 短任务在 waitMs 内完成并交付 done 结果，结束即空闲并异步触发 onIdle
		const fast = expectOk<"run">(
			await send(bridge, "run", {
				sessionId,
				command: "fast",
				jobId: makeJobId("fast"),
			}),
		);
		assert.equal(fast.status, "done");
		assert.equal(bridge.hasPendingWork(), false);
		// onIdle 必须延迟到请求返回值交回调用方之后触发，避免提前断开连接丢弃最后一个响应
		assert.equal(idleCount, idleAfterOpen);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(idleCount, idleAfterOpen + 1);

		// 2. 长任务超过 waitMs 返回 running：运行中与后台刚结束但未被 wait 取走前均保持忙碌
		const slowJobId = makeJobId("slow");
		const running = expectOk<"run">(
			await send(bridge, "run", {
				sessionId,
				command: "slow",
				jobId: slowJobId,
			}),
		);
		assert.equal(running.status, "running");
		assert.equal(bridge.hasPendingWork(), true);

		finishSlowRun();
		await bridge.jobs.get(slowJobId)?.done;
		assert.equal(bridge.jobs.get(slowJobId)?.finished, true);
		assert.equal(
			bridge.hasPendingWork(),
			true,
			"最终 done 结果未被 wait 取走前不应判定为空闲",
		);

		const idleBeforeWait = idleCount;
		const collected = expectOk<"wait">(
			await send(bridge, "wait", { jobId: slowJobId, waitMs: 0 }),
		);
		assert.equal(collected.status, "done");
		assert.match(collected.output, /slow-done/);
		assert.equal(bridge.hasPendingWork(), false);
		assert.equal(idleCount, idleBeforeWait);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(idleCount, idleBeforeWait + 1);

		// 3. 未被 wait 取走的任务随空闲会话一并清理后也应触发 onIdle
		const orphanJobId = makeJobId("orphan");
		let finishOrphan!: () => void;
		const orphanGate = new Promise<void>((resolve) => {
			finishOrphan = resolve;
		});
		const orphanBridge = new Bridge(
			"dev1",
			createMockPi({
				bashExec: async () => {
					await orphanGate;
					return { exitCode: 0 };
				},
			}),
			20,
		);
		let orphanIdle = 0;
		orphanBridge.onIdle = () => {
			orphanIdle++;
		};
		try {
			const { sessionId: orphanSid } = expectOk<"open_session">(
				await send(orphanBridge, "open_session", { cwd: dir }),
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			const orphanRunning = expectOk<"run">(
				await send(orphanBridge, "run", {
					sessionId: orphanSid,
					command: "orphan",
					jobId: orphanJobId,
				}),
			);
			assert.equal(orphanRunning.status, "running");
			finishOrphan();
			await orphanBridge.jobs.get(orphanJobId)?.done;
			assert.equal(orphanBridge.hasPendingWork(), true);
			const idleBeforeSweep = orphanIdle;
			const session = orphanBridge.sessions.get(orphanSid);
			assert.ok(session);
			session.lastUsed = Date.now() - 31 * 60_000;
			(orphanBridge as unknown as { sweep: () => void }).sweep();
			assert.equal(orphanBridge.hasPendingWork(), false);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(orphanIdle, idleBeforeSweep + 1);
		} finally {
			finishOrphan();
			await orphanBridge.shutdown();
		}
	} finally {
		finishSlowRun();
		await bridge.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});
