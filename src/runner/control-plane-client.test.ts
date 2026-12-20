import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SilentServer } from "../../test/fakes/silent-server.js";
import { ownCertificate, providedCertificate, type ServerCertificate } from "../control-plane/tls/certificate.js";
import {
  CONTROL_PLANE_TIMEOUT_MILLISECONDS,
  INSTALL_FETCH,
  WORK_POLL_INTERVAL_MILLISECONDS,
} from "../shared/constants.js";
import { RUNNER_ROUTES, type IncidentSubmission } from "../shared/protocol.js";
import {
  ControlPlaneClient,
  ControlPlaneError,
  JoinCodeRefusedError,
  PinMismatchError,
  redeemJoinCode,
  refusedForGood,
} from "./control-plane-client.js";

const TOKEN = `ahk_${"a".repeat(43)}`;
const FIXTURES = join(import.meta.dirname, "../../test/fixtures/tls");
// The fixtures' two authorities. This test run's Node trusts the first, as the suite's NODE_EXTRA_CA_CERTS has it, and
// knows nothing of the second.
const authority = (name: "trusted" | "untrusted") => readFileSync(join(FIXTURES, `${name}-ca.pem`), "utf8");
const serverUnder = (name: "trusted" | "untrusted") => {
  const file = name === "trusted" ? "server" : "untrusted-server";
  return providedCertificate({
    certificateFile: join(FIXTURES, `${file}.pem`),
    keyFile: join(FIXTURES, `${file}-key.pem`),
  });
};
// Loopback too, and not among the addresses the fixtures' certificates are for.
const ANOTHER_LOOPBACK_ADDRESS = "127.0.0.2";
const WORK = { items: [], jobs: [] };
const SUBMISSION: IncidentSubmission = {
  detectedAt: 1,
  report: {
    containerName: "app",
    image: "example:1",
    trigger: "die",
    stateSummary: "status=exited",
    healthOutputs: [],
    knownContainers: ["app"],
    protectedContainers: [],
    logs: "",
  },
};

// Far longer than any limit the tests set themselves.
const STILL_WAITING_MILLISECONDS = 3_000;

describe("the runner's connection to the control plane", () => {
  let directory: string;
  let server: Server;
  let requests: string[];

  const serve = async (material: ServerCertificate, address = "127.0.0.1") => {
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(WORK));
    });
    await new Promise<void>((resolve) => server.listen(0, address, resolve));
    return `https://${address}:${(server.address() as AddressInfo).port}`;
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "autoheal-pin-"));
    requests = [];
  });

  afterEach(() => {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("lets a rollout's canary go only on an explicit yes for that job, and on no error", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    let mode: "yes" | "no" | "malformed" = "yes";
    const bodies: unknown[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
      });
      request.on("end", () => {
        bodies.push(JSON.parse(body));
        response.statusCode = mode === "no" ? 403 : 200;
        response.end(JSON.stringify(mode === "malformed" ? { authorized: "true" } : { authorized: mode === "yes" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new ControlPlaneClient({
      url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: TOKEN,
      pin: material.pin,
    });
    const member = { name: "db", composeProject: null };
    expect(await client.authorizeRollout("job-id", [member])).toBe(true);
    mode = "no";
    expect(await client.authorizeRollout("job-id", [member])).toBe(false);
    mode = "malformed";
    expect(await client.authorizeRollout("job-id", [member])).toBe(false);
    expect(requests).toEqual(Array.from({ length: 3 }, () => `POST /runner/v1/jobs/job-id/authorize Bearer ${TOKEN}`));
    expect(bodies).toEqual(Array.from({ length: 3 }, () => ({ members: [member] })));
  });

  it("trusts the certificate Autoheal made by the key its join code names, at any address", async () => {
    const material = ownCertificate(directory, ["autoheal.example.org"], Date.now()).material;
    const url = await serve(material);
    const client = new ControlPlaneClient({ url, token: TOKEN, pin: material.pin });
    await expect(client.takeWork()).resolves.toEqual(WORK);
    expect(requests).toEqual([`GET /runner/v1/work Bearer ${TOKEN}`]);
    // By that key still, where the runner was given an authority the certificate is not under.
    const given = new ControlPlaneClient({ url, token: TOKEN, pin: material.pin }, null, [], [authority("untrusted")]);
    await expect(given.takeWork()).resolves.toEqual(WORK);
  });

  it("trades a join code with no token on the request, and tells a refusal from a failure", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    const answers = [204, 401, 503];
    const bodies: unknown[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
      });
      request.on("end", () => {
        bodies.push(JSON.parse(body));
        response.statusCode = answers.shift()!;
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const code = { url, enrolment: `ahe_${"E".repeat(43)}`, pin: material.pin };

    await expect(redeemJoinCode(code, TOKEN)).resolves.toBeUndefined();
    await expect(redeemJoinCode(code, TOKEN)).rejects.toBeInstanceOf(JoinCodeRefusedError);
    await expect(redeemJoinCode(code, TOKEN)).rejects.toBeInstanceOf(ControlPlaneError);
    expect(requests).toEqual(Array.from({ length: 3 }, () => "POST /runner/v1/join undefined"));
    expect(bodies).toEqual(Array.from({ length: 3 }, () => ({ enrolment: code.enrolment, token: TOKEN })));

    const other = ownCertificate(join(directory, "other"), ["127.0.0.1"], Date.now()).material;
    await expect(redeemJoinCode({ ...code, pin: other.pin }, TOKEN)).rejects.toBeInstanceOf(PinMismatchError);
    expect(requests).toHaveLength(3);
  });

  it("refuses any other key before sending anything, token included", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    const url = await serve(material);
    const other = ownCertificate(join(directory, "other"), ["127.0.0.1"], Date.now()).material;
    const client = new ControlPlaneClient({ url, token: TOKEN, pin: other.pin });
    await expect(client.takeWork()).rejects.toBeInstanceOf(PinMismatchError);
    expect(requests).toEqual([]);
  });

  it("also takes a certificate under an authority it was given, for that address, as with an operator's own CA", async () => {
    const port = new URL(await serve(serverUnder("trusted"))).port;
    const strangerPin = ownCertificate(directory, ["localhost"], Date.now()).material.pin;
    const connection = { url: `https://localhost:${port}`, token: TOKEN, pin: strangerPin };
    const client = new ControlPlaneClient(connection, null, [], [authority("trusted")]);
    await expect(client.takeWork()).resolves.toEqual(WORK);
  });

  describe("with a pin, shown a certificate whose key is another", () => {
    const pinnedElsewhere = () => ownCertificate(directory, ["localhost"], Date.now()).material.pin;
    const byName = (url: string) => `https://localhost:${new URL(url).port}`;
    const clientGiven = (url: string, authorities: string[]) =>
      new ControlPlaneClient({ url, token: TOKEN, pin: pinnedElsewhere() }, null, [], authorities);

    // The server's authority is one Node trusts, and this runner was not given: it stands where a public one would.
    it("refuses one that only Node's own trust vouches for, as a public authority's is, and sends nothing", async () => {
      const url = byName(await serve(serverUnder("trusted")));
      await expect(clientGiven(url, []).takeWork()).rejects.toBeInstanceOf(PinMismatchError);
      await expect(clientGiven(url, [authority("untrusted")]).takeWork()).rejects.toBeInstanceOf(PinMismatchError);
      expect(requests).toEqual([]);
    });

    it("takes one under an authority it was given, whether or not Node itself trusts that authority", async () => {
      const url = byName(await serve(serverUnder("untrusted")));
      await expect(clientGiven(url, [authority("untrusted")]).takeWork()).resolves.toEqual(WORK);
      const both = [authority("trusted"), authority("untrusted")];
      await expect(clientGiven(url, both).takeWork()).resolves.toEqual(WORK);
    });

    it("refuses one under a given authority that is for another address", async () => {
      const url = await serve(serverUnder("trusted"), ANOTHER_LOOPBACK_ADDRESS);
      await expect(clientGiven(url, [authority("trusted")]).takeWork()).rejects.toBeInstanceOf(PinMismatchError);
      expect(requests).toEqual([]);
    });

    it("trades a join code the same way: not on Node's own trust, and under an authority it was given", async () => {
      const url = byName(await serve(serverUnder("trusted")));
      const code = { url, enrolment: `ahe_${"E".repeat(43)}`, pin: pinnedElsewhere() };
      await expect(redeemJoinCode(code, TOKEN)).rejects.toBeInstanceOf(PinMismatchError);
      expect(requests).toEqual([]);
      await expect(redeemJoinCode(code, TOKEN, [authority("trusted")])).resolves.toBeUndefined();
      expect(requests).toEqual(["POST /runner/v1/join undefined"]);
    });
  });

  it("goes on by the authorities it was given once it has read its join code again", async () => {
    const material = serverUnder("trusted");
    const fresh = `ahk_${"b".repeat(43)}`;
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      response.setHeader("content-type", "application/json");
      response.statusCode = request.headers.authorization === `Bearer ${fresh}` ? 200 : 401;
      response.end(JSON.stringify(response.statusCode === 200 ? WORK : { error: "unknown_runner" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://localhost:${(server.address() as AddressInfo).port}`;
    // Neither code names the key the control plane shows: the authority this runner was given vouches for it.
    const pinnedElsewhere = ownCertificate(directory, ["localhost"], Date.now()).material.pin;
    const reload = () => ({ url, token: fresh, pin: pinnedElsewhere });
    const client = new ControlPlaneClient(
      { url, token: TOKEN, pin: pinnedElsewhere },
      reload,
      [],
      [authority("trusted")],
    );
    await expect(client.takeWork()).rejects.toMatchObject({ status: 401 });
    await expect(client.takeWork()).resolves.toEqual(WORK);
  });

  it("leaves a runner with no pin to what Node trusts, as one set up before join codes is", async () => {
    const port = new URL(await serve(serverUnder("trusted"))).port;
    const client = new ControlPlaneClient({ url: `https://localhost:${port}`, token: TOKEN, pin: null });
    await expect(client.takeWork()).resolves.toEqual(WORK);
  });

  it("reads its join code again when the control plane's key changed, and uses the new one", async () => {
    const before = ownCertificate(join(directory, "before"), ["127.0.0.1"], Date.now()).material;
    const after = ownCertificate(join(directory, "after"), ["127.0.0.1"], Date.now()).material;
    const url = await serve(after);
    const client = new ControlPlaneClient({ url, token: TOKEN, pin: before.pin }, () => ({
      url,
      token: TOKEN,
      pin: after.pin,
    }));
    await expect(client.takeWork()).rejects.toBeInstanceOf(PinMismatchError);
    await expect(client.takeWork()).resolves.toEqual(WORK);
  });

  it("reads its join code again when its token is refused, and uses the new one", async () => {
    const material = ownCertificate(join(directory, "key"), ["127.0.0.1"], Date.now()).material;
    // This machine's runner, added again from the dashboard: a new token waits in its join file.
    const fresh = `ahk_${"b".repeat(43)}`;
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      requests.push(request.headers.authorization ?? "");
      response.setHeader("content-type", "application/json");
      response.statusCode = request.headers.authorization === `Bearer ${fresh}` ? 200 : 401;
      response.end(JSON.stringify(response.statusCode === 200 ? WORK : { error: "unknown_runner" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let reads = 0;
    const client = new ControlPlaneClient({ url, token: TOKEN, pin: material.pin }, () => {
      reads += 1;
      return { url, token: fresh, pin: material.pin };
    });
    await expect(client.takeWork()).rejects.toMatchObject({ status: 401 });
    await expect(client.takeWork()).resolves.toEqual(WORK);
    expect(requests).toEqual([`Bearer ${TOKEN}`, `Bearer ${fresh}`]);
    expect(reads).toBe(1);
  });
  it("keeps its connection for the next request when the time of an answered one runs out", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    const url = await serve(material);
    let connections = 0;
    server.on("secureConnection", () => (connections += 1));
    const client = new ControlPlaneClient({ url, token: TOKEN, pin: material.pin });
    const limit = new AbortController();
    await client.submitIncident(SUBMISSION, limit.signal);

    limit.abort();
    await client.takeWork();

    expect(connections).toBe(1);
  });

  describe("with a control plane that takes a connection and says nothing", () => {
    const PIN = "the-key-a-join-code-names";
    let silent: SilentServer;

    beforeEach(async () => {
      silent = await SilentServer.start();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await silent.close();
    });

    // What became of it, or that it waits still: for ever, when its time limit does nothing.
    const ended = (asked: Promise<unknown>) =>
      Promise.race([asked.then(String, String), pause(STILL_WAITING_MILLISECONDS, "still waiting")]);

    it.each([
      ["its key", PIN],
      ["an authority this machine trusts", null],
    ])("gives a request up when its time is over, and its connection, known by %s", async (_how, pin) => {
      const client = new ControlPlaneClient({ url: silent.url(), token: TOKEN, pin });

      expect(await ended(client.submitIncident(SUBMISSION, AbortSignal.timeout(100)))).toContain("aborted");

      expect(silent.taken).toBe(1);
      await vi.waitFor(() => expect(silent.open.size).toBe(0));
    });

    it("gives it up at once when told to stop, and one it was told to stop before it began", async () => {
      const client = new ControlPlaneClient({ url: silent.url(), token: TOKEN, pin: PIN });
      const stopping = new AbortController();
      const asked = client.takeContainerAccessWork(stopping.signal);
      await vi.waitFor(() => expect(silent.open.size).toBe(1));

      stopping.abort();

      expect(await ended(asked)).toContain("aborted");
      expect(await ended(client.takeContainerAccessWork(stopping.signal))).toContain("aborted");
      await vi.waitFor(() => expect(silent.open.size).toBe(0));
    });

    it("gives up trading its join code", async () => {
      const limit = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      const code = { url: silent.url(), enrolment: `ahe_${"E".repeat(43)}`, pin: PIN };
      const traded = redeemJoinCode(code, TOKEN);
      await vi.waitFor(() => expect(silent.open.size).toBe(1));

      limit.abort();

      expect(await ended(traded)).toContain("aborted");
      await vi.waitFor(() => expect(silent.open.size).toBe(0));
    });
  });

  describe("waiting for a decision", () => {
    let decision: Promise<unknown>;
    let client: ControlPlaneClient;
    let given: string | null;
    // As long as any other request would be given.
    const silence = () => vi.advanceTimersByTime(CONTROL_PLANE_TIMEOUT_MILLISECONDS);

    beforeEach(async () => {
      const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
      const thinking = new Promise<void>((resolve) => {
        // It answers whatever else it is asked, and keeps the decision to itself.
        server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
          if (request.url === RUNNER_ROUTES.incidents) resolve();
          else response.end(JSON.stringify(WORK));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
      client = new ControlPlaneClient({ url, token: TOKEN, pin: material.pin });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      given = null;
      decision = client.submitIncident(SUBMISSION, new AbortController().signal).then(String, String);
      void decision.then((said) => (given = String(said)));
      await thinking;
    });

    afterEach(() => {
      vi.useRealTimers();
      server.closeAllConnections();
    });

    it("goes on for as long as the control plane answers anything else", async () => {
      for (let round = 0; round < 8; round += 1) {
        vi.advanceTimersByTime(CONTROL_PLANE_TIMEOUT_MILLISECONDS - WORK_POLL_INTERVAL_MILLISECONDS);
        await client.takeWork();
        vi.advanceTimersByTime(WORK_POLL_INTERVAL_MILLISECONDS);
      }
      expect(given).toBeNull();
    });

    it("ends once the control plane has answered nothing at all for as long as any request gets", async () => {
      await client.takeWork();
      silence();
      vi.advanceTimersByTime(WORK_POLL_INTERVAL_MILLISECONDS);
      expect(await decision).toContain("aborted");
      // Nothing goes on looking after it.
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("does not post results to a server without idempotent delivery support", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    const url = await serve(material);
    const client = new ControlPlaneClient({ url, token: TOKEN, pin: material.pin });
    await expect(client.reportJobResult("job", { succeeded: true, outcome: "done", output: null })).rejects.toThrow(
      "durable result delivery support",
    );
    expect(requests).toEqual([`GET /runner/v1/result-delivery Bearer ${TOKEN}`]);
  });

  it("negotiates delivery support before posting a result, and retries a failed negotiation", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    let compatible = false;
    const paths: string[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      paths.push(request.url!);
      if (request.url === "/runner/v1/result-delivery") response.end(JSON.stringify({ version: compatible ? 1 : 0 }));
      else {
        response.statusCode = 204;
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new ControlPlaneClient({
      url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: TOKEN,
      pin: material.pin,
    });
    const result = { succeeded: true, outcome: "done", output: null };
    await expect(client.reportJobResult("job", result)).rejects.toThrow("delivery support");
    compatible = true;
    await client.reportJobResult("job", result);
    await client.reportJobResult("job", result);
    expect(paths).toEqual([
      "/runner/v1/result-delivery",
      "/runner/v1/result-delivery",
      "/runner/v1/jobs/job/result",
      "/runner/v1/jobs/job/result",
    ]);
  });

  it("keeps a result to send again when the server cannot say how it takes results, never as refused", async () => {
    const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
    let upgraded = false;
    const paths: string[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      paths.push(request.url!);
      const asking = request.url === "/runner/v1/result-delivery";
      // An older control plane has no such route: it answers as it would a result it will never take.
      response.statusCode = asking ? (upgraded ? 200 : 404) : 204;
      response.end(asking ? JSON.stringify(upgraded ? { version: 1 } : { error: "not_found" }) : undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new ControlPlaneClient({
      url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: TOKEN,
      pin: material.pin,
    });
    const result = { succeeded: true, outcome: "done", output: null };

    const failure = await client.reportJobResult("job", result).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(refusedForGood(failure)).toBe(false);

    upgraded = true;
    await client.reportJobResult("job", result);
    expect(paths).toEqual(["/runner/v1/result-delivery", "/runner/v1/result-delivery", "/runner/v1/jobs/job/result"]);
  });

  describe("asking for an install's details", () => {
    const SPEC = { own: true, folder: "/srv/stacks/wiki", compose: "services: {}\n", env: "", retry: null };
    const serving = async (answers: ((response: ServerResponse) => void)[]) => {
      const asked: string[] = [];
      const material = ownCertificate(directory, ["127.0.0.1"], Date.now()).material;
      server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
        asked.push(request.url!);
        answers.shift()!(response);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const client = new ControlPlaneClient({
        url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: TOKEN,
        pin: material.pin,
      });
      return { client, asked };
    };
    const noPause = async () => undefined;
    const dropped = (response: ServerResponse) => void response.destroy();
    const status = (code: number) => (response: ServerResponse) => {
      response.statusCode = code;
      response.end("{}");
    };
    const theSpec = (response: ServerResponse) => void response.end(JSON.stringify(SPEC));

    it("asks again after a reply lost on the way, or a control plane restarting", async () => {
      const { client, asked } = await serving([dropped, status(503), theSpec]);
      expect(await client.jobInstall("job", noPause)).toMatchObject({ folder: SPEC.folder });
      expect(asked).toHaveLength(3);
    });

    it("takes no for an answer", async () => {
      const { client, asked } = await serving([status(404)]);
      await expect(client.jobInstall("job", noPause)).rejects.toThrow("404");
      expect(asked).toHaveLength(1);
    });

    it("gives up in the end", async () => {
      const answers = Array.from({ length: INSTALL_FETCH.attempts }, () => status(503));
      const { client, asked } = await serving(answers);
      await expect(client.jobInstall("job", noPause)).rejects.toThrow("503");
      expect(asked).toHaveLength(INSTALL_FETCH.attempts);
    });
  });
});
