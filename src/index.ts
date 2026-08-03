import { Elysia, t } from "elysia";
import { node } from "@elysiajs/node";
import { timingSafeEqual } from "crypto";
import { logger } from "./utils/logger";
import {
	serverController,
	CreateServerRequest,
} from "./controllers/ServerController";
import { GameServer, ServerManagerResponse, HealthStatus } from "./types";
import { dockerService } from "./services/DockerService";

const secret = process.env.NODE_SECRET?.trim();
if (!secret) throw new Error("NODE_SECRET is required");
const port = parseInt(process.env.DAEMON_PORT || "8080", 10);
const worldServerImage = process.env.WORLD_SERVER_IMAGE?.trim();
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
	if (!token) return false;
	const actual = Buffer.from(token);
	const expected = Buffer.from(secret);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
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
	registry: t.Optional(
		t.Object({
			registryUrl: t.String(),
			username: t.String(),
			password: t.String(),
		}),
	),
});

/**
 * Initialize Elysia app with typed routes
 */
const app = new Elysia({ adapter: node(), prefix: "/api" })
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
app.listen(port, () => {
	logger.info({ port }, "Game Server Daemon started");
});

// Graceful shutdown handlers
process.on("SIGTERM", () => {
	logger.info("SIGTERM signal received: shutting down");
	process.exit(0);
});

process.on("SIGINT", () => {
	logger.info("SIGINT signal received: shutting down");
	process.exit(0);
});

export default app;
