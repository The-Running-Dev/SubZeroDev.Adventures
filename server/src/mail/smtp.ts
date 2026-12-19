import { createTransport } from "nodemailer";
import type { Mailer } from "./mailer.js";

export interface SmtpMailerOptions {
  readonly host: string;
  readonly port: number;
  /** Implicit TLS from the first byte (usually port 465). Otherwise STARTTLS is required. */
  readonly secure: boolean;
  readonly user?: string;
  readonly password?: string;
  readonly from: string;
}

/** Reads no environment; `registry.ts` assembles the options. */
export function createSmtpMailer(options: SmtpMailerOptions): Mailer {
  const transport = createTransport({
    host: options.host,
    port: options.port,
    secure: options.secure,
    requireTLS: !options.secure,
    auth:
      options.user !== undefined
        ? { user: options.user, pass: options.password }
        : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return {
    async send({ to, subject, text }) {
      await transport.sendMail({ from: options.from, to, subject, text });
    },
  };
}
