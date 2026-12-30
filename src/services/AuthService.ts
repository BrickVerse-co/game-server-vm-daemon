import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { timingSafeEqual } from "crypto";

type AuthState = {
	currentSecret: string;
	previousSecret?: string;
	previousExpiresAt?: number;
};

export class AuthService {
	private state: AuthState;
	private readonly statePath = process.env.AUTH_STATE_PATH || "/app/data/node-auth.json";

	constructor(initialSecret: string) {
		this.state = { currentSecret: initialSecret };
		try {
			const saved = JSON.parse(readFileSync(this.statePath, "utf8")) as AuthState;
			if (saved.currentSecret) this.state = saved;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		this.persist();
	}

	get currentSecret(): string {
		return this.state.currentSecret;
	}

	isAuthenticated(token: string | null): boolean {
		if (!token) return false;
		if (this.matches(token, this.state.currentSecret)) return true;
		return Boolean(this.state.previousSecret
			&& (this.state.previousExpiresAt ?? 0) > Date.now()
			&& this.matches(token, this.state.previousSecret));
	}

	rotate(newSecret: string, graceSeconds: number): void {
		if (newSecret.length < 32 || newSecret.includes("\r") || newSecret.includes("\n"))
			throw new Error("New node secret is invalid");
		if (this.matches(newSecret, this.state.currentSecret)) return;
		const next = {
			currentSecret: newSecret,
			previousSecret: this.state.currentSecret,
			previousExpiresAt: Date.now() + Math.max(60, Math.min(graceSeconds, 86_400)) * 1000,
		};
		this.persist(next);
		this.state = next;
	}

	private matches(actualValue: string, expectedValue: string): boolean {
		const actual = Buffer.from(actualValue);
		const expected = Buffer.from(expectedValue);
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	}

	private persist(state = this.state): void {
		mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
		const temporary = `${this.statePath}.tmp`;
		writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
		renameSync(temporary, this.statePath);
	}
}
