/**
 * Assembles the configured `Mailer` from the environment. The only file of the feature that
 * reads `process.env`. Unset `MAIL_SMTP_HOST` and `MAIL_FROM` mean no mail is configured;
 * a partial or malformed configuration throws, so a typo fails the start instead of quietly
 * turning a feature off.
 */
import type { Mailer } from "./mailer.js";
import { createSmtpMailer } from "./smtp.js";

function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  // `||`, not `??`: Compose's `${VAR:-}` makes an unset value an empty string.
  return (env[name] || "").trim();
}

export function loadMailer(
  env: NodeJS.ProcessEnv = process.env,
): Mailer | undefined {
  const host = readEnv(env, "MAIL_SMTP_HOST");
  const from = readEnv(env, "MAIL_FROM");
  if (!host && !from) return undefined;
  if (!host || !from) {
    throw new Error("MAIL_SMTP_HOST and MAIL_FROM must be set together");
  }
  const rawPort = readEnv(env, "MAIL_SMTP_PORT") || "587";
  if (
    !/^\d{1,5}$/.test(rawPort) ||
    Number(rawPort) < 1 ||
    Number(rawPort) > 65535
  ) {
    throw new Error("MAIL_SMTP_PORT must be a port number");
  }
  const secure = readEnv(env, "MAIL_SMTP_SECURE");
  if (secure !== "" && secure !== "true" && secure !== "false") {
    throw new Error("MAIL_SMTP_SECURE must be true or false");
  }
  const user = readEnv(env, "MAIL_SMTP_USER");
  const password = readEnv(env, "MAIL_SMTP_PASSWORD");
  if (Boolean(user) !== Boolean(password)) {
    throw new Error(
      "MAIL_SMTP_USER and MAIL_SMTP_PASSWORD must be set together",
    );
  }
  return createSmtpMailer({
    host,
    port: Number(rawPort),
    secure: secure === "true",
    user: user || undefined,
    password: password || undefined,
    from,
  });
}
