import { dockerService } from "../services/DockerService";
import {
	GameServer,
	GameServerConfig,
	ServerManagerResponse,
	ACRConfig,
} from "../types";
import { logger } from "../utils/logger";

/**
 * Request body types for Elysia controller
 */
export interface CreateServerRequest extends GameServerConfig {
	registry?: ACRConfig;
}

export class ServerController {
	/**
	 * Create a new game server
	 */
	async create(
		body: CreateServerRequest,
	): Promise<ServerManagerResponse<GameServer>> {
		try {
			const config: GameServerConfig = body;

			if (!config.name || !config.image || !config.port) {
				return {
					success: false,
					error: "Missing required fields: name, image, port",
					timestamp: new Date(),
				};
			}

			logger.info(
				{ serverId: config.name, image: config.image, port: config.port },
				"Creating game server via API",
			);
			return await dockerService.createServer(config);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Controller error in create");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Start a game server
	 */
	async start(params: {
		serverId: string;
	}): Promise<ServerManagerResponse<GameServer>> {
		try {
			const { serverId } = params;

			if (!serverId) {
				return {
					success: false,
					error: "serverId is required",
					timestamp: new Date(),
				};
			}

			logger.info({ serverId }, "Starting game server via API");
			return await dockerService.startServer(serverId);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Controller error in start");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Stop a game server
	 */
	async stop(params: {
		serverId: string;
	}): Promise<ServerManagerResponse<GameServer>> {
		try {
			const { serverId } = params;

			if (!serverId) {
				return {
					success: false,
					error: "serverId is required",
					timestamp: new Date(),
				};
			}

			logger.info({ serverId }, "Stopping game server via API");
			return await dockerService.stopServer(serverId);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Controller error in stop");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Kill a game server
	 */
	async kill(params: {
		serverId: string;
	}): Promise<ServerManagerResponse<void>> {
		try {
			const { serverId } = params;

			if (!serverId) {
				return {
					success: false,
					error: "serverId is required",
					timestamp: new Date(),
				};
			}

			logger.info({ serverId }, "Killing game server via API");
			return await dockerService.killServer(serverId);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Controller error in kill");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Get server status
	 */
	async status(params: {
		serverId: string;
	}): Promise<ServerManagerResponse<GameServer>> {
		try {
			const { serverId } = params;

			if (!serverId) {
				return {
					success: false,
					error: "serverId is required",
					timestamp: new Date(),
				};
			}

			logger.info({ serverId }, "Getting game server status via API");
			return await dockerService.getServerStatus(serverId);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Controller error in status");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	async logs(params: { serverId: string }, tail?: number): Promise<ServerManagerResponse<string>> {
		if (!params.serverId) {
			return { success: false, error: "serverId is required", timestamp: new Date() };
		}
		return dockerService.getServerLogs(params.serverId, tail);
	}

	/**
	 * List all game servers
	 */
	list(): ServerManagerResponse<GameServer[]> {
		try {
			const servers = dockerService.listServers();
			logger.info({ count: servers.length }, "Listing game servers via API");
			return {
				success: true,
				data: servers,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Controller error in list");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}
}

export const serverController = new ServerController();
