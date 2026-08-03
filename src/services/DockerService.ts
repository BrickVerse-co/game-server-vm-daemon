import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { logger } from "../utils/logger";
import {
	GameServer,
	GameServerConfig,
	ServerManagerResponse,
	ACRConfig,
} from "../types";

const execFileAsync = promisify(execFile);

const runWithInput = (command: string, args: string[], input: string) =>
	new Promise<void>((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
		child.on("error", reject);
		child.on("close", (code) =>
			code === 0 ? resolve() : reject(new Error(stderr || `${command} exited with code ${code}`)),
		);
		child.stdin.end(input);
	});

const PORT_RANGE = {
	min: 25565,
	max: 65535,
};

export class DockerService {
	private servers: Map<string, GameServer> = new Map();
	private portReservations: Map<number, number> = new Map();
	private activeCreatePorts: Set<number> = new Set();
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

			await runWithInput(
				"docker",
				["login", "-u", registry.username, "--password-stdin", registry.registryUrl],
				registry.password,
			);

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
			await execFileAsync("docker", ["pull", fullImageName]);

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
		const now = Date.now();
		for (const [port, expiresAt] of this.portReservations) {
			if (expiresAt <= now) this.portReservations.delete(port);
		}
		const usedPorts = new Set(
			Array.from(this.servers.values()).map((server) => server.port),
		);
		for (const port of this.portReservations.keys()) usedPorts.add(port);
		const { stdout } = await execFileAsync("docker", [
			"ps",
			"-a",
			"--filter",
			"label=brickverse.game-server=true",
			"--format",
			'{{.Label "brickverse.host-port"}}',
		]);
		for (const value of stdout.split(/\r?\n/)) {
			const port = Number.parseInt(value, 10);
			if (Number.isInteger(port)) usedPorts.add(port);
		}

		return Array.from(usedPorts);
	}

	async countManagedContainers(): Promise<number> {
		const { stdout } = await execFileAsync("docker", [
			"ps",
			"-a",
			"-q",
			"--filter",
			"label=brickverse.game-server=true",
		]);
		return stdout.split(/\r?\n/).filter(Boolean).length;
	}

	async hasImage(image: string): Promise<boolean> {
		try {
			await execFileAsync("docker", ["image", "inspect", image]);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Get a free port for the game server
	 */
	async getFreePort(): Promise<number> {
		// Check servers map for used ports
		const usedPorts = await this.getUsedPorts();

		// Cycle through port range to find a free port
		for (let port = PORT_RANGE.min; port <= PORT_RANGE.max; port++) {
			if (!usedPorts.includes(port)) {
				this.portReservations.set(port, Date.now() + 30_000);
				return port;
			}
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
			const serverId = config.name;
			if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(serverId))
				throw new Error("Invalid server name");
			if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
				throw new Error("Invalid host port");
			if (this.activeCreatePorts.has(config.port))
				throw new Error(`Host port ${config.port} is already being assigned`);
			this.activeCreatePorts.add(config.port);
			const containerPort = config.containerPort ?? config.port;
			if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535)
				throw new Error("Invalid container port");
			const protocol = config.protocol ?? "tcp";

			logger.info(
				{ serverId, image: config.image, port: config.port },
				"Creating game server",
			);

			// Pull from ACR if registry provided
			let imageName = config.image;
			if (config.registry) {
				await this.pullImageFromACR(config.image, config.registry);
				imageName = `${config.registry.registryUrl}/${config.image}`;
			}

			const dockerArgs = [
				"run", "-d", "--name", serverId, "--restart", "unless-stopped",
				"--label", "brickverse.game-server=true",
				"--label", `brickverse.host-port=${config.port}`,
				"-p", `${config.port}:${containerPort}/${protocol}`,
			];

			// Add environment variables
			if (config.environment) {
				for (const [key, value] of Object.entries(config.environment)) {
					dockerArgs.push("-e", `${key}=${value}`);
				}
			}

			// Add volumes
			if (config.volumes) {
				for (const volume of config.volumes) {
					dockerArgs.push("-v", volume);
				}
			}

			// Add resource limits
			if (config.memory) dockerArgs.push("-m", config.memory);
			if (config.cpus) dockerArgs.push("--cpus", config.cpus);

			// Add image
			dockerArgs.push(imageName, ...(config.command ?? []));

			const { stdout } = await execFileAsync("docker", dockerArgs);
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
		} finally {
			this.activeCreatePorts.delete(config.port);
			this.portReservations.delete(config.port);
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

			await execFileAsync("docker", ["start", serverId]);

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

			await execFileAsync("docker", ["stop", serverId]);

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

			try {
				await execFileAsync("docker", ["rm", "-f", serverId]);
			} catch (error) {
				const stderr = String((error as { stderr?: string }).stderr ?? "");
				if (!stderr.toLowerCase().includes("no such container")) throw error;
			}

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
			const { stdout } = await execFileAsync("docker", [
				"inspect", "--format={{.State.Status}}", serverId,
			]);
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

	async getServerLogs(
		serverId: string,
		tail = 500,
	): Promise<ServerManagerResponse<string>> {
		try {
			const safeTail = Math.max(1, Math.min(Math.trunc(tail), 5000));
			const { stdout, stderr } = await execFileAsync("docker", [
				"logs",
				"--timestamps",
				"--tail",
				String(safeTail),
				serverId,
			], { maxBuffer: 5 * 1024 * 1024 });
			return {
				success: true,
				data: `${stdout}${stderr}`,
				timestamp: new Date(),
			};
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			logger.error({ serverId, error: errorMsg }, "Failed to get server logs");
			return { success: false, error: errorMsg, timestamp: new Date() };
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
