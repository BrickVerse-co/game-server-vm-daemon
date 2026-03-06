import { exec } from "child_process";
import { promisify } from "util";
import { logger } from "../utils/logger";
import {
	GameServer,
	GameServerConfig,
	ServerManagerResponse,
	ACRConfig,
} from "../types";

const execAsync = promisify(exec);

const PORT_RANGE = {
	min: 25565,
	max: 65535,
};

export class DockerService {
	private servers: Map<string, GameServer> = new Map();
	private startTime: Date = new Date();

	/**
	 * Authenticate with Azure Container Registry
	 */
	private async authenticateWithACR(registry: ACRConfig): Promise<void> {
		try {
			logger.info(
				{ registryUrl: registry.registryUrl },
				"Authenticating with ACR",
			);

			const { stderr } = await execAsync(
				`echo "${registry.password}" | docker login -u "${registry.username}" --password-stdin "${registry.registryUrl}"`,
				{
					shell: "/bin/bash",
				},
			);

			if (stderr && !stderr.includes("Login Succeeded")) {
				throw new Error(`ACR login failed: ${stderr}`);
			}

			logger.info(
				{ registryUrl: registry.registryUrl },
				"ACR authentication successful",
			);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error(
				{ registryUrl: registry.registryUrl, error: errorMsg },
				"ACR authentication failed",
			);
			throw error;
		}
	}

	/**
	 * Pull image from ACR
	 */
	private async pullImageFromACR(
		image: string,
		registry: ACRConfig,
	): Promise<void> {
		try {
			logger.info(
				{ image, registryUrl: registry.registryUrl },
				"Pulling image from ACR",
			);

			await this.authenticateWithACR(registry);

			const fullImageName = `${registry.registryUrl}/${image}`;
			await execAsync(`docker pull ${fullImageName}`);

			logger.info(
				{ image: fullImageName },
				"Image pulled successfully from ACR",
			);
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ image, error: errorMsg }, "Failed to pull image from ACR");
			throw error;
		}
	}

	/**
	 * Get a list of used ports from running containers
	 */
	async getUsedPorts(): Promise<number[]> {
		// Loop through servers map and collect ports
		const usedPorts = new Set(
			Array.from(this.servers.values()).map((server) => server.port),
		);

		return Array.from(usedPorts);
	}

	/**
	 * Get a free port for the game server
	 */
	async getFreePort(): Promise<number> {
		// Check servers map for used ports
		const usedPorts = await this.getUsedPorts();

		// Cycle through port range to find a free port
		for (let port = PORT_RANGE.min; port <= PORT_RANGE.max; port++) {
			if (!usedPorts.includes(port)) return port;
		}

		throw new Error("No free ports available");
	}

	/**
	 * Create a new game server container
	 */
	async createServer(
		config: GameServerConfig,
	): Promise<ServerManagerResponse<GameServer>> {
		try {
			const serverId = `${config.name}-${Date.now()}`;

			logger.info({ config, serverId }, "Creating game server");

			// Pull from ACR if registry provided
			let imageName = config.image;
			if (config.registry) {
				await this.pullImageFromACR(config.image, config.registry);
				imageName = `${config.registry.registryUrl}/${config.image}`;
			}

			// Build Docker run command
			let dockerCmd = `docker run -d --name ${serverId} -p ${config.port}:${config.port} -e PORT=${config.port}`;

			// Add environment variables
			if (config.environment) {
				for (const [key, value] of Object.entries(config.environment)) {
					dockerCmd += ` -e ${key}="${value}"`;
				}
			}

			// Add volumes
			if (config.volumes) {
				for (const volume of config.volumes) {
					dockerCmd += ` -v ${volume}`;
				}
			}

			// Add resource limits
			if (config.memory) dockerCmd += ` -m ${config.memory}`;
			if (config.cpus) dockerCmd += ` --cpus ${config.cpus}`;

			// Add image
			dockerCmd += ` ${imageName}`;

			const { stdout } = await execAsync(dockerCmd);
			const containerId = stdout.trim();

			const server: GameServer = {
				id: containerId,
				name: serverId,
				status: "running",
				port: config.port,
				image: imageName,
				createdAt: new Date(),
				startedAt: new Date(),
			};

			this.servers.set(serverId, server);
			logger.info(
				{ serverId, containerId },
				"Game server created successfully",
			);

			return {
				success: true,
				data: server,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ error: errorMsg }, "Failed to create game server");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Start a stopped game server
	 */
	async startServer(
		serverId: string,
	): Promise<ServerManagerResponse<GameServer>> {
		try {
			logger.info({ serverId }, "Starting game server");

			await execAsync(`docker start ${serverId}`);

			const server = this.servers.get(serverId);
			if (server) {
				server.status = "running";
				server.startedAt = new Date();
			}

			logger.info({ serverId }, "Game server started successfully");

			return {
				success: true,
				data: server,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error(
				{ serverId, error: errorMsg },
				"Failed to start game server",
			);
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Stop a running game server
	 */
	async stopServer(
		serverId: string,
	): Promise<ServerManagerResponse<GameServer>> {
		try {
			logger.info({ serverId }, "Stopping game server");

			await execAsync(`docker stop ${serverId}`);

			const server = this.servers.get(serverId);
			if (server) {
				server.status = "stopped";
				server.stoppedAt = new Date();
			}

			logger.info({ serverId }, "Game server stopped successfully");

			return {
				success: true,
				data: server,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ serverId, error: errorMsg }, "Failed to stop game server");
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * Kill a game server container
	 */
	async killServer(serverId: string): Promise<ServerManagerResponse<void>> {
		try {
			logger.info({ serverId }, "Killing game server");

			await execAsync(`docker kill ${serverId}`);
			await execAsync(`docker rm ${serverId}`);

			this.servers.delete(serverId);

			logger.info({ serverId }, "Game server killed successfully");

			return {
				success: true,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ serverId, error: errorMsg }, "Failed to kill game server");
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
	async getServerStatus(
		serverId: string,
	): Promise<ServerManagerResponse<GameServer>> {
		try {
			const { stdout } = await execAsync(
				`docker inspect --format='{{.State.Status}}' ${serverId}`,
			);
			const dockerStatus = stdout.trim();

			const server = this.servers.get(serverId);
			if (server) {
				server.status = dockerStatus === "running" ? "running" : "stopped";
			}

			return {
				success: true,
				data: server,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error(
				{ serverId, error: errorMsg },
				"Failed to get server status",
			);
			return {
				success: false,
				error: errorMsg,
				timestamp: new Date(),
			};
		}
	}

	/**
	 * List all tracked game servers
	 */
	listServers(): GameServer[] {
		return Array.from(this.servers.values());
	}

	/**
	 * Get a specific server by ID or name
	 */
	getServer(serverId: string): GameServer | undefined {
		return this.servers.get(serverId);
	}

	/**
	 * Get daemon uptime in milliseconds
	 */
	getUptime(): number {
		return Date.now() - this.startTime.getTime();
	}
}

export const dockerService = new DockerService();
