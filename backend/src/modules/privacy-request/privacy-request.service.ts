import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { MailService } from '../mail/mail.service';
import { CreatePrivacyRequestDto } from './dto/create-privacy-request.dto';

const PRIVACY_INBOX = 'privacy@zoikomeds.com';

@Injectable()
export class PrivacyRequestService {
  constructor(private readonly mail: MailService) {}

  /**
   * Email the request to the privacy team. The caller is told it was received only
   * when the mail server accepted it. The sender's address is not proof of
   * ownership: the team must confirm identity before deleting anything.
   */
  async create(dto: CreatePrivacyRequestDto): Promise<{ reference: string }> {
    const reference = `PRV-${new Date().getFullYear()}-${randomBytes(4).toString('hex').toUpperCase()}`;
    try {
      await this.mail.sendPrivacyRequest({
        to: PRIVACY_INBOX,
        subject: `[${reference}] ${dto.requestType} (${dto.accountType})`,
        text: [
          `Reference: ${reference}`,
          `Request: ${dto.requestType}`,
          `Account type: ${dto.accountType}`,
          `Email: ${dto.email}`,
          `Note: ${dto.note?.trim() || '-'}`,
          '',
          'Confirm the sender owns this account before acting. Action within 30 days.',
        ].join('\n'),
      });
    } catch {
      throw new ServiceUnavailableException(
        `We could not send your request. Please email ${PRIVACY_INBOX} instead.`,
      );
    }
    return { reference };
  }
}
