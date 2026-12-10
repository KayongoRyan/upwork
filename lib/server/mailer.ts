import nodemailer from "nodemailer";

type MailResult = { ok: true } | { ok: false; error: string };

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function smtpConfig() {
  const host = env("SMTP_HOST");
  const port = Number(env("SMTP_PORT") || "465");
  const user = env("SMTP_USER");
  const pass = env("SMTP_PASS");
  const from = env("SMTP_FROM") || user;
  const fromName = env("SMTP_FROM_NAME") || "Vertexa Group";
  if (!host || !user || !pass || !from) return null;
  return { host, port, secure: port === 465, user, pass, from, fromName };
}

export function smtpConfigured(): boolean {
  return Boolean(smtpConfig());
}

type SmtpConfig = NonNullable<ReturnType<typeof smtpConfig>>;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fromAddress(cfg: SmtpConfig): string {
  const name = cfg.fromName.replace(/"/g, "");
  return name ? `"${name}" <${cfg.from}>` : cfg.from;
}

function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return "***";
  const head = local.slice(0, 2);
  return `${head}${local.length > 2 ? "***" : ""}@${domain}`;
}

function safeErrorDetails(error: unknown) {
  if (!(error instanceof Error)) return { message: "unknown error" };
  const details: Record<string, unknown> = {
    name: error.name,
    message: error.message,
  };
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") details.code = code;
  const responseCode = (error as { responseCode?: unknown }).responseCode;
  if (typeof responseCode === "number") details.responseCode = responseCode;
  const command = (error as { command?: unknown }).command;
  if (typeof command === "string") details.command = command;
  return details;
}

async function sendMail(
  cfg: SmtpConfig,
  message: { to: string; subject: string; text: string; html: string },
): Promise<MailResult> {
  const toMasked = maskEmail(message.to);
  try {
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
    });
    const info = await transporter.sendMail({ from: fromAddress(cfg), ...message });
    console.info("[mailer] email sent", {
      to: toMasked,
      subject: message.subject,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      messageId: typeof info?.messageId === "string" ? info.messageId : undefined,
      accepted: Array.isArray(info?.accepted) ? info.accepted.length : undefined,
      rejected: Array.isArray(info?.rejected) ? info.rejected.length : undefined,
    });
    return { ok: true };
  } catch (error) {
    console.error("[mailer] send failed", {
      to: toMasked,
      subject: message.subject,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      ...safeErrorDetails(error),
    });
    return { ok: false, error: "Could not send email. Try again." };
  }
}

function otpEmail(input: {
  code: string;
  heading: string;
  intro: string;
  footer: string;
}): { text: string; html: string } {
  const code = input.code.replace(/\s+/g, "");
  const heading = escapeHtml(input.heading);
  const intro = escapeHtml(input.intro);
  const footer = escapeHtml(input.footer);
  const text = [
    input.heading,
    "",
    input.intro,
    "",
    code,
    "",
    "This code expires in 10 minutes.",
    input.footer,
  ].join("\n");
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:24px">
      <p style="font-size:12px;letter-spacing:0.18em;text-transform:uppercase;color:#777;margin:0 0 8px">CPMIS</p>
      <h2 style="margin:0 0 12px">${heading}</h2>
      <p style="margin:0 0 16px">${intro}</p>
      <p style="font-family:Consolas,monospace;font-size:30px;font-weight:700;letter-spacing:8px;text-align:center;margin:0 0 16px;padding:16px 0;background:#f7f4f2;border-radius:12px">${escapeHtml(code)}</p>
      <p style="margin:0 0 8px;color:#555">This code expires in 10 minutes.</p>
      <p style="margin:0;color:#777;font-size:13px">${footer}</p>
    </div>
  `.trim();
  return { text, html };
}

export async function sendSignupOtpEmail(input: {
  to: string;
  code: string;
  portalLabel: string;
}): Promise<MailResult> {
  const cfg = smtpConfig();
  if (!cfg) return { ok: false, error: "SMTP is not configured." };

  const content = otpEmail({
    code: input.code,
    heading: "Verify your email",
    intro: `Use this code to finish creating your ${input.portalLabel} account.`,
    footer: "If you did not request this, you can ignore this email.",
  });

  return sendMail(cfg, {
    to: input.to,
    subject: `Your ${input.portalLabel} verification code`,
    ...content,
  });
}

export async function sendPasswordResetOtpEmail(input: {
  to: string;
  code: string;
  portalLabel: string;
}): Promise<MailResult> {
  const cfg = smtpConfig();
  if (!cfg) return { ok: false, error: "SMTP is not configured." };

  const content = otpEmail({
    code: input.code,
    heading: "Reset your password",
    intro: `Use this code to reset the password for your ${input.portalLabel} account.`,
    footer: "If you did not request this, you can ignore this email.",
  });

  return sendMail(cfg, {
    to: input.to,
    subject: "Your CPMIS password reset code",
    ...content,
  });
}

export async function sendPasswordResetConfirmationEmail(to: string): Promise<MailResult> {
  const cfg = smtpConfig();
  if (!cfg) {
    return { ok: false, error: "SMTP is not configured." };
  }

  const subject = "Your password was reset";
  const text = [
    "Your CPMIS password was reset successfully.",
    "",
    "If you did not make this change, contact your administrator immediately.",
  ].join("\n");
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111">
      <h2 style="margin:0 0 12px">Your password was reset</h2>
      <p>Your CPMIS password was reset successfully.</p>
      <p style="color:#555">If you did not make this change, contact your administrator immediately.</p>
    </div>
  `.trim();

  return sendMail(cfg, { to, subject, text, html });
}
