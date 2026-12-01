import nodemailer from 'nodemailer';
import { config } from '../config.js';

// SMTP configuration from environment variables.
// When SMTP_HOST is not set, emails are logged to the console instead.
// SMTP_FROM has no default; config.ts refuses to start if SMTP_HOST is set without it.
const SMTP_HOST = config.smtpHost;
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const SMTP_FROM = config.smtpFrom;
const SMTP_SECURE = process.env.SMTP_SECURE === 'true'; // true for port 465

let transporter: nodemailer.Transporter | null = null;

if (SMTP_HOST) {
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });

  // Verify connection on startup
  transporter.verify().then(() => {
    console.log('SMTP connection verified');
  }).catch((err) => {
    console.warn('SMTP connection failed:', err.message);
    console.warn('Emails will be logged to console instead');
    transporter = null;
  });
} else {
  console.log('SMTP not configured — emails will be logged to console');
}

export interface SendEmailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export async function sendEmail(options: SendEmailOptions): Promise<void> {
  if (transporter) {
    await transporter.sendMail({
      from: SMTP_FROM,
      to: options.to,
      subject: options.subject,
      text: options.text,
      html: options.html,
    });
    console.log(`Email sent to ${options.to}: ${options.subject}`);
  } else {
    // Fallback: log to console for development
    console.log(`\n========================================`);
    console.log(`EMAIL (console fallback)`);
    console.log(`To: ${options.to}`);
    console.log(`Subject: ${options.subject}`);
    console.log(`---`);
    console.log(options.text);
    console.log(`========================================\n`);
  }
}

export function sendPasswordResetEmail(to: string, resetUrl: string, userName: string): Promise<void> {
  return sendEmail({
    to,
    subject: 'Reset your Flimmer password',
    text: [
      `Hi ${userName},`,
      '',
      'You requested a password reset for your Flimmer account.',
      '',
      `Click the link below to set a new password (expires in 1 hour):`,
      resetUrl,
      '',
      'If you did not request this, you can safely ignore this email.',
      '',
      '— The Flimmer team',
    ].join('\n'),
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background: #1a1a2e; color: #e0e0e0; border-radius: 12px;">
        <h2 style="margin: 0 0 24px; color: #ffffff; font-size: 20px;">Reset your password</h2>
        <p style="margin: 0 0 12px; color: #a0a0b0; font-size: 14px; line-height: 1.6;">
          Hi ${userName},
        </p>
        <p style="margin: 0 0 24px; color: #a0a0b0; font-size: 14px; line-height: 1.6;">
          You requested a password reset for your Flimmer account. Click the button below to set a new password:
        </p>
        <a href="${resetUrl}" style="display: inline-block; padding: 12px 28px; background: #6366f1; color: #ffffff; text-decoration: none; border-radius: 8px; font-size: 14px; font-weight: 600;">
          Reset Password
        </a>
        <p style="margin: 24px 0 8px; color: #707080; font-size: 12px; line-height: 1.5;">
          This link expires in 1 hour. If you did not request this, you can safely ignore this email.
        </p>
        <hr style="border: none; border-top: 1px solid #2a2a3e; margin: 24px 0;" />
        <p style="margin: 0; color: #505060; font-size: 11px;">
          If the button doesn't work, copy and paste this URL into your browser:<br/>
          <a href="${resetUrl}" style="color: #6366f1; word-break: break-all;">${resetUrl}</a>
        </p>
      </div>
    `,
  });
}
