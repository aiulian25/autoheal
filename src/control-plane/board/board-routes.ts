import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { API_ROUTES, BOARD_COLUMN_QUERY } from "../../shared/api.js";
import { BOARD_COLUMN_KEYS } from "../../shared/view-preferences.js";
import { parseBody } from "../http/errors.js";
import type { BoardService } from "./board-service.js";

const columnParameters = z.object({ column: z.enum(BOARD_COLUMN_KEYS) });
const columnQuery = z.object({ [BOARD_COLUMN_QUERY.offset]: z.coerce.number().int().min(0) });

export function registerBoardRoutes(app: FastifyInstance, boardService: BoardService) {
  app.get(API_ROUTES.board, async (request) => boardService.board(request.authSession!.user.id));
  app.get(API_ROUTES.boardColumn, async (request) => {
    const { column } = parseBody(columnParameters, request.params);
    const offset = parseBody(columnQuery, request.query)[BOARD_COLUMN_QUERY.offset];
    return boardService.column(request.authSession!.user.id, column, offset);
  });
}
