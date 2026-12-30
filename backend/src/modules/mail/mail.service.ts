import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NotificationStream } from '@prisma/client';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { appBaseUrl } from '../../config/app-urls';
import { mobileAppAuthLink } from '../../config/mobile-app';

interface SendArgs {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

/**
 * Outbound mail for account lifecycle events (credentials, invites, password
 * resets, welcome). Uses SMTP when SMTP_HOST is configured; otherwise falls
 * back to a log-only transport so local development works without secrets
 * (the message — including any reset link — is written to the app log).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter | null = null;
  private readonly enabled: boolean;

  /**
   * Whether mail actually leaves the server. Read by the admin console, which
   * must not report email as working when it is only being written to the log.
   */
  get isEnabled(): boolean {
    return this.enabled;
  }
  private readonly fromAddress: string;
  private readonly fromName: string;
  private readonly appBaseUrl: string;
  /**
   * Who hears about new sign-ups (ADMIN_REGISTRATION_NOTIFICATION_EMAIL;
   * info@zoikomeds.com in production). Empty = notices are off.
   */
  private readonly adminRegistrationRecipients: string[];

  constructor(private readonly config: ConfigService) {
    const host = this.config.get<string>('SMTP_HOST');
    this.fromAddress =
      this.config.get<string>('SMTP_FROM_ADDRESS') ||
      this.config.get<string>('SMTP_USERNAME') ||
      'no-reply@zoikomeds.com';
    this.fromName = this.config.get<string>('SMTP_FROM_NAME') || 'ZoikoMeds';
    // Links in outbound mail must point at the SPA host, not the marketing site.
    this.appBaseUrl = appBaseUrl(this.config);
    this.enabled = Boolean(host);

    if (this.enabled) {
      const port = Number(this.config.get<string>('SMTP_PORT') ?? 465);
      const useTls =
        String(this.config.get<string>('SMTP_USE_TLS') ?? 'true') === 'true';
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: useTls, // implicit TLS on 465
        auth: {
          user: this.config.get<string>('SMTP_USERNAME'),
          pass: this.config.get<string>('SMTP_PASSWORD'),
        },
      });
      this.logger.log(`SMTP mailer enabled (${host}:${port})`);
    } else {
      this.logger.warn(
        'SMTP_HOST not set — using log-only mailer. Emails will be printed to the log, not sent.',
      );
    }

    // Deliberately not a boot-time error: a typo here should cost the admin
    // inbox its notices, not take the API down. It is logged loudly instead.
    const recipients = parseRecipients(
      this.config.get<string>('ADMIN_REGISTRATION_NOTIFICATION_EMAIL'),
    );
    this.adminRegistrationRecipients = recipients.valid;
    if (recipients.invalid.length > 0) {
      this.logger.error(
        `ADMIN_REGISTRATION_NOTIFICATION_EMAIL entries ignored (not email addresses): ${recipients.invalid.join(', ')}`,
      );
    }
    if (recipients.valid.length === 0) {
      this.logger.warn(
        'ADMIN_REGISTRATION_NOTIFICATION_EMAIL not set — new registrations will not be reported to the admin inbox.',
      );
    }
  }

  // --- public API ----------------------------------------------------------

  /**
   * Plain-text mail to the privacy team. Unlike the other mails it throws when
   * nothing was sent, so a person is never told a request arrived when it did not.
   */
  async sendPrivacyRequest(params: { to: string; subject: string; text: string }): Promise<void> {
    if (!this.transporter) throw new Error('SMTP is not configured');
    await this.transporter.sendMail({
      from: `"${this.fromName}" <${this.fromAddress}>`,
      ...params,
    });
  }

  /** Notify a user that an admin provisioned their account, with temp password. */
  async sendAccountCredentials(params: {
    to: string;
    fullName: string;
    temporaryPassword: string;
    roleLabel: string;
  }): Promise<void> {
    const loginUrl = `${this.appBaseUrl}/login`;
    const body = `
      ${this.greeting(params.fullName)}
      <p>An administrator has created a ZoikoMeds account for you with the role
      <strong>${escapeHtml(params.roleLabel)}</strong>.</p>
      ${this.credBox(params.to, params.temporaryPassword)}
      <p>For your security, please sign in and change this password right away.</p>
      ${this.button(loginUrl, 'Sign in to ZoikoMeds')}
    `;
    await this.send({
      to: params.to,
      subject: 'Your ZoikoMeds account is ready',
      html: this.layout('Your account is ready', body),
      text: `An administrator created a ZoikoMeds account for you.\nEmail: ${params.to}\nTemporary password: ${params.temporaryPassword}\nSign in: ${loginUrl}\nPlease change your password after signing in.`,
    });
  }

  /** Invite link (no password) for admin-provisioned accounts using set-password flow. */
  async sendInvite(params: {
    to: string;
    fullName: string;
    token: string;
    roleLabel: string;
  }): Promise<void> {
    const link = `${this.appBaseUrl}/reset-password?token=${encodeURIComponent(params.token)}`;
    const body = `
      ${this.greeting(params.fullName)}
      <p>You have been invited to ZoikoMeds with the role
      <strong>${escapeHtml(params.roleLabel)}</strong>. Set a password to
      activate your account.</p>
      ${this.button(link, 'Set your password')}
      <p class="muted">This link expires in 24 hours. If you did not expect this
      invitation you can ignore this email.</p>
    `;
    await this.send({
      to: params.to,
      subject: 'You are invited to ZoikoMeds',
      html: this.layout('Activate your account', body),
      text: `You have been invited to ZoikoMeds.\nSet your password: ${link}\nThis link expires in 24 hours.`,
    });
  }

  /**
   * Password reset link for the forgot-password flow.
   *
   * The link returns to wherever the reset was asked for: a request from the
   * Android app (`client: 'app'`) gets the app's custom-scheme deep link so the
   * button reopens the app — an App Link would open the browser whenever
   * assetlinks.json is not verified, which is exactly the bug reported
   * ("reset opens the platform instead of the app"). A request from the web
   * keeps the plain SPA URL. The app email also carries a web fallback link for
   * the reader who opens the message on a computer, where a custom scheme
   * does nothing.
   *
   * The web link of an app request is marked `client=app`, so a reset that
   * ends up in the browser can hand the person back to the app afterwards. It
   * ends up there more often than the button suggests: mail clients commonly
   * drop links on a custom scheme, and when MOBILE_OAUTH_REDIRECT is not
   * configured there is no app link at all and the web link is the only one.
   * Without the mark the reset page had no way to know an app was waiting, and
   * left the person signed out in their browser. The mark is a hint, not a
   * credential: it only decides whether the success page offers to open the
   * app, and the return link it builds carries no token.
   */
  async sendPasswordReset(params: {
    to: string;
    fullName: string;
    token: string;
    client?: 'app';
  }): Promise<void> {
    const tokenQuery = `token=${encodeURIComponent(params.token)}`;
    const webLink = `${this.appBaseUrl}/reset-password?${tokenQuery}${
      params.client === 'app' ? '&client=app' : ''
    }`;
    const appLink =
      params.client === 'app' ? mobileAppAuthLink(this.config, '/reset-password') : null;
    const link = appLink ? `${appLink}?${tokenQuery}` : webLink;
    const body = `
      ${this.greeting(params.fullName)}
      <p>We received a request to reset your ZoikoMeds password. Click below to
      choose a new one.</p>
      ${this.button(link, 'Reset password')}
      ${
        appLink
          ? `<p class="muted">Button not opening the app, or on a computer? <a href="${webLink}">Reset your password in your browser</a> instead.</p>`
          : ''
      }
      <p class="muted">This link expires in 1 hour. If you didn't request a
      reset, no action is needed — your password stays the same.</p>
    `;
    await this.send({
      to: params.to,
      subject: 'Reset your ZoikoMeds password',
      html: this.layout('Reset your password', body),
      text: `Reset your ZoikoMeds password: ${link}\n${
        appLink
          ? `If that does not open the app, or you are on a computer, use this link instead: ${webLink}\n`
          : ''
      }This link expires in 1 hour. If you didn't request it, ignore this email.`,
    });
  }

  /**
   * The sign-in link that finishes a second factor (MSA-42).
   *
   * Sent only after a correct password, so it confirms possession of the inbox
   * rather than granting access on its own. Short-lived and single use: the
   * whole value of the factor is that a stolen password alone is not a sign-in,
   * and a link that stayed valid would only move the thing worth stealing.
   */
  async sendLoginVerification(params: {
    to: string;
    fullName: string;
    token: string;
    minutes: number;
  }): Promise<void> {
    const link = `${this.appBaseUrl}/auth/verify-login?token=${encodeURIComponent(params.token)}`;
    const body = `
      ${this.greeting(params.fullName)}
      <p>Somebody signed in to ZoikoMeds with your email address and password.
      Confirm it was you to finish signing in.</p>
      ${this.button(link, 'Confirm sign-in')}
      <p class="muted">This link expires in ${params.minutes} minutes and can be
      used once. If this was not you, do not click it — your password is known
      to somebody else and should be changed.</p>
    `;
    await this.send({
      to: params.to,
      subject: 'Confirm your ZoikoMeds sign-in',
      html: this.layout('Confirm your sign-in', body),
      text:
        `Confirm your ZoikoMeds sign-in: ${link}
` +
        `This link expires in ${params.minutes} minutes and can be used once.
` +
        `If this was not you, do not click it — change your password instead.`,
    });
  }

  /** Welcome message on self-service registration. */
  async sendWelcome(params: { to: string; fullName: string }): Promise<void> {
    const body = `
      ${this.greeting(params.fullName)}
      <p>Welcome to ZoikoMeds — your governed view of medicine availability
      confidence from verified pharmacies.</p>
      <p>Search a medicine, save the ones you follow, and set alerts so we can
      tell you when availability confidence changes near you.</p>
      ${this.button(`${this.appBaseUrl}/dashboard`, 'Open ZoikoMeds')}
    `;
    await this.send({
      to: params.to,
      subject: 'Welcome to ZoikoMeds',
      html: this.layout('Welcome to ZoikoMeds', body),
      text: `Welcome to ZoikoMeds, ${params.fullName}! Open the app: ${this.appBaseUrl}/dashboard`,
    });
  }

  /**
   * Tells the admin inbox that a new account was registered. Sent in addition
   * to the user's welcome email, never instead of it.
   *
   * Carries what an operator needs to recognise the sign-up and nothing more:
   * no phone number, IP address or device details, since this lands in a
   * shared inbox.
   *
   * Never throws. The account already exists when this runs, so a template or
   * SMTP failure is logged against the user id and registration carries on.
   */
  async sendAdminRegistrationNotice(params: {
    userId: string;
    fullName: string;
    email: string;
    roleLabel: string;
    registeredAt: Date;
    method: 'password' | 'google';
    isActive: boolean;
  }): Promise<void> {
    const recipients = this.adminRegistrationRecipients;
    if (recipients.length === 0) return;

    try {
      const subject = 'New User Registration – ZoikoMeds';
      const usersUrl = `${this.appBaseUrl}/admin/users`;
      const rows: Array<[string, string]> = [
        ['Full name', params.fullName],
        ['Email', params.email],
        ['Registered', formatUtc(params.registeredAt)],
        ['Account type', params.roleLabel],
        ['Sign-up method', params.method === 'google' ? 'Google sign-in' : 'Email and password'],
        ['Status', params.isActive ? 'Completed — account active' : 'Completed — account inactive'],
        ['Account ID', params.userId],
      ];
      const body = `
        <p>A new account has been registered on ZoikoMeds.</p>
        ${this.detailTable(rows)}
        ${this.button(usersUrl, 'Open Users & Roles')}
        <p class="muted">You are receiving this because this address is set as the
        registration notification recipient. It contains personal data — please
        keep it within the team.</p>
      `;
      const html = this.layout('New user registration', body);
      const text = [
        'A new account has been registered on ZoikoMeds.',
        '',
        ...rows.map(([k, v]) => `${k}: ${v}`),
        '',
        `Users & Roles: ${usersUrl}`,
      ].join('\n');

      if (!this.transporter) {
        this.logger.log(
          `[log-only mail] to=${recipients.join(', ')} subject="${subject}"\n${text}`,
        );
        return;
      }
      await this.transporter.sendMail({
        from: this.senderFor('INTERNAL'),
        to: recipients,
        subject,
        html,
        text,
        headers: { 'X-ZoikoMeds-Stream': 'INTERNAL' },
      });
      this.logger.log(`Sent registration notice for user ${params.userId} to the admin inbox`);
    } catch (err) {
      this.logger.error(
        `Registration notice for user ${params.userId} was not delivered to the admin inbox: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Sends copy already rendered by the notification template library.
   *
   * Unlike the lifecycle helpers above, this throws on transport failure so the
   * caller can record the outcome on its delivery row. Streams are sent from
   * distinct senders so a complaint against one cannot degrade the others'
   * reputation.
   */
  async sendRendered(params: {
    to: string;
    subject: string;
    html: string;
    text: string;
    stream: NotificationStream;
  }): Promise<{ providerMessageId?: string }> {
    const sender = this.senderFor(params.stream);
    if (!this.transporter) {
      this.logger.log(
        `[log-only mail] stream=${params.stream} to=${params.to} subject="${params.subject}"\n${params.text}`,
      );
      return {};
    }
    const info = (await this.transporter.sendMail({
      from: sender,
      to: params.to,
      subject: params.subject,
      html: params.html,
      text: params.text,
      headers: { 'X-ZoikoMeds-Stream': params.stream },
    })) as { messageId?: string };
    this.logger.log(`Sent "${params.subject}" to ${params.to} [${params.stream}]`);
    return { providerMessageId: info?.messageId };
  }

  /**
   * Per-stream sender. Falls back to the default transactional identity when a
   * stream-specific address is not configured.
   */
  private senderFor(stream: NotificationStream): string {
    const key = `SMTP_FROM_${stream}`;
    const address = this.config.get<string>(key) || this.fromAddress;
    const name =
      stream === 'SECURITY'
        ? 'ZoikoMeds Security'
        : stream === 'LEGAL'
          ? 'ZoikoMeds Privacy and Legal'
          : stream === 'OPERATIONAL'
            ? 'ZoikoMeds Service Status'
            : stream === 'INTERNAL'
              ? 'ZoikoMeds Internal Alerts'
              : stream === 'MARKETING'
                ? 'ZoikoMeds Updates'
                : 'ZoikoMeds Network Operations';
    return `"${name}" <${address}>`;
  }

  // --- transport -----------------------------------------------------------

  private async send(args: SendArgs): Promise<void> {
    const from = `"${this.fromName}" <${this.fromAddress}>`;
    if (!this.transporter) {
      // Log-only fallback — surfaces links so dev flows still work.
      this.logger.log(
        `[log-only mail] to=${args.to} subject="${args.subject}"\n${args.text ?? args.html}`,
      );
      return;
    }
    try {
      await this.transporter.sendMail({
        from,
        to: args.to,
        subject: args.subject,
        html: args.html,
        text: args.text,
      });
      this.logger.log(`Sent "${args.subject}" to ${args.to}`);
    } catch (err) {
      // Never let a mail failure break the primary request (account created,
      // reset requested, etc.). Log and move on.
      this.logger.error(
        `Failed to send "${args.subject}" to ${args.to}: ${(err as Error).message}`,
      );
    }
  }

  // --- templates -----------------------------------------------------------

  private greeting(name?: string) {
    return `<p>Hi ${escapeHtml(name?.split(' ')[0] || 'there')},</p>`;
  }

  private credBox(email: string, password: string) {
    return `
      <table role="presentation" class="cred" cellpadding="0" cellspacing="0">
        <tr><td class="k">Email</td><td class="v">${escapeHtml(email)}</td></tr>
        <tr><td class="k">Temporary password</td><td class="v mono">${escapeHtml(password)}</td></tr>
      </table>`;
  }

  private detailTable(rows: Array<[string, string]>) {
    const cells = rows
      .map(([k, v]) => `<tr><td class="k">${escapeHtml(k)}</td><td class="v">${escapeHtml(v)}</td></tr>`)
      .join('');
    return `<table role="presentation" class="cred" cellpadding="0" cellspacing="0">${cells}</table>`;
  }

  private button(href: string, label: string) {
    return `<p style="margin:28px 0"><a class="btn" href="${href}">${escapeHtml(label)}</a></p>`;
  }

  private layout(title: string, inner: string) {
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{margin:0;background:#f1f5f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0f172a}
  .wrap{max-width:560px;margin:0 auto;padding:32px 16px}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden}
  .head{background:#0f766e;padding:22px 28px;color:#fff}
  .head h1{margin:0;font-size:18px;font-weight:700;letter-spacing:-.01em}
  .body{padding:28px}
  .body p{font-size:14px;line-height:1.6;margin:0 0 12px}
  .muted{color:#64748b;font-size:12px!important}
  .btn{display:inline-block;background:#0f766e;color:#fff!important;text-decoration:none;font-weight:600;font-size:14px;padding:11px 20px;border-radius:10px}
  .cred{width:100%;border-collapse:collapse;margin:16px 0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px}
  .cred td{padding:10px 14px;font-size:13px;border-bottom:1px solid #eef2f7}
  .cred tr:last-child td{border-bottom:0}
  .cred .k{color:#64748b;width:42%}
  .cred .v{font-weight:600;text-align:right}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .foot{padding:18px 28px;color:#94a3b8;font-size:11px;line-height:1.5;border-top:1px solid #eef2f7}
</style></head>
<body><div class="wrap"><div class="card">
  <div class="head"><h1>ZoikoMeds</h1></div>
  <div class="body"><h2 style="margin:0 0 16px;font-size:16px">${escapeHtml(title)}</h2>${inner}</div>
  <div class="foot">ZoikoMeds shows governed availability confidence from verified pharmacies — not exact stock. It is not a pharmacy, marketplace, or dispensing service and does not provide medical advice.</div>
</div></div></body></html>`;
  }
}

const EMAIL_SHAPE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;

/** A comma-separated recipient list, split into usable and rejected entries. */
function parseRecipients(raw: string | undefined): { valid: string[]; invalid: string[] } {
  const entries = String(raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const valid = entries.filter((entry) => EMAIL_SHAPE.test(entry)).map((e) => e.toLowerCase());
  return {
    // One address listed twice must not get the same notice twice.
    valid: [...new Set(valid)],
    invalid: entries.filter((entry) => !EMAIL_SHAPE.test(entry)),
  };
}

/** "11 Dec 2026, 14:05 UTC" — labelled, so a reader in any zone reads it right. */
function formatUtc(date: Date): string {
  const at = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(at);
  return `${formatted} UTC`;
}

function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
