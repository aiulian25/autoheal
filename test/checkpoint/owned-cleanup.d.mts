interface FixtureVolume {
  Name: string;
  Labels?: Record<string, string> | null;
}
interface FixtureEngine {
  inspect(name: string): Promise<unknown>;
  stop(name: string, graceSeconds: number): Promise<void>;
  removeStopped(name: string): Promise<void>;
  removeVolume(name: string): Promise<void>;
  volumes(label: string): Promise<FixtureVolume[]>;
}
export const FIXTURE_LABEL: string;
export const JOURNAL_LABEL: string;
export function engineSocket(environment: NodeJS.ProcessEnv): string;
export function removeOwned(
  docker: FixtureEngine,
  own: { prefix: string; containers: readonly string[]; volumes: readonly string[] },
): Promise<string[]>;
