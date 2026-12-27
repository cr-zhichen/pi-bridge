import {
	CLOSE_INCOMPATIBLE,
	CLOSE_REPLACED,
	CLOSE_REVOKED,
	type ConnectParams,
	type DeviceInfo,
	FEATURES,
	PROTOCOL_VERSION,
	type ServerMessage,
	type Request as ServerRequest,
} from "../../server/src/protocol.ts";
import pkg from "../package.json" with { type: "json" };
import { type Bridge, log } from "./bridge.ts";
import { accountUrl, type Config } from "./config.ts";

const PING_INTERVAL_MS = 10_000;
/** 这么久没有收到任何消息，就认为连接已失效并重连。 */
const DEAD_AFTER_MS = 25_000;
/** 建立 WebSocket 连接的超时时间。 */
const CONNECT_TIMEOUT_MS = 15_000;
/** 已完成响应的缓存时间，需覆盖服务端 60 秒总超时。 */
const RESPONSE_CACHE_TTL_MS = 120_000;
const RETRY_DELAYS_MS = [
	300, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000,
];

export type SocketLike = Pick<
	WebSocket,
	"readyState" | "onopen" | "onmessage" | "onclose" | "send" | "close"
>;

export interface ConnectOptions {
	createSocket?: (url: URL) => SocketLike;
	checkDevices?: (
		config: Pick<Config, "server" | "token">,
	) => Promise<DeviceInfo[] | number | undefined>;
	pingIntervalMs?: number;
	deadAfterMs?: number;
	connectTimeoutMs?: number;
	responseCacheTtlMs?: number;
	retryDelaysMs?: number[];
	onAutoUpdate?: (enabled: boolean) => void;
}

interface RequestRecord {
	response?: string;
	cleanupTimer?: ReturnType<typeof setTimeout>;
}

/**
 * 保持与 Worker 的连接，断开后自动重连。
 * 密钥失效或同一设备在别处连接时调用 stop，不再重连。
 */
export function connect(
	config: Config,
	bridge: Pick<Bridge, "handle">,
	stop: () => void,
	options: ConnectOptions = {},
): () => void {
	const createSocket =
		options.createSocket ?? ((url: URL) => new WebSocket(url));
	const checkDevices = options.checkDevices ?? fetchDevices;
	const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
	const deadAfterMs = options.deadAfterMs ?? DEAD_AFTER_MS;
	const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
	const responseCacheTtlMs =
		options.responseCacheTtlMs ?? RESPONSE_CACHE_TTL_MS;
	const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;

	let retries = 0;
	let disposed = false;
	let activeWs: SocketLike | undefined;
	let currentWs: SocketLike | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let connectTimer: ReturnType<typeof setTimeout> | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	const records = new Map<string, RequestRecord>();

	const sendIfOpen = (payload: string) => {
		if (activeWs?.readyState === WebSocket.OPEN) {
			try {
				activeWs.send(payload);
			} catch {
				// 连接刚断开，响应已缓存在 records 中，重连后服务端重发时会命中缓存
			}
		}
	};

	const handleRequest = async (request: ServerRequest) => {
		const existing = records.get(request.id);
		if (existing) {
			if (existing.response !== undefined) {
				sendIfOpen(existing.response);
			}
			return;
		}
		const record: RequestRecord = {};
		records.set(request.id, record);
		const response = await bridge.handle(request);
		if (disposed) {
			records.delete(request.id);
			return;
		}
		const payload = JSON.stringify(response);
		record.response = payload;
		record.cleanupTimer = setTimeout(() => {
			records.delete(request.id);
		}, responseCacheTtlMs);
		sendIfOpen(payload);
	};

	const scheduleRetry = () => {
		if (disposed) {
			return;
		}
		const delayMs =
			retryDelaysMs[Math.min(retries, retryDelaysMs.length - 1)] ?? 60_000;
		retries++;
		const label = delayMs < 1_000 ? `${delayMs} 毫秒` : `${delayMs / 1_000} 秒`;
		log(`${label}后重新连接`);
		retryTimer = setTimeout(open, delayMs);
	};

	const open = () => {
		if (disposed) {
			return;
		}
		const ws = createSocket(connectUrl(config));
		currentWs = ws;
		let opened = false;
		let lastMessage = Date.now();
		let closed = false;

		const onClosed = (code: number, reason: string) => {
			if (closed || disposed) {
				return;
			}
			closed = true;
			clearTimeout(connectTimer);
			connectTimer = undefined;
			clearInterval(heartbeat);
			heartbeat = undefined;
			if (activeWs === ws) {
				activeWs = undefined;
			}
			if (code === CLOSE_REPLACED) {
				log(
					"这台电脑已在其他地方连接（例如另一个 pi-bridge 进程），当前进程退出",
				);
				dispose();
				stop();
			} else if (code === CLOSE_REVOKED) {
				log(`密钥已被吊销或用户已被禁用。${relogin(config)}`);
				dispose();
				stop();
			} else if (code === CLOSE_INCOMPATIBLE) {
				log(
					Number(reason) > PROTOCOL_VERSION
						? "pi-bridge 版本过旧，无法连接服务。运行 pi-bridge update 更新"
						: "服务端版本过旧，无法连接。请联系管理员更新服务端",
				);
				dispose();
				stop();
			} else if (!opened) {
				void checkHandshakeFailure();
			} else {
				log("连接已断开");
				scheduleRetry();
			}
		};

		const checkHandshakeFailure = async () => {
			const devices = await checkDevices(config);
			if (disposed) {
				return;
			}
			if (devices === 401 || devices === 403) {
				log(
					devices === 401
						? `密钥无效、已被吊销或用户已被禁用。${relogin(config)}`
						: `这个密钥不能用来连接电脑。${relogin(config)}`,
				);
				dispose();
				stop();
				return;
			}
			log(
				devices === undefined
					? "无法连接到服务，请检查网络"
					: "服务暂时不可用，稍后会自动重试",
			);
			scheduleRetry();
		};

		ws.onopen = () => {
			if (disposed || closed) {
				return;
			}
			clearTimeout(connectTimer);
			connectTimer = undefined;
			opened = true;
			retries = 0;
			activeWs = ws;
			lastMessage = Date.now();
			log(`已连接到 ${config.server}，电脑名称：${config.deviceName}`);
			heartbeat = setInterval(() => {
				if (Date.now() - lastMessage > deadAfterMs) {
					ws.close();
					onClosed(1006, "");
					return;
				}
				ws.send("ping");
			}, pingIntervalMs);
		};
		ws.onmessage = (event) => {
			lastMessage = Date.now();
			if (event.data === "pong") {
				return;
			}
			const message = JSON.parse(String(event.data)) as ServerMessage;
			if (message.type === "auto_update") {
				options.onAutoUpdate?.(message.enabled);
				return;
			}
			void handleRequest(message);
		};
		ws.onclose = (event) => onClosed(event.code, event.reason);
		connectTimer = setTimeout(() => {
			if (!opened && !closed && !disposed) {
				ws.close();
				onClosed(1006, "");
			}
		}, connectTimeoutMs);
	};

	const dispose = () => {
		if (disposed) {
			return;
		}
		disposed = true;
		clearTimeout(connectTimer);
		connectTimer = undefined;
		clearInterval(heartbeat);
		clearTimeout(retryTimer);
		for (const record of records.values()) {
			clearTimeout(record.cleanupTimer);
		}
		records.clear();
		activeWs = undefined;
		currentWs?.close();
		currentWs = undefined;
	};

	open();
	return dispose;
}

function relogin(config: Config): string {
	return `请在 ${accountUrl(config.server)} 重新添加这台电脑，用生成的命令登录`;
}

/** 该用户的电脑列表；请求失败时返回 HTTP 状态码，网络不通时返回 undefined。 */
export async function fetchDevices(
	config: Pick<Config, "server" | "token">,
): Promise<DeviceInfo[] | number | undefined> {
	try {
		const response = await fetch(`${config.server}/${config.token}/devices`);
		if (response.status !== 200) {
			await response.body?.cancel();
			return response.status;
		}
		return (await response.json()) as DeviceInfo[];
	} catch {
		return undefined;
	}
}

/** 设置本机在服务端的自动更新开关；请求失败返回 HTTP 状态码，网络不通返回 undefined。 */
export async function setAutoUpdate(
	config: Config,
	enabled: boolean,
): Promise<true | number | undefined> {
	try {
		const response = await fetch(
			`${config.server}/${config.token}/auto-update`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					deviceId: config.deviceId,
					name: config.deviceName,
					platform: process.platform,
					version: pkg.version,
					enabled,
				}),
			},
		);
		await response.body?.cancel();
		return response.status === 200 ? true : response.status;
	} catch {
		return undefined;
	}
}

export function connectUrl(config: Config): URL {
	const url = new URL(`${config.server}/${config.token}/connect`);
	url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
	const params: ConnectParams = {
		protocol: String(PROTOCOL_VERSION),
		device: config.deviceId,
		name: config.deviceName,
		platform: process.platform,
		version: pkg.version,
		features: FEATURES.join(","),
	};
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined) {
			url.searchParams.set(key, value);
		}
	}
	return url;
}
