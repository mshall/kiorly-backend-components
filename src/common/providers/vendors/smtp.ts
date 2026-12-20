import { connect as netConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { createHash, randomBytes } from 'node:crypto';

/**
 * Minimal SMTP submission client (RFC 5321 / 4954 / 3207) for EMAIL_PROVIDER=smtp: any relay that accepts authenticated submission (SES SMTP interface, Google Workspace relay, a
 * hosting provider's mail server). No dependency: it speaks EHLO, STARTTLS or implicit TLS, AUTH PLAIN / LOGIN, MAIL FROM, RCPT TO, DATA, QUIT.
 *   env: SMTP_HOST, SMTP_PORT (587 starttls | 465 tls | 25 none), SMTP_SECURE=starttls|tls|none (none only for loopback), SMTP_USER, SMTP_PASSWORD (secret), EMAIL_SENDER_ID (the From address)
 * Errors carry the SMTP reply code: 4xx = transient (retryable), 5xx = permanent; a 55x on RCPT means the recipient is unusable (never fail over to another provider with it).
 */
export type SmtpSecure = 'starttls' | 'tls' | 'none';
export interface SmtpConfig { host: string; port: number; secure: SmtpSecure; user?: string; password?: string; timeoutMs: number; clientName?: string; /** test hook: trust a self-signed local server */ rejectUnauthorized?: boolean }
export class SmtpError extends Error {
  constructor(public readonly code: number, public readonly stage: string, public readonly retryable: boolean, public readonly recipientRejected = false) { super(`SMTP_${code || 'NETWORK'}_${stage}`); this.name = 'SmtpError'; }
}
export interface SmtpMessage { from: string; to: string; subject: string; text: string; html?: string; messageId: string; headers?: Record<string, string> }

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
/** RFC 2047 encoded-word for a header value that is not plain ASCII. */
export const encodeHeader = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${b64(v)}?=`);
const wrap64 = (s: string) => s.replace(/(.{76})/g, '$1\r\n');
const noInject = (v: string) => { if (/[\r\n]/.test(v)) throw new SmtpError(0, 'HEADER_INJECTION', false); return v; };

/** RFC 5322 message: UTF-8, base64 bodies (Arabic safe), multipart/alternative when an HTML part is present. Header values are refused when they contain a line break. */
export function buildMime(m: SmtpMessage, now = new Date()): string {
  const h: string[] = [`From: ${noInject(m.from)}`, `To: ${noInject(m.to)}`, `Subject: ${encodeHeader(noInject(m.subject))}`, `Date: ${now.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${noInject(m.messageId)}>`, 'MIME-Version: 1.0'];
  for (const [k, v] of Object.entries(m.headers ?? {})) { if (!/^[A-Za-z0-9-]+$/.test(k)) throw new SmtpError(0, 'HEADER_NAME', false); h.push(`${k}: ${noInject(v)}`); }
  if (!m.html) return `${h.join('\r\n')}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap64(b64(m.text))}\r\n`;
  const boundary = `=_kx_${createHash('sha1').update(m.messageId).digest('hex').slice(0, 20)}`;
  const part = (type: string, body: string) => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap64(b64(body))}\r\n`;
  return `${h.join('\r\n')}\r\nContent-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n${part('text/plain', m.text)}${part('text/html', m.html)}--${boundary}--\r\n`;
}
const dotStuff = (s: string) => crlf(s).replace(/^\./gm, '..');

class Conn {
  private buf = ''; private waiters: Array<(r: { code: number; lines: string[] }) => void> = []; private pending: string[] = []; private failure: Error | null = null;
  constructor(public sock: Socket | TLSSocket, private readonly timeoutMs: number) { this.attach(sock); }
  private attach(s: Socket) {
    s.setEncoding('utf8'); s.setTimeout(this.timeoutMs, () => this.fail(new SmtpError(0, 'TIMEOUT', true)));
    s.on('data', (d: string) => { this.buf += d; this.drain(); });
    s.on('error', () => this.fail(new SmtpError(0, 'NETWORK', true)));
    s.on('close', () => this.fail(new SmtpError(0, 'CLOSED', true)));
  }
  private fail(e: Error) { if (!this.failure) this.failure = e; for (const w of this.waiters.splice(0)) w({ code: -1, lines: [] }); }
  private drain() {
    for (;;) {
      const nl = this.buf.indexOf('\r\n'); if (nl < 0) return;
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 2); this.pending.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) { const lines = this.pending.splice(0); const w = this.waiters.shift(); if (w) w({ code: Number(line.slice(0, 3)), lines }); else this.pending.unshift(...lines); }
    }
  }
  reply(): Promise<{ code: number; lines: string[] }> {
    if (this.failure) return Promise.reject(this.failure);
    if (/(^|\n)\d{3} /.test(this.pending.join('\n')) || this.pending.some((l) => /^\d{3}( |$)/.test(l))) { const lines = this.pending.splice(0); return Promise.resolve({ code: Number(lines[lines.length - 1].slice(0, 3)), lines }); }
    return new Promise((res, rej) => this.waiters.push((r) => (r.code === -1 ? rej(this.failure ?? new SmtpError(0, 'NETWORK', true)) : res(r))));
  }
  write(s: string) { this.sock.write(s); }
  /** Swap the plain socket for a TLS one (after STARTTLS). */
  upgrade(host: string, rejectUnauthorized: boolean): Promise<void> {
    return new Promise((res, rej) => {
      this.sock.removeAllListeners('data'); this.sock.removeAllListeners('close'); this.sock.removeAllListeners('error');
      const t = tlsConnect({ socket: this.sock as Socket, ...sniFor(host), rejectUnauthorized }, () => res());
      t.once('error', () => rej(new SmtpError(0, 'TLS', true)));
      this.sock = t; this.buf = ''; this.pending = []; this.attach(t);
    });
  }
  close() { try { this.sock.destroy(); } catch { /* already closed */ } }
}

/** TLS SNI names a host, never an IP (RFC 6066); Node 26 throws ERR_INVALID_ARG_VALUE for an IP servername, so an SMTP host given by address connects without SNI. */
export const sniFor = (host: string): { servername?: string } => (isIP(host) ? {} : { servername: host });

const ok = (r: { code: number }, want: number[], stage: string, rcpt = false) => { if (!want.includes(r.code)) throw new SmtpError(r.code, stage, r.code >= 400 && r.code < 500, rcpt && (r.code === 550 || r.code === 551 || r.code === 553 || r.code === 501)); };

export async function smtpSend(c: SmtpConfig, m: SmtpMessage, now = new Date()): Promise<{ providerRef: string; accepted: string }> {
  const mime = buildMime(m, now); // builds first: a header-injection attempt never opens a connection
  const rejectUnauthorized = c.rejectUnauthorized !== false;
  const sock: Socket | TLSSocket = await new Promise((res, rej) => {
    const s = c.secure === 'tls' ? tlsConnect({ host: c.host, port: c.port, ...sniFor(c.host), rejectUnauthorized }) : netConnect({ host: c.host, port: c.port });
    s.once(c.secure === 'tls' ? 'secureConnect' : 'connect', () => res(s)); s.once('error', () => rej(new SmtpError(0, 'CONNECT', true))); s.setTimeout(c.timeoutMs, () => { s.destroy(); rej(new SmtpError(0, 'CONNECT_TIMEOUT', true)); });
  });
  const k = new Conn(sock, c.timeoutMs);
  try {
    ok(await k.reply(), [220], 'GREETING');
    const name = c.clientName ?? 'localhost';
    const ehlo = async () => { k.write(`EHLO ${name}\r\n`); const r = await k.reply(); ok(r, [250], 'EHLO'); return r.lines.join('\n').toUpperCase(); };
    let caps = await ehlo();
    if (c.secure === 'starttls') {
      if (!caps.includes('STARTTLS')) throw new SmtpError(0, 'STARTTLS_UNSUPPORTED', false);
      k.write('STARTTLS\r\n'); ok(await k.reply(), [220], 'STARTTLS');
      await k.upgrade(c.host, rejectUnauthorized); caps = await ehlo();
    }
    if (c.user) {
      if (c.secure === 'none' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(c.host)) throw new SmtpError(0, 'AUTH_OVER_PLAINTEXT', false);
      if (caps.includes('AUTH') && caps.includes('PLAIN')) { k.write(`AUTH PLAIN ${b64(`\0${c.user}\0${c.password ?? ''}`)}\r\n`); ok(await k.reply(), [235], 'AUTH'); }
      else if (caps.includes('AUTH') && caps.includes('LOGIN')) { k.write('AUTH LOGIN\r\n'); ok(await k.reply(), [334], 'AUTH'); k.write(`${b64(c.user)}\r\n`); ok(await k.reply(), [334], 'AUTH'); k.write(`${b64(c.password ?? '')}\r\n`); ok(await k.reply(), [235], 'AUTH'); }
      else throw new SmtpError(0, 'AUTH_UNSUPPORTED', false);
    }
    const addr = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim();
    k.write(`MAIL FROM:<${addr(m.from)}>\r\n`); ok(await k.reply(), [250], 'MAIL');
    k.write(`RCPT TO:<${addr(m.to)}>\r\n`); ok(await k.reply(), [250, 251], 'RCPT', true);
    k.write('DATA\r\n'); ok(await k.reply(), [354], 'DATA');
    k.write(`${dotStuff(mime)}\r\n.\r\n`); const fin = await k.reply(); ok(fin, [250], 'DATA_END');
    k.write('QUIT\r\n');
    return { providerRef: m.messageId, accepted: fin.lines[fin.lines.length - 1].slice(4, 80) };
  } finally { k.close(); }
}

export const newMessageId = (domain: string) => `${randomBytes(12).toString('hex')}@${domain.replace(/[^a-z0-9.-]/gi, '') || 'localhost'}`;
export function smtpConfigFromEnv(env: Record<string, string | undefined> = process.env): SmtpConfig {
  const secure = (env.SMTP_SECURE ?? 'starttls').toLowerCase();
  const n = Number(env.SMTP_PORT);
  return { host: (env.SMTP_HOST ?? '').trim(), port: Number.isInteger(n) && n > 0 ? n : secure === 'tls' ? 465 : 587, secure: secure === 'tls' || secure === 'none' ? secure : 'starttls', user: env.SMTP_USER || undefined, password: env.SMTP_PASSWORD || undefined, timeoutMs: Number(env.EMAIL_TIMEOUT_MS) > 0 ? Number(env.EMAIL_TIMEOUT_MS) : 10_000, clientName: (env.SMTP_CLIENT_NAME ?? 'localhost').trim() };
}
export function smtpProblems(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = []; const c = smtpConfigFromEnv(env);
  if (!c.host) out.push('SMTP_HOST is required when EMAIL_PROVIDER=smtp');
  else if (!/^[a-z0-9.-]+$/i.test(c.host) && !/^\[::1\]$/.test(c.host)) out.push('SMTP_HOST must be a host name');
  if (env.SMTP_PORT && !(Number.isInteger(Number(env.SMTP_PORT)) && Number(env.SMTP_PORT) > 0 && Number(env.SMTP_PORT) < 65536)) out.push('SMTP_PORT must be a port number');
  if (env.SMTP_SECURE && !['starttls', 'tls', 'none'].includes(env.SMTP_SECURE.toLowerCase())) out.push('SMTP_SECURE must be starttls, tls or none');
  const loop = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(c.host);
  if (c.secure === 'none' && !loop) out.push('SMTP_SECURE=none is only allowed for a loopback host');
  if (!c.user && !loop) out.push('SMTP_USER is required when EMAIL_PROVIDER=smtp (authenticated submission)');
  if (c.user && !c.password) out.push('SMTP_PASSWORD is required when SMTP_USER is set');
  if (!(env.EMAIL_SENDER_ID ?? '').includes('@')) out.push('EMAIL_SENDER_ID (the From address) is required when EMAIL_PROVIDER=smtp');
  return out;
}
