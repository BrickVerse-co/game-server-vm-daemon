import { Elysia, t } from "elysia";
import { logger } from "./utils/logger";
import {
	serverController,
	CreateServerRequest,
} from "./controllers/ServerController";
import { GameServer, ServerManagerResponse, HealthStatus } from "./types";

const port = parseInt(process.env.DAEMON_PORT || "3000", 10);
const startTime = Date.now();

/**
 * Health check endpoint handler
 */
const getHealthStatus = (): HealthStatus => {
	return {
		status: "healthy",
		timestamp: new Date(),
		uptime: Date.now() - startTime,
		containersManaged: serverController["list"]().data?.length || 0,
	};
};

/**
 * Elysia schema for CreateServerRequest
 */
const createServerSchema = t.Object({
	name: t.String(),
	image: t.String(),
	port: t.Number(),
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
const app = new Elysia({ prefix: "/api" })
	// Health check endpoint
	.get("/health", (): HealthStatus => {
		logger.info("Health check requested");
		return getHealthStatus();
	})

	// Create a new game server
	.post(
		"/servers",
		async ({ body }): Promise<ServerManagerResponse<GameServer>> => {
			logger.info({ method: "POST", path: "/servers" }, "Incoming request");
			return await serverController.create(body as CreateServerRequest);
		},
		{
			body: createServerSchema,
		},
	)

	// List all game servers
	.get("/servers", (): ServerManagerResponse<GameServer[]> => {
		logger.info({ method: "GET", path: "/servers" }, "Incoming request");
		return serverController.list();
	})

	// Get server status
	.get(
		"/servers/:serverId/status",
		async ({ params }): Promise<ServerManagerResponse<GameServer>> => {
			logger.info(
				{ method: "GET", path: "/servers/:serverId/status" },
				"Incoming request",
			);
			return await serverController.status(params as { serverId: string });
		},
	)

	// Start a game server
	.post(
		"/servers/:serverId/start",
		async ({ params }): Promise<ServerManagerResponse<GameServer>> => {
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
		async ({ params }): Promise<ServerManagerResponse<GameServer>> => {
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
		async ({ params }): Promise<ServerManagerResponse<void>> => {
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
