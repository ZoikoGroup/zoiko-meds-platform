import { MeService } from './me.service';

/**
 * The dashboard's two pharmacy sections, measured from the patient.
 *
 * Neither used to be told where the patient was: "nearby" listed a pharmacy in
 * another state, and featured medicines showed a dash for the distance.
 */

const HERE = { lat: 17.4933, lng: 78.3343 };
const pharmacy = (name: string, latitude: number | null, longitude: number | null) => ({
  id: name,
  name,
  latitude,
  longitude,
  verificationStatus: 'VERIFIED',
  locationPrecision: 'EXACT',
  availabilitySignals: [],
});
const near = pharmacy('Near', 17.5, 78.34);
const far = pharmacy('Anantapur', 14.68, 77.6);
const unplaced = pharmacy('Unplaced', null, null);

const medicine = (name: string, at: object) => ({
  id: name,
  canonicalName: name,
  genericName: null,
  brandNames: [],
  availabilitySignals: [{ confidence: 'HIGH', computedAt: new Date(), pharmacy: at }],
});

function build(origin: unknown) {
  const prisma = {
    savedMedicine: { count: jest.fn().mockResolvedValue(0) },
    searchHistory: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    pharmacy: {
      count: jest.fn().mockResolvedValue(3),
      findMany: jest.fn().mockResolvedValue([near, far, unplaced]),
    },
    alertPreference: { findUnique: jest.fn().mockResolvedValue(null) },
    medicineEntity: { findMany: jest.fn().mockResolvedValue([medicine('A', near), medicine('B', far)]) },
  };
  const resolveOrigin =
    origin instanceof Error ? jest.fn().mockRejectedValue(origin) : jest.fn().mockResolvedValue(origin);
  return { service: new MeService(prisma as never, { resolveOrigin } as never, {} as never), prisma };
}

describe('nearby pharmacies', () => {
  it('keeps to the radius around a city name', async () => {
    const rows = await build(HERE).service.pharmaciesNear({ city: 'Serilingampally' });

    expect(rows.map((r) => r.name)).toEqual(['Near']);
    expect(rows[0].distance).toBeLessThan(2);
  });

  it('never answers a location it could not place with the whole network', async () => {
    await expect(build(null).service.pharmaciesNear({ city: 'Nowhere' })).rejects.toThrow(/could not be found/);
    await expect(build(new Error('timeout')).service.pharmaciesNear({ city: 'X' })).rejects.toThrow(/try again/);
  });

  it('still lists the network for a caller that sent no location', async () => {
    await expect(build(null).service.pharmaciesNear({})).resolves.toHaveLength(3);
  });
});

describe('featured medicines', () => {
  it('carry a distance, and only from pharmacies in reach', async () => {
    const { featured } = await build(HERE).service.overview('u', { city: 'Serilingampally' });

    expect(featured.map((m) => [m!.name, m!.pharmacy])).toEqual([['A', 'Near']]);
    expect(featured[0]!.distance).toBeLessThan(2);
  });

  it('still load, without distances, when the location cannot be looked up', async () => {
    const { featured } = await build(new Error('timeout')).service.overview('u', { city: 'X' });

    expect(featured).toHaveLength(2);
    expect(featured[0]!.distance).toBeNull();
  });
});
