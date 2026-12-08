/**
 * Contrôles de cohérence d'un plan de masse, avant publication :
 * lots sans forme, chevauchements, surface dessinée ≠ surface déclarée, prix suspects, numéros en double.
 * Fonctions pures : utilisées par le Studio (en direct) et par la confirmation de publication.
 */

export interface PointPlan {
  x: number;
  y: number;
}

export interface LotAVerifier {
  id: number;
  numero: string;
  ilot: string;
  /** Superficie déclarée (m²). */
  superficie: number;
  prix: number;
  points: PointPlan[];
}

export type TypeProbleme = 'SANS_FORME' | 'CHEVAUCHEMENT' | 'SURFACE' | 'PRIX' | 'DOUBLON';

export interface ProblemePlan {
  type: TypeProbleme;
  lotIds: number[];
  message: string;
}

/** Écart toléré entre surface dessinée et surface déclarée. */
export const TOLERANCE_SURFACE = 0.05;

const ORDRE: Record<TypeProbleme, number> = { CHEVAUCHEMENT: 0, DOUBLON: 1, SANS_FORME: 2, SURFACE: 3, PRIX: 4 };

export function verifierPlan(lots: ReadonlyArray<LotAVerifier>, pixelsParMetre: number | null): ProblemePlan[] {
  const problemes: ProblemePlan[] = [];
  const places = lots.filter((l) => l.points.length >= 3);

  for (const lot of lots) {
    if (lot.points.length < 3) {
      problemes.push({ type: 'SANS_FORME', lotIds: [lot.id], message: `${lot.numero} n’est pas placé sur le plan.` });
    }
  }

  // Numéros en double dans un même îlot.
  const parNumero = new Map<string, LotAVerifier[]>();
  for (const lot of lots) {
    const cle = `${lot.ilot.trim().toLowerCase()}|${normaliserNumero(lot.numero)}`;
    parNumero.set(cle, [...(parNumero.get(cle) ?? []), lot]);
  }
  for (const groupe of parNumero.values()) {
    if (groupe.length > 1) {
      problemes.push({
        type: 'DOUBLON',
        lotIds: groupe.map((l) => l.id),
        message: `${groupe.length} lots portent le numéro ${groupe[0].numero} dans l’îlot ${groupe[0].ilot || '—'}.`,
      });
    }
  }

  // Chevauchements : contours légèrement rétrécis, pour que deux lots qui se touchent ne comptent pas.
  const formes = places.map((l) => {
    const pts = retrecir(l.points, 0.03);
    return { lot: l, pts, boite: boite(pts) };
  });
  for (let i = 0; i < formes.length; i++) {
    for (let j = i + 1; j < formes.length; j++) {
      const a = formes[i];
      const b = formes[j];
      if (!boitesSeCroisent(a.boite, b.boite)) continue;
      if (polygonesSeCroisent(a.pts, b.pts)) {
        problemes.push({
          type: 'CHEVAUCHEMENT',
          lotIds: [a.lot.id, b.lot.id],
          message: `${a.lot.numero} et ${b.lot.numero} se chevauchent.`,
        });
      }
    }
  }

  // Surface dessinée comparée à la surface déclarée.
  if (pixelsParMetre && pixelsParMetre > 0) {
    for (const lot of places) {
      if (!(lot.superficie > 0)) continue;
      const dessinee = aire(lot.points) / (pixelsParMetre * pixelsParMetre);
      const ecart = (dessinee - lot.superficie) / lot.superficie;
      if (Math.abs(ecart) > TOLERANCE_SURFACE) {
        const signe = ecart > 0 ? '+' : '';
        problemes.push({
          type: 'SURFACE',
          lotIds: [lot.id],
          message: `${lot.numero} : ${Math.round(lot.superficie)} m² déclarés, ${Math.round(dessinee)} m² dessinés (${signe}${Math.round(ecart * 100)} %).`,
        });
      }
    }
  }

  // Prix absents ou très éloignés du prix au m² habituel de la cité.
  const prixM2 = lots.filter((l) => l.prix > 1000 && l.superficie > 0).map((l) => l.prix / l.superficie);
  const mediane = median(prixM2);
  for (const lot of lots) {
    if (!(lot.prix > 1000)) {
      problemes.push({ type: 'PRIX', lotIds: [lot.id], message: `${lot.numero} n’a pas de prix réel.` });
      continue;
    }
    if (mediane > 0 && lot.superficie > 0) {
      const ratio = lot.prix / lot.superficie / mediane;
      if (ratio < 0.33 || ratio > 3) {
        problemes.push({
          type: 'PRIX',
          lotIds: [lot.id],
          message: `${lot.numero} : prix au m² ${ratio < 1 ? 'très inférieur' : 'très supérieur'} au reste de la cité.`,
        });
      }
    }
  }

  return problemes.sort((a, b) => ORDRE[a.type] - ORDRE[b.type]);
}

/** Résumé lisible : « 2 chevauchements, 3 surfaces à vérifier ». */
export function resumerProblemes(problemes: ReadonlyArray<ProblemePlan>): string {
  const libelles: Record<TypeProbleme, [string, string]> = {
    CHEVAUCHEMENT: ['chevauchement', 'chevauchements'],
    DOUBLON: ['numéro en double', 'numéros en double'],
    SANS_FORME: ['lot non placé', 'lots non placés'],
    SURFACE: ['surface à vérifier', 'surfaces à vérifier'],
    PRIX: ['prix à vérifier', 'prix à vérifier'],
  };
  const comptes = new Map<TypeProbleme, number>();
  for (const p of problemes) comptes.set(p.type, (comptes.get(p.type) ?? 0) + 1);
  return [...comptes]
    .map(([type, n]) => `${n} ${libelles[type][n > 1 ? 1 : 0]}`)
    .join(', ');
}

/** Lit un contour enregistré `{"type":"POLYGON","points":[…]}` ; [] si absent ou illisible. */
export function lirePointsGeometrie(geometryJson: string | null | undefined): PointPlan[] {
  if (!geometryJson) return [];
  try {
    const parsed: unknown = JSON.parse(geometryJson);
    const points = (parsed as { points?: unknown }).points;
    if (!Array.isArray(points)) return [];
    return points.filter(
      (p): p is PointPlan => !!p && typeof (p as PointPlan).x === 'number' && typeof (p as PointPlan).y === 'number',
    );
  } catch {
    return [];
  }
}

/** Échelle enregistrée dans l'aperçu SVG du plan (`data-px-per-m`). */
export function lireEchellePlan(apercu: string | null | undefined): number | null {
  const m = /data-px-per-m="([\d.]+)"/.exec(apercu ?? '');
  const v = m ? Number(m[1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
}

// --- Géométrie ---------------------------------------------------------------------

interface Boite {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function normaliserNumero(v: string): string {
  return v.replace(/^lot\s*n?°?\s*/i, '').trim().replace(/^0+(?=\d)/, '').toLowerCase();
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function aire(pts: ReadonlyArray<PointPlan>): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

function retrecir(pts: ReadonlyArray<PointPlan>, ratio: number): PointPlan[] {
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  return pts.map((p) => ({ x: cx + (p.x - cx) * (1 - ratio), y: cy + (p.y - cy) * (1 - ratio) }));
}

function boite(pts: ReadonlyArray<PointPlan>): Boite {
  return {
    minX: Math.min(...pts.map((p) => p.x)),
    minY: Math.min(...pts.map((p) => p.y)),
    maxX: Math.max(...pts.map((p) => p.x)),
    maxY: Math.max(...pts.map((p) => p.y)),
  };
}

function boitesSeCroisent(a: Boite, b: Boite): boolean {
  return a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;
}

function pointDans(p: PointPlan, poly: ReadonlyArray<PointPlan>): boolean {
  let dedans = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) dedans = !dedans;
  }
  return dedans;
}

function segmentsSeCoupent(p1: PointPlan, p2: PointPlan, p3: PointPlan, p4: PointPlan): boolean {
  const d = (a: PointPlan, b: PointPlan, c: PointPlan) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const d1 = d(p3, p4, p1);
  const d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3);
  const d4 = d(p1, p2, p4);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

function polygonesSeCroisent(a: ReadonlyArray<PointPlan>, b: ReadonlyArray<PointPlan>): boolean {
  if (a.some((p) => pointDans(p, b)) || b.some((p) => pointDans(p, a))) return true;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (segmentsSeCoupent(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
    }
  }
  return false;
}
