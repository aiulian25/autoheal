import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { API_ERRORS, API_ROUTES } from "../../shared/api.js";
import { AUDIT_ACTIONS, HTTP_STATUS, TARGET_INTEGRATION } from "../../shared/constants.js";
import {
  networkAskBodySchema,
  networkDeviceBodySchema,
  routerContractBodySchema,
  routerCertificateBodySchema,
  routerSettingsBodySchema,
  type RouterSettingsView,
} from "../../shared/network.js";
import { DomainError } from "../domain-error.js";
import { parseBody } from "../http/errors.js";
import { actorOf } from "../http/request-context.js";
import type { ControlPlaneServices } from "../services.js";
import { NETWORK_PERIODS, type NetworkPeriod } from "./network-watch.js";

// Device names, addresses and who talks to whom are a home's private details: for admins.
const macParameters = z.object({ mac: z.string().regex(/^[0-9a-f:]{17}$/) });
const periodQuery = z.object({ period: z.enum(Object.keys(NETWORK_PERIODS) as [NetworkPeriod]).optional() });
// The snapshot the page showed; none from a page older than this.
const firewallConfirmBody = z.object({ snapshotAt: z.number().int().nonnegative().nullable().optional() });
const REPORT_FILE = "network-report.csv";

export function registerNetworkRoutes(app: FastifyInstance, services: ControlPlaneServices) {
  const { routerSettings, networkWatch, networkReview, networkSpeed, ollamaServers, auditLog, routerLogPort } =
    services;

  app.get(API_ROUTES.routerSettings, async (): Promise<RouterSettingsView> => ({
    ...routerSettings.view(),
    logPort: routerLogPort,
    ollamaServerId: ollamaServers.routerServerId(),
  }));
  app.post(API_ROUTES.routerCertificate, async (request) =>
    routerSettings.certificateAt(parseBody(routerCertificateBodySchema, request.body).url),
  );
  app.post(API_ROUTES.routerProbe, async (request) =>
    routerSettings.probe(parseBody(routerSettingsBodySchema, request.body)),
  );
  app.put(API_ROUTES.routerSettings, async (request, reply) => {
    await routerSettings.save(actorOf(request), parseBody(routerSettingsBodySchema, request.body));
    // Its first reading, not waited for; the next tick tries again should this one fail.
    void networkWatch.tick().catch(() => undefined);
    return reply.code(HTTP_STATUS.noContent).send();
  });
  app.delete(API_ROUTES.routerSettings, async (request, reply) => {
    routerSettings.remove(actorOf(request));
    return reply.code(HTTP_STATUS.noContent).send();
  });
  app.put(API_ROUTES.routerContract, async (request, reply) => {
    routerSettings.saveContract(actorOf(request), parseBody(routerContractBodySchema, request.body));
    return reply.code(HTTP_STATUS.noContent).send();
  });

  app.get(API_ROUTES.network, async () => networkWatch.overview());
  app.get(API_ROUTES.networkDevices, async (request) =>
    networkWatch.devices(parseBody(periodQuery, request.query).period),
  );
  app.get(API_ROUTES.networkDevice, async (request) => {
    const { mac } = parseBody(macParameters, request.params);
    const detail = networkWatch.deviceDetail(mac);
    if (detail === null) throw new DomainError(API_ERRORS.networkDeviceNotFound);
    return { ...detail, run: networkReview.runOf(mac) };
  });
  app.put(API_ROUTES.networkDevice, async (request, reply) => {
    const { mac } = parseBody(macParameters, request.params);
    const change = parseBody(networkDeviceBodySchema, request.body);
    if (services.networkStore.device(mac) === undefined) throw new DomainError(API_ERRORS.networkDeviceNotFound);
    services.networkStore.changeDevice(mac, change);
    auditLog.recordUserAction(
      actorOf(request),
      AUDIT_ACTIONS.networkDeviceChanged,
      { kind: TARGET_INTEGRATION, id: "router" },
      { mac, ...change },
    );
    return reply.code(HTTP_STATUS.noContent).send();
  });
  app.get(API_ROUTES.networkInternet, async () => ({
    ...networkWatch.internet(),
    run: networkSpeed.status(),
  }));
  app.post(API_ROUTES.networkSpeedTest, async (request, reply) => {
    networkSpeed.start();
    auditLog.recordUserAction(actorOf(request), AUDIT_ACTIONS.networkSpeedTestStarted, {
      kind: TARGET_INTEGRATION,
      id: "router",
    });
    return reply.code(HTTP_STATUS.noContent).send();
  });
  app.get(API_ROUTES.networkInternetReport, async (_request, reply) =>
    reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="${REPORT_FILE}"`)
      .send(networkWatch.internetReport()),
  );
  app.get(API_ROUTES.networkFirewall, async () => networkWatch.firewall());
  app.post(API_ROUTES.networkFirewallConfirm, async (request, reply) => {
    // A page from before it said which snapshot it showed is asked to look again, not taken as confirming the latest.
    const { snapshotAt } = parseBody(firewallConfirmBody, request.body ?? {});
    if (snapshotAt === undefined || snapshotAt === null) throw new DomainError(API_ERRORS.networkSnapshotChanged);
    networkWatch.confirmExposure(snapshotAt);
    auditLog.recordUserAction(
      actorOf(request),
      AUDIT_ACTIONS.networkExposureConfirmed,
      { kind: TARGET_INTEGRATION, id: "router" },
      { snapshotAt },
    );
    return reply.code(HTTP_STATUS.noContent).send();
  });
  app.get(API_ROUTES.networkMap, async () => networkWatch.map());
  app.get(API_ROUTES.networkReports, async () => networkReview.reports());
  app.post(API_ROUTES.networkAsk, async (request) => ({
    started: networkReview.explain(parseBody(networkAskBodySchema, request.body).mac),
  }));
}
