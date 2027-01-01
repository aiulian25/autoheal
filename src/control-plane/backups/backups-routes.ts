import { createReadStream } from "node:fs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { API_ROUTES } from "../../shared/api.js";
import { ATTACHMENT, BACKUP_ORIGIN, HTTP_HEADERS, OCTET_STREAM } from "../../shared/constants.js";
import { parseBody } from "../http/errors.js";
import { actorOf } from "../http/request-context.js";
import type { SealedValues } from "../database/stored-secrets.js";
import type { BackupService } from "./backup-service.js";

const fileParameters = z.object({ fileName: z.string().min(1) });

export function registerBackupsRoutes(app: FastifyInstance, backups: BackupService, sealedValues: SealedValues) {
  app.get(API_ROUTES.backups, async () => backups.list());

  app.get(API_ROUTES.unreadableSecrets, async () => sealedValues.unreadable());

  app.post(API_ROUTES.backups, async (request) => backups.create(BACKUP_ORIGIN.manual, actorOf(request)));

  app.get(API_ROUTES.backupDownload, async (request, reply) => {
    const { fileName } = parseBody(fileParameters, request.params);
    const path = await backups.pathOf(fileName);
    return reply
      .header(HTTP_HEADERS.contentType, OCTET_STREAM)
      .header(HTTP_HEADERS.contentDisposition, ATTACHMENT(fileName))
      .send(createReadStream(path));
  });
}
