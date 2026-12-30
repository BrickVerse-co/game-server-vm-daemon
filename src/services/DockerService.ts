import { execFile } from "child_process";
import { promisify } from "util";
import { writeFile, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { logger } from "../utils/logger";
import {
	GameServer,
	GameServerConfig,
	ServerManagerResponse,
} from "../types";

const execFileAsync = promisify(execFile);

const PORT_RANGE = {
	min: Number.parseInt(process.env.GAME_PORT_START || "30000", 10),
	max: Number.parseInt(process.env.GAME_PORT_END || "31999", 10),
};

if (!Number.isInteger(PORT_RANGE.min) || !Number.isInteger(PORT_RANGE.max)
	|| PORT_RANGE.min < 1024 || PORT_RANGE.max > 65535 || PORT_RANGE.min > PORT_RANGE.max)
	throw new Error("GAME_PORT_START/GAME_PORT_END must define a valid UDP port range");

export class DockerService {
	private servers: Map<string, GameServer> = new Map();
	private portReservations: Map<number, number> = new Map();
	private activeCreatePorts: Set<number> = new Set();
	private startTime: Date = new Date();
	private warmPoolOperation?: Promise<void>;

	private async listWarmRuntimes(): Promise<Array<{ name: string; port: number; image: string }>> {
		const { stdout } = await execFileAsync("docker", [
			"ps", "--filter", "label=brickverse.warm-runtime=true",
			"--format", '{{.Names}}\t{{.Label "brickverse.host-port"}}\t{{.Image}}',
		]);
		return stdout.split(/\r?\n/).filter(Boolean).map((line) => {
			const [name, portText, image] = line.split("\t");
			return { name, port: Number.parseInt(portText, 10), image };
		}).filter((runtime) => runtime.name.startsWith("brickverse-warm-") && Number.isInteger(runtime.port));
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
		const warmRuntimes = await this.listWarmRuntimes();
		for (const runtime of warmRuntimes) {
			if (!this.portReservations.has(runtime.port) && !this.activeCreatePorts.has(runtime.port)) {
				this.portReservations.set(runtime.port, Date.now() + 30_000);
				return runtime.port;
			}
		}
		return this.reserveUnusedPort();
	}

	private async reserveUnusedPort(): Promise<number> {
		const usedPorts = await this.getUsedPorts();

		// Cycle through port range to find a free port
		for (let port = PORT_RANGE.min; port <= PORT_RANGE.max; port++) {
			if (!usedPorts.includes(port) && !this.portReservations.has(port) && !this.activeCreatePorts.has(port)) {
				this.portReservations.set(port, Date.now() + 30_000);
				return port;
			}
		}

		throw new Error("No free ports available");
	}

	async maintainWarmPool(image: string, targetSize: number): Promise<void> {
		if (targetSize <= 0) return;
		if (this.warmPoolOperation) return this.warmPoolOperation;
		this.warmPoolOperation = this.maintainWarmPoolInternal(image, targetSize)
			.finally(() => { this.warmPoolOperation = undefined; });
		return this.warmPoolOperation;
	}

	private async maintainWarmPoolInternal(image: string, targetSize: number): Promise<void> {
		const { stdout: allWarmOutput } = await execFileAsync("docker", [
			"ps", "-a", "--filter", "label=brickverse.warm-runtime=true",
			"--format", "{{.Names}}\t{{.State}}",
		]);
		for (const line of allWarmOutput.split(/\r?\n/).filter(Boolean)) {
			const [name, state] = line.split("\t");
			if (name.startsWith("brickverse-warm-") && state !== "running") {
				logger.warn({ runtime: name, state }, "Removing failed warm runtime");
				await execFileAsync("docker", ["rm", "-f", name]);
			}
		}
		const runtimes = await this.listWarmRuntimes();
		for (const runtime of runtimes.filter((candidate) => candidate.image !== image)) {
			logger.info({ runtime: runtime.name, image: runtime.image }, "Removing stale warm runtime");
			await execFileAsync("docker", ["rm", "-f", runtime.name]);
		}
		let current = (await this.listWarmRuntimes()).filter((runtime) => runtime.image === image);
		const { stdout: assignedOutput } = await execFileAsync("docker", [
			"ps", "-a", "--filter", "label=brickverse.game-server=true", "--format", "{{.Names}}",
		]);
		const assignedCount = assignedOutput.split(/\r?\n/)
			.filter((name) => name && !name.startsWith("brickverse-warm-")).length;
		const maxServers = Math.max(1, Number.parseInt(process.env.NODE_MAX_SERVERS || "5", 10));
		const desiredSize = Math.min(targetSize, Math.max(0, maxServers - assignedCount));
		for (const runtime of current.slice(desiredSize)) {
			logger.info({ runtime: runtime.name, port: runtime.port }, "Reducing warm runtime pool");
			await execFileAsync("docker", ["rm", "-f", runtime.name]);
		}
		current = current.slice(0, desiredSize);
		const internalPort = Number.parseInt(process.env.WORLD_SERVER_INTERNAL_PORT || "24221", 10);
		const memory = process.env.WARM_RUNTIME_MEMORY || "2g";
		const cpus = process.env.WARM_RUNTIME_CPUS || "2";
		for (let index = current.length; index < desiredSize; index++) {
			const port = await this.reserveUnusedPort();
			const name = `brickverse-warm-${randomUUID()}`;
			try {
				await execFileAsync("docker", [
					"run", "-d", "--name", name, "--restart", "unless-stopped",
					"--label", "brickverse.game-server=true",
					"--label", "brickverse.warm-runtime=true",
					"--label", `brickverse.host-port=${port}`,
					"-p", `${port}:${internalPort}/udp`, "-m", memory, "--cpus", cpus,
					image, "-network", "server", "-warm-pool", "-port", String(internalPort),
				]);
				logger.info({ name, port, image }, "Warm world runtime started");
			} finally {
				this.portReservations.delete(port);
			}
		}
	}

	private async claimWarmRuntime(config: GameServerConfig): Promise<GameServer | null> {
		const runtime = (await this.listWarmRuntimes())
			.find((candidate) => candidate.port === config.port && candidate.image === config.image);
		if (!runtime) return null;
		await execFileAsync("docker", ["rename", runtime.name, config.name]);
		const assignmentPath = join(tmpdir(), `brickverse-assignment-${randomUUID()}.env`);
		const token = config.command?.find((value, index, values) => values[index - 1] === "-token");
		if (!token) throw new Error("Warm runtime assignment requires a host token");
		try {
			await writeFile(assignmentPath, `TOKEN=${token}\nPORT=${config.containerPort ?? config.port}\n`, { mode: 0o600 });
			await execFileAsync("docker", ["cp", assignmentPath, `${config.name}:/run/brickverse/assignment.pending`]);
			await execFileAsync("docker", ["exec", "-u", "0", config.name, "chown", "10001:10001", "/run/brickverse/assignment.pending"]);
			await execFileAsync("docker", ["exec", "-u", "0", config.name, "mv", "/run/brickverse/assignment.pending", "/run/brickverse/assignment.env"]);
		} finally {
			await unlink(assignmentPath).catch(() => undefined);
		}
		const { stdout } = await execFileAsync("docker", ["inspect", "--format={{.Id}}", config.name]);
		const server: GameServer = {
			id: stdout.trim(), name: config.name, status: "running", port: config.port,
			image: config.image, createdAt: new Date(), startedAt: new Date(),
		};
		this.servers.set(config.name, server);
		logger.info({ serverId: config.name, runtime: runtime.name, port: config.port }, "Warm runtime assigned");
		const targetSize = Math.max(0, Number.parseInt(process.env.WARM_POOL_SIZE || "0", 10));
		void this.maintainWarmPool(config.image, targetSize)
			.catch((error) => logger.error({ error }, "Failed to replenish warm runtime pool"));
		return server;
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
			if (config.port < PORT_RANGE.min || config.port > PORT_RANGE.max)
				throw new Error(`Host port must be within ${PORT_RANGE.min}-${PORT_RANGE.max}`);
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
			const warmServer = await this.claimWarmRuntime(config);
			if (warmServer) {
				return { success: true, data: warmServer, timestamp: new Date() };
			}

			const imageName = config.image;

			const dockerArgs = [
				"run", "-d", "--pull=never", "--name", serverId, "--restart", "unless-stopped",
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
