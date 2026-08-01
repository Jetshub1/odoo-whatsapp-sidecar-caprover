import fs from "node:fs/promises";
import path from "node:path";

import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  type AnyMessageContent,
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
/** Must stay under Odoo's HTTP read timeout (30s) so Odoo gets a JSON error, not a client timeout. */
const SEND_TIMEOUT_MS = Number.parseInt(process.env.SEND_TIMEOUT_MS || "20000", 10);
const CREDS_FILENAME = "creds.json";
const CREDS_BACKUP_FILENAME = "creds.backup.json";

/** Same fallback chain the module sidecar uses when WhatsApp rejects a platformType. */
const BROWSER_FALLBACKS = [
  Browsers.macOS("Safari"),
  Browsers.macOS("Chrome"),
  Browsers.macOS("Desktop"),
] as const;

const credsSaveQueues = new Map<string, Promise<void>>();

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms — WhatsApp socket may be stuck; reconnect the account`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface ManagedSession {
  config: SessionConfig;
  socket?: WASocket;
  status: SessionStatus;
  qrBase64?: string;
  phoneNumber?: string;
  reconnecting: boolean;
  shouldReconnect: boolean;
  browserIndex: number;
  browserLocked: boolean;
}

export class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly messageStore = new Map<string, WAMessage["message"]>();
  private readonly lidToPhoneCache = new Map<string, string>();

  constructor(private readonly sessionsDir: string) {}

  /** Disk + memory health — use this to verify CapRover volume survives rebuilds. */
  async healthDetailed(): Promise<{
    status: string;
    sessions: Record<string, SessionStatus>;
    sessions_dir: string;
    sessions_on_disk: string[];
    persistent_hint: string;
  }> {
    const onDisk: string[] = [];
    try {
      for (const entry of await fs.readdir(this.sessionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          await fs.access(path.join(this.sessionsDir, entry.name, CREDS_FILENAME));
          onDisk.push(entry.name);
        } catch {
          /* no creds yet */
        }
      }
    } catch {
      /* dir missing */
    }
    return {
      status: "ok",
      sessions: this.health(),
      sessions_dir: this.sessionsDir,
      sessions_on_disk: onDisk,
      persistent_hint: onDisk.length
        ? "Credentials found on disk — Force Rebuild should reconnect without a new QR if this path is a CapRover persistent volume."
        : "No creds.json on disk. Mount CapRover persistent directory /data/sessions or you will re-scan QR after every rebuild.",
    };
  }

  health(): Record<string, SessionStatus> {
    return Object.fromEntries(
      [...this.sessions.entries()].map(([id, session]) => [id, session.status]),
    );
  }

  /**
   * Restore from disk like the module sidecar: require creds.json + config.json,
   * restore creds.backup.json if main creds are corrupt, stagger reconnects.
   */
  async restore(): Promise<void> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    logger.info({ sessionsDir: this.sessionsDir }, "Scanning session directory for restore");

    let entries: string[] = [];
    try {
      entries = (await fs.readdir(this.sessionsDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch (err) {
      logger.error({ err, sessionsDir: this.sessionsDir }, "Cannot read sessions dir");
      return;
    }

    let restored = 0;
    for (const accountId of entries) {
      if (!isSafeAccountId(accountId)) continue;
      const authDir = this.sessionDir(accountId);
      await this.maybeRestoreCredsFromBackup(authDir);

      let hasCreds = false;
      try {
        await fs.access(path.join(authDir, CREDS_FILENAME));
        hasCreds = true;
      } catch {
        hasCreds = false;
      }
      if (!hasCreds) {
        logger.warn({ accountId }, "Skipping restore: no creds.json (will need QR)");
        continue;
      }

      const config = await this.readConfig(accountId);
      if (!config?.callbackUrl || !config.webhookSecret) {
        logger.warn({ accountId }, "Skipping restore: incomplete config.json");
        continue;
      }

      try {
        logger.info({ accountId }, "Auto-restoring WhatsApp session from disk");
        await this.ensureConnected(config);
        restored++;
        if (restored < entries.length) {
          await new Promise<void>((r) => setTimeout(r, 1000));
        }
      } catch (err) {
        logger.error({ err, accountId }, "Failed to auto-restore session");
      }
    }
    logger.info({ restored, scanned: entries.length, sessionsDir: this.sessionsDir }, "Session restore finished");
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
      odooBaseUrl: request.odoo_base_url,
    };
    await this.writeConfig(config);
    await this.maybeRestoreCredsFromBackup(this.sessionDir(config.accountId));

    const existing = this.sessions.get(config.accountId);
    if (existing) {
      existing.shouldReconnect = true;
      // Already live — refresh config and return without tearing down (avoids QR).
      if (existing.socket && existing.status === "connected") {
        existing.config = config;
        return this.snapshot(config.accountId);
      }
    }
    await this.ensureConnected(config);
    return this.snapshot(request.account_id);
  }

  get(accountId: string): SessionSnapshot | undefined {
    return this.sessions.has(accountId) ? this.snapshot(accountId) : undefined;
  }

  /** Soft disconnect — keep auth on disk (module behaviour). */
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

  /** Hard logout — wipe credentials (only path that should force a new QR). */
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

  async sendText(
    accountId: string,
    to: string,
    body: string,
    replyTo?: string,
  ): Promise<string> {
    if (!accountId || !to || body === undefined || body === null || body === "") {
      throw new Error("account_id, to, and body are required");
    }
    const session = this.requireConnected(accountId);
    const jid = await this.resolveRecipientJid(accountId, to);
    const quoted = replyTo
      ? ({
          key: { remoteJid: jid, id: replyTo },
          message: this.messageStore.get(`${jid}|${replyTo}`),
        } as WAMessage)
      : undefined;
    logger.info({ accountId, jid, to }, "Sending text message");
    try {
      const result = await withTimeout(
        session.socket!.sendMessage(jid, { text: body }, quoted ? { quoted } : undefined),
        SEND_TIMEOUT_MS,
        "sendText",
      );
      const messageId = result?.key.id || "";
      if (result?.message) this.messageStore.set(`${jid}|${messageId}`, result.message);
      return messageId;
    } catch (error) {
      logger.error({ err: error, accountId, jid }, "sendText failed");
      await this.markSocketUnhealthy(session, error);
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
    options?: { ptt?: boolean; gifPlayback?: boolean },
  ): Promise<string> {
    if (!accountId || !to || !mediaBase64 || !mimetype) {
      throw new Error("account_id, to, media_base64, and mimetype are required");
    }
    const session = this.requireConnected(accountId);
    const jid = await this.resolveRecipientJid(accountId, to);
    const buffer = Buffer.from(mediaBase64, "base64");
    const message: AnyMessageContent = mimetype.startsWith("image/")
      ? { image: buffer, caption: caption || "" }
      : mimetype.startsWith("video/")
        ? { video: buffer, caption: caption || "", gifPlayback: !!options?.gifPlayback }
        : mimetype.startsWith("audio/")
          ? { audio: buffer, mimetype, ptt: !!options?.ptt }
          : { document: buffer, mimetype, fileName: filename || "attachment" };
    logger.info({ accountId, jid, to, mimetype }, "Sending media message");
    try {
      const result = await withTimeout(
        session.socket!.sendMessage(jid, message),
        SEND_TIMEOUT_MS,
        "sendMedia",
      );
      const messageId = result?.key.id || "";
      if (result?.message) this.messageStore.set(`${jid}|${messageId}`, result.message);
      return messageId;
    } catch (error) {
      logger.error({ err: error, accountId, jid, mimetype }, "sendMedia failed");
      await this.markSocketUnhealthy(session, error);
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
    await session.socket!.updateBlockStatus(
      await this.resolveRecipientJid(accountId, jid),
      block ? "block" : "unblock",
    );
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
      browserIndex: 0,
      browserLocked: false,
    };
    session.config = config;
    session.reconnecting = true;
    session.shouldReconnect = true;
    session.status = "connecting";
    this.sessions.set(config.accountId, session);

    const authDir = this.sessionDir(config.accountId);
    await fs.mkdir(authDir, { recursive: true });
    await this.maybeRestoreCredsFromBackup(authDir);

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    let version: [number, number, number];
    try {
      const live = await fetchLatestWaWebVersion();
      version = live.version;
    } catch {
      const fallback = await fetchLatestBaileysVersion();
      version = fallback.version;
    }

    const browserIndex = session.browserIndex % BROWSER_FALLBACKS.length;
    const socket = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      browser: BROWSER_FALLBACKS[browserIndex],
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

    socket.ev.on("creds.update", () => {
      this.enqueueSaveCreds(authDir, saveCreds);
    });

    // Cache LID→phone from contacts (module behaviour).
    socket.ev.on("contacts.upsert", (contacts) => {
      for (const contact of contacts || []) {
        const id = contact.id;
        const phone = (contact as { phoneNumber?: string }).phoneNumber;
        if (id?.endsWith("@lid") && phone) {
          const phoneJid = phone.includes("@") ? phone : `${phone.replace(/\D/g, "")}@s.whatsapp.net`;
          this.lidToPhoneCache.set(id, phoneJid);
        }
      }
    });
    socket.ev.on("contacts.update", (contacts) => {
      for (const contact of contacts || []) {
        const id = contact.id;
        const phone = (contact as { phoneNumber?: string }).phoneNumber;
        if (id?.endsWith("@lid") && phone) {
          const phoneJid = phone.includes("@") ? phone : `${String(phone).replace(/\D/g, "")}@s.whatsapp.net`;
          this.lidToPhoneCache.set(id, phoneJid);
        }
      }
    });

    socket.ev.on("connection.update", async (update) => {
      if (update.qr) {
        session.qrBase64 = await QRCode.toDataURL(update.qr);
        session.status = "qr_pending";
        await this.notifyConnection(session);
      }
      if (update.connection === "open") {
        session.status = "connected";
        session.qrBase64 = undefined;
        session.browserLocked = true;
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

        // Rotate browser fingerprint when closed before QR/connect (module pattern).
        if (!loggedOut && !session.browserLocked && session.status === "disconnected") {
          session.browserIndex = (session.browserIndex + 1) % BROWSER_FALLBACKS.length;
        }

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
    let remoteJid = message.key.remoteJid || "";
    if (!remoteJid || remoteJid === "status@broadcast") return;

    const isGroup = remoteJid.endsWith("@g.us");
    let senderJid = isGroup ? (message.key.participant || remoteJid) : remoteJid;

    if (senderJid.endsWith("@lid")) {
      const resolved = await this.resolveLidToPhone(session.config.accountId, senderJid);
      if (resolved) {
        senderJid = resolved;
        if (!isGroup) remoteJid = resolved;
      } else {
        logger.warn(
          { accountId: session.config.accountId, lid: senderJid },
          "Could not resolve LID to phone; forwarding @lid to Odoo",
        );
      }
    }

    const from = senderJid.endsWith("@lid")
      ? `${senderJid.split("@")[0].split(":")[0]}@lid`
      : senderJid.split("@")[0].split(":")[0];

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
        from,
        chat_jid: remoteJid,
        sender_name: message.pushName || "",
        timestamp: Number(message.messageTimestamp || Date.now() / 1000),
        type: "text",
        text: { body: text },
        chat_type: isGroup ? "group" : "direct",
        participant: isGroup ? senderJid : undefined,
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
    const url = session.config.callbackUrl.replace(
      "/open_whatsapp_connector/webhook/incoming",
      `/open_whatsapp_connector/webhook/${endpoint}`,
    ).replace("/webhook/incoming", `/webhook/${endpoint}`);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    try {
      const db = new URL(url).searchParams.get("db");
      if (db) headers["X-Odoo-Database"] = db;
    } catch {
      /* ignore */
    }

    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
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
    if (!this.isSocketOpen(session)) {
      void this.markSocketUnhealthy(session, new Error("WebSocket not open"));
      throw new Error(
        `WhatsApp WebSocket is not open for account_id=${accountId}. ` +
          "Reconnecting — retry send in a few seconds, or click Connect in Odoo.",
      );
    }
    return session;
  }

  private isSocketOpen(session: ManagedSession): boolean {
    const ws = session.socket?.ws as { readyState?: number } | undefined;
    if (!ws || typeof ws.readyState !== "number") return true;
    return ws.readyState === 1;
  }

  private async markSocketUnhealthy(session: ManagedSession, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const hung = /timed out|WebSocket not open|Connection Closed|not open/i.test(message);
    if (!hung) return;
    logger.warn({ accountId: session.config.accountId, message }, "Marking WhatsApp socket unhealthy");
    try {
      session.socket?.end(undefined);
    } catch {
      /* ignore */
    }
    session.socket = undefined;
    if (session.status === "connected") {
      session.status = "disconnected";
      await this.notifyConnection(session);
    }
    if (session.shouldReconnect) {
      setTimeout(() => void this.ensureConnected(session.config), 2_000);
    }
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
    await fs.writeFile(path.join(directory, "config.json"), JSON.stringify(config, null, 2), "utf8");
  }

  private async readConfig(accountId: string): Promise<SessionConfig | undefined> {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.sessionDir(accountId), "config.json"), "utf8"));
      // Accept both CapRover shape and a looser module-like shape.
      if (raw.accountId && raw.callbackUrl && raw.webhookSecret) return raw as SessionConfig;
      if (raw.account_id && raw.webhook_secret) {
        return {
          accountId: raw.account_id,
          callbackUrl: raw.callback_url || raw.callbackUrl || "",
          webhookSecret: raw.webhook_secret,
          sendReadReceipts: raw.send_read_receipts !== false,
          odooBaseUrl: raw.odoo_base_url,
        };
      }
      return raw as SessionConfig;
    } catch {
      return undefined;
    }
  }

  private defaultCallbackUrl(baseUrl: string | undefined, accountId: string): string | undefined {
    if (!baseUrl) return undefined;
    const db = accountId.split("_").slice(0, -1).join("_");
    return `${baseUrl.replace(/\/$/, "")}/open_whatsapp_connector/webhook/incoming?db=${encodeURIComponent(db)}`;
  }

  private async maybeRestoreCredsFromBackup(authDir: string): Promise<void> {
    const credsPath = path.join(authDir, CREDS_FILENAME);
    const backupPath = path.join(authDir, CREDS_BACKUP_FILENAME);
    try {
      await fs.access(backupPath);
    } catch {
      return;
    }
    try {
      await fs.access(credsPath);
      const raw = await fs.readFile(credsPath, "utf8");
      JSON.parse(raw);
    } catch {
      try {
        await fs.copyFile(backupPath, credsPath);
        logger.warn({ authDir }, "Restored creds.json from creds.backup.json");
      } catch (err) {
        logger.warn({ err, authDir }, "Failed to restore creds from backup");
      }
    }
  }

  private enqueueSaveCreds(authDir: string, saveCreds: () => Promise<void>): void {
    const queue = credsSaveQueues.get(authDir) ?? Promise.resolve();
    const next = queue
      .then(async () => {
        const credsPath = path.join(authDir, CREDS_FILENAME);
        const backupPath = path.join(authDir, CREDS_BACKUP_FILENAME);
        try {
          const raw = await fs.readFile(credsPath, "utf8");
          JSON.parse(raw);
          await fs.copyFile(credsPath, backupPath);
        } catch {
          /* no valid existing creds to back up */
        }
        try {
          await saveCreds();
        } catch (err) {
          logger.warn({ err, authDir }, "Failed saving WhatsApp credentials");
        }
      })
      .catch((err) => {
        logger.warn({ err, authDir }, "WhatsApp credentials save queue error");
      });
    credsSaveQueues.set(authDir, next);
  }

  private async resolveLidToPhone(accountId: string, lidJid: string): Promise<string | null> {
    const cached = this.lidToPhoneCache.get(lidJid);
    if (cached) return cached;

    let lidNumber = lidJid.split("@")[0] || "";
    if (lidNumber.includes(":")) lidNumber = lidNumber.split(":")[0];
    if (!lidNumber) return null;

    const reverseFile = path.join(
      this.sessionsDir,
      accountId,
      `lid-mapping-${lidNumber}_reverse.json`,
    );
    try {
      const raw = await fs.readFile(reverseFile, "utf8");
      const phoneNumber = JSON.parse(raw);
      if (phoneNumber && typeof phoneNumber === "string") {
        const phoneJid = phoneNumber.includes("@")
          ? phoneNumber
          : `${phoneNumber.replace(/\D/g, "")}@s.whatsapp.net`;
        this.lidToPhoneCache.set(lidJid, phoneJid);
        logger.info({ lid: lidJid, phone: phoneJid }, "Resolved LID to phone");
        return phoneJid;
      }
    } catch {
      /* no mapping yet */
    }
    return null;
  }

  private async resolveRecipientJid(accountId: string, number: string): Promise<string> {
    const raw = (number || "").trim();
    if (!raw) throw new Error("Recipient number is empty");

    if (raw.includes("@")) {
      if (raw.endsWith("@lid")) {
        const resolved = await this.resolveLidToPhone(accountId, raw);
        if (resolved) return resolved;
        const [user, host] = raw.split("@");
        return `${user.replace(/^\+/, "").split(":")[0]}@${host}`;
      }
      if (raw.endsWith("@s.whatsapp.net")) {
        const [user, host] = raw.split("@");
        return `${user.replace(/^\+/, "").split(":")[0]}@${host}`;
      }
      return raw;
    }

    const digits = raw.replace(/\D/g, "");
    if (!digits) throw new Error(`Invalid recipient number: ${number}`);

    const asLid = `${digits}@lid`;
    const resolved = await this.resolveLidToPhone(accountId, asLid);
    if (resolved) return resolved;
    if (digits.length >= 14) {
      logger.warn({ accountId, digits }, "Treating long bare digits as @lid (not a phone)");
      return asLid;
    }
    return `${digits}@s.whatsapp.net`;
  }
}
