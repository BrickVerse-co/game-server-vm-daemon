/**
 * Azure Container Registry configuration
 */
export interface ACRConfig {
	registryUrl: string;
	username: string;
	password: string;
}

/**
 * Game server configuration
 */
export interface GameServerConfig {
	name: string;
	image: string;
	/** Port exposed by the game server inside its container. Defaults to port. */
	containerPort?: number;
	/** Docker port mapping protocol. Defaults to tcp for backwards compatibility. */
	protocol?: "tcp" | "udp";
	/** Arguments appended to the image ENTRYPOINT. */
	command?: string[];
	port: number;
	environment?: Record<string, string>;
	volumes?: string[];
	memory?: string;
	cpus?: string;
	registry?: ACRConfig;
}

/**
 * Game server state
 */
export interface GameServer {
	id: string;
	name: string;
	status: "created" | "running" | "stopped" | "error";
	port: number;
	image: string;
	createdAt: Date;
	startedAt?: Date;
	stoppedAt?: Date;
}

/**
 * Standard API response
 */
export interface ServerManagerResponse<T = unknown> {
	success: boolean;
	data?: T;
	error?: string;
	timestamp: Date;
}

/**
 * Health check response
 */
export interface HealthStatus {
	status: "healthy" | "degraded" | "unhealthy";
	timestamp: Date;
	uptime: number;
	containersManaged: number;
}
