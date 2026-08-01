import fs from "node:fs/promises";
import path from "node:path";

import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  type WAMessage,
  type WASocket,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

import { isSafeAccountId } from "./auth.js";
import type { CreateSessionRequest, SessionConfig, SessionSnapshot, SessionStatus } from "./types.js";

const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const baileysLogger = pino({ level: process.env.LOG_LEVEL === "debug" ? "info" : "warn" });

interface ManagedSession {
  config: SessionConfig;
  socket?: WASocket;
  status: SessionStatus;
  qrBase64?: string;
  phoneNumber?: string;
  reconnecting: boolean;
  /** When false, close events must not auto-reconnect (soft disconnect). */
  shouldReconnect: boolean;
}

export class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  /** Minimal outbound message cache so Baileys retry / getMessage can resolve. */
  private readonly messageStore = new Map<string, WAMessage["message"]>();

  constructor(private readonly sessionsDir: string) {}

  async restore(): Promise<void> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    for (const entry of await fs.readdir(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const config = await this.readConfig(entry.name);
      if (config) {
        logger.info({ accountId: entry.name }, "Restoring WhatsApp session from disk");
        await this.ensureConnected(config);
      }
    }
  }

  async create(request: CreateSessionRequest): Promise<SessionSnapshot> {
    if (!request.account_id || !request.webhook_secret) {
      throw new Error("account_id and webhook_secret are required");
    }
    const callbackUrl = request.callback_url || this.defaultCallbackUrl(
      request.odoo_base_url,
      request.account_id,
    );
    if (!callbackUrl) throw new Error("callback_url or odoo_base_url is required");
    const config: SessionConfig = {
      accountId: request.account_id,
      callbackUrl,
      webhookSecret: request.webhook_secret,
      sendReadReceipts: request.send_read_receipts !== false,
    };
    await this.writeConfig(config);
    const existing = this.sessions.get(config.accountId);
    if (existing) {
      existing.shouldReconnect = true;
    }
    await this.ensureConnected(config);
    return this.snapshot(request.account_id);
  }

  get(accountId: string): SessionSnapshot | undefined {
    return this.sessions.has(accountId) ? this.snapshot(accountId) : undefined;
  }

  health(): Record<string, SessionStatus> {
    return Object.fromEntries(
      [...this.sessions.entries()].map(([id, session]) => [id, session.status]),
    );
  }

  /**
   * Soft disconnect: close the socket but keep auth on disk so Connect can
   * restore without a new QR scan. Must NOT wipe credentials.
   */
  async disconnect(accountId: string): Promise<boolean> {
    const session = this.sessions.get(accountId);
    if (!session) return false;
    session.shouldReconnect = false;
    try {
      session.socket?.end(undefined);
    } catch {
      /* ignore */
    }
    session.socket = undefined;
    session.status = "disconnected";
    session.qrBase64 = undefined;
    await this.notifyConnection(session);
    return true;
  }

  /** Hard logout: unlink device and delete saved credentials. */
  async logout(accountId: string): Promise<void> {
    const session = this.sessions.get(accountId);
    if (session) {
      session.shouldReconnect = false;
      try {
        await session.socket?.logout();
      } catch {
        /* best-effort */
      }
      try {
        session.socket?.end(undefined);
      } catch {
        /* ignore */
      }
      this.sessions.delete(accountId);
    }
    await fs.rm(this.sessionDir(accountId), { recursive: true, force: true });
  }

  async sendText(accountId: string, to: string, body: string): Promise<string> {
    if (!accountId || !to || body === undefined || body === null || body === "") {
      throw new Error("account_id, to, and body are required");
    }
    const session = this.requireConnected(accountId);
    const jid = this.toJid(to);
    logger.info({ accountId, jid }, "Sending text message");
    try {
      const result = await session.socket!.sendMessage(jid, { text: body });
      const messageId = result?.key.id || "";
      if (result?.message) {
        this.messageStore.set(`${jid}|${messageId}`, result.message);
      }
      return messageId;
    } catch (error) {
      logger.error({ err: error, accountId, jid }, "sendText failed");
      throw error;
    }
  }

  async sendMedia(
    accountId: string,
    to: string,
    mediaBase64: string,
    mimetype: string,
    filename?: string,
    caption?: string,
  ): Promise<string> {
    if (!accountId || !to || !mediaBase64 || !mimetype) {
      throw new Error("account_id, to, media_base64, and mimetype are required");
    }
    const session = this.requireConnected(accountId);
    const jid = this.toJid(to);
    const buffer = Buffer.from(mediaBase64, "base64");
    const message = mimetype.startsWith("image/")
      ? { image: buffer, caption: caption || "" }
      : mimetype.startsWith("video/")
        ? { video: buffer, caption: caption || "" }
        : mimetype.startsWith("audio/")
          ? { audio: buffer, mimetype, ptt: false }
          : { document: buffer, mimetype, fileName: filename || "attachment" };
    logger.info({ accountId, jid, mimetype }, "Sending media message");
    try {
      const result = await session.socket!.sendMessage(jid, message);
      const messageId = result?.key.id || "";
      if (result?.message) {
        this.messageStore.set(`${jid}|${messageId}`, result.message);
      }
      return messageId;
    } catch (error) {
      logger.error({ err: error, accountId, jid, mimetype }, "sendMedia failed");
      throw error;
    }
  }

  async fetchBlocklist(accountId: string): Promise<{ jids: string[] }> {
    const session = this.requireConnected(accountId);
    const list = await session.socket!.fetchBlocklist();
    return {
      jids: (list || []).filter((jid): jid is string => typeof jid === "string"),
    };
  }

  async updateBlockStatus(
    accountId: string,
    jid: string,
    block: boolean,
  ): Promise<{ ok: boolean }> {
    const session = this.requireConnected(accountId);
    await session.socket!.updateBlockStatus(this.toJid(jid), block ? "block" : "unblock");
    return { ok: true };
  }

  historyStatus(accountId: string): Record<string, unknown> {
    const session = this.requireSession(accountId);
    return {
      available: true,
      syncComplete: true,
      syncing: false,
      connected: session.status === "connected",
      progress: 100,
      counts: { contacts: 0, chats: 0, messages: 0 },
      truncated: false,
    };
  }

  historyPage(accountId: string): Record<string, unknown> {
    this.requireSession(accountId);
    return {
      contacts: [],
      chats: [],
      messages: [],
      nextCursor: 0,
      done: true,
    };
  }

  private async ensureConnected(config: SessionConfig): Promise<void> {
    const existing = this.sessions.get(config.accountId);
    if (existing?.socket || existing?.reconnecting) return;
    const session: ManagedSession = existing || {
      config,
      status: "connecting",
      reconnecting: false,
      shouldReconnect: true,
    };
    session.config = config;
    session.reconnecting = true;
    session.shouldReconnect = true;
    session.status = "connecting";
    this.sessions.set(config.accountId, session);

    const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir(config.accountId));
    let version: [number, number, number];
    try {
      const live = await fetchLatestWaWebVersion();
      version = live.version;
    } catch {
      const fallback = await fetchLatestBaileysVersion();
      version = fallback.version;
    }

    const socket = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      browser: Browsers.macOS("Chrome"),
      logger: baileysLogger.child({ accountId: config.accountId }),
      printQRInTerminal: false,
      version,
      markOnlineOnConnect: false,
      getMessage: async (key) => {
        if (!key.remoteJid || !key.id) return undefined;
        return this.messageStore.get(`${key.remoteJid}|${key.id}`) || undefined;
      },
    });
    session.socket = socket;
    session.reconnecting = false;
    socket.ev.on("creds.update", saveCreds);
    socket.ev.on("connection.update", async (update) => {
      if (update.qr) {
        session.qrBase64 = await QRCode.toDataURL(update.qr);
        session.status = "qr_pending";
        await this.notifyConnection(session);
      }
      if (update.connection === "open") {
        session.status = "connected";
        session.qrBase64 = undefined;
        session.phoneNumber = socket.user?.id?.split(":")[0];
        logger.info({ accountId: config.accountId, phone: session.phoneNumber }, "WhatsApp connected");
        await this.notifyConnection(session);
      }
      if (update.connection === "close") {
        session.socket = undefined;
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } })
          ?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        session.status = loggedOut ? "logged_out" : "disconnected";
        logger.warn({ accountId: config.accountId, code, loggedOut }, "WhatsApp connection closed");
        await this.notifyConnection(session);
        if (!loggedOut && session.shouldReconnect) {
          setTimeout(() => void this.ensureConnected(config), 5_000);
        }
      }
    });
    socket.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages) await this.notifyMessage(session, message);
    });
  }

  private async notifyMessage(session: ManagedSession, message: WAMessage): Promise<void> {
    const remoteJid = message.key.remoteJid || "";
    if (!remoteJid || remoteJid === "status@broadcast") return;
    const content = message.message || {};
    const text = typeof content.conversation === "string"
      ? content.conversation
      : typeof (content.extendedTextMessage as { text?: unknown })?.text === "string"
        ? (content.extendedTextMessage as { text: string }).text
        : "";
    await this.postWebhook(session, "incoming", {
      account_id: session.config.accountId,
      secret: session.config.webhookSecret,
      messages: [{
        id: message.key.id,
        from: remoteJid.split("@")[0],
        chat_jid: remoteJid,
        sender_name: message.pushName || "",
        timestamp: Number(message.messageTimestamp || Date.now() / 1000),
        type: "text",
        text: { body: text },
        chat_type: remoteJid.endsWith("@g.us") ? "group" : "direct",
        participant: message.key.participant || undefined,
        from_me: Boolean(message.key.fromMe),
      }],
    });
  }

  private async notifyConnection(session: ManagedSession): Promise<void> {
    await this.postWebhook(session, "connection", {
      account_id: session.config.accountId,
      secret: session.config.webhookSecret,
      state: session.status,
      qr_base64: session.qrBase64,
      phone_number: session.phoneNumber,
    });
  }

  private async postWebhook(
    session: ManagedSession,
    endpoint: "incoming" | "connection",
    params: Record<string, unknown>,
  ): Promise<void> {
    const url = session.config.callbackUrl.replace("/webhook/incoming", `/webhook/${endpoint}`);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", params }),
      });
      if (!response.ok) logger.warn({ status: response.status, url }, "Odoo webhook rejected");
    } catch (error) {
      logger.warn({ error, url }, "Odoo webhook request failed");
    }
  }

  private requireSession(accountId: string): ManagedSession {
    const session = this.sessions.get(accountId);
    if (!session) {
      throw new Error(
        `Session not found for account_id=${accountId}. ` +
          "Reconnect the WhatsApp account in Odoo (Connect / scan QR). " +
          "If this keeps happening after CapRover redeploys, mount a persistent volume on /data/sessions.",
      );
    }
    return session;
  }

  private requireConnected(accountId: string): ManagedSession {
    const session = this.requireSession(accountId);
    if (session.status !== "connected" || !session.socket) {
      throw new Error(
        `WhatsApp session is not connected (status=${session.status}) for account_id=${accountId}. ` +
          "Open the account in Odoo and click Connect / Refresh Status.",
      );
    }
    return session;
  }

  private snapshot(accountId: string): SessionSnapshot {
    const session = this.requireSession(accountId);
    return {
      account_id: accountId,
      status: session.status,
      qr_base64: session.qrBase64,
      phone_number: session.phoneNumber,
    };
  }

  private sessionDir(accountId: string): string {
    if (!isSafeAccountId(accountId)) throw new Error("Invalid account_id");
    return path.join(this.sessionsDir, accountId);
  }

  private async writeConfig(config: SessionConfig): Promise<void> {
    const directory = this.sessionDir(config.accountId);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "config.json"), JSON.stringify(config), "utf8");
  }

  private async readConfig(accountId: string): Promise<SessionConfig | undefined> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.sessionDir(accountId), "config.json"), "utf8"));
    } catch {
      return undefined;
    }
  }

  private defaultCallbackUrl(baseUrl: string | undefined, accountId: string): string | undefined {
    if (!baseUrl) return undefined;
    const db = accountId.split("_").slice(0, -1).join("_");
    return `${baseUrl.replace(/\/$/, "")}/open_whatsapp_connector/webhook/incoming?db=${encodeURIComponent(db)}`;
  }

  private toJid(number: string): string {
    const raw = (number || "").trim();
    if (!raw) throw new Error("Recipient number is empty");
    if (raw.includes("@")) {
      // Keep group/newsletter JIDs; strip a leading + from PN JIDs only.
      if (raw.endsWith("@s.whatsapp.net") || raw.endsWith("@lid")) {
        const [user, host] = raw.split("@");
        return `${user.replace(/^\+/, "").split(":")[0]}@${host}`;
      }
      return raw;
    }
    const digits = raw.replace(/\D/g, "");
    if (!digits) throw new Error(`Invalid recipient number: ${number}`);
    return `${digits}@s.whatsapp.net`;
  }
}
