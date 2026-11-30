import type { FastifyInstance } from "fastify";
import { API_ROUTES } from "../../shared/api.js";
import { actorOf } from "../http/request-context.js";
import type { SelfUpdateService } from "./self-update-service.js";

export function registerSelfUpdateRoutes(app: FastifyInstance, selfUpdate: SelfUpdateService) {
  app.get(API_ROUTES.selfUpdate, async () => selfUpdate.view());
  app.post(API_ROUTES.selfUpdate, async (request) => selfUpdate.start(actorOf(request)));
}
