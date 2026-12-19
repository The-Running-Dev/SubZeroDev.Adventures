import { describe, expect, it } from "vitest";
import { loadMailer } from "./registry.js";

describe("loadMailer", () => {
  it("is unset without a host and sender", () => {
    expect(loadMailer({})).toBeUndefined();
    expect(loadMailer({ MAIL_SMTP_HOST: "", MAIL_FROM: "" })).toBeUndefined();
  });

  it("builds a mailer from a complete configuration", () => {
    expect(
      loadMailer({
        MAIL_SMTP_HOST: "smtp.example.test",
        MAIL_FROM: "Adventures <adventures@example.test>",
        MAIL_SMTP_PORT: "465",
        MAIL_SMTP_SECURE: "true",
        MAIL_SMTP_USER: "user",
        MAIL_SMTP_PASSWORD: "secret",
      }),
    ).toBeDefined();
  });

  it("refuses a partial or malformed configuration", () => {
    expect(() => loadMailer({ MAIL_SMTP_HOST: "smtp.example.test" })).toThrow(
      "MAIL_FROM",
    );
    expect(() =>
      loadMailer({
        MAIL_SMTP_HOST: "smtp.example.test",
        MAIL_FROM: "a@example.test",
        MAIL_SMTP_PORT: "70000",
      }),
    ).toThrow("MAIL_SMTP_PORT");
    expect(() =>
      loadMailer({
        MAIL_SMTP_HOST: "smtp.example.test",
        MAIL_FROM: "a@example.test",
        MAIL_SMTP_USER: "user",
      }),
    ).toThrow("MAIL_SMTP_PASSWORD");
  });
});
