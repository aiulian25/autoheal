import { describe, expect, it } from "vitest";
import { directEngineId, engineSocket } from "./engine-socket.js";

describe("the engine a test's own client talks to", () => {
  it("is the one the docker command is pointed at, by its socket", () => {
    expect(engineSocket({})).toBe("/var/run/docker.sock");
    expect(engineSocket({ DOCKER_HOST: "" })).toBe("/var/run/docker.sock");
    expect(engineSocket({ DOCKER_HOST: "unix:///run/sandbox/docker.sock" })).toBe("/run/sandbox/docker.sock");
  });

  it("is refused, naming the engine, where the command reaches one with no socket here", () => {
    expect(() => engineSocket({ DOCKER_HOST: "tcp://127.0.0.1:23760" })).toThrow("tcp://127.0.0.1:23760");
  });

  it("has no id to compare where no client of its own can be made, and asks no engine", async () => {
    expect(await directEngineId({ DOCKER_HOST: "tcp://127.0.0.1:23760" })).toBeNull();
  });
});
