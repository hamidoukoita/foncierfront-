import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Observable } from 'rxjs';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { SocieteService } from '../../../core/services/societe.service';
import { ToastService } from '../../../core/services/toast.service';
import { runBounded } from '../../../core/utils/bounded-batch';
import { LotProgrammeRequestBackend } from '../../../core/models/backend.models';
import { StatutLot } from '../../../core/models/societe.models';
import {
  Calibration,
  DetectedEquipement,
  DetectedLot,
  DetectionMode,
  SvgPlanAnalysis,
  SvgPlanParseResult,
  parseSvgPlan,
  resolveScale,
} from './svg-plan-parser';
import { MontantDirective } from '../../../shared/directives/montant.directive';

export interface ExistingLotRef {
  id: number;
  numeroLot: string;
}

export interface SvgImportResult {
  /** Fond à afficher sous les lots (déjà dans l'espace du canevas). */
  backgroundMarkup: string;
  pixelsPerMeter: number;
  created: number;
  updated: number;
  failed: number;
  /** Équipements (espaces verts, école…) ajoutés comme éléments du plan. */
  elementsCreated: number;
  firstError?: string;
}

/** Élément déjà présent sur le plan : évite de recréer un équipement à chaque nouvel import. */
export interface ExistingElementRef {
  type: string;
  center: { x: number; y: number };
}

/** Marque les éléments créés par l'import : leur dessin est déjà dans le fond du plan. */
export const ORIGINE_IMPORT_STYLE = JSON.stringify({ origine: 'IMPORT_SVG' });

export interface ImportRow {
  lot: DetectedLot;
  superficie: number;
  facade: number;
  profondeur: number;
  prix: number;
  existingId: number | null;
}

type CalibrationKind = Calibration['kind'];

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const BACKGROUND_WARN_BYTES = 1_500_000;

/** Numéro comparable : « Lot N° 012 » → « 12 ». */
function normalizeNumero(value: string): string {
  return value
    .replace(/^lot\s*n?°?\s*/i, '')
    .trim()
    .replace(/^0+(?=\d)/, '')
    .toLowerCase();
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

@Component({
  selector: 'app-svg-import-dialog',
  standalone: true,
  imports: [MontantDirective, CommonModule],
  templateUrl: './svg-import-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SvgImportDialogComponent {
  private readonly api = inject(SocieteService);
  private readonly toast = inject(ToastService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly destroyRef = inject(DestroyRef);

  readonly programmeId = input.required<number>();
  readonly existingLots = input.required<ExistingLotRef[]>();
  /** Plan de masse qui recevra les équipements reconnus (null : ils ne sont pas créés). */
  readonly planMasseId = input<number | null>(null);
  readonly existingElements = input<ReadonlyArray<ExistingElementRef>>([]);
  readonly canvasWidth = input(1200);
  readonly canvasHeight = input(720);

  readonly closed = output<void>();
  readonly imported = output<SvgImportResult>();

  readonly fileInfo = signal<{ name: string; size: number } | null>(null);
  readonly mode = signal<DetectionMode>('AUTO');
  readonly parseResult = signal<SvgPlanParseResult | null>(null);
  readonly error = signal<string | null>(null);
  readonly included = signal<ReadonlySet<string>>(new Set());
  readonly includedEquipements = signal<ReadonlySet<string>>(new Set());
  readonly calibKind = signal<CalibrationKind>('UNIT_METERS');
  readonly calibValue = signal(1);
  readonly prixM2 = signal(0);
  readonly statut = signal<StatutLot>('DISPONIBLE');
  readonly busy = signal(false);
  readonly progress = signal({ done: 0, total: 0 });
  readonly dragOver = signal(false);

  private svgText = '';
  private cancelled = false;

  readonly analysis = computed<SvgPlanAnalysis | null>(() => this.parseResult()?.analysis ?? null);
  readonly allLots = computed(() => this.analysis()?.lots ?? []);
  readonly includedLots = computed(() => this.allLots().filter((l) => this.included().has(l.key)));
  readonly equipements = computed<DetectedEquipement[]>(() => this.analysis()?.equipements ?? []);
  /** Équipements cochés qui n'existent pas déjà sur le plan (même type, même endroit). */
  readonly equipementsToCreate = computed(() =>
    this.equipements().filter((eq) => this.includedEquipements().has(eq.key) && !this.alreadyOnPlan(eq)),
  );
  readonly hasTextAreas = computed(() => this.includedLots().some((l) => l.superficieTexteM2));

  readonly calibration = computed<Calibration | null>(() => {
    const v = this.calibValue();
    switch (this.calibKind()) {
      case 'UNIT_METERS':
        return v > 0 ? { kind: 'UNIT_METERS', metersPerUnit: v } : null;
      case 'TYPICAL_LOT':
        return v > 0 ? { kind: 'TYPICAL_LOT', areaM2: v } : null;
      case 'PLAN_WIDTH':
        return v > 0 ? { kind: 'PLAN_WIDTH', meters: v } : null;
      case 'TEXT_AREAS':
        return { kind: 'TEXT_AREAS' };
    }
  });

  readonly scale = computed(() => {
    const a = this.analysis();
    const c = this.calibration();
    if (!a || !c) return null;
    return resolveScale(a, this.includedLots(), c);
  });

  /**
   * Faux (par défaut) : une forme décochée n'apparaît nulle part sur le plan, ni comme lot ni dans
   * le fond. Vrai : elle reste dessinée comme simple décor (forme détectée à tort comme un lot).
   */
  readonly keepExcludedAsDecor = signal(false);
  readonly background = computed(() => {
    const result = this.parseResult();
    if (!result) return null;
    const imported = this.included();
    const removed = this.keepExcludedAsDecor() ? imported : new Set(this.allLots().map((l) => l.key));
    return result.buildBackground(removed, imported, this.includedEquipements());
  });
  readonly excludedCount = computed(() => this.allLots().length - this.included().size);
  readonly previewBackground = computed<SafeHtml>(() =>
    // Le balisage provient de notre assainisseur (liste blanche) : il est sûr à injecter.
    this.sanitizer.bypassSecurityTrustHtml(this.background()?.markup ?? ''),
  );

  readonly existingByNumero = computed(() => {
    const map = new Map<string, number>();
    for (const l of this.existingLots()) map.set(normalizeNumero(l.numeroLot), l.id);
    return map;
  });

  readonly rows = computed<ImportRow[]>(() => {
    const scale = this.scale();
    if (!scale) return [];
    const ppm = scale.pixelsPerMeter;
    const prixM2 = this.prixM2();
    return this.includedLots().map((lot) => {
      const superficie = lot.superficieTexteM2 ?? Math.max(1, Math.round(lot.areaPx2 / (ppm * ppm)));
      return {
        lot,
        superficie,
        facade: round1(lot.shortPx / ppm),
        profondeur: round1(lot.longPx / ppm),
        prix: Math.max(1, Math.round((superficie * prixM2) / 1000) * 1000),
        existingId: this.existingByNumero().get(normalizeNumero(lot.numero)) ?? null,
      };
    });
  });

  readonly modes: ReadonlyArray<{ value: DetectionMode; label: string }> = [
    { value: 'AUTO', label: 'Automatique' },
    { value: 'BY_NAME', label: 'Par nom' },
    { value: 'ALL_POLYGONS', label: 'Toutes les formes' },
  ];

  private readonly rowsByKey = computed(() => new Map(this.rows().map((r) => [r.lot.key, r])));

  rowFor(key: string): ImportRow | undefined {
    return this.rowsByKey().get(key);
  }

  onCalibSelect(event: Event): void {
    this.setCalibKind((event.target as HTMLSelectElement).value as CalibrationKind);
  }

  onStatutSelect(event: Event): void {
    this.statut.set((event.target as HTMLSelectElement).value as StatutLot);
  }

  readonly toCreate = computed(() => this.rows().filter((r) => r.existingId === null).length);
  readonly toUpdate = computed(() => this.rows().filter((r) => r.existingId !== null).length);
  readonly backgroundHeavy = computed(() => (this.background()?.sizeBytes ?? 0) > BACKGROUND_WARN_BYTES);

  readonly canConfirm = computed(
    () =>
      !this.busy() &&
      this.rows().length > 0 &&
      this.scale() !== null &&
      // Un prix au m² n'est requis que si des lots doivent être créés (le backend exige un prix > 0).
      (this.toCreate() === 0 || this.prixM2() > 0),
  );

  // --- Fichier ------------------------------------------------------------------

  onFileInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) void this.loadFile(file);
    input.value = '';
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(true);
  }

  onDragLeave(): void {
    this.dragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void this.loadFile(file);
  }

  private async loadFile(file: File): Promise<void> {
    this.error.set(null);
    const looksSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
    if (!looksSvg) {
      this.error.set('Choisissez un fichier au format SVG (.svg).');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      this.error.set(`Fichier trop volumineux (${(file.size / 1048576).toFixed(1)} Mo). Maximum : 5 Mo.`);
      return;
    }
    try {
      this.svgText = await file.text();
    } catch {
      this.error.set('Impossible de lire ce fichier.');
      return;
    }
    this.fileInfo.set({ name: file.name, size: file.size });
    this.analyse();
  }

  setMode(mode: DetectionMode): void {
    if (this.mode() === mode) return;
    this.mode.set(mode);
    if (this.svgText) this.analyse();
  }

  private analyse(): void {
    const result = parseSvgPlan(this.svgText, {
      mode: this.mode(),
      canvasWidth: this.canvasWidth(),
      canvasHeight: this.canvasHeight(),
    });
    if (!result.ok || !result.analysis) {
      this.parseResult.set(null);
      this.included.set(new Set());
      this.error.set(result.error ?? 'Ce plan n’a pas pu être analysé.');
      return;
    }
    this.error.set(null);
    this.parseResult.set(result);
    this.included.set(new Set(result.analysis.lots.map((l) => l.key)));
    this.includedEquipements.set(new Set(result.analysis.equipements.map((e) => e.key)));

    // Échelle : si le plan indique ses superficies (« 450 m² »), on s'en sert pour calibrer seul.
    const withText = result.analysis.lots.filter((l) => l.superficieTexteM2).length;
    if (withText >= result.analysis.lots.length * 0.5) {
      this.setCalibKind('TEXT_AREAS');
    } else if (this.calibKind() === 'TEXT_AREAS') {
      this.setCalibKind('UNIT_METERS');
    }
  }

  // --- Sélection ----------------------------------------------------------------

  toggleLot(key: string): void {
    this.included.update((set) => {
      const next = new Set(set);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  toggleEquipement(key: string): void {
    this.includedEquipements.update((set) => {
      const next = new Set(set);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  alreadyOnPlan(eq: DetectedEquipement): boolean {
    return this.existingElements().some(
      (e) => e.type === eq.type && Math.hypot(e.center.x - eq.center.x, e.center.y - eq.center.y) < 25,
    );
  }

  equipementLabel(type: DetectedEquipement['type']): string {
    const labels: Record<DetectedEquipement['type'], string> = {
      ESPACE_VERT: '🌳 Espace vert',
      ECOLE: '🎓 École',
      MOSQUEE: '☪ Mosquée',
      EGLISE: '✝ Église',
      MARCHE: '⌂ Marché',
      COMMERCE: '▦ Commerce',
      EQUIPEMENT_PUBLIC: '⚕ Équipement public',
    };
    return labels[type];
  }

  setAll(include: boolean): void {
    this.included.set(include ? new Set(this.allLots().map((l) => l.key)) : new Set());
  }

  // --- Échelle ------------------------------------------------------------------

  setCalibKind(kind: CalibrationKind): void {
    this.calibKind.set(kind);
    const defaults: Record<CalibrationKind, number> = { UNIT_METERS: 1, TYPICAL_LOT: 300, PLAN_WIDTH: 300, TEXT_AREAS: 0 };
    this.calibValue.set(defaults[kind]);
  }

  onNumber(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.calibValue.set(Number.isFinite(value) && value > 0 ? value : 0);
  }

  // --- Aperçu -------------------------------------------------------------------

  pointsAttr(lot: DetectedLot): string {
    return lot.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  }

  center(lot: DetectedLot): { x: number; y: number } {
    const n = lot.points.length;
    return { x: lot.points.reduce((s, p) => s + p.x, 0) / n, y: lot.points.reduce((s, p) => s + p.y, 0) / n };
  }

  labelSize(lot: DetectedLot): number {
    return Math.max(6, Math.min(15, Math.sqrt(lot.areaPx2) * 0.3));
  }

  // --- Enregistrement ----------------------------------------------------------

  confirm(): void {
    const scale = this.scale();
    const bg = this.background();
    if (!this.canConfirm() || !scale || !bg) return;

    const programmeId = this.programmeId();
    const statut = this.statut();
    const rows = this.rows();

    const tasks = rows.map((row) => {
      const geometryJson = JSON.stringify({
        type: 'POLYGON',
        points: row.lot.points.map((p) => ({ x: round1(p.x), y: round1(p.y) })),
      });
      if (row.existingId !== null) {
        const id = row.existingId;
        // Lot déjà connu : seule sa forme est mise à jour (prix, statut et réservations intacts).
        return () => this.api.updateLotProgrammeGeometry(id, geometryJson);
      }
      const request: LotProgrammeRequestBackend = {
        numeroLot: row.lot.numero,
        numeroIlot: row.lot.numeroIlot || '1',
        superficie: row.superficie,
        prix: row.prix,
        facade: row.facade > 0 ? row.facade : undefined,
        profondeur: row.profondeur > 0 ? row.profondeur : undefined,
        statut: statut === 'RESERVE' ? 'RESERVER' : statut === 'VENDU' ? 'VENDUE' : statut === 'INDISPONIBLE_LITIGE' ? 'INDISPONIBLE' : 'DISPONIBLE',
        programmeId,
        geometryJson,
      };
      return () => this.api.createLotProgramme(request);
    });

    // Équipements reconnus : créés comme éléments du plan, après les lots.
    const planMasseId = this.planMasseId();
    const equipements = planMasseId === null ? [] : this.equipementsToCreate();
    const lotTaskCount = tasks.length;
    const allTasks: Array<() => Observable<unknown>> = [
      ...tasks,
      ...equipements.map((eq) => () =>
        this.api.createPlanMasseElement({
          type: eq.type,
          nom: eq.nom,
          geometryJson: JSON.stringify({ type: 'POLYGON', points: eq.points.map((p) => ({ x: round1(p.x), y: round1(p.y) })) }),
          styleJson: ORIGINE_IMPORT_STYLE,
          visible: true,
          zIndex: 0,
          planMasseId: planMasseId as number,
        }),
      ),
    ];

    this.cancelled = false;
    this.busy.set(true);
    this.progress.set({ done: 0, total: allTasks.length });

    runBounded(allTasks, 5, (done, total) => this.progress.set({ done, total })).subscribe({
      next: (outcomes) => {
        this.busy.set(false);
        if (this.cancelled) return;
        let created = 0;
        let updated = 0;
        let failed = 0;
        let elementsCreated = 0;
        let firstError: string | undefined;
        outcomes.forEach((o, i) => {
          if (i >= lotTaskCount) {
            if (o.ok) elementsCreated++;
            return;
          }
          if (o.ok) {
            if (rows[i].existingId === null) created++;
            else updated++;
          } else {
            failed++;
            firstError ??= this.errorMessage(o.error);
          }
        });
        if (created + updated === 0) {
          this.toast.error('Import impossible', firstError ?? 'Aucun lot n’a pu être enregistré.');
          return;
        }
        this.imported.emit({
          backgroundMarkup: bg.markup,
          pixelsPerMeter: scale.pixelsPerMeter,
          created,
          updated,
          failed,
          elementsCreated,
          firstError,
        });
      },
      error: () => {
        this.busy.set(false);
        this.toast.error('Import interrompu', 'Une erreur inattendue a interrompu l’enregistrement.');
      },
    });

    this.destroyRef.onDestroy(() => (this.cancelled = true));
  }

  close(): void {
    if (!this.busy()) this.closed.emit();
  }

  private errorMessage(error: unknown): string {
    const e = error as { error?: { message?: string }; message?: string; status?: number } | null;
    if (e?.status === 409) return 'Un lot portant ce numéro existe déjà.';
    return e?.error?.message ?? e?.message ?? 'Erreur inconnue.';
  }
}
