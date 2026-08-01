export type SessionStatus =
  | "connecting"
  | "qr_pending"
  | "connected"
  | "disconnected"
  | "logged_out";

export interface SessionConfig {
  accountId: string;
  callbackUrl: string;
  webhookSecret: string;
  sendReadReceipts: boolean;
  odooBaseUrl?: string;
}

export interface SessionSnapshot {
  account_id: string;
  status: SessionStatus;
  qr_base64?: string;
  phone_number?: string;
}

export interface CreateSessionRequest {
  account_id: string;
  odoo_base_url?: string;
  callback_url?: string;
  webhook_secret: string;
  send_read_receipts?: boolean;
}
