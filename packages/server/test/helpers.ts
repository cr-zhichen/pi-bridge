import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createTestHarness,
	type TestHarness,
	type WorkerHandle,
} from "wrangler";
import {
	type DeviceMessage,
	PROTOCOL_VERSION,
	type ServerEvent,
	type ServerMessage,
	type Request as ServerRequest,
} from "../src/protocol.ts";

export const ORIGIN = "https://bridge.test";
export const ADMIN_KEY = "test-admin-key-0123456789abcdef";

const SERVER_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

export interface TestServer {
	server: TestHarness;
	worker: WorkerHandle;
	mockEmail?: WorkerHandle;
	close: () => Promise<void>;
}

export async function startTestServer(options?: {
	allowRegistration?: boolean;
	emailFrom?: string;
	mockEmail?: boolean;
}): Promise<TestServer> {
	const vars: Record<string, string> = {};
	if (options?.allowRegistration !== undefined) {
		vars.ALLOW_REGISTRATION = options.allowRegistration ? "true" : "false";
	}
	if (options?.emailFrom !== undefined) {
		vars.EMAIL_FROM = options.emailFrom;
	}

	const workers: Parameters<typeof createTestHarness>[0]["workers"] = [
		{
			configPath: "./wrangler.jsonc",
			secrets: { ADMIN_KEY },
			vars,
			...(options?.mockEmail
				? { bindingOverrides: { EMAIL: "mock-email" } }
				: {}),
		},
	];
	if (options?.mockEmail) {
		workers.push({
			config: {
				name: "mock-email",
				compatibility_date: "2026-11-17",
				main: "./test/mock-email-worker.ts",
			},
		});
	}

	const server = createTestHarness({ root: SERVER_ROOT, workers });
	await server.listen();
	const worker = server.getWorker();
	const mockEmail = options?.mockEmail
		? server.getWorker("mock-email")
		: undefined;
	return {
		server,
		worker,
		mockEmail,
		close: () => server.close(),
	};
}

export function adminFetch(
	worker: WorkerHandle,
	pathname: string,
	options?: {
		method?: string;
		body?: unknown;
		adminKey?: string | null;
		ip?: string;
	},
): Promise<Response> {
	const headers = new Headers();
	if (options?.adminKey !== null) {
		headers.set("Authorization", `Bearer ${options?.adminKey ?? ADMIN_KEY}`);
	}
	if (options?.ip) {
		headers.set("CF-Connecting-IP", options.ip);
	}
	const method =
		options?.method ?? (options?.body !== undefined ? "POST" : "GET");
	if (options?.body !== undefined) {
		headers.set("Content-Type", "application/json");
	}
	return worker.fetch(`${ORIGIN}${pathname}`, {
		method,
		headers,
		body:
			options?.body !== undefined ? JSON.stringify(options.body) : undefined,
	}) as unknown as Promise<Response>;
}

export function apiFetch(
	worker: WorkerHandle,
	pathname: string,
	options?: {
		method?: string;
		body?: unknown;
		cookie?: string;
		ip?: string;
		origin?: string | null;
	},
): Promise<Response> {
	const headers = new Headers();
	const method =
		options?.method ?? (options?.body !== undefined ? "POST" : "GET");
	if (method === "POST" && options?.origin !== null) {
		headers.set("Origin", options?.origin ?? ORIGIN);
	}
	if (options?.body !== undefined) {
		headers.set("Content-Type", "application/json");
	}
	if (options?.cookie) {
		headers.set("Cookie", options.cookie);
	}
	if (options?.ip) {
		headers.set("CF-Connecting-IP", options.ip);
	}
	return worker.fetch(`${ORIGIN}${pathname}`, {
		method,
		headers,
		body:
			options?.body !== undefined ? JSON.stringify(options.body) : undefined,
	}) as unknown as Promise<Response>;
}

export interface CreatedUser {
	user: {
		id: string;
		username: string;
		email: string | null;
		disabled: boolean;
		mustChangePassword: boolean;
	};
	password: string;
}

export async function createUser(
	worker: WorkerHandle,
	username: string,
	email?: string,
): Promise<CreatedUser> {
	const res = await adminFetch(worker, "/admin/api/users", {
		body: email !== undefined ? { username, email } : { username },
	});
	assert.equal(res.status, 200, `创建用户 ${username} 失败`);
	return (await res.json()) as CreatedUser;
}

export async function loginUser(
	worker: WorkerHandle,
	identifier: string,
	password: string,
	ip?: string,
): Promise<{
	status: number;
	cookie: string | null;
	body: Record<string, unknown>;
}> {
	const res = await apiFetch(worker, "/api/login", {
		body: { identifier, password },
		ip,
	});
	const setCookie = res.headers.get("Set-Cookie");
	const cookie = setCookie ? (setCookie.split(";")[0] ?? null) : null;
	const body = (await res.json()) as Record<string, unknown>;
	return { status: res.status, cookie, body };
}

export async function createActiveUser(
	worker: WorkerHandle,
	username: string,
	options?: { email?: string; password?: string },
): Promise<{
	user: CreatedUser["user"];
	cookie: string;
	password: string;
}> {
	const created = await createUser(worker, username, options?.email);
	const login = await loginUser(worker, username, created.password);
	assert.equal(login.status, 200);
	assert.ok(login.cookie);
	const nextPassword = options?.password ?? `pass-${username}-1234`;
	const changeRes = await apiFetch(worker, "/api/me/password", {
		cookie: login.cookie,
		body: { current: created.password, next: nextPassword },
	});
	assert.equal(changeRes.status, 200);
	return {
		user: { ...created.user, mustChangePassword: false },
		cookie: login.cookie,
		password: nextPassword,
	};
}

export interface CreatedKey {
	key: {
		id: string;
		name: string;
		scopes: string[];
	};
	token: string;
}

export async function createKey(
	worker: WorkerHandle,
	cookie: string,
	payload:
		| { type: "device"; name: string }
		| {
				type: "connector";
				name: string;
				accessMode: "all" | "selected";
				deviceIds?: string[];
		  },
): Promise<CreatedKey> {
	const res = await apiFetch(worker, "/api/me/keys", {
		cookie,
		body: payload,
	});
	assert.equal(res.status, 200, `创建密钥 ${payload.name} 失败`);
	return (await res.json()) as CreatedKey;
}

export interface McpToolResult {
	content: Array<
		| { type: "text"; text: string }
		| { type: "image"; data: string; mimeType: string }
	>;
	isError?: boolean;
}

export async function callMcpTool(
	worker: WorkerHandle,
	connectorToken: string,
	name: string,
	args: Record<string, unknown> = {},
): Promise<McpToolResult> {
	const res = (await worker.fetch(`${ORIGIN}/${connectorToken}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	})) as unknown as Response;
	assert.equal(res.status, 200, `MCP 工具 ${name} 返回异常状态 ${res.status}`);
	const contentType = res.headers.get("content-type") ?? "";
	const raw = await res.text();
	let payload: { result?: McpToolResult; error?: { message?: string } };
	if (contentType.includes("text/event-stream")) {
		const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
		assert.ok(dataLine, `SSE 响应缺少 data 行: ${raw}`);
		payload = JSON.parse(dataLine.slice(6)) as typeof payload;
	} else {
		payload = JSON.parse(raw) as typeof payload;
	}
	assert.ok(
		payload.result,
		`MCP 调用返回错误: ${JSON.stringify(payload.error)}`,
	);
	return payload.result;
}

export function mcpText(result: McpToolResult): string {
	return result.content
		.filter(
			(item): item is { type: "text"; text: string } => item.type === "text",
		)
		.map((item) => item.text)
		.join("\n");
}

interface MiniflareSocket {
	accept(): void;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(
		type: "message",
		listener: (event: { data: unknown }) => void,
	): void;
	addEventListener(
		type: "close",
		listener: (event: { code: number; reason: string }) => void,
	): void;
}

export interface CloseInfo {
	code: number;
	reason: string;
}

export class DeviceClient {
	readonly ws: MiniflareSocket;
	private readonly queue: ServerMessage[] = [];
	private readonly waiters: Array<(msg: ServerMessage) => void> = [];
	private closedInfo: CloseInfo | null = null;
	private readonly closeWaiters: Array<(info: CloseInfo) => void> = [];

	constructor(ws: MiniflareSocket) {
		this.ws = ws;
		ws.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			const parsed = JSON.parse(event.data) as ServerMessage;
			const waiter = this.waiters.shift();
			if (waiter) {
				waiter(parsed);
			} else {
				this.queue.push(parsed);
			}
		});
		ws.addEventListener("close", (event) => {
			const info = { code: event.code, reason: event.reason };
			this.closedInfo = info;
			for (const waiter of this.closeWaiters.splice(0)) {
				waiter(info);
			}
		});
		ws.accept();
	}

	nextMessage(timeoutMs = 5_000): Promise<ServerMessage> {
		const queued = this.queue.shift();
		if (queued) {
			return Promise.resolve(queued);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.waiters.indexOf(onMessage);
				if (idx >= 0) this.waiters.splice(idx, 1);
				reject(new Error(`等待设备消息超时（${timeoutMs}ms）`));
			}, timeoutMs);
			const onMessage = (msg: ServerMessage) => {
				clearTimeout(timer);
				resolve(msg);
			};
			this.waiters.push(onMessage);
		});
	}

	async nextRequest(timeoutMs = 5_000): Promise<ServerRequest> {
		const msg = await this.nextMessage(timeoutMs);
		assert.equal(
			msg.type,
			"request",
			`预期收到 request，实际收到: ${JSON.stringify(msg)}`,
		);
		return msg;
	}

	async nextEvent(timeoutMs = 5_000): Promise<ServerEvent> {
		const msg = await this.nextMessage(timeoutMs);
		assert.equal(
			msg.type,
			"auto_update",
			`预期收到服务端事件，实际收到: ${JSON.stringify(msg)}`,
		);
		return msg;
	}

	async expectNoRequest(waitMs = 150): Promise<void> {
		await sleep(waitMs);
		assert.equal(
			this.queue.length,
			0,
			`预期设备不收到请求，但收到: ${JSON.stringify(this.queue)}`,
		);
	}

	respond(id: string, result: unknown): void {
		const message: DeviceMessage = {
			type: "response",
			id,
			ok: true,
			result: result as Extract<DeviceMessage, { ok: true }>["result"],
		};
		this.ws.send(JSON.stringify(message));
	}

	respondError(id: string, error: string): void {
		const message: DeviceMessage = {
			type: "response",
			id,
			ok: false,
			error,
		};
		this.ws.send(JSON.stringify(message));
	}

	waitForClose(timeoutMs = 15_000): Promise<CloseInfo> {
		if (this.closedInfo) {
			return Promise.resolve(this.closedInfo);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.closeWaiters.indexOf(onClose);
				if (idx >= 0) this.closeWaiters.splice(idx, 1);
				reject(new Error(`等待设备连接关闭超时（${timeoutMs}ms）`));
			}, timeoutMs);
			const onClose = (info: CloseInfo) => {
				clearTimeout(timer);
				resolve(info);
			};
			this.closeWaiters.push(onClose);
		});
	}

	close(code = 1000, reason = "bye"): void {
		try {
			this.ws.close(code, reason);
		} catch {
			// 连接已关闭时忽略
		}
	}
}

export interface ConnectDeviceOptions {
	device: string;
	name?: string;
	platform?: string;
	version?: string;
	protocol?: string | number;
	features?: string;
}

export async function connectDeviceRaw(
	worker: WorkerHandle,
	deviceToken: string,
	options: ConnectDeviceOptions,
): Promise<Response & { webSocket?: MiniflareSocket }> {
	const url = new URL(`${ORIGIN}/${deviceToken}/connect`);
	url.searchParams.set(
		"protocol",
		String(options.protocol ?? PROTOCOL_VERSION),
	);
	url.searchParams.set("device", options.device);
	url.searchParams.set("name", options.name ?? options.device);
	url.searchParams.set("platform", options.platform ?? "darwin");
	url.searchParams.set("version", options.version ?? "0.14.0");
	if (options.features !== undefined) {
		url.searchParams.set("features", options.features);
	}
	return (await worker.fetch(url.href, {
		headers: { Upgrade: "websocket" },
	})) as unknown as Response & { webSocket?: MiniflareSocket };
}

export async function connectDevice(
	worker: WorkerHandle,
	deviceToken: string,
	options: ConnectDeviceOptions,
): Promise<DeviceClient> {
	const res = await connectDeviceRaw(worker, deviceToken, options);
	assert.equal(res.status, 101, `WebSocket 握手失败: ${res.status}`);
	assert.ok(res.webSocket, "响应未附带 webSocket");
	return new DeviceClient(res.webSocket);
}

export async function waitUntil(
	predicate: () => Promise<boolean>,
	timeoutMs = 5_000,
	intervalMs = 30,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await sleep(intervalMs);
	}
	assert.fail(`等待条件成立超时（${timeoutMs}ms）`);
}
