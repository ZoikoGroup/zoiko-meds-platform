import { ConfirmationRequestStatus } from '@prisma/client';
import {
  medicineLabel,
  normalizeForKey,
  notificationFor,
  parseStatus,
  pendingKeyFor,
  toPatientView,
  toPharmacyView,
} from './confirmation-request.rules';

describe('confirmation request rules', () => {
  it('reads statuses in any case and rejects anything else', () => {
    expect(parseStatus('confirmed')).toBe(ConfirmationRequestStatus.CONFIRMED);
    expect(parseStatus('  Unavailable ')).toBe(ConfirmationRequestStatus.UNAVAILABLE);
    expect(parseStatus('PENDING')).toBe(ConfirmationRequestStatus.PENDING);
    expect(parseStatus('reserved')).toBeNull();
    expect(parseStatus(42)).toBeNull();
    expect(parseStatus(undefined)).toBeNull();
  });

  describe('one open request per patient, pharmacy and medicine', () => {
    const base = { medicineId: null, medicineName: 'Dolo 650', strength: '650 mg' };

    it('treats two spellings of the same typed medicine as the same request', () => {
      const a = pendingKeyFor('pat', 'ph', base);
      const b = pendingKeyFor('pat', 'ph', { ...base, medicineName: '  dolo   650 ', strength: '650  MG' });
      expect(a).toBe(b);
    });

    it('keys a MediBase medicine by its id, whatever name was typed', () => {
      const a = pendingKeyFor('pat', 'ph', { medicineId: 'med1', medicineName: 'Dolo', strength: null });
      const b = pendingKeyFor('pat', 'ph', { medicineId: 'med1', medicineName: 'Paracetamol', strength: '500 mg' });
      expect(a).toBe(b);
    });

    it('keeps different strengths, pharmacies and patients apart', () => {
      const key = pendingKeyFor('pat', 'ph', base);
      expect(pendingKeyFor('pat', 'ph', { ...base, strength: '500 mg' })).not.toBe(key);
      expect(pendingKeyFor('pat', 'ph2', base)).not.toBe(key);
      expect(pendingKeyFor('pat2', 'ph', base)).not.toBe(key);
    });

    it('normalises case and whitespace only', () => {
      expect(normalizeForKey('  Dolo\t 650 ')).toBe('dolo 650');
      expect(normalizeForKey(null)).toBe('');
    });
  });

  it('labels a medicine with its strength without repeating it', () => {
    expect(medicineLabel('Paracetamol', '500 mg')).toBe('Paracetamol 500 mg');
    expect(medicineLabel('Dolo 650', '650 mg')).toBe('Dolo 650');
    expect(medicineLabel('Amoxicillin 250mg', '250 mg')).toBe('Amoxicillin 250mg');
    expect(medicineLabel('Dolo 6500', '650 mg')).toBe('Dolo 6500 650 mg');
    expect(medicineLabel('Dolo', null)).toBe('Dolo');
  });

  describe('the patient notification', () => {
    it('says a confirmation is not a reservation, and quotes the pharmacy', () => {
      const n = notificationFor(ConfirmationRequestStatus.CONFIRMED, {
        pharmacyName: 'Apollo Pharmacy',
        medicine: 'Dolo 650',
        responseNote: 'Ask at the counter',
      });
      expect(n.title).toBe('Apollo Pharmacy confirmed Dolo 650 is available');
      expect(n.description).toContain('“Ask at the counter”');
      expect(n.description).toContain('not a reservation');
    });

    it('points the patient elsewhere when the pharmacy cannot help', () => {
      const n = notificationFor(ConfirmationRequestStatus.UNAVAILABLE, {
        pharmacyName: 'Apollo Pharmacy',
        medicine: 'Dolo 650',
        responseNote: null,
      });
      expect(n.title).toBe("Apollo Pharmacy doesn't have Dolo 650 right now");
      expect(n.description).toBe('You can ask another nearby pharmacy.');
    });
  });

  describe('response shapes', () => {
    const row = {
      id: 'r1',
      pharmacyId: 'ph',
      patientId: 'pat',
      medicineId: null,
      medicineName: 'Dolo 650',
      strength: null,
      dosageForm: null,
      quantity: 2,
      patientNote: null,
      status: ConfirmationRequestStatus.PENDING,
      pendingKey: 'pat:ph:n:dolo 650|',
      responseNote: null,
      respondedAt: null,
      respondedById: 'staff1',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('never shows the internal key or who answered', () => {
      const v = toPatientView({ ...row, pharmacy: { id: 'ph', name: 'Apollo' } as never });
      expect(v).not.toHaveProperty('pendingKey');
      expect(v).not.toHaveProperty('respondedById');
      expect(v).not.toHaveProperty('patientId');
      expect(v.pharmacy).toEqual({ id: 'ph', name: 'Apollo' });
    });

    it('identifies the patient to the pharmacy by name only', () => {
      const v = toPharmacyView({ ...row, patient: { fullName: 'John Doe' } });
      expect(v.patient).toEqual({ name: 'John Doe' });
      expect(v).not.toHaveProperty('patientId');
      expect(JSON.stringify(v)).not.toMatch(/@/);
    });
  });
});
