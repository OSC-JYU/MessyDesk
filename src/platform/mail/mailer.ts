// Optional e-mail through an SMTP server. Without a recipient and a host nothing is sent.

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type { MailConfig } from '../../config.ts';
import type { ApprovalTemplate } from './approval-template.ts';

export interface MailLogger {
    warn: (message: string) => unknown;
}

export interface AccessRequestMail {
    mail: string;
    name: string;
    purpose: string;
}

const oneLine = (value: string): string => value.replace(/[\r\n]+/g, ' ').trim();

export class Mailer {
    private readonly config: MailConfig;
    private readonly logger: MailLogger;
    private transporter: Transporter | null = null;

    constructor(config: MailConfig, logger: MailLogger, transporter: Transporter | null = null) {
        this.config = config;
        this.logger = logger;
        this.transporter = transporter;
    }

    /** True when an address and an SMTP server are configured. */
    get enabled(): boolean {
        return Boolean(this.config.accessRequestTo && this.config.host);
    }

    private transport(): Transporter {
        if (!this.transporter) {
            const { host, port, secure, user, password } = this.config;
            this.transporter = nodemailer.createTransport({
                host,
                port,
                secure,
                auth: user ? { user, pass: password } : undefined,
            });
        }
        return this.transporter;
    }

    /** Tells the configured address about a new access request. Never throws: a mail failure must not fail the request. */
    async notifyAccessRequest(request: AccessRequestMail): Promise<void> {
        if (!this.enabled) return;
        const mail = oneLine(request.mail);
        const name = oneLine(request.name);
        try {
            await this.transport().sendMail({
                from: this.config.from,
                to: this.config.accessRequestTo,
                subject: `MessyDesk access request from ${mail}`,
                text: [
                    `${name} (${mail}) has asked for access to MessyDesk.`,
                    '',
                    'Purpose and needed tools:',
                    request.purpose || '(not given)',
                    '',
                    'Accept or remove the request in the Admin page.',
                ].join('\n'),
            });
        } catch (error) {
            this.logger.warn(`Could not send the access request mail: ${(error as Error).message}`);
        }
    }

    private async sendAccountMail(mail: string, name: string, template: ApprovalTemplate): Promise<void> {
        if (!this.config.host) throw new Error('SMTP_HOST is not configured');
        const displayName = oneLine(name) || mail;
        const render = (text: string) => text.replaceAll('{{name}}', () => displayName);
        const info = await this.transport().sendMail({
            from: this.config.from,
            to: mail,
            subject: render(template.subject),
            text: render(template.body),
        });
        if (info.rejected?.length) throw new Error('Recipient was rejected by the mail server');
    }

    notifyAccountCreated(mail: string, name: string, template: ApprovalTemplate): Promise<void> {
        return this.sendAccountMail(mail, name, template);
    }

    notifyAccountDeactivated(mail: string, name: string): Promise<void> {
        return this.sendAccountMail(mail, name, {
            subject: 'Your MessyDesk account has been deactivated',
            body: 'Hello {{name}},\n\nAn administrator has deactivated your MessyDesk account. You can no longer sign in, and your account and its data may be permanently deleted.\n\nContact your MessyDesk administrator if you have questions.',
        });
    }
}
