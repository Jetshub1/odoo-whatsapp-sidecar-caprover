import express, { type NextFunction, type Request, type Response } from "express";
import pino from "pino";

import { isAuthorized, parseApiKeys } from "./auth.js";
import { SessionManager } from "./session-manager.js";
import type { CreateSessionRequest } from "./types.js";

const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const port = Number.parseInt(process.env.PORT || "3100", 10);
const sessionsDir = process.env.SESSIONS_DIR || "./sessions";
const apiKeys = parseApiKeys(process.env.API_KEY);

const manager = new SessionManager(sessionsDir);
const app = express();
app.use(express.json({ limit: "75mb" }));

app.get("/health", async (_request, response) => {
  response.json(await manager.healthDetailed());
});

app.use((request: Request, response: Response, next: NextFunction) => {
  if (!apiKeys.size) {
    response.status(503).json({ error: "API_KEY must be configured" });
    return;
  }
  if (!isAuthorized(apiKeys, request.header("X-Api-Key") || undefined)) {
    response.status(401).json({ error: "Invalid API key" });
    return;
  }
  next();
});

app.post("/session/create", async (request, response, next) => {
  try {
    response.json(await manager.create(request.body as CreateSessionRequest));
  } catch (error) {
    next(error);
  }
});

app.get("/session/:id/status", (request, response) => {
  const session = manager.get(request.params.id);
  if (!session) {
    response.status(404).json({ error: "Session not found" });
    return;
  }
  response.json(session);
});

app.get("/session/:id/qr", (request, response) => {
  const session = manager.get(request.params.id);
  if (!session?.qr_base64) {
    response.status(404).json({ error: "No QR code available" });
    return;
  }
  response.json({ qr_base64: session.qr_base64 });
});

app.post("/session/:id/history/arm", (request, response) => {
  response.json({ armed: false, message: "History capture is not implemented" });
});

app.post("/session/:id/history/resync", (request, response) => {
  response.json({ started: false, message: "History capture is not implemented" });
});

app.get("/session/:id/history/status", (request, response, next) => {
  try {
    response.json(manager.historyStatus(request.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/session/:id/history", (request, response, next) => {
  try {
    response.json(manager.historyPage(request.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/session/:id/disconnect", async (request, response, next) => {
  try {
    // Soft disconnect — keep credentials on disk so Connect can restore
    // without a new QR scan. Must not call logout().
    const ok = await manager.disconnect(request.params.id);
    response.json({ success: ok });
  } catch (error) {
    next(error);
  }
});

app.post("/session/:id/logout", async (request, response, next) => {
  try {
    await manager.logout(request.params.id);
    response.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.get("/session/:id/blocklist", async (request, response, next) => {
  try {
    response.json(await manager.fetchBlocklist(request.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/session/:id/contacts/:jid/block", async (request, response, next) => {
  try {
    response.json(await manager.updateBlockStatus(request.params.id, request.params.jid, true));
  } catch (error) {
    next(error);
  }
});

app.post("/session/:id/contacts/:jid/unblock", async (request, response, next) => {
  try {
    response.json(await manager.updateBlockStatus(request.params.id, request.params.jid, false));
  } catch (error) {
    next(error);
  }
});

app.post("/send/text", async (request, response, next) => {
  try {
    const { account_id: accountId, to, body, reply_to: replyTo } = request.body;
    response.json({ message_id: await manager.sendText(accountId, to, body, replyTo) });
  } catch (error) {
    next(error);
  }
});

app.post("/send/media", async (request, response, next) => {
  try {
    const {
      account_id: accountId,
      to,
      media_base64: mediaBase64,
      mimetype,
      filename,
      caption,
      ptt,
      gif_playback: gifPlayback,
    } = request.body;
    response.json({
      message_id: await manager.sendMedia(accountId, to, mediaBase64, mimetype, filename, caption, {
        ptt: !!ptt,
        gifPlayback: !!gifPlayback,
      }),
    });
  } catch (error) {
    next(error);
  }
});

app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  const message = error instanceof Error ? error.message : "Unexpected error";
  logger.warn({ error }, "Sidecar request failed");
  const timedOut = /timed out/i.test(message);
  const notConnected = /not connected|Session not found|WebSocket is not open/i.test(message);
  const status = timedOut ? 504 : notConnected ? 503 : 400;
  response.status(status).json({ error: message });
});

await manager.restore();
const server = app.listen(port, () => logger.info({ port, sessionsDir }, "WhatsApp sidecar started"));

/** CapRover Force Rebuild sends SIGTERM — close sockets without logout/wipe so volume creds stay valid. */
function gracefulShutdown(signal: string): void {
  logger.info({ signal }, "Shutting down (keeping session credentials on disk)");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8_000).unref();
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
