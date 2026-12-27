import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Response, ServerMessage } from "../../server/src/protocol.ts";
import type { Config } from "./config.ts";
import { connect, connectUrl, type SocketLike } from "./connection.ts";

const CONFIG: Config = {
	server: "https://bridge.example.com",
	token: "tok123",
	deviceId: "dev12345678",
	deviceName: "mac",
};

class FakeSocket implements SocketLike {
	readyState: number = WebSocket.CONNECTING;
	onopen: SocketLike["onopen"] = null;
	onmessage: SocketLike["onmessage"] = null;
	onclose: SocketLike["onclose"] = null;
	sent: string[] = [];
	closed = false;

	open(): void {
		this.readyState = WebSocket.OPEN;
		this.onopen?.call(this as unknown as WebSocket, new Event("open"));
	}

	receive(message: string | ServerMessage): void {
		const data =
			typeof message === "string" ? message : JSON.stringify(message);
		this.onmessage?.call(
			this as unknown as WebSocket,
			{ data } as MessageEvent,
		);
	}

	drop(code = 1006, reason = ""): void {
		this.readyState = WebSocket.CLOSED;
		this.onclose?.call(
			this as unknown as WebSocket,
			{ code, reason } as CloseEvent,
		);
	}

	send(data: string): void {
		if (this.readyState !== WebSocket.OPEN) {
			throw new Error("socket not open");
		}
		this.sent.push(data);
	}

	close(): void {
		this.closed = true;
		this.readyState = WebSocket.CLOSED;
	}
}

function makeRequest(id: string): ServerMessage {
	return {
		type: "request",
		id,
		op: "wait",
		params: { jobId: "dev12345678.job1" },
	};
}

function makeResponse(id: string, output: string): Response {
	return {
		type: "response",
		id,
		ok: true,
		result: {
			jobId: "dev12345678.job1",
			kind: "run",
			status: "done",
			output,
			elapsedMs: 10,
		},
	};
}

test("connectUrl 携带 features=dedup,upload_file,auto_update", () => {
	const url = connectUrl(CONFIG);
	assert.equal(url.protocol, "wss:");
	assert.equal(
		url.searchParams.get("features"),
		"dedup,upload_file,auto_update",
	);
	assert.equal(url.searchParams.get("device"), CONFIG.deviceId);
});

test("收到 auto_update 事件时调用 onAutoUpdate 而不转发给 bridge.handle", async () => {
	const sockets: FakeSocket[] = [];
	const toggled: boolean[] = [];
	let handleCalls = 0;

	const dispose = connect(
		CONFIG,
		{
			handle: async (req) => {
				handleCalls++;
				return makeResponse(req.id, "");
			},
		},
		() => {},
		{
			createSocket: () => {
				const ws = new FakeSocket();
				sockets.push(ws);
				return ws;
			},
			checkDevices: async () => [],
			onAutoUpdate: (enabled) => {
				toggled.push(enabled);
			},
			pingIntervalMs: 60_000,
			deadAfterMs: 120_000,
		},
	);

	try {
		const ws = sockets[0];
		assert.ok(ws);
		ws.open();
		ws.receive({ type: "auto_update", enabled: true });
		ws.receive({ type: "auto_update", enabled: false });
		await sleep(10);
		assert.deepEqual(toggled, [true, false]);
		assert.equal(handleCalls, 0);
	} finally {
		dispose();
	}
});

test("请求执行途中断线重连后收到重发，不重复执行并把结果发往新连接", async () => {
	const sockets: FakeSocket[] = [];
	let handleCalls = 0;
	let finishHandle!: (res: Response) => void;
	const bridge = {
		handle: () => {
			handleCalls++;
			return new Promise<Response>((resolve) => {
				finishHandle = resolve;
			});
		},
	};

	const dispose = connect(CONFIG, bridge, () => {}, {
		createSocket: () => {
			const ws = new FakeSocket();
			sockets.push(ws);
			return ws;
		},
		checkDevices: async () => [],
		retryDelaysMs: [10],
		pingIntervalMs: 60_000,
		deadAfterMs: 120_000,
	});

	try {
		const ws1 = sockets[0];
		assert.ok(ws1);
		ws1.open();
		ws1.receive(makeRequest("req-1"));
		assert.equal(handleCalls, 1);

		// 断线并等重连建立 ws2
		ws1.drop(1006);
		await sleep(30);
		const ws2 = sockets[1];
		assert.ok(ws2);
		ws2.open();

		// 服务端重发同一个 request.id，仍在执行中，不应再次调用 bridge.handle
		ws2.receive(makeRequest("req-1"));
		assert.equal(handleCalls, 1);

		// 原请求完成，响应发往 ws2
		const expected = makeResponse("req-1", "done-output");
		finishHandle(expected);
		await sleep(10);

		assert.deepEqual(ws1.sent, []);
		assert.deepEqual(ws2.sent, [JSON.stringify(expected)]);
	} finally {
		dispose();
	}
});

test("请求在断线期间完成后，重连收到重发直接返回缓存响应", async () => {
	const sockets: FakeSocket[] = [];
	let handleCalls = 0;
	let finishHandle!: (res: Response) => void;
	const bridge = {
		handle: () => {
			handleCalls++;
			return new Promise<Response>((resolve) => {
				finishHandle = resolve;
			});
		},
	};

	const dispose = connect(CONFIG, bridge, () => {}, {
		createSocket: () => {
			const ws = new FakeSocket();
			sockets.push(ws);
			return ws;
		},
		checkDevices: async () => [],
		retryDelaysMs: [20],
		pingIntervalMs: 60_000,
		deadAfterMs: 120_000,
	});

	try {
		const ws1 = sockets[0];
		assert.ok(ws1);
		ws1.open();
		ws1.receive(makeRequest("req-2"));

		// 连接先断开，随后请求在离线期间完成
		ws1.drop(1006);
		const expected = makeResponse("req-2", "cached-output");
		finishHandle(expected);
		await sleep(5);
		assert.deepEqual(ws1.sent, []);

		// 重连后服务端重发同 request.id，直接命中缓存返回
		await sleep(30);
		const ws2 = sockets[1];
		assert.ok(ws2);
		ws2.open();
		ws2.receive(makeRequest("req-2"));
		await sleep(5);

		assert.equal(handleCalls, 1);
		assert.deepEqual(ws2.sent, [JSON.stringify(expected)]);
	} finally {
		dispose();
	}
});

test("正常断线直接重连不查 devices；握手失败查 devices 且 401 停止重连", async () => {
	const sockets: FakeSocket[] = [];
	let deviceChecks = 0;
	let stopped = false;

	const dispose = connect(
		CONFIG,
		{ handle: async (req) => makeResponse(req.id, "") },
		() => {
			stopped = true;
		},
		{
			createSocket: () => {
				const ws = new FakeSocket();
				sockets.push(ws);
				return ws;
			},
			checkDevices: async () => {
				deviceChecks++;
				return 401;
			},
			retryDelaysMs: [10],
			pingIntervalMs: 60_000,
			deadAfterMs: 120_000,
		},
	);

	try {
		// ws1 正常建立后断开，应直接重连而不调用 checkDevices
		const ws1 = sockets[0];
		assert.ok(ws1);
		ws1.open();
		ws1.drop(1006);
		await sleep(30);
		assert.equal(deviceChecks, 0);
		assert.equal(sockets.length, 2);

		// ws2 握手阶段直接关闭，应调用 checkDevices 并在收到 401 后停止
		const ws2 = sockets[1];
		assert.ok(ws2);
		ws2.drop(1006);
		await sleep(20);
		assert.equal(deviceChecks, 1);
		assert.equal(stopped, true);
		assert.equal(sockets.length, 2);
	} finally {
		dispose();
	}
});

test("心跳超时后主动关闭连接并触发重连", async () => {
	const sockets: FakeSocket[] = [];

	const dispose = connect(
		CONFIG,
		{ handle: async (req) => makeResponse(req.id, "") },
		() => {},
		{
			createSocket: () => {
				const ws = new FakeSocket();
				sockets.push(ws);
				return ws;
			},
			checkDevices: async () => [],
			retryDelaysMs: [10],
			pingIntervalMs: 15,
			deadAfterMs: 25,
		},
	);

	try {
		const ws1 = sockets[0];
		assert.ok(ws1);
		ws1.open();

		// 不回复 pong，等待超过 deadAfterMs
		await sleep(60);
		assert.equal(ws1.closed, true);
		assert.ok(ws1.sent.includes("ping"));
		assert.ok(sockets.length >= 2);
	} finally {
		dispose();
	}
});

test("WebSocket 握手超时后自动关闭、检查设备并退避重连，正常打开后不误触发", async () => {
	const sockets: FakeSocket[] = [];
	let deviceChecks = 0;
	let resolveSecondSocket!: (ws: FakeSocket) => void;
	const secondSocketReady = new Promise<FakeSocket>((resolve) => {
		resolveSecondSocket = resolve;
	});

	const dispose = connect(
		CONFIG,
		{ handle: async (req) => makeResponse(req.id, "") },
		() => {},
		{
			createSocket: () => {
				const ws = new FakeSocket();
				sockets.push(ws);
				if (sockets.length === 2) {
					resolveSecondSocket(ws);
				}
				return ws;
			},
			checkDevices: async () => {
				deviceChecks++;
				return undefined;
			},
			connectTimeoutMs: 30,
			retryDelaysMs: [15],
			pingIntervalMs: 60_000,
			deadAfterMs: 120_000,
		},
	);

	try {
		const ws1 = sockets[0];
		assert.ok(ws1);
		assert.equal(ws1.readyState, WebSocket.CONNECTING);

		// ws1 保持 CONNECTING 不触发 onopen / onclose，超时后应关闭并重连建立 ws2
		const ws2 = await secondSocketReady;
		assert.equal(ws1.closed, true);
		assert.equal(deviceChecks, 1);
		assert.equal(sockets.length, 2);

		// ws2 正常打开后，等待超过 connectTimeoutMs 不应被误关闭或再次检查/重连
		ws2.open();
		await sleep(80);
		assert.equal(ws2.closed, false);
		assert.equal(ws2.readyState, WebSocket.OPEN);
		assert.equal(deviceChecks, 1);
		assert.equal(sockets.length, 2);
	} finally {
		dispose();
	}
});

test("WebSocket 握手超时后检查设备返回 401 时停止重连", async () => {
	const sockets: FakeSocket[] = [];
	let deviceChecks = 0;
	let resolveStopped!: () => void;
	const stopped = new Promise<void>((resolve) => {
		resolveStopped = resolve;
	});

	const dispose = connect(
		CONFIG,
		{ handle: async (req) => makeResponse(req.id, "") },
		() => {
			resolveStopped();
		},
		{
			createSocket: () => {
				const ws = new FakeSocket();
				sockets.push(ws);
				return ws;
			},
			checkDevices: async () => {
				deviceChecks++;
				return 401;
			},
			connectTimeoutMs: 25,
			retryDelaysMs: [10],
			pingIntervalMs: 60_000,
			deadAfterMs: 120_000,
		},
	);

	try {
		const ws1 = sockets[0];
		assert.ok(ws1);
		await stopped;
		assert.equal(ws1.closed, true);
		assert.equal(deviceChecks, 1);
		await sleep(30);
		assert.equal(sockets.length, 1);
	} finally {
		dispose();
	}
});
