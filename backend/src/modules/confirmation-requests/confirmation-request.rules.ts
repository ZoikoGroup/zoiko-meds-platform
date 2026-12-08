import { ConfirmationRequest, ConfirmationRequestStatus, Prisma } from '@prisma/client';

/**
 * Pure rules for confirmation requests: no database, no Nest. Everything that
 * decides what a request *means* lives here so it can be tested on its own.
 *
 * Governance, stated once: a pharmacy's answer tells the patient who asked
 * whether to make the trip. It is not a reservation, not a dispensing or
 * prescription decision, and never a change to the pharmacy's public
 * availability — the copy below says so to the patient in plain words.
 */

/** Open (unanswered) requests one patient may have across all pharmacies. */
export const MAX_OPEN_REQUESTS_PER_PATIENT = 20;

/** Rows returned by a list call, newest first. */
export const LIST_LIMIT = 200;

/** Prefix of the patient notification row a pharmacy's answer writes. */
export const NOTIFICATION_KEY_PREFIX = 'confirmation:';

/** The answers a pharmacy can give. PENDING is never an answer. */
export const ANSWERS: readonly ConfirmationRequestStatus[] = [
  ConfirmationRequestStatus.CONFIRMED,
  ConfirmationRequestStatus.UNAVAILABLE,
];

/**
 * Read a status the way clients send it: any case, surrounding spaces ignored.
 * Returns null for anything that is not one of the three statuses.
 */
export function parseStatus(value: unknown): ConfirmationRequestStatus | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  return (Object.values(ConfirmationRequestStatus) as string[]).includes(upper)
    ? (upper as ConfirmationRequestStatus)
    : null;
}

/** Lower-case, trimmed, single-spaced — how two spellings of one name compare. */
export function normalizeForKey(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The key an open request holds, so a patient has at most one open request per
 * pharmacy and medicine. A MediBase identity is the medicine when there is one;
 * otherwise the typed name and strength, normalised, are.
 */
export function pendingKeyFor(
  patientId: string,
  pharmacyId: string,
  medicine: { medicineId: string | null; medicineName: string; strength: string | null },
): string {
  const med = medicine.medicineId
    ? `m:${medicine.medicineId}`
    : `n:${normalizeForKey(medicine.medicineName)}|${normalizeForKey(medicine.strength)}`;
  return `${patientId}:${pharmacyId}:${med}`;
}

/**
 * "Paracetamol 500 mg" — the name, with the strength unless the name already
 * carries it: "Dolo 650" + "650 mg" stays "Dolo 650", "Amoxicillin 250mg" +
 * "250 mg" stays as typed, but "Dolo 6500" + "650 mg" is not mistaken for it.
 */
export function medicineLabel(name: string, strength: string | null | undefined): string {
  const s = (strength ?? '').trim();
  if (!s) return name;
  const compact = (v: string) => normalizeForKey(v).replace(/\s+/g, '');
  if (compact(name).includes(compact(s))) return name;
  // Whole numbers only: "650" is in "Dolo 650" but not in "Dolo 6500".
  const amount = s.match(/\d+(?:\.\d+)?/)?.[0];
  const numbersInName: string[] = name.match(/\d+(?:\.\d+)?/g) ?? [];
  if (amount && numbersInName.includes(amount)) return name;
  return `${name} ${s}`;
}

/** The notification a patient receives when a pharmacy answers. */
export function notificationFor(
  status: ConfirmationRequestStatus,
  ctx: { pharmacyName: string; medicine: string; responseNote: string | null },
): { title: string; description: string } {
  const note = ctx.responseNote ? `“${ctx.responseNote}” — ` : '';
  if (status === ConfirmationRequestStatus.CONFIRMED) {
    return {
      title: `${ctx.pharmacyName} confirmed ${ctx.medicine} is available`,
      description:
        `${note}This is not a reservation and stock can change, ` +
        'so contact or visit the pharmacy soon.',
    };
  }
  return {
    title: `${ctx.pharmacyName} doesn't have ${ctx.medicine} right now`,
    description: `${note}You can ask another nearby pharmacy.`,
  };
}

/** Human wording for a status, used in error messages. */
export function statusLabel(status: ConfirmationRequestStatus): string {
  switch (status) {
    case ConfirmationRequestStatus.CONFIRMED:
      return 'confirmed';
    case ConfirmationRequestStatus.UNAVAILABLE:
      return 'unavailable';
    default:
      return 'pending';
  }
}

// --- Response shapes ---------------------------------------------------------

/** What the patient's view loads with each row: the pharmacy's public details. */
export const PATIENT_INCLUDE = {
  pharmacy: {
    select: {
      id: true,
      name: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      region: true,
      postalCode: true,
      phone: true,
    },
  },
} satisfies Prisma.ConfirmationRequestInclude;

/** What the pharmacy's view loads: the patient's name only — never email or phone. */
export const PHARMACY_INCLUDE = {
  patient: { select: { fullName: true } },
} satisfies Prisma.ConfirmationRequestInclude;

type PatientRow = Prisma.ConfirmationRequestGetPayload<{ include: typeof PATIENT_INCLUDE }>;
type PharmacyRow = Prisma.ConfirmationRequestGetPayload<{ include: typeof PHARMACY_INCLUDE }>;

function common(r: ConfirmationRequest) {
  return {
    id: r.id,
    status: r.status,
    pharmacyId: r.pharmacyId,
    medicineId: r.medicineId,
    medicineName: r.medicineName,
    strength: r.strength,
    dosageForm: r.dosageForm,
    quantity: r.quantity,
    patientNote: r.patientNote,
    responseNote: r.responseNote,
    respondedAt: r.respondedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** A request as its patient sees it. Internal keys and responder ids stay out. */
export function toPatientView(r: PatientRow) {
  return { ...common(r), pharmacy: r.pharmacy };
}

/** A request as the pharmacy sees it: who asked, by name. */
export function toPharmacyView(r: PharmacyRow) {
  return { ...common(r), patient: { name: r.patient.fullName } };
}

export type PatientRequestView = ReturnType<typeof toPatientView>;
export type PharmacyRequestView = ReturnType<typeof toPharmacyView>;
