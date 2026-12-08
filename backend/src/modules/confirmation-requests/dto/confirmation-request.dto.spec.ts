import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateConfirmationRequestDto,
  ListConfirmationRequestsQueryDto,
  RespondConfirmationRequestDto,
} from './confirmation-request.dto';

/** The global ValidationPipe's options (main.ts): whitelist + forbid + transform. */
async function check<T extends object>(cls: new () => T, body: Record<string, unknown>) {
  const dto = plainToInstance(cls, body);
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  const messages = errors.flatMap((e) => Object.values(e.constraints ?? {}));
  return { dto, messages };
}

describe('confirmation request DTOs', () => {
  describe('create', () => {
    it('needs a medicine: a MediBase id or a name', async () => {
      expect((await check(CreateConfirmationRequestDto, {})).messages).toContain(
        'Choose a medicine or type its name.',
      );
      expect((await check(CreateConfirmationRequestDto, { medicineName: '   ' })).messages).toContain(
        'Choose a medicine or type its name.',
      );
      expect((await check(CreateConfirmationRequestDto, { medicineId: 'med1' })).messages).toEqual([]);
      expect((await check(CreateConfirmationRequestDto, { medicineName: 'Dolo 650' })).messages).toEqual([]);
    });

    it('trims text and drops blanks', async () => {
      const { dto, messages } = await check(CreateConfirmationRequestDto, {
        medicineName: '  Dolo 650 ',
        note: '   ',
        strength: ' 650 mg ',
      });
      expect(messages).toEqual([]);
      expect(dto.medicineName).toBe('Dolo 650');
      expect(dto.strength).toBe('650 mg');
      expect(dto.note).toBeUndefined();
    });

    it('accepts a whole quantity from 1 to 1000, sent as a number or a string', async () => {
      expect((await check(CreateConfirmationRequestDto, { medicineName: 'x', quantity: '3' })).dto.quantity).toBe(3);
      for (const quantity of [0, 1001, 1.5, 'lots']) {
        expect((await check(CreateConfirmationRequestDto, { medicineName: 'x', quantity })).messages.length).toBeGreaterThan(0);
      }
    });

    it('limits the note and refuses fields it does not know', async () => {
      expect(
        (await check(CreateConfirmationRequestDto, { medicineName: 'x', note: 'n'.repeat(501) })).messages.length,
      ).toBeGreaterThan(0);
      expect((await check(CreateConfirmationRequestDto, { medicineName: 'x', status: 'CONFIRMED' })).messages).toContain(
        'property status should not exist',
      );
    });
  });

  describe('respond', () => {
    it('accepts CONFIRMED or UNAVAILABLE in any case', async () => {
      const { dto, messages } = await check(RespondConfirmationRequestDto, { status: 'confirmed', note: ' Ready ' });
      expect(messages).toEqual([]);
      expect(dto.status).toBe('CONFIRMED');
      expect(dto.note).toBe('Ready');
      expect((await check(RespondConfirmationRequestDto, { status: 'Unavailable' })).dto.status).toBe('UNAVAILABLE');
    });

    it('refuses PENDING, unknown statuses and a missing status', async () => {
      for (const body of [{ status: 'PENDING' }, { status: 'reserved' }, {}]) {
        expect((await check(RespondConfirmationRequestDto, body)).messages).toContain(
          'status must be CONFIRMED or UNAVAILABLE.',
        );
      }
    });
  });

  it('filters lists by any of the three statuses, in any case', async () => {
    expect((await check(ListConfirmationRequestsQueryDto, { status: 'pending' })).dto.status).toBe('PENDING');
    expect((await check(ListConfirmationRequestsQueryDto, {})).messages).toEqual([]);
    expect((await check(ListConfirmationRequestsQueryDto, { status: 'done' })).messages.length).toBeGreaterThan(0);
  });
});
