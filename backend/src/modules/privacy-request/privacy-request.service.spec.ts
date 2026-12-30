import { ServiceUnavailableException } from '@nestjs/common';
import { PrivacyRequestService } from './privacy-request.service';

const dto = { email: 'a@example.com', requestType: 'DELETE_ACCOUNT', accountType: 'PATIENT' } as const;

describe('PrivacyRequestService', () => {
  it('emails the privacy team and returns a reference', async () => {
    const send = jest.fn().mockResolvedValue(undefined);
    const service = new PrivacyRequestService({ sendPrivacyRequest: send } as never);
    const { reference } = await service.create({ ...dto });
    expect(reference).toMatch(/^PRV-\d{4}-[0-9A-F]{8}$/);
    expect(send.mock.calls[0][0]).toMatchObject({ to: 'privacy@zoikomeds.com' });
    expect(send.mock.calls[0][0].text).toContain('a@example.com');
  });

  it('does not report success when the mail cannot be sent', async () => {
    const send = jest.fn().mockRejectedValue(new Error('smtp down'));
    const service = new PrivacyRequestService({ sendPrivacyRequest: send } as never);
    await expect(service.create({ ...dto })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
