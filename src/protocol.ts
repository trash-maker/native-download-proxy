/**
 * Message protocol shared by the page (core) and the service worker.
 * Every message type is namespaced with `NDL_` so the worker can safely
 * ignore traffic that belongs to other libraries.
 */

/** Methods the worker accepts. HEAD/OPTIONS/CONNECT/TRACE are refused. */
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof METHODS)[number];

/** Body as it travels over `postMessage` (all structured-cloneable). */
export type WireBody = string | ArrayBuffer | Blob | null;

/** A one-shot download job, registered by the page and consumed by one navigation. */
export interface DownloadJob {
  id: string;
  url: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body: WireBody;
  filename?: string;
  credentials: RequestCredentials;
}

/** Page → SW: register a job. Sent with a `MessageChannel` port for the ack. */
export interface JobMessage {
  type: 'NDL_JOB';
  job: DownloadJob;
}

/** Page → SW: forget a job / abort its upstream fetch (sent on timeout). */
export interface CancelMessage {
  type: 'NDL_CANCEL';
  id: string;
}

export type PageToSw = JobMessage | CancelMessage;

/** SW → page (on the MessageChannel port): job accepted or refused. */
export interface AckMessage {
  type: 'NDL_ACK';
  id: string;
  ok: boolean;
  error?: string;
  code?: 'NOT_ALLOWED' | 'INVALID';
}

/** SW → page: upstream response headers received, the download is streaming. */
export interface StartedMessage {
  type: 'NDL_STARTED';
  id: string;
  status: number;
}

/** SW → page: upstream failed. `status` is 0 for network errors. */
export interface ErrorMessage {
  type: 'NDL_ERROR';
  id: string;
  status: number;
  statusText: string;
  message: string;
  code: 'HTTP' | 'NETWORK';
}

export type SwToPage = AckMessage | StartedMessage | ErrorMessage;
