import { DurableObject } from "cloudflare:workers";
import {
	CLOSE_INCOMPATIBLE,
	CLOSE_REPLACED,
	CLOSE_REVOKED,
	type DeviceInfo,
	type DeviceMessage,
	deviceIdOf,
	FEATURES,
	type Feature,
	type JobResult,
	type OpName,
	type Ops,
	PROTOCOL_VERSION,
} from "./protocol.ts";
import { randomId } from "./stubs.ts";

export type Result<T> = { ok: true; result: T } | { ok: false; error: string };

export interface DeviceAccess {
	mode: "all" | "selected";
	deviceIds: string[];
}

export const ALL_DEVICES: DeviceAccess = { mode: "all", deviceIds: [] };

type AccessRow = {
	id: string;
	mode: DeviceAccess["mode"] | "revoked";
	device_ids: string;
};

function toDeviceAccess(row: AccessRow): DeviceAccess | null {
	return row.mode === "revoked"
		? null
		: { mode: row.mode, deviceIds: JSON.parse(row.device_ids) as string[] };
}

const RECONNECT_TIMEOUT_MS = 10_000;
/** 转发的操作都由 CLI 限时返回；超过这个时间说明设备没有响应。 */
const REQUEST_TIMEOUT_MS = 60_000;
const DEVICE_NOT_ALLOWED =
	"此连接器无权访问这台电脑，请在账号页修改允许访问的电脑。";
const KNOWN_FEATURES = new Set<string>(FEATURES);
const FEATURES_TAG_PREFIX = "features:";

interface Pending {
	deviceId: string;
	connectorId: string;
	ws: WebSocket | undefined;
	payload: string;
	/** 原连接支持按 request.id 去重时，断线后才允许在宽限期内重发。 */
	canResend: boolean;
	resolve: (result: Result<unknown>) => void;
	timer: ReturnType<typeof setTimeout>;
	disconnectTimer?: ReturnType<typeof setTimeout>;
	/** 连接中断或超时时返回的错误。 */
	lostError: string;
}

type DeviceRow = {
	id: string;
	name: string;
	platform: string;
	version: string;
	last_seen: number;
	key_id: string | null;
	delegation_enabled: number;
	auto_update_enabled: number;
};

function keyTag(keyId: string): string {
	return `key:${keyId}`;
}

function parseFeatures(raw: string | null): Feature[] {
	if (!raw) return [];
	const seen = new Set<Feature>();
	for (const part of raw.split(",")) {
		const name = part.trim();
		if (KNOWN_FEATURES.has(name)) {
			seen.add(name as Feature);
		}
	}
	return [...seen];
}

function featuresTag(features: Feature[]): string | undefined {
	return features.length > 0
		? `${FEATURES_TAG_PREFIX}${features.join(",")}`
		: undefined;
}

/**
 * 每个用户一个实例：保持该用户各设备的 WebSocket 连接，
 * 把 MCP 工具调用转发到会话 ID 或任务 ID 对应的设备。
 */
export class UserHub extends DurableObject<Env> {
	sql = this.ctx.storage.sql;
	pending = new Map<string, Pending>();
	private reconnectWaiters = new Map<string, Set<(ws: WebSocket) => void>>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS devices (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			platform TEXT NOT NULL,
			version TEXT NOT NULL,
			last_seen INTEGER NOT NULL,
			delegation_enabled INTEGER NOT NULL DEFAULT 0,
			auto_update_enabled INTEGER NOT NULL DEFAULT 0
		)`);
		// 设备最近一次连接用的密钥，账号页据此显示每台电脑用的是哪个密钥
		const columns = this.sql
			.exec<{ name: string }>("PRAGMA table_info(devices)")
			.toArray();
		if (!columns.some((column) => column.name === "key_id")) {
			this.sql.exec("ALTER TABLE devices ADD COLUMN key_id TEXT");
		}
		if (!columns.some((column) => column.name === "delegation_enabled")) {
			this.sql.exec(
				"ALTER TABLE devices ADD COLUMN delegation_enabled INTEGER NOT NULL DEFAULT 0",
			);
		}
		if (!columns.some((column) => column.name === "auto_update_enabled")) {
			this.sql.exec(
				"ALTER TABLE devices ADD COLUMN auto_update_enabled INTEGER NOT NULL DEFAULT 0",
			);
		}
		this.sql.exec(`CREATE TABLE IF NOT EXISTS connector_access (
			id TEXT PRIMARY KEY,
			device_ids TEXT NOT NULL,
			mode TEXT NOT NULL DEFAULT 'selected'
		)`);
		const accessColumns = this.sql
			.exec<{ name: string }>("PRAGMA table_info(connector_access)")
			.toArray();
		if (!accessColumns.some((column) => column.name === "mode")) {
			this.sql.exec(
				"ALTER TABLE connector_access ADD COLUMN mode TEXT NOT NULL DEFAULT 'selected'",
			);
		}
		// CLI 的心跳由运行时直接回复，不唤醒休眠的实例
		this.ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);
	}

	/** CLI 的 WebSocket 连接。查询参数 key 是 Worker 鉴权后填入的密钥 ID。 */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket") {
			return new Response("需要 WebSocket 连接", { status: 426 });
		}
		const query = new URL(request.url).searchParams;
		if (query.get("protocol") !== String(PROTOCOL_VERSION)) {
			const { 0: client, 1: server } = new WebSocketPair();
			server.accept();
			server.close(CLOSE_INCOMPATIBLE, String(PROTOCOL_VERSION));
			return new Response(null, { status: 101, webSocket: client });
		}
		const id = query.get("device") ?? "";
		if (!/^[a-z0-9]{8,32}$/.test(id)) {
			return new Response("设备 ID 无效", { status: 400 });
		}

		for (const old of this.ctx.getWebSockets(id)) {
			old.close(CLOSE_REPLACED, "replaced");
		}
		const keyId = query.get("key") ?? "";
		const previous = this.sql
			.exec<{ key_id: string | null }>(
				"SELECT key_id FROM devices WHERE id = ?",
				id,
			)
			.toArray()[0];
		// 设备 ID 由 CLI 提交，另一把密钥连接同一个 ID 时须重新授权。
		if (previous && previous.key_id !== keyId) {
			this.removeDeviceAccess(id);
		}
		const { 0: client, 1: server } = new WebSocketPair();
		const features = parseFeatures(query.get("features"));
		const tags = [id, keyTag(keyId)];
		const featTag = featuresTag(features);
		if (featTag) {
			tags.push(featTag);
		}
		this.ctx.acceptWebSocket(server, tags);
		this.sql.exec(
			`INSERT INTO devices (id, name, platform, version, last_seen, key_id) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET name = excluded.name, platform = excluded.platform,
				version = excluded.version, last_seen = excluded.last_seen, key_id = excluded.key_id`,
			id,
			(query.get("name") || id).slice(0, 64),
			(query.get("platform") ?? "").slice(0, 32),
			(query.get("version") ?? "").slice(0, 32),
			Date.now(),
			keyId,
		);
		this.resendPending(id, server, features.includes("dedup"));
		for (const reconnect of this.reconnectWaiters.get(id) ?? []) {
			reconnect(server);
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
		if (typeof message !== "string") {
			return;
		}
		const response = JSON.parse(message) as DeviceMessage;
		if (!this.pending.has(response.id)) {
			return;
		}
		this.settlePending(
			response.id,
			response.ok
				? { ok: true, result: response.result }
				: { ok: false, error: response.error },
		);
		this.touch(ws);
	}

	webSocketClose(ws: WebSocket, code: number, reason: string): void {
		try {
			if (code === 1000 || (code >= 3000 && code <= 4999)) {
				ws.close(code, reason);
			} else {
				ws.close();
			}
		} catch {
			// 连接已关闭
		}
		this.disconnected(ws);
	}

	webSocketError(ws: WebSocket): void {
		this.disconnected(ws);
	}

	listDevices(): DeviceInfo[] {
		return this.sql
			.exec<DeviceRow>("SELECT * FROM devices ORDER BY last_seen DESC")
			.toArray()
			.map((row) => ({
				id: row.id,
				name: row.name,
				platform: row.platform,
				version: row.version,
				online: this.socketOf(row.id) !== undefined,
				lastSeen: row.last_seen,
				keyId: row.key_id ?? undefined,
				delegationEnabled: row.delegation_enabled === 1,
				autoUpdateEnabled: row.auto_update_enabled === 1,
			}));
	}

	listAllowedDevices(connectorId: string): DeviceInfo[] | null {
		const access = this.connectorAccess(connectorId);
		if (!access) return null;
		return this.listDevices().filter(
			(d) => access.mode === "all" || access.deviceIds.includes(d.id),
		);
	}

	listConnectorAccess(): Record<string, DeviceAccess | null> {
		return Object.fromEntries(
			this.sql
				.exec<AccessRow>("SELECT id, mode, device_ids FROM connector_access")
				.toArray()
				.map((row) => [row.id, toDeviceAccess(row)]),
		);
	}

	/** 只有凭证已验证且早于设备范围功能的连接器可以初始化为全部电脑。 */
	connectorAccess(
		connectorId: string,
		restoreLegacy = false,
	): DeviceAccess | null {
		const row = this.connectorAccessRow(connectorId);
		if (row) return toDeviceAccess(row);
		if (!restoreLegacy) return null;
		this.saveConnectorAccess(connectorId, "all", []);
		return ALL_DEVICES;
	}

	setConnectorAccess(
		connectorId: string,
		mode: unknown,
		selection: unknown,
	): { ok: true } | { ok: false; error: string } {
		if (mode === "all") {
			this.saveConnectorAccess(connectorId, mode, []);
			return { ok: true };
		}
		if (mode !== "selected") {
			return { ok: false, error: "请选择可访问的电脑范围。" };
		}
		if (!Array.isArray(selection) || selection.length === 0) {
			return { ok: false, error: "请至少选择一台电脑。" };
		}
		const registered = new Set(
			this.sql
				.exec<{ id: string }>("SELECT id FROM devices")
				.toArray()
				.map((row) => row.id),
		);
		if (
			!selection.every((id) => typeof id === "string" && registered.has(id))
		) {
			return { ok: false, error: "所选电脑已无法使用，请重新选择。" };
		}
		this.saveConnectorAccess(connectorId, mode, [...new Set(selection)]);
		return { ok: true };
	}

	updateConnectorAccess(
		connectorId: string,
		mode: unknown,
		selection: unknown,
		restoreLegacy: boolean,
	) {
		const row = this.connectorAccessRow(connectorId);
		return (row ? row.mode === "revoked" : !restoreLegacy)
			? null
			: this.setConnectorAccess(connectorId, mode, selection);
	}

	private connectorAccessRow(connectorId: string): AccessRow | undefined {
		return this.sql
			.exec<AccessRow>(
				"SELECT id, mode, device_ids FROM connector_access WHERE id = ?",
				connectorId,
			)
			.toArray()[0];
	}

	removeConnectorAccess(connectorId: string): void {
		this.sql.exec("DELETE FROM connector_access WHERE id = ?", connectorId);
	}

	revokeConnectorAccess(connectorId: string): void {
		// 保留撤销状态，防止仍在处理中的旧凭证重新初始化访问范围。
		this.saveConnectorAccess(connectorId, "revoked", []);
	}

	private saveConnectorAccess(
		connectorId: string,
		mode: AccessRow["mode"],
		deviceIds: string[],
	): void {
		this.sql.exec(
			`INSERT INTO connector_access (id, mode, device_ids) VALUES (?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, device_ids = excluded.device_ids`,
			connectorId,
			mode,
			JSON.stringify(deviceIds),
		);
	}

	private canAccessDevice(connectorId: string, deviceId: string): boolean {
		const access = this.connectorAccess(connectorId);
		return (
			access !== null &&
			(access.mode === "all" || access.deviceIds.includes(deviceId))
		);
	}

	setDelegationEnabled(deviceId: string, enabled: boolean): boolean {
		const { rowsWritten } = this.sql.exec(
			"UPDATE devices SET delegation_enabled = ? WHERE id = ?",
			Number(enabled),
			deviceId,
		);
		return rowsWritten > 0;
	}

	setAutoUpdateEnabled(deviceId: string, enabled: boolean): boolean {
		const { rowsWritten } = this.sql.exec(
			"UPDATE devices SET auto_update_enabled = ? WHERE id = ?",
			Number(enabled),
			deviceId,
		);
		if (rowsWritten > 0) {
			this.notifyAutoUpdate(deviceId, enabled);
			return true;
		}
		return false;
	}

	setDeviceAutoUpdate(params: {
		deviceId: string;
		keyId: string;
		name: string;
		platform: string;
		version: string;
		enabled: boolean;
	}): void {
		const previous = this.sql
			.exec<{ key_id: string | null }>(
				"SELECT key_id FROM devices WHERE id = ?",
				params.deviceId,
			)
			.toArray()[0];
		const name = (params.name || params.deviceId).slice(0, 64);
		const platform = params.platform.slice(0, 32);
		const version = params.version.slice(0, 32);
		if (previous) {
			if (previous.key_id !== params.keyId) {
				this.removeDeviceAccess(params.deviceId);
				for (const old of this.ctx.getWebSockets(params.deviceId)) {
					if (!this.ctx.getTags(old).includes(keyTag(params.keyId))) {
						old.close(CLOSE_REPLACED, "replaced");
					}
				}
			}
			this.sql.exec(
				"UPDATE devices SET name = ?, platform = ?, version = ?, key_id = ?, auto_update_enabled = ? WHERE id = ?",
				name,
				platform,
				version,
				params.keyId,
				Number(params.enabled),
				params.deviceId,
			);
		} else {
			this.sql.exec(
				"INSERT INTO devices (id, name, platform, version, last_seen, key_id, auto_update_enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
				params.deviceId,
				name,
				platform,
				version,
				Date.now(),
				params.keyId,
				Number(params.enabled),
			);
		}
		this.notifyAutoUpdate(params.deviceId, params.enabled);
	}

	private notifyAutoUpdate(deviceId: string, enabled: boolean): void {
		const ws = this.socketOf(deviceId);
		if (!ws || !this.hasFeature(ws, "auto_update")) {
			return;
		}
		try {
			ws.send(JSON.stringify({ type: "auto_update", enabled }));
		} catch {
			this.disconnected(ws);
		}
	}

	async openSession(
		connectorId: string,
		device: string | undefined,
		cwd: string,
	): Promise<
		Result<
			Ops["open_session"]["result"] & {
				deviceName: string;
				delegationEnabled: boolean;
			}
		>
	> {
		const access = this.connectorAccess(connectorId);
		const devices = this.listDevices().filter(
			(d) => access?.mode === "all" || access?.deviceIds.includes(d.id),
		);
		if (devices.length === 0) {
			return {
				ok: false,
				error:
					access?.mode === "all"
						? "账号下还没有电脑，请在账号页添加电脑。"
						: "此连接器没有可访问的电脑，请在账号页选择电脑。",
			};
		}
		const online = devices.filter((d) => d.online);
		const names = online.map((d) => d.name).join("、");
		let target: DeviceInfo | undefined;
		if (device) {
			target =
				devices.find((d) => d.id === device) ??
				devices.find((d) => d.name === device);
		} else {
			const candidates = online.length > 0 ? online : devices;
			if (candidates.length === 1) {
				target = candidates[0];
			}
		}
		if (!target) {
			return {
				ok: false,
				error: device
					? `找不到连接器可访问的电脑「${device}」。可访问的电脑：${devices.map((d) => d.name).join("、")}`
					: online.length === 0
						? "没有在线的设备。请在电脑上运行 pi-bridge start"
						: `有多台设备在线，请用 device 参数指定：${names}`,
			};
		}

		const result = (await this.request(connectorId, target.id, "open_session", {
			cwd,
		})) as Result<Ops["open_session"]["result"]>;
		return result.ok
			? {
					ok: true,
					result: {
						...result.result,
						deviceName: target.name,
						delegationEnabled: this.delegationEnabled(target.id),
					},
				}
			: result;
	}

	/**
	 * 按会话 ID 或任务 ID 的前缀把操作转发到对应设备。
	 * 新任务的 ID 由这里生成：连接在等待途中断开时，网页 AI 仍能拿到 job_id 继续查看。
	 */
	async forward(
		connectorId: string,
		op: Exclude<OpName, "open_session" | "upload_file">,
		params: { sessionId: string } | { jobId: string },
	): Promise<Result<unknown>> {
		const id = "sessionId" in params ? params.sessionId : params.jobId;
		const deviceId = deviceIdOf(id);
		if (!deviceId) {
			return { ok: false, error: `ID 无效：${id}` };
		}
		if (op === "run" || op === "call" || op === "delegate") {
			const jobId = `${deviceId}.${randomId(6)}`;
			return this.request(
				connectorId,
				deviceId,
				op,
				{ ...params, jobId },
				`设备连接中断，任务可能仍在运行。设备重新连接后可以用 wait 查看结果，或用 cancel 停止。job_id: ${jobId}`,
			);
		}
		return this.request(connectorId, deviceId, op, params);
	}

	async uploadFile(
		connectorId: string,
		params: {
			sessionId: string;
			path: string;
			uploadUrl: string;
			uploadToken: string;
			maxBytes: number;
		},
	): Promise<
		| { ok: true; result: JobResult | { fallback: true } }
		| { ok: false; error: string; sent: boolean }
	> {
		const deviceId = deviceIdOf(params.sessionId);
		if (!deviceId) {
			return { ok: false, error: `ID 无效：${params.sessionId}`, sent: false };
		}
		const resolved = await this.resolveSocket(connectorId, deviceId);
		if (!resolved.ok) {
			return { ...resolved, sent: false };
		}
		const { socket, startedAt } = resolved.result;
		if (!this.hasFeature(socket, "upload_file")) {
			return { ok: true, result: { fallback: true } };
		}
		const jobId = `${deviceId}.${randomId(6)}`;
		const result = (await this.sendRequest(
			socket,
			connectorId,
			deviceId,
			"upload_file",
			{ ...params, jobId },
			startedAt,
			`设备连接中断，上传可能仍在进行。设备重新连接后可以用 wait 查看结果，或用 cancel 停止。job_id: ${jobId}`,
		)) as Result<JobResult>;
		return result.ok ? result : { ...result, sent: true };
	}

	private delegationEnabled(deviceId: string): boolean {
		return (
			this.sql
				.exec<{ delegation_enabled: number }>(
					"SELECT delegation_enabled FROM devices WHERE id = ?",
					deviceId,
				)
				.toArray()[0]?.delegation_enabled === 1
		);
	}

	/** 禁用或删除用户时断开所有设备。 */
	revoke(): void {
		for (const ws of this.ctx.getWebSockets()) {
			ws.close(CLOSE_REVOKED, "revoked");
		}
		for (const [id, pending] of this.pending) {
			this.settlePending(id, { ok: false, error: pending.lostError });
		}
	}

	deleteAccount(): void {
		this.revoke();
		this.ctx.storage.transactionSync(() => {
			this.sql.exec("DELETE FROM devices");
			this.sql.exec("DELETE FROM connector_access");
		});
	}

	/** 密钥被吊销时只断开用它连接的设备。 */
	revokeKey(keyId: string, isConnector: boolean): void {
		if (isConnector) {
			this.revokeConnectorAccess(keyId);
			for (const [id, pending] of this.pending) {
				if (pending.connectorId === keyId) {
					this.settlePending(id, { ok: false, error: DEVICE_NOT_ALLOWED });
				}
			}
		}
		for (const ws of this.ctx.getWebSockets(keyTag(keyId))) {
			ws.close(CLOSE_REVOKED, "revoked");
			this.failPending(ws);
		}
	}

	/** 从设备列表中移除，仍连接着的话先断开。密钥由调用方吊销。 */
	removeDevice(deviceId: string): boolean {
		for (const ws of this.ctx.getWebSockets(deviceId)) {
			ws.close(CLOSE_REVOKED, "removed");
		}
		for (const [id, pending] of this.pending) {
			if (pending.deviceId === deviceId) {
				this.settlePending(id, { ok: false, error: pending.lostError });
			}
		}
		return this.ctx.storage.transactionSync(() => {
			const { rowsWritten } = this.sql.exec(
				"DELETE FROM devices WHERE id = ?",
				deviceId,
			);
			this.removeDeviceAccess(deviceId);
			return rowsWritten > 0;
		});
	}

	private removeDeviceAccess(deviceId: string): void {
		this.sql.exec(
			`UPDATE connector_access SET device_ids = (
				SELECT json_group_array(value) FROM json_each(device_ids) WHERE value != ?
			) WHERE ? IN (SELECT value FROM json_each(device_ids))`,
			deviceId,
			deviceId,
		);
	}

	private async request(
		connectorId: string,
		deviceId: string,
		op: OpName,
		params: unknown,
		lostError = "设备连接中断或没有响应，请稍后重试",
	): Promise<Result<unknown>> {
		const resolved = await this.resolveSocket(connectorId, deviceId);
		if (!resolved.ok) {
			return resolved;
		}
		const usesDelegation =
			op === "delegate" || op === "list_models" || op === "list_delegations";
		if (usesDelegation && !this.delegationEnabled(deviceId)) {
			return {
				ok: false,
				error: "这台电脑未开启 Pi 委派。请在账号页的「我的电脑」中开启。",
			};
		}
		return this.sendRequest(
			resolved.result.socket,
			connectorId,
			deviceId,
			op,
			params,
			resolved.result.startedAt,
			lostError,
		);
	}

	private async resolveSocket(
		connectorId: string,
		deviceId: string,
	): Promise<Result<{ socket: WebSocket; startedAt: number }>> {
		if (!this.canAccessDevice(connectorId, deviceId)) {
			return { ok: false, error: DEVICE_NOT_ALLOWED };
		}
		const startedAt = Date.now();
		let ws = this.socketOf(deviceId);
		if (!ws) {
			const name = this.sql
				.exec<{ name: string }>(
					"SELECT name FROM devices WHERE id = ?",
					deviceId,
				)
				.toArray()[0]?.name;
			if (name === undefined) {
				return { ok: false, error: "会话或任务不存在" };
			}
			ws = await this.waitForReconnect(deviceId);
			if (!ws) {
				return {
					ok: false,
					error: `设备「${name}」不在线，本次操作未发送，请在设备恢复连接后重试`,
				};
			}
			if (!this.canAccessDevice(connectorId, deviceId)) {
				return { ok: false, error: DEVICE_NOT_ALLOWED };
			}
		}
		return { ok: true, result: { socket: ws, startedAt } };
	}

	private async sendRequest(
		socket: WebSocket,
		connectorId: string,
		deviceId: string,
		op: OpName,
		params: unknown,
		startedAt: number,
		lostError: string,
	): Promise<Result<unknown>> {
		const id = crypto.randomUUID();
		const payload = JSON.stringify({ type: "request", id, op, params });
		const canResend = this.hasFeature(socket, "dedup");
		const remainingMs = Math.max(
			0,
			REQUEST_TIMEOUT_MS - (Date.now() - startedAt),
		);
		const result = await new Promise<Result<unknown>>((resolve) => {
			const timer = setTimeout(() => {
				this.settlePending(id, { ok: false, error: lostError });
			}, remainingMs);
			this.pending.set(id, {
				deviceId,
				connectorId,
				ws: socket,
				payload,
				canResend,
				resolve,
				timer,
				lostError,
			});
			try {
				socket.send(payload);
			} catch {
				this.disconnected(socket);
			}
		});
		if (result.ok && result.result === undefined) {
			return {
				ok: false,
				error: "这台电脑未返回操作结果。请运行 pi-bridge update 后重试。",
			};
		}
		return result;
	}

	private waitForReconnect(deviceId: string): Promise<WebSocket | undefined> {
		const waiters =
			this.reconnectWaiters.get(deviceId) ?? new Set<(ws: WebSocket) => void>();
		this.reconnectWaiters.set(deviceId, waiters);
		return new Promise((resolve) => {
			const finish = (ws?: WebSocket) => {
				clearTimeout(timer);
				waiters.delete(finish);
				if (waiters.size === 0) {
					this.reconnectWaiters.delete(deviceId);
				}
				resolve(ws);
			};
			const timer = setTimeout(() => finish(), RECONNECT_TIMEOUT_MS);
			waiters.add(finish);
		});
	}

	private socketOf(deviceId: string): WebSocket | undefined {
		return this.ctx
			.getWebSockets(deviceId)
			.filter((ws) => ws.readyState === WebSocket.OPEN)
			.at(-1);
	}

	private hasFeature(ws: WebSocket, feature: Feature): boolean {
		const tag = this.ctx
			.getTags(ws)
			.find((t) => t.startsWith(FEATURES_TAG_PREFIX));
		if (!tag) return false;
		return tag.slice(FEATURES_TAG_PREFIX.length).split(",").includes(feature);
	}

	private settlePending(id: string, result: Result<unknown>): void {
		const pending = this.pending.get(id);
		if (!pending) return;
		clearTimeout(pending.timer);
		if (pending.disconnectTimer) {
			clearTimeout(pending.disconnectTimer);
		}
		this.pending.delete(id);
		pending.resolve(result);
	}

	private failPending(ws: WebSocket): void {
		for (const [id, pending] of this.pending) {
			if (pending.ws === ws) {
				this.settlePending(id, { ok: false, error: pending.lostError });
			}
		}
	}

	private resendPending(
		deviceId: string,
		server: WebSocket,
		canDedup: boolean,
	): void {
		for (const [id, pending] of this.pending) {
			if (pending.deviceId !== deviceId || pending.ws === server) {
				continue;
			}
			if (!pending.canResend || !canDedup) {
				this.settlePending(id, { ok: false, error: pending.lostError });
				continue;
			}
			if (!this.canAccessDevice(pending.connectorId, deviceId)) {
				this.settlePending(id, { ok: false, error: DEVICE_NOT_ALLOWED });
				continue;
			}
			if (pending.disconnectTimer) {
				clearTimeout(pending.disconnectTimer);
				pending.disconnectTimer = undefined;
			}
			pending.ws = server;
			try {
				server.send(pending.payload);
			} catch {
				this.disconnected(server);
				break;
			}
		}
	}

	private disconnected(ws: WebSocket): void {
		this.touch(ws);
		for (const [id, pending] of this.pending) {
			if (pending.ws !== ws) {
				continue;
			}
			if (!pending.canResend) {
				this.settlePending(id, { ok: false, error: pending.lostError });
				continue;
			}
			pending.ws = undefined;
			pending.disconnectTimer = setTimeout(() => {
				this.settlePending(id, { ok: false, error: pending.lostError });
			}, RECONNECT_TIMEOUT_MS);
		}
	}

	private touch(ws: WebSocket): void {
		const [deviceId] = this.ctx.getTags(ws);
		this.sql.exec(
			"UPDATE devices SET last_seen = ? WHERE id = ?",
			Date.now(),
			deviceId,
		);
	}
}
