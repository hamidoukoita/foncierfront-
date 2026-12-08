import { describe, expect, it } from 'vitest';
import { LotAVerifier, lireEchellePlan, lirePointsGeometrie, resumerProblemes, verifierPlan } from './plan-coherence';

/** Rectangle de w × h unités à partir de (x, y). */
const rect = (x: number, y: number, w: number, h: number) => [
  { x, y },
  { x: x + w, y },
  { x: x + w, y: y + h },
  { x, y: y + h },
];

// Échelle 2 unités / m : un rectangle 30 × 40 unités = 15 × 20 m = 300 m².
const lot = (id: number, x: number, extra: Partial<LotAVerifier> = {}): LotAVerifier => ({
  id,
  numero: `Lot ${id}`,
  ilot: 'A',
  superficie: 300,
  prix: 4_500_000,
  points: rect(x, 0, 30, 40),
  ...extra,
});

describe('verifierPlan', () => {
  it('un plan propre ne remonte rien (lots qui se touchent compris)', () => {
    expect(verifierPlan([lot(1, 0), lot(2, 30), lot(3, 60)], 2)).toEqual([]);
  });

  it('détecte un chevauchement', () => {
    const p = verifierPlan([lot(1, 0), lot(2, 20)], 2);
    expect(p.map((x) => x.type)).toEqual(['CHEVAUCHEMENT']);
    expect(p[0].lotIds).toEqual([1, 2]);
  });

  it('détecte un écart de surface supérieur à 5 %', () => {
    const p = verifierPlan([lot(1, 0, { superficie: 250 })], 2);
    expect(p[0].type).toBe('SURFACE');
    expect(p[0].message).toContain('+20 %');
  });

  it('détecte lot non placé, numéro en double et prix suspects', () => {
    const p = verifierPlan(
      [
        lot(1, 0),
        lot(2, 30, { numero: 'Lot 1' }),
        lot(3, 60, { prix: 1 }),
        lot(4, 90, { prix: 90_000_000 }),
        lot(5, 0, { points: [] }),
      ],
      2,
    );
    const types = p.map((x) => x.type);
    expect(types).toContain('DOUBLON');
    expect(types).toContain('SANS_FORME');
    expect(p.filter((x) => x.type === 'PRIX').map((x) => x.lotIds[0]).sort()).toEqual([3, 4]);
    expect(resumerProblemes(p)).toMatch(/numéro en double/);
  });

  it('sans échelle connue, la surface n’est pas contrôlée', () => {
    expect(verifierPlan([lot(1, 0, { superficie: 50 })], null)).toEqual([]);
  });
});

describe('lecture', () => {
  it('lit un contour et l’échelle', () => {
    expect(lirePointsGeometrie('{"type":"POLYGON","points":[{"x":1,"y":2}]}')).toEqual([{ x: 1, y: 2 }]);
    expect(lirePointsGeometrie('pas du json')).toEqual([]);
    expect(lireEchellePlan('<svg data-px-per-m="2.56">')).toBe(2.56);
    expect(lireEchellePlan('<svg>')).toBeNull();
  });
});
