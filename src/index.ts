import { Elysia, t } from "elysia";
import { node } from "@elysiajs/node";
import { logger } from "./utils/logger";
import {
	serverController,
	CreateServerRequest,
} from "./controllers/ServerController";
import { GameServer, ServerManagerResponse, HealthStatus } from "./types";
import { dockerService } from "./services/DockerService";
import { AuthService } from "./services/AuthService";
import { existsSync, readFileSync } from "node:fs";

const secret = process.env.NODE_SECRET?.trim();
if (!secret) throw new Error("NODE_SECRET is required");
const authService = new AuthService(secret);
const port = parseInt(process.env.DAEMON_PORT || "18443", 10);
const worldServerImage = process.env.WORLD_SERVER_IMAGE?.trim();
const nodeId = process.env.NODE_ID?.trim();
const controlPlaneUrl = process.env.CONTROL_PLANE_URL?.replace(/\/$/, "");
// Existing installations still use their local TLS health probe.
const tls = nodeId && existsSync("/app/data/node.crt") ? {
	cert: readFileSync("/app/data/node.crt", "utf8"),
	key: readFileSync("/app/data/node.key", "utf8"),
} : undefined;
if (nodeId && !controlPlaneUrl?.startsWith("https://")) throw new Error("HTTPS control plane required");
const heartbeatIntervalMs = Math.max(5_000, Number(process.env.HEARTBEAT_INTERVAL_MS ?? "15000"));
const warmPoolSize = Math.max(0, Number.parseInt(process.env.WARM_POOL_SIZE || "0", 10));
const startTime = Date.now();

/**
 * Get bearer auth token from Elysia request context
 */
export const getAuthToken = (request: Request): string | null => {
	const authHeader = request.headers.get("authorization") || "";
	if (authHeader.startsWith("Bearer ")) {
		return authHeader.slice(7);
	}
	return null;
};

/**
 * Check if the provided token matches the expected secret
 */
export const isAuthenticated = (token: string | null): boolean => {
	return authService.isAuthenticated(token);
};

/**
 * Health check endpoint handler
 */
const getHealthStatus = async (requireWorldImage = false): Promise<HealthStatus> => {
	const imageReady = !requireWorldImage
		|| !worldServerImage
		|| await dockerService.hasImage(worldServerImage);
	return {
		status: imageReady ? "healthy" : "degraded",
		timestamp: new Date(),
		uptime: Date.now() - startTime,
		containersManaged: await dockerService.countManagedContainers(),
	};
};

/**
 * Elysia schema for CreateServerRequest
 */
const createServerSchema = t.Object({
	name: t.String(),
	image: t.String(),
	port: t.Number(),
	containerPort: t.Optional(t.Number()),
	protocol: t.Optional(t.Union([t.Literal("tcp"), t.Literal("udp")])),
	command: t.Optional(t.Array(t.String())),
	environment: t.Optional(t.Record(t.String(), t.String())),
	volumes: t.Optional(t.Array(t.String())),
	memory: t.Optional(t.String()),
	cpus: t.Optional(t.String()),
});


/**
 * Initialize Elysia app with typed routes
 */
const app = new Elysia({ adapter: node(), prefix: "/api" })
	.onRequest(({ request, set }) => {
		if (new URL(request.url).pathname === "/api/health") return;
		if (!isAuthenticated(getAuthToken(request))) {
			set.status = 401;
			return { success: false, error: "Unauthorized" };
		}
	})
	// Health check endpoint
	.get("/health", async (): Promise<HealthStatus> => {
		logger.info("Health check requested");
		return await getHealthStatus();
	})
	.get("/ready", async ({ request }): Promise<HealthStatus | ServerManagerResponse<void>> => {
		if (!isAuthenticated(getAuthToken(request)))
			return { success: false, error: "Unauthorized", timestamp: new Date() };
		return await getHealthStatus(true);
	})

	// Get a free port for new game server
	.get("/ports/free", async ({ request }): Promise<ServerManagerResponse<number>> => {
		if (!isAuthenticated(getAuthToken(request)))
			return { success: false, error: "Unauthorized", timestamp: new Date() };
		try {
			const freePort = await dockerService.getFreePort();
			return {
				success: true,
				data: freePort,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Failed to get free port");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	})

	// Show used ports
	.get("/ports/used", async ({ request }): Promise<ServerManagerResponse<number[]>> => {
		if (!isAuthenticated(getAuthToken(request)))
			return { success: false, error: "Unauthorized", timestamp: new Date() };
		try {
			const usedPorts = await dockerService.getUsedPorts();
			return {
				success: true,
				data: usedPorts,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Failed to get used ports");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	})

	// Create a new game server
	.post(
		"/servers",
		async ({ body, request }): Promise<ServerManagerResponse<GameServer>> => {
			const token = getAuthToken(request);
			if (!isAuthenticated(token)) {
				return {
					success: false,
					error: "Unauthorized",
					timestamp: new Date(),
				};
			}

			logger.info({ method: "POST", path: "/servers" }, "Incoming request");
			return await serverController.create(body as CreateServerRequest);
		},
		{
			body: createServerSchema,
		},
	)

	// List all game servers
	.get("/servers", ({ request }): ServerManagerResponse<GameServer[]> => {
		const token = getAuthToken(request);
		if (!isAuthenticated(token)) {
			return {
				success: false,
				error: "Unauthorized",
				timestamp: new Date(),
			};
		}

		logger.info({ method: "GET", path: "/servers" }, "Incoming request");
		return serverController.list();
	})

	// Get server status
	.get(
		"/servers/:serverId/status",
		async ({ params, request }): Promise<ServerManagerResponse<GameServer>> => {
			const token = getAuthToken(request);
			if (!isAuthenticated(token)) {
				return {
					success: false,
					error: "Unauthorized",
					timestamp: new Date(),
				};
			}

			logger.info(
				{ method: "GET", path: "/servers/:serverId/status" },
				"Incoming request",
			);
			return await serverController.status(params as { serverId: string });
		},
	)

	.get(
		"/servers/:serverId/logs",
		async ({ params, query, request }): Promise<ServerManagerResponse<string>> => {
			const token = getAuthToken(request);
			if (!isAuthenticated(token)) {
				return { success: false, error: "Unauthorized", timestamp: new Date() };
			}
			return serverController.logs(
				params as { serverId: string },
				Number((query as { tail?: string }).tail ?? 500),
			);
		},
	)

	// Start a game server
	.post(
		"/servers/:serverId/start",
		async ({ params, request }): Promise<ServerManagerResponse<GameServer>> => {
			const token = getAuthToken(request);
			if (!isAuthenticated(token)) {
				return {
					success: false,
					error: "Unauthorized",
					timestamp: new Date(),
				};
			}

			logger.info(
				{ method: "POST", path: "/servers/:serverId/start" },
				"Incoming request",
			);
			return await serverController.start(params as { serverId: string });
		},
	)

	// Stop a game server
	.post(
		"/servers/:serverId/stop",
		async ({ params, request }): Promise<ServerManagerResponse<GameServer>> => {
			const token = getAuthToken(request);
			if (!isAuthenticated(token)) {
				return {
					success: false,
					error: "Unauthorized",
					timestamp: new Date(),
				};
			}

			logger.info(
				{ method: "POST", path: "/servers/:serverId/stop" },
				"Incoming request",
			);
			return await serverController.stop(params as { serverId: string });
		},
	)

	// Kill a game server
	.post(
		"/servers/:serverId/kill",
		async ({ params, request }): Promise<ServerManagerResponse<void>> => {
			const token = getAuthToken(request);
			if (!isAuthenticated(token)) {
				return {
					success: false,
					error: "Unauthorized",
					timestamp: new Date(),
				};
			}

			logger.info(
				{ method: "POST", path: "/servers/:serverId/kill" },
				"Incoming request",
			);
			return await serverController.kill(params as { serverId: string });
		},
	)

	// 404 handler
	.all("/*", (): ServerManagerResponse<void> => {
		logger.warn("404 Not Found");
		return {
			success: false,
			error: "Not Found",
			timestamp: new Date(),
		};
	});

// Start the server
app.listen({ port, hostname: "127.0.0.1", tls } as Parameters<typeof app.listen>[0], () => {
	logger.info({ port }, "Game Server Daemon started");
});

let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
let heartbeatLatencyMs: number | undefined;
const endpoint = `${controlPlaneUrl}/api/v3/world-nodes/${encodeURIComponent(nodeId ?? "")}`;

async function postToApi(path: string, payload?: unknown) {
	const response = await fetch(endpoint + path, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${authService.currentSecret}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(payload ?? {}),
		redirect: "error",
		signal: AbortSignal.timeout(path === "/commands" ? 22000 : 10000),
	});
	if (!response.ok) throw new Error(`Control plane returned ${response.status}`);
	return response.json();
}

type Command = { id: string; path: string; method: string; body?: string; expiresAt: number };

async function executeCommand(command: Command) {
	const { path, method, body, expiresAt } = command;
	if (Date.now() >= expiresAt) return { success: false, error: "Command expired" };
	const allowed = method === "GET"
		? /^\/(?:ready|ports\/(?:free|used)|servers(?:\/[a-zA-Z0-9_.-]+\/logs\?tail=\d+)?)$/
		: /^\/servers(?:\/[a-zA-Z0-9_.-]+\/(?:start|stop|kill))?$/;
	if (!["GET", "POST"].includes(method) || !allowed.test(path))
		return { success: false, error: "Invalid command" };
	if (method === "POST" && path === "/servers") {
		const config = JSON.parse(body ?? "{}");
		if (!worldServerImage || config.image !== worldServerImage || config.volumes || config.protocol !== "udp")
			return { success: false, error: "Invalid world server configuration" };
	}
	const response = await app.handle(new Request("http://localhost/api" + path, {
		method, body,
		headers: { Authorization: `Bearer ${authService.currentSecret}`, "Content-Type": "application/json" },
	}));
	if (!response.ok) return { success: false, error: "Daemon rejected command" };
	const result = await response.json() as ServerManagerResponse & { status?: string };
	return { success: result.success, status: result.status, data: result.data, error: result.error };
}

async function receiveCommands() {
	let retryMs = 500;
	while (true) {
		try {
			const { command } = await postToApi("/commands") as { command: Command | null };
			retryMs = 500;
			if (!command) continue;
			const result = await executeCommand(command).catch(() => ({ success: false, error: "Command failed" }));
			const path = `/commands/${encodeURIComponent(command.id)}/result`;
			// Retry delivery only. A lost response must never repeat a Docker operation.
			await postToApi(path, result).catch(() => postToApi(path, result));
		} catch (error) {
			logger.warn({ error: String(error) }, "Node command connection failed");
			await new Promise(resolve => setTimeout(resolve, retryMs + Math.random() * 500));
			retryMs = Math.min(retryMs * 2, 15000);
		}
	}
}

async function sendHeartbeat(): Promise<void> {
	if (!nodeId || !controlPlaneUrl) return;
	try {
		const health = await getHealthStatus(true);
		const started = performance.now();
		const result = await postToApi("/heartbeat", {
			latencyMs: heartbeatLatencyMs,
			status: health.status,
			uptime: health.uptime,
			containersManaged: health.containersManaged,
		}) as { nextSecret?: string; graceSeconds?: number };
		heartbeatLatencyMs = Math.min(10000, Math.round(performance.now() - started));
		if (result.nextSecret) authService.rotate(result.nextSecret, result.graceSeconds ?? 3600);
	} catch (error) {
		logger.warn({ error: error instanceof Error ? error.message : String(error) }, "Node heartbeat failed");
	} finally {
		heartbeatTimer = setTimeout(() => void sendHeartbeat(), heartbeatIntervalMs);
		heartbeatTimer.unref?.();
	}
}
if (nodeId && controlPlaneUrl) {
	void sendHeartbeat();
	void receiveCommands();
}
else logger.warn("NODE_ID or CONTROL_PLANE_URL is unset; outbound heartbeats are disabled");

let warmPoolTimer: ReturnType<typeof setInterval> | undefined;
if (worldServerImage && warmPoolSize > 0) {
	const maintainWarmPool = () => void dockerService.maintainWarmPool(worldServerImage, warmPoolSize)
		.catch((error) => logger.error({ error }, "Failed to maintain warm runtime pool"));
	maintainWarmPool();
	warmPoolTimer = setInterval(maintainWarmPool, 15_000);
	warmPoolTimer.unref?.();
}

// Graceful shutdown handlers
process.on("SIGTERM", () => {
	if (heartbeatTimer) clearTimeout(heartbeatTimer);
	if (warmPoolTimer) clearInterval(warmPoolTimer);
	logger.info("SIGTERM signal received: shutting down");
	process.exit(0);
});

process.on("SIGINT", () => {
	if (heartbeatTimer) clearTimeout(heartbeatTimer);
	if (warmPoolTimer) clearInterval(warmPoolTimer);
	logger.info("SIGINT signal received: shutting down");
	process.exit(0);
});

export default app;
