/**
 * Outbound email, as the rest of the server sees it. One message, plain text, one
 * recipient. `smtp.ts` is the one implementation and `registry.ts` the only place that
 * reads the environment, the same split `discussions/` and `identity/` use, so no route
 * names a mail provider.
 */
export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface Mailer {
  /** Resolves once the mail server accepted the message. That is not proof of delivery. */
  send(message: MailMessage): Promise<void>;
}
