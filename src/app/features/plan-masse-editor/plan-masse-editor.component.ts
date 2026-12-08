import { MediaCible } from '../../core/models/media.models';
import { MediaManagerComponent } from '../../shared/components/media-manager/media-manager.component';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  OnInit,
  ViewChild,
  computed,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { forkJoin, of } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { SocieteService } from '../../core/services/societe.service';
import { ORIGINE_IMPORT_STYLE, SvgImportDialogComponent, SvgImportResult } from './svg-import/svg-import-dialog.component';
import { sanitizeSvgText } from './svg-import/svg-sanitizer';
import { ToastService } from '../../core/services/toast.service';
import { Programme, StatutLot } from '../../core/models/societe.models';
import {
  LotProgrammeBackend,
  LotProgrammeRequestBackend,
  PlanElementTypeBackend,
  PlanMasseBackend,
  PlanMasseRequestBackend,
  PlanMasseElementBackend,
} from '../../core/models/backend.models';
import { MontantDirective } from '../../shared/directives/montant.directive';
import { runBounded } from '../../core/utils/bounded-batch';
import { ProblemePlan, resumerProblemes, verifierPlan } from '../../core/utils/plan-coherence';

export interface GeometryPoint {
  x: number;
  y: number;
}

interface PolygonGeometry {
  type: 'POLYGON';
  points: GeometryPoint[];
}

interface LineGeometry {
  type: 'LINE';
  points: GeometryPoint[];
}

interface PointGeometry {
  type: 'POINT';
  x: number;
  y: number;
}

type StudioGeometry = PolygonGeometry | LineGeometry | PointGeometry;

export type StudioTool =
  | 'SELECT'
  | 'PLACE_PRESET'
  | 'DRAW_FREE'
  | 'ADD_ROAD';

export type LotStatutType = StatutLot;

interface ShapePreset {
  id: string;
  label: string;
  description: string;
  points: GeometryPoint[];
  preview: string;
}

export interface StudioLot {
  id: number;
  numeroLot: string;
  numeroIlot: string;
  numeroIlotLotissement?: string;
  reference: string;
  superficie: number;
  prix: number;
  facade?: number;
  profondeur?: number;
  statut: LotStatutType;
  geometry: GeometryPoint[];
}

export interface StudioElement {
  id: number;
  type: PlanElementTypeBackend;
  nom: string;
  description?: string;
  geometry: StudioGeometry;
  styleJson?: string;
  visible: boolean;
  zIndex: number;
  planMasseId: number;
}

type LotRowDirection = 'HORIZONTAL' | 'VERTICAL';

interface PanState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startViewBoxX: number;
  startViewBoxY: number;
  /** Faux tant que le pointeur n'a pas vraiment bougé : un simple clic sur le fond désélectionne. */
  moved: boolean;
}

/**
 * Déplacement en cours. Le décalage est toujours calculé depuis le point de départ (et non
 * d'un événement à l'autre) : l'accrochage à la grille ne peut donc plus « retenir » la forme
 * quand la souris avance lentement.
 */
interface DragState {
  kind: 'LOT_VERTEX' | 'LOT_BODY' | 'ELEMENT_VERTEX' | 'ELEMENT_BODY';
  id: number;
  pointerId: number;
  vertexIndex?: number;
  startPoint: GeometryPoint;
  /** Points de la forme au début du geste (lot ou élément linéaire / surfacique). */
  originPoints: GeometryPoint[];
  /** Position d'un élément ponctuel au début du geste. */
  originPoint?: GeometryPoint;
  /** Déplacement groupé : forme de départ de chaque lot sélectionné (y compris celui saisi). */
  group?: Map<number, GeometryPoint[]>;
  changed: boolean;
}

/** Cadre de sélection tracé avec Maj + glisser sur le fond. */
interface MarqueeState {
  pointerId: number;
  start: GeometryPoint;
  /** Sélection déjà présente au début du geste (le cadre s'y ajoute). */
  base: ReadonlySet<number>;
}

/** Correspondance écran ↔ plan, en tenant compte des bandes vides ajoutées par le SVG pour garder ses proportions. */
interface ViewportMetrics {
  /** Pixels écran par unité du plan. */
  scale: number;
  /** Position écran (px) du coin haut-gauche de la zone visible. */
  originX: number;
  originY: number;
}

/** Données d'affichage d'un lot, calculées une fois par changement (et non à chaque rendu). */
interface RenderedLot {
  lot: StudioLot;
  points: string;
  center: GeometryPoint;
  fill: string;
  label: string;
}

const ZOOM_MIN = 1;
const ZOOM_MAX = 8;
/** Distance (px écran) en dessous de laquelle un appui reste un clic et non un glisser. */
const DRAG_THRESHOLD_PX = 3;

interface EditorSnapshot {
  lots: StudioLot[];
  elements: StudioElement[];
}

@Component({
  selector: 'app-plan-masse-editor',
  standalone: true,
  imports: [MontantDirective, CommonModule, ReactiveFormsModule, RouterModule, MediaManagerComponent, SvgImportDialogComponent],
  templateUrl: './plan-masse-editor.component.html',
  styleUrl: './plan-masse-editor.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlanMasseEditorComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly fb = inject(FormBuilder);
  private readonly societeService = inject(SocieteService);
  private readonly toast = inject(ToastService);
  private readonly sanitizer = inject(DomSanitizer);

  @ViewChild('planCanvas', { static: false }) private planCanvas?: ElementRef<SVGSVGElement>;

  readonly canvasWidth = 1200;
  readonly canvasHeight = 720;

  readonly programme = signal<Programme | null>(null);
  readonly planMasse = signal<PlanMasseBackend | null>(null);
  readonly lots = signal<StudioLot[]>([]);
  readonly elements = signal<StudioElement[]>([]);

  readonly activeTool = signal<StudioTool>('SELECT');
  readonly selectedLot = signal<StudioLot | null>(null);
  readonly selectedElement = signal<StudioElement | null>(null);
  readonly selectedPreset = signal<string | null>(null);
  readonly drawingPoints = signal<GeometryPoint[]>([]);
  readonly elementDraftGeometry = signal<StudioGeometry | null>(null);
  readonly isLoading = signal(false);
  readonly isSaving = signal(false);
  readonly saveStatus = signal<'idle' | 'saved' | 'error'>('idle');
  readonly lastSavedLabel = signal('');
  readonly isDirty = signal(false);
  readonly snapToGrid = signal(true);
  readonly showGrid = signal(true);
  /** Échelle du plan : 8 px/m par défaut, recalculée à l'import d'un plan SVG. */
  readonly pixelsPerMeter = signal(8);
  /** Pas d'accrochage en pixels : le plus petit pas « rond » (m) lisible à l'échelle courante (20 px à 8 px/m). */
  readonly snapStep = computed(() => {
    const ppm = this.pixelsPerMeter();
    const meters = [0.5, 1, 2.5, 5, 10, 25, 50].find((m) => m * ppm >= 12) ?? 50;
    return meters * ppm;
  });
  readonly scaleBar = computed(() => {
    const ppm = this.pixelsPerMeter();
    const meters = [5, 10, 20, 50, 100, 200, 500].find((m) => m * ppm >= 60) ?? 500;
    return { meters, px: meters * ppm };
  });

  // --- Plan SVG importé (fond) ---
  readonly isImportOpen = signal(false);
  readonly backgroundMarkup = signal('');
  readonly backgroundOpacity = signal(0.9);
  readonly layerBackground = signal(true);
  readonly safeBackground = computed<SafeHtml>(() =>
    // Balisage issu de notre assainisseur à liste blanche (import ou relecture du plan enregistré).
    this.sanitizer.bypassSecurityTrustHtml(this.backgroundMarkup()),
  );
  readonly existingLotRefs = computed(() => this.lots().map((l) => ({ id: l.id, numeroLot: l.numeroLot })));
  readonly existingElementRefs = computed(() =>
    this.elements().map((e) => ({ type: e.type as string, center: this.getElementCenter(e) })),
  );
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  readonly zoom = signal(1);
  readonly viewBoxX = signal(0);
  readonly viewBoxY = signal(0);
  readonly cursorPosition = signal<GeometryPoint>({ x: 0, y: 0 });
  readonly isPanMode = signal(false);
  readonly isRowModalOpen = signal(false);
  readonly isGeneratingRow = signal(false);
  readonly roadMode = signal<'GOUDRONNEE' | 'NON_GOUDRONNEE'>('GOUDRONNEE');
  readonly majorGridX = Array.from({ length: 16 }, (_, index) => index * 80);
  readonly majorGridY = Array.from({ length: 10 }, (_, index) => index * 80);
  readonly isCreateLotModalOpen = signal(false);
  /** Consigne de l'outil actif, affichée dans la barre du plan (remplace les notifications répétées). */
  readonly toolHint = signal<string>('');
  /** Lot dont on ouvre les photos et panoramas 360°. */
  readonly mediaCible = signal<MediaCible | null>(null);

  openLotMedias(): void {
    const lot = this.selectedLot();
    if (lot) this.mediaCible.set({ kind: 'bien', id: lot.id, titre: lot.numeroLot });
  }
  readonly isElementModalOpen = signal(false);
  readonly isEditLotModalOpen = signal(false);
  readonly searchQuery = signal('');
  readonly currentTableFilter = signal<'ALL' | 'DISPO' | 'RESERVE' | 'VENDU' | 'A_POSITIONNER'>('ALL');

  readonly layerLots = signal(true);
  readonly layerRoads = signal(true);

  readonly historyStack = signal<EditorSnapshot[]>([]);
  readonly redoStack = signal<EditorSnapshot[]>([]);
  private dragState: DragState | null = null;
  private panState: PanState | null = null;
  /** Dernier mouvement reçu, appliqué au prochain rafraîchissement d'écran (une fois par image). */
  private pendingMove: PointerEvent | null = null;
  private moveFrame: number | null = null;
  /** Sauvegardes différées des lots déplacés au clavier (une requête après la dernière touche). */
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;

  readonly canUndo = computed(() => this.historyStack().length > 0);
  readonly canRedo = computed(() => this.redoStack().length > 0);
  /** Taille des poignées et traits constante à l'écran, quel que soit le zoom. */
  readonly handleRadius = computed(() => 9 / this.zoom());
  readonly handleStroke = computed(() => 3 / this.zoom());

  readonly renderedLots = computed<RenderedLot[]>(() =>
    this.lots()
      .filter((lot) => lot.geometry.length >= 3)
      .map((lot) => ({
        lot,
        points: this.pointsToSvgInternal(lot.geometry),
        center: this.getLotCenter(lot),
        fill: this.getLotFillColor(lot),
        label: lot.numeroLot.replace('Lot N° ', 'L '),
      })),
  );
  readonly selectedLotId = computed(() => this.selectedLot()?.id ?? null);

  // --- Sélection multiple ---
  /** Lots sélectionnés en plus du lot principal (celui affiché dans la fiche). */
  readonly extraSelectedIds = signal<ReadonlySet<number>>(new Set());
  readonly selectedIds = computed<ReadonlySet<number>>(() => {
    const ids = new Set(this.extraSelectedIds());
    const primary = this.selectedLot()?.id;
    if (primary != null) ids.add(primary);
    return ids;
  });
  readonly selectedLotsList = computed(() => {
    const ids = this.selectedIds();
    return this.lots().filter((lot) => ids.has(lot.id));
  });
  readonly multiSelection = computed(() => this.selectedIds().size > 1);
  readonly multiSelectionSummary = computed(() => {
    const lots = this.selectedLotsList();
    const ilots = [...new Set(lots.map((l) => l.numeroIlot || '—'))];
    return {
      count: lots.length,
      surface: lots.reduce((sum, l) => sum + (l.superficie || 0), 0),
      ilots: ilots.join(', '),
      numeros: lots.map((l) => l.numeroLot.replace('Lot N° ', '')).join(', '),
    };
  });
  readonly marqueeRect = signal<{ x: number; y: number; width: number; height: number } | null>(null);
  private marqueeState: MarqueeState | null = null;
  /** Vrai pendant un glisser : la barre flottante se masque pour ne pas gêner. */
  readonly isDragging = signal(false);
  /** Incrémenté au redimensionnement de la fenêtre pour recalculer la position de la barre flottante. */
  private readonly layoutTick = signal(0);

  /** Position (dans la zone du plan) de la barre d'outils flottante, au-dessus de la sélection. */
  readonly floatingToolbar = computed(() => {
    this.layoutTick();
    this.zoom();
    this.viewBoxX();
    this.viewBoxY();
    if (this.isDragging() || this.activeTool() !== 'SELECT') return null;
    const lots = this.selectedLotsList().filter((l) => l.geometry.length >= 3);
    if (!lots.length) return null;
    const points = lots.flatMap((l) => l.geometry);
    const svg = this.planCanvas?.nativeElement;
    const wrap = svg?.parentElement;
    const m = this.viewportMetrics();
    if (!svg || !wrap || !m) return null;
    const wrapRect = wrap.getBoundingClientRect();
    const minX = Math.min(...points.map((p) => p.x));
    const maxX = Math.max(...points.map((p) => p.x));
    const minY = Math.min(...points.map((p) => p.y));
    const maxY = Math.max(...points.map((p) => p.y));
    const left = m.originX - wrapRect.left + ((minX + maxX) / 2 - this.viewBoxX()) * m.scale;
    const top = m.originY - wrapRect.top + (minY - this.viewBoxY()) * m.scale;
    const bottom = m.originY - wrapRect.top + (maxY - this.viewBoxY()) * m.scale;
    // Au-dessus de la sélection, ou en dessous si elle touche le haut du plan.
    const above = top > 64;
    return {
      left: this.clamp(left, 150, wrapRect.width - 150),
      top: above ? top - 12 : bottom + 12,
      above,
    };
  });

  readonly lotForm = this.fb.nonNullable.group({
    numeroLot: ['', [Validators.required, Validators.maxLength(50)]],
    numeroIlot: ['1', [Validators.required, Validators.maxLength(50)]],
    numeroIlotLotissement: ['', [Validators.maxLength(100)]],
    reference: ['', [Validators.maxLength(100)]],
    // 0 = à saisir : aucune superficie ni aucun prix inventé (le backend exige des valeurs > 0).
    superficie: [0, [Validators.required, Validators.min(1)]],
    prix: [0, [Validators.required, Validators.min(1)]],
    facade: [0, [Validators.min(0)]],
    profondeur: [0, [Validators.min(0)]],
    statut: ['DISPONIBLE' as LotStatutType, Validators.required],
  });

  readonly rowForm = this.fb.nonNullable.group({
    count: [4, [Validators.required, Validators.min(2), Validators.max(30)]],
    spacingMeters: [3, [Validators.required, Validators.min(0.5), Validators.max(50)]],
    direction: ['HORIZONTAL' as LotRowDirection, Validators.required],
  });

  /** Modification en série de la sélection multiple : un champ vide = inchangé. */
  readonly bulkForm = this.fb.nonNullable.group({
    prixM2: [0, [Validators.min(0)]],
    statut: ['' as '' | LotStatutType],
    numeroIlot: ['', [Validators.maxLength(50)]],
  });
  readonly isBulkSaving = signal(false);

  /**
   * Contrôles de cohérence en direct. Pendant un glisser, le dernier résultat est gardé :
   * le contrôle (comparaison de chaque paire de lots) ne tourne pas à chaque image.
   */
  private derniersProblemes: ProblemePlan[] = [];
  readonly problemesPlan = computed<ProblemePlan[]>(() => {
    if (this.isDragging()) return untracked(() => this.derniersProblemes);
    const lots = this.lots().map((l) => ({
      id: l.id,
      numero: l.numeroLot,
      ilot: l.numeroIlot,
      superficie: l.superficie,
      prix: l.prix,
      points: l.geometry,
    }));
    this.derniersProblemes = verifierPlan(lots, this.pixelsPerMeter());
    return this.derniersProblemes;
  });
  readonly resumeProblemes = computed(() => resumerProblemes(this.problemesPlan()));
  readonly afficherTousProblemes = signal(false);
  readonly problemesVisibles = computed(() =>
    this.afficherTousProblemes() ? this.problemesPlan() : this.problemesPlan().slice(0, 6),
  );

  /** Sélectionne le ou les lots concernés par un problème. */
  montrerProbleme(probleme: ProblemePlan): void {
    this.applySelection(new Set(probleme.lotIds), probleme.lotIds[0]);
    this.activeTool.set('SELECT');
  }
  private readonly bulkValue = signal(this.bulkForm.getRawValue());

  /** Aperçu de la modification en série : lots concernés et nouveau total des prix. */
  readonly bulkPreview = computed(() => {
    const v = this.bulkValue();
    const lots = this.selectedLotsList();
    const changes = lots.map((lot) => this.bulkTarget(lot, v)).filter((t) => t.changed);
    return {
      count: changes.length,
      total: lots.reduce((sum, lot) => sum + this.bulkTarget(lot, v).prix, 0),
      hasChanges: changes.length > 0,
    };
  });

  readonly elementForm = this.fb.nonNullable.group({
    type: ['ECOLE' as PlanElementTypeBackend, Validators.required],
    nom: ['', [Validators.maxLength(120)]],
    description: ['', [Validators.maxLength(255)]],
  });

  readonly shapePresets: readonly ShapePreset[] = [
    {
      id: 'RECTANGLE',
      label: 'Rectangle',
      description: 'Forme standard',
      points: [
        { x: -100, y: -60 },
        { x: 100, y: -60 },
        { x: 100, y: 60 },
        { x: -100, y: 60 },
      ],
      preview: '20,18 82,18 82,58 20,58',
    },
    {
      id: 'CARRE',
      label: 'Carré',
      description: 'Forme équilibrée',
      points: [
        { x: -70, y: -70 },
        { x: 70, y: -70 },
        { x: 70, y: 70 },
        { x: -70, y: 70 },
      ],
      preview: '28,16 74,16 74,62 28,62',
    },
    {
      id: 'TRAPEZE',
      label: 'Trapèze',
      description: 'Terrain irrégulier léger',
      points: [
        { x: -100, y: -60 },
        { x: 65, y: -60 },
        { x: 100, y: 60 },
        { x: -65, y: 60 },
      ],
      preview: '30,18 70,18 80,60 20,60',
    },
    {
      id: 'L',
      label: 'Forme en L',
      description: 'Emprise angulaire',
      points: [
        { x: -100, y: -70 },
        { x: 20, y: -70 },
        { x: 20, y: -10 },
        { x: 100, y: -10 },
        { x: 100, y: 70 },
        { x: -100, y: 70 },
      ],
      preview: '20,18 56,18 56,32 78,32 78,62 20,62',
    },
    {
      id: 'PENTAGONE',
      label: 'Pentagone',
      description: 'Contour polygonal',
      points: [
        { x: -90, y: -35 },
        { x: 0, y: -75 },
        { x: 90, y: -35 },
        { x: 65, y: 70 },
        { x: -60, y: 70 },
      ],
      preview: '24,40 50,18 76,40 68,64 32,64',
    },
    {
      id: 'HEXAGONE',
      label: 'Hexagone',
      description: 'Contour à 6 sommets',
      points: [
        { x: -85, y: -45 },
        { x: 0, y: -75 },
        { x: 85, y: -45 },
        { x: 85, y: 45 },
        { x: 0, y: 75 },
        { x: -85, y: 45 },
      ],
      preview: '28,20 50,14 72,20 72,60 50,68 28,60',
    },
    {
      id: 'IRREGULIER',
      label: 'Irrégulier',
      description: 'Prêt à être remodelé',
      points: [
        { x: -100, y: -55 },
        { x: -20, y: -78 },
        { x: 85, y: -50 },
        { x: 60, y: 5 },
        { x: 92, y: 72 },
        { x: -30, y: 68 },
        { x: -110, y: 15 },
      ],
      preview: '18,38 40,22 72,30 64,44 76,64 42,62 18,48',
    },
  ];

  readonly totalLots = computed(() => this.lots().length);
  readonly lotsDisponibles = computed(() => this.lots().filter((l) => l.statut === 'DISPONIBLE').length);
  readonly lotsReserves = computed(() => this.lots().filter((l) => l.statut === 'RESERVE').length);
  readonly lotsVendus = computed(() => this.lots().filter((l) => l.statut === 'VENDU').length);
  readonly lotsNonPositionnes = computed(() => this.lots().filter((l) => l.geometry.length < 3).length);
  readonly lotsPositionnes = computed(() => this.lots().filter((l) => l.geometry.length >= 3));
  readonly lotsAPositionner = computed(() => this.lots().filter((l) => l.geometry.length < 3));
  readonly canPlaceShape = computed(() => this.selectedLot() !== null);
  readonly selectedLotPositioned = computed(() => (this.selectedLot()?.geometry.length ?? 0) >= 3);
  readonly positionedLotsCount = computed(() => this.lotsPositionnes().length);
  readonly selectedLotMetrics = computed(() => {
    const lot = this.selectedLot();
    if (!lot || lot.geometry.length < 3) return null;

    const xs = lot.geometry.map((point) => point.x);
    const ys = lot.geometry.map((point) => point.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    let areaPx2 = 0;
    let perimeterPx = 0;
    for (let index = 0; index < lot.geometry.length; index++) {
      const current = lot.geometry[index];
      const next = lot.geometry[(index + 1) % lot.geometry.length];
      areaPx2 += current.x * next.y - next.x * current.y;
      perimeterPx += Math.hypot(next.x - current.x, next.y - current.y);
    }

    return {
      centerX: ((minX + maxX) / 2) / this.pixelsPerMeter(),
      centerY: ((minY + maxY) / 2) / this.pixelsPerMeter(),
      width: (maxX - minX) / this.pixelsPerMeter(),
      height: (maxY - minY) / this.pixelsPerMeter(),
      area: Math.abs(areaPx2) / 2 / (this.pixelsPerMeter() * this.pixelsPerMeter()),
      perimeter: perimeterPx / this.pixelsPerMeter(),
    };
  });

  viewBoxAttribute(): string {
    return `${this.viewBoxX()} ${this.viewBoxY()} ${this.getViewBoxWidth()} ${this.getViewBoxHeight()}`;
  }

  getViewBoxWidth(): number {
    return this.canvasWidth / this.zoom();
  }

  getViewBoxHeight(): number {
    return this.canvasHeight / this.zoom();
  }


  readonly filteredLots = computed(() => {
    const query = this.searchQuery().trim().toLowerCase();
    const filter = this.currentTableFilter();
    return this.lots().filter((lot) => {
      const matchesFilter =
        filter === 'ALL' ||
        (filter === 'DISPO' && lot.statut === 'DISPONIBLE') ||
        (filter === 'RESERVE' && lot.statut === 'RESERVE') ||
        (filter === 'VENDU' && lot.statut === 'VENDU') ||
        (filter === 'A_POSITIONNER' && lot.geometry.length < 3);
      const matchesQuery =
        !query ||
        lot.numeroLot.toLowerCase().includes(query) ||
        lot.reference.toLowerCase().includes(query) ||
        lot.numeroIlot.toLowerCase().includes(query);
      return matchesFilter && matchesQuery;
    });
  });

  readonly visibleRoadElements = computed(() =>
    this.elements().filter(
      (e) =>
        this.layerRoads() &&
        (e.type === 'ROUTE_GOUDRONNEE' || e.type === 'ROUTE_NON_GOUDRONNEE') &&
        e.visible,
    ),
  );

  readonly visibleGreenElements = computed(() =>
    // Éléments existants seulement : le studio ne crée plus d'espaces verts.
    this.elements().filter((e) => e.type === 'ESPACE_VERT' && e.visible),
  );

  readonly visiblePoiElements = computed(() =>
    this.elements().filter(
      // Éléments existants seulement : les commodités se gèrent dans « Commodités ».
      (e) => !['ROUTE_GOUDRONNEE', 'ROUTE_NON_GOUDRONNEE', 'ESPACE_VERT'].includes(e.type) && e.visible,
    ),
  );

  constructor() {
    this.bulkForm.valueChanges.subscribe(() => this.bulkValue.set(this.bulkForm.getRawValue()));
  }

  ngOnInit(): void {
    const id = Number(this.route.snapshot.paramMap.get('id'));
    if (!id) {
      this.toast.warning('Programme manquant', 'Ouvrez le studio depuis un programme foncier.');
      this.router.navigate(['/societe/programmes']);
      return;
    }
    this.load(id);
  }

  private load(programmeId: number): void {
    this.isLoading.set(true);

    this.societeService.getProgrammeById(programmeId).subscribe({
      next: (programme) => {
        if (!programme) {
          this.toast.error('Programme introuvable', 'Le programme demandé n’existe pas ou n’est pas accessible.');
          this.isLoading.set(false);
          return;
        }
        this.programme.set(programme);
        this.loadLots(programmeId);
        this.loadPlan(programmeId);
      },
      error: () => {
        this.isLoading.set(false);
        this.toast.error('Chargement impossible', 'Le programme n’a pas pu être récupéré depuis l’API.');
      },
    });
  }

  private loadLots(programmeId: number): void {
    this.societeService.getLotsByProgrammeStrict(programmeId).subscribe({
      next: (lots) => {
        this.lots.set(lots.map((lot) => this.mapLot(lot)));
        this.isLoading.set(false);
      },
      error: (error) => {
        this.lots.set([]);
        this.isLoading.set(false);
        this.toast.error('Lots indisponibles', this.apiErrorMessage(error, 'Impossible de récupérer les lots du programme. Vérifiez que l’API /lots-programmes est démarrée.'));
      },
    });
  }

  private loadPlan(programmeId: number): void {
    this.societeService.getPlanMasseByProgramme(programmeId).subscribe({
      next: (plan) => {
        if (plan) {
          this.loadPlanElements(plan);
          return;
        }

        // Un programme peut ne pas encore avoir de Plan de masse en base.
        // On crée alors le contexte vide du Studio dès son ouverture.
        this.societeService.upsertPlanMasse(this.planRequest()).subscribe({
          next: (response) => {
            if (response.data) {
              this.loadPlanElements(response.data);
            } else {
              this.planMasse.set(null);
              this.elements.set([]);
            }
          },
          error: () => {
            this.planMasse.set(null);
            this.elements.set([]);
            this.toast.error('Plan de masse indisponible', 'Le programme est chargé, mais le contexte du Studio n’a pas pu être initialisé.');
          },
        });
      },
      error: () => this.elements.set([]),
    });
  }

  private loadPlanElements(plan: PlanMasseBackend): void {
    this.planMasse.set(plan);
    this.restoreFromSnapshot(plan.plan);
    this.societeService.getPlanMasseElements(plan.id).subscribe({
      next: (elements) => this.elements.set(elements.map((element) => this.mapElement(element))),
      error: () => this.elements.set([]),
    });
  }

  setTool(tool: StudioTool): void {
    this.activeTool.set(tool);
    this.drawingPoints.set([]);
    this.elementDraftGeometry.set(null);

    if (tool !== 'PLACE_PRESET') this.selectedPreset.set(null);
    if (tool !== 'SELECT') this.selectedElement.set(null);

    const messages: Record<StudioTool, string> = {
      SELECT: 'Sélectionnez un lot ou un élément. Glissez un objet pour le déplacer.',
      PLACE_PRESET: 'Sélectionnez un lot à positionner puis glissez une forme préconçue sur le plan.',
      DRAW_FREE: 'Sélectionnez un lot puis dessinez librement son contour.',
      ADD_ROAD: 'Cliquez sur le plan pour tracer la route, puis double-cliquez pour terminer.',
    };

    this.toolHint.set(messages[tool]);
  }

  openCreateLotModal(): void {
    this.lotForm.reset({
      numeroLot: this.nextLotNumber(),
      numeroIlot: this.selectedLot()?.numeroIlot || '1',
      numeroIlotLotissement: '',
      reference: '',
      superficie: 0,
      prix: 0,
      facade: 0,
      profondeur: 0,
      statut: 'DISPONIBLE',
    });
    this.isCreateLotModalOpen.set(true);
  }

  confirmCreateLot(): void {
    if (this.lotForm.invalid) {
      this.lotForm.markAllAsTouched();
      this.toast.warning('Formulaire incomplet', 'Renseignez le numéro de lot, l’îlot, la superficie et le prix (valeurs supérieures à 0).');
      return;
    }

    const programme = this.programme();
    if (!programme) return;

    const value = this.lotForm.getRawValue();
    const numeroIlot = value.numeroIlot.trim() || '1';
    const request: LotProgrammeRequestBackend = {
      numeroLot: this.stripLotPrefix(value.numeroLot),
      numeroIlot,
      numeroIlotLotissement: value.numeroIlotLotissement.trim() || undefined,
      reference: value.reference.trim() || undefined,
      superficie: value.superficie,
      prix: value.prix,
      facade: value.facade || undefined,
      profondeur: value.profondeur || undefined,
      statut: this.toBackendStatus(value.statut),
      programmeId: programme.id,
      // Pas de geometry ici : le lot est d'abord créé comme objet métier.
    };

    this.isSaving.set(true);
    this.saveStatus.set('idle');

    this.societeService.createLotProgramme(request).subscribe({
      next: (response) => {
        this.isSaving.set(false);
        if (!response.data) {
          this.toast.error('Création impossible', 'Le backend n’a pas renvoyé le lot créé.');
          return;
        }

        const created = this.mapBackendLot(response.data);
        this.pushHistory();
        this.lots.update((items) => [...items, created]);
        this.selectedLot.set(created);
        this.selectedElement.set(null);
        this.isCreateLotModalOpen.set(false);
        this.saveStatus.set('idle');
        this.toast.success('Lot créé', `${created.numeroLot} est enregistré dans la base.`);

        // Le lot est posé immédiatement sur le plan (rectangle) : sa géométrie est enregistrée via
        // PATCH /lots-programmes/{id}/geometry. Pas de rechargement concurrent de la liste ici,
        // qui pouvait écraser la forme avant la fin de l'enregistrement.
        this.placeSelectedLotAsRectangle();
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Création impossible', this.apiErrorMessage(error, 'Le lot n’a pas pu être créé.'));
      },
    });
  }

  private reloadLotsFromBackend(preferredLotId?: number): void {
    const programme = this.programme();
    if (!programme) return;

    this.societeService.getLotsByProgrammeStrict(programme.id).subscribe({
      next: (lots) => {
        const mapped = lots.map((lot) => this.mapLot(lot));
        this.lots.set(mapped);
        if (preferredLotId != null) {
          const preferred = mapped.find((lot) => lot.id === preferredLotId);
          if (preferred) this.selectedLot.set(preferred);
        }
      },
      error: (error) => {
        this.toast.error('Actualisation impossible', this.apiErrorMessage(error, 'Le lot a été créé mais la liste n’a pas pu être actualisée. Rechargez le Studio.'));
      },
    });
  }

  selectLot(lot: StudioLot, event?: Event): void {
    event?.stopPropagation();
    this.selectedElement.set(null);
    if (event instanceof MouseEvent && (event.shiftKey || event.ctrlKey || event.metaKey) && this.activeTool() === 'SELECT') {
      this.toggleInSelection(lot);
      return;
    }
    this.extraSelectedIds.set(new Set());
    this.selectedLot.set(lot);

    if (this.activeTool() === 'PLACE_PRESET') {
      this.toolHint.set(`${lot.numeroLot} : cliquez dans le plan pour y poser la forme.`);
    }
  }

  /** Maj + clic : ajoute le lot à la sélection, ou l'en retire. */
  private toggleInSelection(lot: StudioLot): void {
    const ids = new Set(this.selectedIds());
    if (ids.has(lot.id)) ids.delete(lot.id);
    else ids.add(lot.id);
    this.applySelection(ids, ids.has(lot.id) ? lot.id : undefined);
  }

  /** Remplace la sélection ; le lot principal (fiche) est celui indiqué, sinon le premier. */
  private applySelection(ids: ReadonlySet<number>, primaryId?: number): void {
    const lots = this.lots().filter((l) => ids.has(l.id));
    const primary = lots.find((l) => l.id === primaryId) ?? lots[0] ?? null;
    this.selectedLot.set(primary);
    this.extraSelectedIds.set(new Set(lots.filter((l) => l.id !== primary?.id).map((l) => l.id)));
    this.selectedElement.set(null);
  }

  /** Sélectionne tous les lots de l'îlot du lot principal. */
  selectIlot(): void {
    const lot = this.selectedLot();
    if (!lot) return;
    const ilot = lot.numeroIlot || '';
    const ids = new Set(this.lots().filter((l) => (l.numeroIlot || '') === ilot && l.geometry.length >= 3).map((l) => l.id));
    this.applySelection(ids, lot.id);
    this.toolHint.set(`${ids.size} lot(s) de l’îlot ${ilot || '—'} sélectionnés : glissez l’un d’eux pour déplacer tout le groupe.`);
  }

  clearSelection(): void {
    this.selectedLot.set(null);
    this.selectedElement.set(null);
    this.extraSelectedIds.set(new Set());
  }

  startPlaceLot(lot: StudioLot): void {
    this.extraSelectedIds.set(new Set());
    this.selectedLot.set(lot);
    this.selectedElement.set(null);
    this.activeTool.set('PLACE_PRESET');
    this.toolHint.set(`${lot.numeroLot} : choisissez un gabarit à gauche puis cliquez dans le plan, ou utilisez « Rectangle direct ».`);
  }

  placeSelectedLotAsRectangle(): void {
    const lot = this.selectedLot();
    if (!lot) {
      this.toast.warning('Lot requis', 'Sélectionnez d’abord un lot créé.');
      return;
    }

    const rectangle = this.shapePresets.find((item) => item.id === 'RECTANGLE');
    if (!rectangle) return;

    const positioned = this.lotsPositionnes();
    const index = positioned.length;
    const center = {
      x: Math.min(this.canvasWidth - 180, 180 + (index % 5) * 210),
      y: Math.min(this.canvasHeight - 150, 140 + Math.floor(index / 5) * 170),
    };

    this.applyPresetToLot(lot, rectangle, this.editorPointFromGeometry(center));
  }

  private editorPointFromGeometry(point: GeometryPoint): GeometryPoint {
    return {
      x: this.snapPoint(point).x,
      y: this.snapPoint(point).y,
    };
  }

  onLotDragStart(event: DragEvent, lot: StudioLot): void {
    this.selectedLot.set(lot);
    this.selectedElement.set(null);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('application/x-foncier-lot', String(lot.id));
      event.dataTransfer.setData('text/plain', `lot:${lot.id}`);
    }
  }

  onLotDragEnd(): void {
    // Aucun état persistant à nettoyer ici : la sélection du lot reste utile après le dépôt.
  }

  onShapeDragStart(event: DragEvent, preset: ShapePreset): void {
    if (!this.selectedLot()) {
      event.preventDefault();
      this.toast.warning('Lot requis', 'Créez d’abord un lot puis sélectionnez-le avant de glisser une forme.');
      return;
    }
    this.selectedPreset.set(preset.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('application/x-foncier-preset', preset.id);
      event.dataTransfer.setData('text/plain', preset.id);
    }
  }

  onShapeDragEnd(): void {
    this.selectedPreset.set(null);
  }

  cancelPresetPlacement(): void {
    this.selectedPreset.set(null);
    this.activeTool.set('SELECT');
  }

  onCanvasDragOver(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }

  onCanvasDrop(event: DragEvent): void {
    event.preventDefault();

    const lotIdRaw = event.dataTransfer?.getData('application/x-foncier-lot');
    if (lotIdRaw) {
      const lotId = Number(lotIdRaw);
      const lot = this.lots().find((item) => item.id === lotId);
      if (!lot) {
        this.toast.error('Lot introuvable', 'Le lot glissé n’existe plus dans les données chargées.');
        return;
      }
      this.selectedLot.set(lot);
      this.selectedElement.set(null);
      const rectangle = this.shapePresets.find((item) => item.id === 'RECTANGLE');
      if (rectangle) {
        this.applyPresetToLot(lot, rectangle, this.editorPoint(event));
      }
      return;
    }

    const presetId = event.dataTransfer?.getData('application/x-foncier-preset') || event.dataTransfer?.getData('text/plain');
    if (!presetId) return;

    const preset = this.shapePresets.find((item) => item.id === presetId);
    if (!preset) return;

    const target = this.selectedLot();
    if (!target) {
      this.toast.warning('Lot requis', 'Sélectionnez le lot déjà créé qui doit recevoir cette forme.');
      return;
    }

    this.applyPresetToLot(target, preset, this.editorPoint(event));
    this.selectedPreset.set(null);
  }

  choosePreset(preset: ShapePreset): void {
    const lot = this.selectedLot();
    if (!lot) {
      this.toast.warning('Lot requis avant le dessin', 'Créez un lot ou sélectionnez un lot existant avant de choisir une forme.');
      return;
    }

    this.selectedPreset.set(preset.id);
    this.activeTool.set('PLACE_PRESET');
    this.selectedElement.set(null);
    this.toolHint.set(`${preset.label} : cliquez dans le plan à l’endroit où poser ${lot.numeroLot} (Échap pour annuler).`);
  }

  private applyPresetToLot(lot: StudioLot, preset: ShapePreset, center: GeometryPoint): void {
    this.pushHistory();
    const geometry = this.buildPresetGeometry(lot, preset, center);
    const updated = { ...lot, geometry };

    this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
    this.selectedLot.set(updated);
    this.activeTool.set('SELECT');
    this.selectedPreset.set(null);
    this.persistLotGeometry(updated, `Forme ${preset.label} enregistrée`, `${updated.numeroLot} est maintenant représenté sur le plan.`);
  }

  private buildPresetGeometry(lot: StudioLot, preset: ShapePreset, center: GeometryPoint): GeometryPoint[] {
    const bounds = preset.points.reduce(
      (acc, point) => ({
        minX: Math.min(acc.minX, point.x),
        maxX: Math.max(acc.maxX, point.x),
        minY: Math.min(acc.minY, point.y),
        maxY: Math.max(acc.maxY, point.y),
      }),
      { minX: Number.POSITIVE_INFINITY, maxX: Number.NEGATIVE_INFINITY, minY: Number.POSITIVE_INFINITY, maxY: Number.NEGATIVE_INFINITY },
    );

    const baseWidth = Math.max(bounds.maxX - bounds.minX, 1);
    const baseHeight = Math.max(bounds.maxY - bounds.minY, 1);
    const { width, height } = this.getPreferredLotCanvasSize(lot);

    return preset.points.map((point) => ({
      x: this.clamp(
        center.x + ((point.x - (bounds.minX + bounds.maxX) / 2) / baseWidth) * width,
        12,
        this.canvasWidth - 12,
      ),
      y: this.clamp(
        center.y + ((point.y - (bounds.minY + bounds.maxY) / 2) / baseHeight) * height,
        12,
        this.canvasHeight - 12,
      ),
    }));
  }

  private getPreferredLotCanvasSize(lot: StudioLot): { width: number; height: number } {
    const facade = lot.facade && lot.facade > 0 ? lot.facade : null;
    const profondeur = lot.profondeur && lot.profondeur > 0 ? lot.profondeur : null;
    const superficie = lot.superficie > 0 ? lot.superficie : 400;
    const pxPerMeter = this.pixelsPerMeter();
    const k = pxPerMeter / 8; // conserve le comportement historique à 8 px/m

    let widthMeters = facade;
    let heightMeters = profondeur;

    if (!widthMeters && !heightMeters) {
      const side = Math.sqrt(superficie);
      widthMeters = side;
      heightMeters = side;
    } else if (!widthMeters) {
      widthMeters = superficie / (heightMeters || 1);
    } else if (!heightMeters) {
      heightMeters = superficie / widthMeters;
    }

    return {
      width: this.clamp((widthMeters || 20) * pxPerMeter, 110 * k, 340),
      height: this.clamp((heightMeters || 20) * pxPerMeter, 90 * k, 260),
    };
  }

  startFreeDrawSelectedLot(): void {
    const lot = this.selectedLot();
    if (!lot) {
      this.toast.warning('Sélection requise', 'Sélectionnez d’abord le lot dont vous voulez dessiner le contour.');
      return;
    }
    this.activeTool.set('DRAW_FREE');
    this.drawingPoints.set([]);
    this.toolHint.set(`Cliquez chaque coin du contour de ${lot.numeroLot}, puis double-cliquez pour terminer (Échap pour annuler).`);
  }

  onCanvasPointerDown(event: PointerEvent): void {
    if (event.button !== 0 && event.button !== 1) return;
    if (this.dragState || this.panState) return;
    this.cursorPosition.set(this.toCanvasPoint(event));

    const tool = this.activeTool();
    // Fond du plan (ni lot, ni élément, ni poignée) : glisser = naviguer, clic simple = désélectionner.
    const onBackground = !(event.target as Element | null)?.closest?.('.lot-shape, .plan-element, .control-point');
    if (tool === 'SELECT' && onBackground && event.shiftKey && event.button === 0 && !this.isPanMode()) {
      event.preventDefault();
      this.marqueeState = { pointerId: event.pointerId, start: this.toCanvasPoint(event), base: new Set(this.selectedIds()) };
      this.marqueeRect.set(null);
      this.capturePointer(event.pointerId);
      return;
    }
    if (this.isPanMode() || event.button === 1 || (tool === 'SELECT' && onBackground)) {
      event.preventDefault();
      this.panState = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startViewBoxX: this.viewBoxX(),
        startViewBoxY: this.viewBoxY(),
        moved: false,
      };
      return;
    }

    if (tool === 'PLACE_PRESET') {
      const presetId = this.selectedPreset();
      const lot = this.selectedLot();
      if (presetId && lot) {
        const preset = this.shapePresets.find((item) => item.id === presetId);
        if (preset) {
          const point = this.editorPoint(event);
          this.applyPresetToLot(lot, preset, point);
          return;
        }
      }

      const target = event.target as Element | null;
      if (target?.tagName === 'svg') this.clearSelection();
      return;
    }

    if (tool === 'SELECT') return;

    const point = this.toCanvasPoint(event);

    this.drawingPoints.update((points) => [...points, point]);
  }

  onCanvasDoubleClick(event: MouseEvent): void {
    event.preventDefault();

    const rawPoints = this.drawingPoints();
    const points = rawPoints.length > 1 ? rawPoints.slice(0, -1) : rawPoints;
    this.drawingPoints.set(points);

    if (this.activeTool() === 'DRAW_FREE') {
      const lot = this.selectedLot();
      if (!lot) {
        this.toast.warning('Lot manquant', 'Sélectionnez un lot avant de dessiner son contour.');
        this.drawingPoints.set([]);
        return;
      }
      if (points.length < 3) {
        this.toast.warning('Contour incomplet', 'Un lot doit comporter au moins trois points.');
        return;
      }
      this.pushHistory();
      const updated = { ...lot, geometry: [...points] };
      this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
      this.selectedLot.set(updated);
      this.drawingPoints.set([]);
      this.activeTool.set('SELECT');
      this.persistLotGeometry(updated, 'Contour enregistré', `${updated.numeroLot} a été redessiné et sauvegardé.`);
      return;
    }

    if (this.activeTool() === 'ADD_ROAD') {
      if (points.length < 2) {
        this.toast.warning('Tracé incomplet', 'Une route doit comporter au moins deux points.');
        return;
      }
      this.elementDraftGeometry.set({ type: 'LINE', points: [...points] });
      // Respecte le « Type de route » choisi dans le panneau Voirie.
      this.elementForm.reset({ type: this.roadMode() === 'NON_GOUDRONNEE' ? 'ROUTE_NON_GOUDRONNEE' : 'ROUTE_GOUDRONNEE', nom: '', description: '' });
      this.isElementModalOpen.set(true);
    }
  }

  selectElement(element: StudioElement, event?: Event): void {
    event?.stopPropagation();
    this.selectedElement.set(element);
    this.selectedLot.set(null);
    this.extraSelectedIds.set(new Set());
    this.activeTool.set('SELECT');
  }

  addLotVertexAtEdge(event: MouseEvent, lot: StudioLot): void {
    event.preventDefault();
    event.stopPropagation();
    if (lot.geometry.length < 3) return;
    const point = this.editorPoint(event);
    const segmentIndex = this.findNearestSegment(lot.geometry, point);
    if (segmentIndex < 0) return;

    this.pushHistory();
    const geometry = [...lot.geometry];
    geometry.splice(segmentIndex + 1, 0, point);
    const updated = { ...lot, geometry };
    this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
    this.selectedLot.set(updated);
    this.persistLotGeometry(updated, 'Sommet ajouté', `Le contour de ${updated.numeroLot} a été affiné.`);
  }

  deleteLotVertex(event: MouseEvent, lot: StudioLot, vertexIndex: number): void {
    event.preventDefault();
    event.stopPropagation();
    if (lot.geometry.length <= 3) {
      this.toast.warning('Contour minimal atteint', 'Un polygone doit conserver au moins trois sommets.');
      return;
    }

    this.pushHistory();
    const geometry = lot.geometry.filter((_, index) => index !== vertexIndex);
    const updated = { ...lot, geometry };
    this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
    this.selectedLot.set(updated);
    this.persistLotGeometry(updated, 'Sommet supprimé', `Le contour de ${updated.numeroLot} a été mis à jour.`);
  }

  startLotVertexDrag(event: PointerEvent, lot: StudioLot, vertexIndex: number): void {
    if (this.isPanMode() || event.button !== 0) return;
    event.stopPropagation();
    this.beginDrag(event, { kind: 'LOT_VERTEX', id: lot.id, vertexIndex, originPoints: lot.geometry });
  }

  startLotBodyDrag(event: PointerEvent, lot: StudioLot): void {
    if (this.isPanMode() || event.button !== 0) return;
    // Pendant un placement ou un tracé, le clic sert à l'outil actif, pas au déplacement.
    if (this.activeTool() !== 'SELECT') return;
    event.stopPropagation();
    if (event.shiftKey || event.ctrlKey || event.metaKey) return; // Maj + clic : géré par selectLot
    const ids = this.selectedIds();
    let group: Map<number, GeometryPoint[]> | undefined;
    if (ids.has(lot.id) && ids.size > 1) {
      // Le lot saisi fait partie d'une sélection multiple : tout le groupe se déplace.
      group = new Map(this.selectedLotsList().filter((l) => l.geometry.length >= 3).map((l) => [l.id, l.geometry.map((p) => ({ ...p }))]));
      this.selectedLot.set(lot);
      this.extraSelectedIds.set(new Set([...ids].filter((id) => id !== lot.id)));
    } else {
      this.extraSelectedIds.set(new Set());
      this.selectedLot.set(lot);
    }
    this.selectedElement.set(null);
    this.beginDrag(event, { kind: 'LOT_BODY', id: lot.id, originPoints: lot.geometry, group });
  }

  private beginDrag(
    event: PointerEvent,
    state: Pick<DragState, 'kind' | 'id' | 'vertexIndex' | 'originPoints' | 'originPoint' | 'group'>,
  ): void {
    this.dragState = {
      ...state,
      originPoints: state.originPoints.map((p) => ({ ...p })),
      pointerId: event.pointerId,
      startPoint: this.toCanvasPoint(event, false),
      changed: false,
    };
    // Pas de capture ici : un simple clic ou double-clic doit garder sa cible (coin, bord du lot).
  }

  private capturePointer(pointerId: number): void {
    try { this.planCanvas?.nativeElement.setPointerCapture?.(pointerId); } catch { /* pointeur déjà relâché */ }
  }

  private releasePointer(pointerId: number): void {
    try { this.planCanvas?.nativeElement.releasePointerCapture?.(pointerId); } catch { /* déjà relâché */ }
  }

  addElementVertexAtEdge(event: MouseEvent, element: StudioElement): void {
    event.preventDefault();
    event.stopPropagation();
    if (element.geometry.type === 'POINT' || element.geometry.points.length < 2) return;
    const point = this.editorPoint(event);
    const segmentIndex = this.findNearestSegment(
      element.geometry.points,
      point,
      element.geometry.type === 'POLYGON',
    );
    if (segmentIndex < 0) return;

    this.pushHistory();
    const points = [...element.geometry.points];
    points.splice(segmentIndex + 1, 0, point);
    const geometry: StudioGeometry =
      element.geometry.type === 'POLYGON'
        ? { type: 'POLYGON', points }
        : { type: 'LINE', points };
    const updated = { ...element, geometry };
    this.elements.update((items) => items.map((item) => (item.id === element.id ? updated : item)));
    this.selectedElement.set(updated);
    this.persistElementGeometry(updated);
  }

  deleteElementVertex(event: MouseEvent, element: StudioElement, vertexIndex: number): void {
    event.preventDefault();
    event.stopPropagation();
    const min = element.geometry.type === 'POLYGON' ? 3 : 2;
    if (element.geometry.type === 'POINT' || element.geometry.points.length <= min) {
      this.toast.warning('Contour minimal atteint', `Cet élément doit conserver au moins ${min} points.`);
      return;
    }

    this.pushHistory();
    const points = element.geometry.points.filter((_, index) => index !== vertexIndex);
    const geometry: StudioGeometry =
      element.geometry.type === 'POLYGON'
        ? { type: 'POLYGON', points }
        : { type: 'LINE', points };
    const updated = { ...element, geometry };
    this.elements.update((items) => items.map((item) => (item.id === element.id ? updated : item)));
    this.selectedElement.set(updated);
    this.persistElementGeometry(updated);
  }

  startElementVertexDrag(event: PointerEvent, element: StudioElement, vertexIndex: number): void {
    if (this.isPanMode() || event.button !== 0) return;
    event.stopPropagation();
    if (element.geometry.type === 'POINT') return;
    this.beginDrag(event, { kind: 'ELEMENT_VERTEX', id: element.id, vertexIndex, originPoints: element.geometry.points });
  }

  startElementBodyDrag(event: PointerEvent, element: StudioElement): void {
    if (this.isPanMode() || event.button !== 0) return;
    if (this.activeTool() !== 'SELECT') return;
    event.stopPropagation();
    this.selectedElement.set(element);
    this.selectedLot.set(null);
    const geometry = element.geometry;
    this.beginDrag(event, {
      kind: 'ELEMENT_BODY',
      id: element.id,
      originPoints: geometry.type === 'POINT' ? [] : geometry.points,
      originPoint: geometry.type === 'POINT' ? { x: geometry.x, y: geometry.y } : undefined,
    });
  }

  onCanvasPointerMove(event: PointerEvent): void {
    // Les navigateurs envoient souvent plus d'événements que d'images affichées :
    // on ne garde que le dernier et on l'applique au prochain rafraîchissement.
    this.pendingMove = event;
    if (this.moveFrame !== null) return;
    this.moveFrame = requestAnimationFrame(() => {
      this.moveFrame = null;
      const latest = this.pendingMove;
      this.pendingMove = null;
      if (latest) this.applyPointerMove(latest);
    });
  }

  private applyPointerMove(event: PointerEvent): void {
    this.cursorPosition.set(this.toCanvasPoint(event));

    const marquee = this.marqueeState;
    if (marquee && marquee.pointerId === event.pointerId) {
      const p = this.toCanvasPoint(event);
      const rect = {
        x: Math.min(p.x, marquee.start.x),
        y: Math.min(p.y, marquee.start.y),
        width: Math.abs(p.x - marquee.start.x),
        height: Math.abs(p.y - marquee.start.y),
      };
      this.marqueeRect.set(rect);
      const ids = new Set(marquee.base);
      for (const r of this.renderedLots()) {
        const c = r.center;
        if (c.x >= rect.x && c.x <= rect.x + rect.width && c.y >= rect.y && c.y <= rect.y + rect.height) ids.add(r.lot.id);
      }
      this.applySelection(ids, this.selectedLot()?.id);
      return;
    }

    const pan = this.panState;
    if (pan && pan.pointerId === event.pointerId) {
      const m = this.viewportMetrics();
      if (!m) return;
      const screenDx = event.clientX - pan.startClientX;
      const screenDy = event.clientY - pan.startClientY;
      if (!pan.moved && Math.hypot(screenDx, screenDy) < DRAG_THRESHOLD_PX) return;
      if (!pan.moved) this.capturePointer(pan.pointerId);
      pan.moved = true;
      this.setViewBox(pan.startViewBoxX - screenDx / m.scale, pan.startViewBoxY - screenDy / m.scale);
      return;
    }

    const drag = this.dragState;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const current = this.toCanvasPoint(event, false);
    const dx = current.x - drag.startPoint.x;
    const dy = current.y - drag.startPoint.y;

    if (!drag.changed) {
      // Seuil exprimé à l'écran : un léger tremblement au clic ne déplace rien.
      const screenDistance = Math.hypot(dx, dy) * (this.viewportMetrics()?.scale ?? 1);
      if (screenDistance < DRAG_THRESHOLD_PX) return;
      drag.changed = true;
      this.isDragging.set(true);
      this.pushHistory();
      // Le geste est un vrai glisser : il continue même si la souris sort du plan.
      this.capturePointer(drag.pointerId);
    }

    switch (drag.kind) {
      case 'LOT_BODY': {
        if (drag.group && drag.group.size > 1) {
          // Groupe : un seul décalage (accroché par le coin de l'ensemble) appliqué à tous les lots.
          const offset = this.snappedOffset([...drag.group.values()].flat(), dx, dy);
          this.lots.update((items) =>
            items.map((lot) => {
              const origin = drag.group?.get(lot.id);
              return origin ? { ...lot, geometry: this.translatePoints(origin, offset) } : lot;
            }),
          );
          this.refreshSelectedLot(drag.id);
        } else {
          const geometry = this.translatePoints(drag.originPoints, this.snappedOffset(drag.originPoints, dx, dy));
          this.updateLotGeometry(drag.id, geometry);
        }
        break;
      }
      case 'LOT_VERTEX': {
        const vertex = this.snapPoint(this.clampToCanvas(current));
        const geometry = drag.originPoints.map((p, i) => (i === drag.vertexIndex ? vertex : p));
        this.updateLotGeometry(drag.id, geometry);
        break;
      }
      case 'ELEMENT_VERTEX': {
        const vertex = this.clampToCanvas(current);
        const points = drag.originPoints.map((p, i) => (i === drag.vertexIndex ? vertex : p));
        this.updateElementPoints(drag.id, points);
        break;
      }
      case 'ELEMENT_BODY': {
        if (drag.originPoint) {
          const p = this.clampToCanvas({ x: drag.originPoint.x + dx, y: drag.originPoint.y + dy });
          this.elements.update((items) =>
            items.map((e) => (e.id === drag.id && e.geometry.type === 'POINT' ? { ...e, geometry: { type: 'POINT', x: p.x, y: p.y } } : e)),
          );
          this.refreshSelectedElement(drag.id);
        } else {
          this.updateElementPoints(drag.id, this.translatePoints(drag.originPoints, this.insideCanvasOffset(drag.originPoints, dx, dy)));
        }
        break;
      }
    }
  }

  onCanvasPointerUp(event?: PointerEvent): void {
    // Applique le dernier mouvement en attente avant de conclure le geste.
    if (this.moveFrame !== null) {
      cancelAnimationFrame(this.moveFrame);
      this.moveFrame = null;
      const latest = this.pendingMove;
      this.pendingMove = null;
      if (latest) this.applyPointerMove(latest);
    }

    const marquee = this.marqueeState;
    if (marquee) {
      if (event && event.pointerId !== marquee.pointerId) return;
      this.releasePointer(marquee.pointerId);
      this.marqueeState = null;
      this.marqueeRect.set(null);
      const count = this.selectedIds().size;
      if (count > 1) this.toolHint.set(`${count} lots sélectionnés : glissez l’un d’eux pour déplacer tout le groupe.`);
      return;
    }

    const pan = this.panState;
    if (pan) {
      if (event && event.pointerId !== pan.pointerId) return;
      this.releasePointer(pan.pointerId);
      this.panState = null;
      if (!pan.moved && !this.isPanMode() && this.activeTool() === 'SELECT') this.clearSelection();
      return;
    }

    const drag = this.dragState;
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    this.dragState = null;
    this.isDragging.set(false);
    this.releasePointer(drag.pointerId);
    if (!drag.changed) return;

    if (drag.kind === 'LOT_BODY' && drag.group && drag.group.size > 1) {
      const ids = drag.group;
      for (const lot of this.lots()) if (ids.has(lot.id)) this.persistLotGeometry(lot);
    } else if (drag.kind === 'LOT_VERTEX' || drag.kind === 'LOT_BODY') {
      const lot = this.lots().find((item) => item.id === drag.id);
      if (lot) this.persistLotGeometry(lot);
    } else {
      const element = this.elements().find((item) => item.id === drag.id);
      if (element) this.persistElementGeometry(element);
    }
  }

  /** Décalage d'un lot entier : accroché à la grille par son coin, puis gardé dans le plan. */
  private snappedOffset(points: GeometryPoint[], dx: number, dy: number): GeometryPoint {
    let offset = { x: dx, y: dy };
    if (this.snapToGrid() && points.length) {
      const anchor = { x: Math.min(...points.map((p) => p.x)), y: Math.min(...points.map((p) => p.y)) };
      const step = this.snapStep();
      offset = {
        x: Math.round((anchor.x + dx) / step) * step - anchor.x,
        y: Math.round((anchor.y + dy) / step) * step - anchor.y,
      };
    }
    return this.insideCanvasOffset(points, offset.x, offset.y);
  }

  /** Réduit un décalage pour que la forme reste entièrement dans le plan. */
  private insideCanvasOffset(points: GeometryPoint[], dx: number, dy: number): GeometryPoint {
    if (!points.length) return { x: dx, y: dy };
    const minX = Math.min(...points.map((p) => p.x));
    const maxX = Math.max(...points.map((p) => p.x));
    const minY = Math.min(...points.map((p) => p.y));
    const maxY = Math.max(...points.map((p) => p.y));
    return {
      x: this.clamp(dx, -minX, this.canvasWidth - maxX),
      y: this.clamp(dy, -minY, this.canvasHeight - maxY),
    };
  }

  private translatePoints(points: GeometryPoint[], offset: GeometryPoint): GeometryPoint[] {
    return points.map((p) => ({ x: p.x + offset.x, y: p.y + offset.y }));
  }

  private clampToCanvas(point: GeometryPoint): GeometryPoint {
    return { x: this.clamp(point.x, 0, this.canvasWidth), y: this.clamp(point.y, 0, this.canvasHeight) };
  }

  private updateLotGeometry(id: number, geometry: GeometryPoint[]): void {
    this.lots.update((items) => items.map((lot) => (lot.id === id ? { ...lot, geometry } : lot)));
    this.refreshSelectedLot(id);
  }

  private updateElementPoints(id: number, points: GeometryPoint[]): void {
    this.elements.update((items) =>
      items.map((e) => {
        if (e.id !== id || e.geometry.type === 'POINT') return e;
        const geometry: StudioGeometry = e.geometry.type === 'POLYGON' ? { type: 'POLYGON', points } : { type: 'LINE', points };
        return { ...e, geometry };
      }),
    );
    this.refreshSelectedElement(id);
  }

  /**
   * Correspondance écran ↔ plan. Le SVG garde ses proportions (preserveAspectRatio « meet ») :
   * la zone visible est centrée avec des bandes vides, dont il faut tenir compte.
   */
  private viewportMetrics(): ViewportMetrics | null {
    const rect = this.planCanvas?.nativeElement.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return null;
    const vbW = this.getViewBoxWidth();
    const vbH = this.getViewBoxHeight();
    const scale = Math.min(rect.width / vbW, rect.height / vbH);
    return {
      scale,
      originX: rect.left + (rect.width - vbW * scale) / 2,
      originY: rect.top + (rect.height - vbH * scale) / 2,
    };
  }

  @HostListener('window:resize')
  onWindowResize(): void {
    this.layoutTick.update((v) => v + 1);
  }

  // --- Clavier ---------------------------------------------------------------------

  /** Relâchement hors du plan avant que le glisser ait démarré : on termine proprement le geste. */
  @HostListener('document:pointerup', ['$event'])
  onDocumentPointerUp(event: PointerEvent): void {
    if (this.dragState || this.panState) this.onCanvasPointerUp(event);
  }

  @HostListener('document:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (this.isCreateLotModalOpen() || this.isEditLotModalOpen() || this.isRowModalOpen() || this.isElementModalOpen() || this.isImportOpen() || this.mediaCible()) return;

    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'z' && !event.shiftKey) {
      event.preventDefault();
      this.undo();
      return;
    }
    if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) {
      event.preventDefault();
      this.redo();
      return;
    }
    if (event.key === 'Escape') {
      this.cancelCurrentAction();
      return;
    }
    const arrows: Record<string, GeometryPoint> = {
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
      ArrowUp: { x: 0, y: -1 },
      ArrowDown: { x: 0, y: 1 },
    };
    const dir = arrows[event.key];
    if (dir) {
      if (!this.selectedLotsList().some((l) => l.geometry.length >= 3)) return;
      event.preventDefault();
      this.nudgeSelectedLot(dir, event.shiftKey);
    }
  }

  /** Échap : abandonne le tracé ou le placement en cours, sinon désélectionne. */
  cancelCurrentAction(): void {
    if (this.activeTool() !== 'SELECT' || this.drawingPoints().length) {
      this.drawingPoints.set([]);
      this.selectedPreset.set(null);
      this.activeTool.set('SELECT');
      this.toolHint.set('');
      return;
    }
    this.clearSelection();
  }

  /** Flèches : décale la sélection d'un pas de grille (ou d'un demi-mètre en accroche libre) ; Maj = ×5. */
  private nudgeSelectedLot(dir: GeometryPoint, large: boolean): void {
    const lots = this.selectedLotsList().filter((l) => l.geometry.length >= 3);
    if (!lots.length) return;
    if (!this.nudgeTimer) this.pushHistory();
    const step = (this.snapToGrid() ? this.snapStep() : this.pixelsPerMeter() * 0.5) * (large ? 5 : 1);
    const offset = this.insideCanvasOffset(lots.flatMap((l) => l.geometry), dir.x * step, dir.y * step);
    const ids = new Set(lots.map((l) => l.id));
    this.lots.update((items) => items.map((l) => (ids.has(l.id) ? { ...l, geometry: this.translatePoints(l.geometry, offset) } : l)));
    const primary = this.selectedLot();
    if (primary) this.refreshSelectedLot(primary.id);
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      for (const lot of this.lots()) if (ids.has(lot.id)) this.persistLotGeometry(lot);
    }, 600);
  }

  setPanMode(): void {
    this.isPanMode.update((value) => !value);
    if (this.isPanMode()) {
      this.activeTool.set('SELECT');
      this.selectedPreset.set(null);
    }
    this.toolHint.set(this.isPanMode() ? 'Mode navigation : tout glisser déplace la vue (les lots ne bougent pas).' : '');
  }

  zoomIn(): void { this.setZoomAroundCenter(this.zoom() * 1.25); }

  zoomOut(): void { this.setZoomAroundCenter(this.zoom() / 1.25); }

  resetView(): void {
    this.zoom.set(1);
    this.viewBoxX.set(0);
    this.viewBoxY.set(0);
  }

  fitToLots(): void {
    const positioned = this.lots().filter((lot) => lot.geometry.length >= 3);
    if (!positioned.length) {
      this.resetView();
      this.toast.info('Centrage du plan', 'Aucun lot positionné : vue générale rétablie.');
      return;
    }

    const allPoints = positioned.flatMap((lot) => lot.geometry);
    const minX = Math.min(...allPoints.map((point) => point.x));
    const maxX = Math.max(...allPoints.map((point) => point.x));
    const minY = Math.min(...allPoints.map((point) => point.y));
    const maxY = Math.max(...allPoints.map((point) => point.y));
    const contentW = Math.max(240, maxX - minX + 100);
    const contentH = Math.max(180, maxY - minY + 100);
    const nextZoom = this.clamp(Math.min(this.canvasWidth / contentW, this.canvasHeight / contentH), ZOOM_MIN, ZOOM_MAX);

    this.zoom.set(nextZoom);
    this.setViewBox(minX - 50, minY - 50);
  }

  onCanvasWheel(event: WheelEvent): void {
    event.preventDefault();
    const m = this.viewportMetrics();
    if (!m) return;

    const oldZoom = this.zoom();
    // Pavé tactile : deltaY fin et continu ; molette : crans de ±100. Le zoom suit l'amplitude.
    const factor = Math.exp(-this.clamp(event.deltaY, -120, 120) * 0.0015);
    const nextZoom = this.clamp(oldZoom * factor, ZOOM_MIN, ZOOM_MAX);
    if (nextZoom === oldZoom) return;

    // Le point du plan sous le curseur reste sous le curseur (l'origine écran ne change pas avec le zoom).
    const worldX = this.viewBoxX() + (event.clientX - m.originX) / m.scale;
    const worldY = this.viewBoxY() + (event.clientY - m.originY) / m.scale;
    const nextScale = (m.scale * nextZoom) / oldZoom;
    this.zoom.set(nextZoom);
    this.setViewBox(worldX - (event.clientX - m.originX) / nextScale, worldY - (event.clientY - m.originY) / nextScale);
  }

  alignSelectedLotToGrid(): void {
    const lot = this.selectedLot();
    if (!lot || lot.geometry.length < 3) return;
    this.pushHistory();
    const geometry = lot.geometry.map((point) => this.snapPoint(point));
    const updated = { ...lot, geometry: this.alignLotGeometry(geometry, lot.id) };
    this.lots.update((items) => items.map((item) => item.id === lot.id ? updated : item));
    this.selectedLot.set(updated);
    this.persistLotGeometry(updated, 'Alignement enregistré', `${updated.numeroLot} a été aligné sur la grille et ses voisins.`);
  }

  openLotRowModal(): void {
    const lot = this.selectedLot();
    if (!lot) {
      this.toast.warning('Lot modèle requis', 'Sélectionnez d’abord un lot existant à dupliquer en série.');
      return;
    }
    this.rowForm.reset({ count: 4, spacingMeters: 3, direction: 'HORIZONTAL' });
    this.isRowModalOpen.set(true);
  }

  generateLotRow(): void {
    const source = this.selectedLot();
    const programme = this.programme();
    if (!source || !programme || this.rowForm.invalid) {
      this.rowForm.markAllAsTouched();
      return;
    }

    const value = this.rowForm.getRawValue();
    const count = Math.max(2, Math.min(30, value.count));
    const spacingPx = value.spacingMeters * this.pixelsPerMeter();
    const direction = value.direction;
    const baseGeometry = source.geometry.length >= 3 ? source.geometry : this.buildPresetGeometry(
      source,
      this.shapePresets.find((preset) => preset.id === 'RECTANGLE')!,
      this.getSuggestedDropPoint(source),
    );

    const numbers = this.nextLotNumbers(count - 1);
    const requests: LotProgrammeRequestBackend[] = numbers.map((numeroLot, index) => {
      const dx = direction === 'HORIZONTAL' ? spacingPx * (index + 1) : 0;
      const dy = direction === 'VERTICAL' ? spacingPx * (index + 1) : 0;
      const geometry = baseGeometry.map((point) => ({
        x: this.clamp(point.x + dx, 8, this.canvasWidth - 8),
        y: this.clamp(point.y + dy, 8, this.canvasHeight - 8),
      }));

      return {
        numeroLot: this.stripLotPrefix(numeroLot),
        numeroIlot: source.numeroIlot || '1',
        numeroIlotLotissement: source.numeroIlotLotissement,
        reference: undefined,
        superficie: source.superficie,
        prix: source.prix,
        facade: source.facade,
        profondeur: source.profondeur,
        statut: this.toBackendStatus(source.statut),
        programmeId: programme.id,
        geometryJson: JSON.stringify({ type: 'POLYGON', points: geometry }),
      };
    });

    this.isGeneratingRow.set(true);
    this.isSaving.set(true);
    this.societeService.ensureLotsCreated(requests).subscribe({
      next: (responses) => {
        const createdLots = responses
          .map((response) => response.data ? this.mapBackendLot(response.data) : null)
          .filter((lot): lot is StudioLot => lot !== null);
        this.lots.update((items) => [...items, ...createdLots]);
        this.pushHistory();
        this.selectedLot.set(createdLots.length ? createdLots[createdLots.length - 1] : source);
        this.isGeneratingRow.set(false);
        this.isSaving.set(false);
        this.isRowModalOpen.set(false);
        this.saveStatus.set('saved');
        this.markSaved();
        this.toast.success('Rangée créée', `${createdLots.length} nouveau(x) lot(s) ont été créé(s) et positionné(s).`);
      },
      error: (error) => {
        this.isGeneratingRow.set(false);
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Création interrompue', this.apiErrorMessage(error, 'La rangée de lots n’a pas pu être créée complètement.'));
      },
    });
  }

  generateSmartRoads(): void {
    const positioned = this.lots().filter((lot) => lot.geometry.length >= 3);
    if (positioned.length < 2) {
      this.toast.warning('Lots insuffisants', 'Positionnez au moins deux lots avant de générer les routes.');
      return;
    }

    const routes: StudioGeometry[] = [];
    const rowGroups = this.groupLotsByAxis(positioned, 'Y');
    for (let index = 0; index < rowGroups.length - 1; index++) {
      const upper = rowGroups[index];
      const lower = rowGroups[index + 1];
      const y = (this.maxLotY(upper) + this.minLotY(lower)) / 2;
      const minX = Math.max(10, Math.min(...[...upper, ...lower].flatMap((lot) => lot.geometry.map((point) => point.x))) - 25);
      const maxX = Math.min(this.canvasWidth - 10, Math.max(...[...upper, ...lower].flatMap((lot) => lot.geometry.map((point) => point.x))) + 25);
      if (maxX - minX > 90) routes.push({ type: 'LINE', points: [{ x: minX, y }, { x: maxX, y }] });
    }

    const columnGroups = this.groupLotsByAxis(positioned, 'X');
    for (let index = 0; index < columnGroups.length - 1; index++) {
      const left = columnGroups[index];
      const right = columnGroups[index + 1];
      const x = (this.maxLotX(left) + this.minLotX(right)) / 2;
      const minY = Math.max(10, Math.min(...[...left, ...right].flatMap((lot) => lot.geometry.map((point) => point.y))) - 25);
      const maxY = Math.min(this.canvasHeight - 10, Math.max(...[...left, ...right].flatMap((lot) => lot.geometry.map((point) => point.y))) + 25);
      if (maxY - minY > 90) routes.push({ type: 'LINE', points: [{ x, y: minY }, { x, y: maxY }] });
    }

    const unique = routes.filter((candidate) => !this.hasSimilarRoad(candidate));
    if (!unique.length) {
      this.toast.info('Routes déjà présentes', 'Aucune nouvelle route n’a été ajoutée au plan.');
      return;
    }

    this.isSaving.set(true);
    this.ensurePlanMasse().subscribe({
      next: (response) => {
        const plan = response.data;
        if (!plan) {
          this.isSaving.set(false);
          this.toast.error('Plan indisponible', 'Impossible de préparer le Plan de masse pour les routes.');
          return;
        }
        forkJoin(unique.map((geometry, index) => this.societeService.createPlanMasseElement({
          type: this.roadMode() === 'GOUDRONNEE' ? 'ROUTE_GOUDRONNEE' : 'ROUTE_NON_GOUDRONNEE',
          nom: `Route ${index + 1}`,
          description: 'Route générée à partir de la disposition des lots.',
          geometryJson: JSON.stringify(geometry),
          visible: true,
          zIndex: 4,
          planMasseId: plan.id,
        }))).subscribe({
          next: (responses) => {
            const created = responses.map((res) => res.data ? this.mapElement(res.data) : null).filter((item): item is StudioElement => item !== null);
            this.elements.update((items) => [...items, ...created]);
            this.isSaving.set(false);
            this.markSaved();
            this.saveStatus.set('saved');
            this.toast.success('Routes générées', `${created.length} route(s) ont été placées entre les lots.`);
          },
          error: (error) => {
            this.isSaving.set(false);
            this.saveStatus.set('error');
            this.toast.error('Routes non enregistrées', this.apiErrorMessage(error, 'Les routes n’ont pas pu être enregistrées.'));
          },
        });
      },
      error: (error) => {
        this.isSaving.set(false);
        this.toast.error('Plan indisponible', this.apiErrorMessage(error, 'Impossible de préparer le Plan de masse.'));
      },
    });
  }

  openEditLot(): void {
    const lot = this.selectedLot();
    if (!lot) return;
    this.lotForm.reset({
      numeroLot: lot.numeroLot,
      numeroIlot: lot.numeroIlot,
      numeroIlotLotissement: lot.numeroIlotLotissement ?? '',
      reference: lot.reference,
      superficie: lot.superficie,
      prix: lot.prix,
      facade: lot.facade ?? 0,
      profondeur: lot.profondeur ?? 0,
      statut: lot.statut,
    });
    this.isEditLotModalOpen.set(true);
  }

  saveLotDetails(): void {
    const lot = this.selectedLot();
    if (!lot || this.lotForm.invalid) return;

    const value = this.lotForm.getRawValue();
    const updated: StudioLot = {
      ...lot,
      numeroLot: value.numeroLot,
      numeroIlot: value.numeroIlot,
      numeroIlotLotissement: value.numeroIlotLotissement || undefined,
      reference: value.reference,
      superficie: value.superficie,
      prix: value.prix,
      facade: value.facade || undefined,
      profondeur: value.profondeur || undefined,
      statut: value.statut,
    };

    this.isEditLotModalOpen.set(false);
    this.persistLot(updated, 'Lot mis à jour', `${updated.numeroLot} a été enregistré dans le backend.`);
  }

  deleteSelectedLotFromInspector(): void {
    const lot = this.selectedLot();
    if (!lot) return;

    const confirmed = window.confirm(`Supprimer ${lot.numeroLot} ? Cette action supprimera aussi sa représentation du plan.`);
    if (!confirmed) return;

    this.isSaving.set(true);
    this.societeService.deleteLotProgramme(lot.id).subscribe({
      next: () => {
        this.isSaving.set(false);
        this.pushHistory();
        this.lots.update((items) => items.filter((item) => item.id !== lot.id));
        this.selectedLot.set(null);
        this.saveStatus.set('saved');
        this.syncPlanSnapshot();
        this.toast.success('Lot supprimé', `${lot.numeroLot} a été supprimé du backend.`);
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Suppression impossible', this.apiErrorMessage(error, 'Le lot n’a pas pu être supprimé.'));
      },
    });
  }

  resetLotGeometry(): void {
    const lot = this.selectedLot();
    if (!lot) return;
    this.pushHistory();
    const updated = { ...lot, geometry: [] };
    this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
    this.selectedLot.set(updated);
    this.toast.info('Lot libéré', `${lot.numeroLot} n’a plus de forme graphique et peut recevoir un nouveau modèle.`);
    this.activeTool.set('PLACE_PRESET');
    this.persistLot(updated, 'Position réinitialisée', `${lot.numeroLot} est prêt à être repositionné.`);
  }

  scaleSelectedLot(factor: number): void {
    const lot = this.selectedLot();
    if (!lot || lot.geometry.length < 3) {
      this.toast.warning('Lot non positionné', 'Positionnez d’abord un lot avant de modifier sa taille.');
      return;
    }

    this.pushHistory();
    const center = this.getLotCenter(lot);
    const geometry = lot.geometry.map((point) => ({
      x: this.clamp(center.x + (point.x - center.x) * factor, 10, this.canvasWidth - 10),
      y: this.clamp(center.y + (point.y - center.y) * factor, 10, this.canvasHeight - 10),
    }));
    const updated = { ...lot, geometry };
    this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
    this.selectedLot.set(updated);
    this.persistLotGeometry(updated, 'Taille enregistrée', `${updated.numeroLot} a été redimensionné.`);
  }

  toggleSnap(): void {
    this.snapToGrid.update((value) => !value);
  }

  toggleGrid(): void {
    this.showGrid.update((value) => !value);
  }

  rotateSelectedLot(degrees: number): void {
    const lot = this.selectedLot();
    if (!lot || lot.geometry.length < 3) {
      this.toast.warning('Lot non positionné', 'Positionnez d’abord le lot avant de le faire pivoter.');
      return;
    }

    this.pushHistory();
    const center = this.getLotCenter(lot);
    const radians = (degrees * Math.PI) / 180;
    const geometry = lot.geometry.map((point) => {
      const dx = point.x - center.x;
      const dy = point.y - center.y;
      return {
        x: this.clamp(center.x + dx * Math.cos(radians) - dy * Math.sin(radians), 8, this.canvasWidth - 8),
        y: this.clamp(center.y + dx * Math.sin(radians) + dy * Math.cos(radians), 8, this.canvasHeight - 8),
      };
    });
    const updated = { ...lot, geometry };
    this.lots.update((items) => items.map((item) => (item.id === lot.id ? updated : item)));
    this.selectedLot.set(updated);
    this.persistLotGeometry(updated, 'Rotation enregistrée', `${updated.numeroLot} a été pivoté de ${degrees > 0 ? '+' : ''}${degrees}°.`);
  }

  duplicateSelectedLot(): void {
    const lot = this.selectedLot();
    const programme = this.programme();
    if (!lot || !programme) {
      this.toast.warning('Sélection requise', 'Sélectionnez un lot avant de le dupliquer.');
      return;
    }

    const nextNumber = this.nextLotNumber();
    const geometry = lot.geometry.length >= 3
      ? lot.geometry.map((point) => ({
          x: this.clamp(point.x + 32, 8, this.canvasWidth - 8),
          y: this.clamp(point.y + 32, 8, this.canvasHeight - 8),
        }))
      : undefined;

    this.isSaving.set(true);
    this.societeService.createLotProgramme({
      numeroLot: this.stripLotPrefix(nextNumber),
      numeroIlot: lot.numeroIlot || '1',
      numeroIlotLotissement: lot.numeroIlotLotissement,
      reference: undefined,
      superficie: lot.superficie,
      prix: lot.prix,
      facade: lot.facade,
      profondeur: lot.profondeur,
      statut: this.toBackendStatus(lot.statut),
      programmeId: programme.id,
      geometryJson: geometry?.length ? JSON.stringify({ type: 'POLYGON', points: geometry }) : undefined,
    }).subscribe({
      next: (response) => {
        this.isSaving.set(false);
        if (!response.data) {
          this.toast.error('Duplication impossible', 'Le backend n’a pas renvoyé le lot dupliqué.');
          return;
        }
        const created = this.mapBackendLot(response.data);
        this.pushHistory();
        this.lots.update((items) => [...items, created]);
        this.selectedLot.set(created);
        this.toast.success('Lot dupliqué', `${created.numeroLot} a été créé comme nouveau lot.`);
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Duplication impossible', this.apiErrorMessage(error, 'Le nouveau lot n’a pas pu être créé.'));
      },
    });
  }

  autoPlaceRemainingLots(): void {
    const pending = this.lotsAPositionner();
    if (!pending.length) {
      this.toast.info('Plan déjà positionné', 'Tous les lots disposent déjà d’une géométrie.');
      return;
    }

    this.pushHistory();
    const columns = Math.max(2, Math.ceil(Math.sqrt(this.lots().length)));
    const positioned = pending.map((lot, index) => {
      const col = index % columns;
      const row = Math.floor(index / columns);
      const center = { x: 150 + col * 190, y: 125 + row * 155 };
      const rectangle = this.shapePresets.find((item) => item.id === 'RECTANGLE')!;
      return { ...lot, geometry: this.buildPresetGeometry(lot, rectangle, center) };
    });

    this.lots.update((items) => items.map((item) => positioned.find((lot) => lot.id === item.id) ?? item));
    this.isSaving.set(true);
    this.saveStatus.set('idle');

    forkJoin(positioned.map((lot) =>
      this.societeService.updateLotProgrammeGeometry(lot.id, JSON.stringify({ type: 'POLYGON', points: lot.geometry }))
    )).subscribe({
      next: () => {
        this.isSaving.set(false);
        this.isDirty.set(true);
        this.savePlan();
        this.toast.success('Lots positionnés', `${positioned.length} lot(s) ont été placés automatiquement avec un gabarit rectangle.`);
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Positionnement impossible', this.apiErrorMessage(error, 'Certains lots n’ont pas pu être enregistrés.'));
      },
    });
  }

  confirmElement(): void {
    const programme = this.programme();
    const geometry = this.elementDraftGeometry();
    if (!programme || !geometry || this.elementForm.invalid) return;

    this.isSaving.set(true);
    this.ensurePlanMasse().subscribe({
      next: (response) => {
        const plan = response.data;
        if (!plan) {
          this.isSaving.set(false);
          this.toast.error('Plan indisponible', "Le plan de masse n'a pas pu être créé ou récupéré.");
          return;
        }

        const value = this.elementForm.getRawValue();
        this.societeService
          .createPlanMasseElement({
            type: value.type,
            nom: value.nom.trim() || undefined,
            description: value.description.trim() || undefined,
            geometryJson: JSON.stringify(geometry),
            visible: true,
            zIndex: 10,
            planMasseId: plan.id,
          })
          .subscribe({
            next: (result) => {
              this.isSaving.set(false);
              if (result.data) {
                const mapped = this.mapElement(result.data);
                this.pushHistory();
                this.elements.update((items) => [...items, mapped]);
                this.selectedElement.set(mapped);
              }
              this.elementDraftGeometry.set(null);
              this.drawingPoints.set([]);
              this.isElementModalOpen.set(false);
              this.activeTool.set('SELECT');
              this.saveStatus.set('saved');
              this.syncPlanSnapshot();
              this.toast.success('Élément ajouté', 'L’élément a été positionné et enregistré sur le plan.');
            },
            error: (error) => {
              this.isSaving.set(false);
              this.saveStatus.set('error');
              this.toast.error('Ajout impossible', this.apiErrorMessage(error, 'L’élément n’a pas pu être enregistré.'));
            },
          });
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Plan de masse indisponible', this.apiErrorMessage(error, 'Le plan ne peut pas encore recevoir cet élément.'));
      },
    });
  }

  deleteSelectedElement(): void {
    const element = this.selectedElement();
    if (!element) return;
    this.isSaving.set(true);

    this.societeService.deletePlanMasseElement(element.id).subscribe({
      next: () => {
        this.isSaving.set(false);
        this.pushHistory();
        this.elements.update((items) => items.filter((item) => item.id !== element.id));
        this.selectedElement.set(null);
        this.syncPlanSnapshot();
        this.toast.success('Élément supprimé', 'L’élément a été supprimé du plan.');
      },
      error: (error) => {
        this.isSaving.set(false);
        this.toast.error('Suppression impossible', this.apiErrorMessage(error, 'L’élément n’a pas pu être supprimé.'));
      },
    });
  }

  private persistElementGeometry(element: StudioElement): void {
    this.isSaving.set(true);
    this.saveStatus.set('idle');

    this.societeService
      .updatePlanMasseElement(element.id, {
        type: element.type,
        nom: element.nom || undefined,
        description: element.description,
        geometryJson: JSON.stringify(element.geometry),
        styleJson: element.styleJson,
        visible: element.visible,
        zIndex: element.zIndex,
        planMasseId: element.planMasseId,
      })
      .subscribe({
        next: () => {
          this.isSaving.set(false);
          // La forme locale fait foi : un geste fait pendant l'enregistrement n'est pas écrasé.
          this.saveStatus.set('saved');
          this.isDirty.set(false);
          this.markSaved();
          this.syncPlanSnapshot();
        },
        error: (error) => {
          this.isSaving.set(false);
          this.saveStatus.set('error');
          this.toast.error('Enregistrement impossible', this.apiErrorMessage(error, 'La position n’a pas pu être enregistrée.'));
        },
      });
  }

  /**
   * Enregistre la forme d'un lot sans notification : l'état « Enregistré » de l'en-tête suffit.
   * Les deux libellés restent acceptés pour les appels existants mais ne sont plus affichés.
   */
  private persistLotGeometry(lot: StudioLot, _successTitle?: string, _successMessage?: string): void {
    if (lot.geometry.length < 3) {
      this.toast.warning('Contour incomplet', 'La géométrie doit contenir au moins trois sommets.');
      return;
    }

    this.isSaving.set(true);
    this.saveStatus.set('idle');

    const geometryJson = JSON.stringify({ type: 'POLYGON', points: lot.geometry });

    this.societeService.updateLotProgrammeGeometry(lot.id, geometryJson).subscribe({
      next: (response) => {
        this.isSaving.set(false);
        if (response.data) {
          // Données métier du serveur, mais forme locale conservée (le lot a pu rebouger entre-temps).
          const mapped = this.mapBackendLot(response.data);
          this.lots.update((items) => items.map((item) => (item.id === mapped.id ? { ...mapped, geometry: item.geometry } : item)));
          if (this.selectedLot()?.id === mapped.id) this.refreshSelectedLot(mapped.id);
        }
        this.saveStatus.set('saved');
        this.isDirty.set(false);
        this.markSaved();
        this.syncPlanSnapshot();
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Géométrie non enregistrée', this.apiErrorMessage(error, 'La forme du lot n’a pas pu être enregistrée.'));
      },
    });
  }

  /** Valeurs d'un lot après la modification en série (prix arrondi au millier de FCFA). */
  private bulkTarget(lot: StudioLot, v: ReturnType<typeof this.bulkForm.getRawValue>) {
    const prix = v.prixM2 > 0 ? Math.max(1000, Math.round((lot.superficie * v.prixM2) / 1000) * 1000) : lot.prix;
    const statut = v.statut || lot.statut;
    const numeroIlot = v.numeroIlot.trim() || lot.numeroIlot;
    return { prix, statut, numeroIlot, changed: prix !== lot.prix || statut !== lot.statut || numeroIlot !== lot.numeroIlot };
  }

  applyBulkEdit(): void {
    const v = this.bulkForm.getRawValue();
    const targets = this.selectedLotsList()
      .map((lot) => ({ lot, t: this.bulkTarget(lot, v) }))
      .filter((x) => x.t.changed);
    if (!targets.length || this.isBulkSaving()) return;
    const statutChange = v.statut ? ` et passer leur statut à « ${this.statusLabel(v.statut)} »` : '';
    if (!window.confirm(`Modifier ${targets.length} lot(s)${statutChange} ? Cette action s’applique immédiatement.`)) return;

    this.isBulkSaving.set(true);
    const tasks = targets.map(({ lot, t }) => () =>
      this.societeService.updateLotProgramme(lot.id, {
        ...this.lotRequest(lot),
        prix: t.prix,
        statut: this.toBackendStatus(t.statut),
        numeroIlot: t.numeroIlot,
      }),
    );
    runBounded(tasks, 5).subscribe((outcomes) => {
      this.isBulkSaving.set(false);
      const updated = new Map<number, StudioLot>();
      let firstError: string | undefined;
      outcomes.forEach((o) => {
        if (o.ok && o.value.data) {
          const mapped = this.mapBackendLot(o.value.data);
          updated.set(mapped.id, mapped);
        } else if (!o.ok) {
          firstError ??= this.apiErrorMessage(o.error, 'Erreur inconnue.');
        }
      });
      this.lots.update((items) => items.map((l) => (updated.has(l.id) ? { ...updated.get(l.id)!, geometry: l.geometry } : l)));
      const primary = this.selectedLot();
      if (primary) this.refreshSelectedLot(primary.id);
      const failed = outcomes.length - updated.size;
      if (failed) {
        this.toast.warning('Modification partielle', `${updated.size} lot(s) modifié(s), ${failed} échec(s) : ${firstError}`);
      } else {
        this.toast.success('Lots modifiés', `${updated.size} lot(s) mis à jour.`);
        this.bulkForm.reset({ prixM2: 0, statut: '', numeroIlot: '' });
      }
      this.syncPlanSnapshot();
    });
  }

  /** Requête complète d'un lot (les commodités, absentes, restent inchangées côté serveur). */
  private lotRequest(lot: StudioLot): LotProgrammeRequestBackend {
    return {
      numeroLot: this.stripLotPrefix(lot.numeroLot),
      numeroIlot: lot.numeroIlot,
      numeroIlotLotissement: lot.numeroIlotLotissement,
      reference: lot.reference || undefined,
      superficie: lot.superficie,
      prix: lot.prix,
      facade: lot.facade,
      profondeur: lot.profondeur,
      statut: this.toBackendStatus(lot.statut),
      programmeId: this.programme()?.id as number,
      geometryJson: lot.geometry.length >= 3 ? JSON.stringify({ type: 'POLYGON', points: lot.geometry }) : undefined,
    };
  }

  private persistLot(lot: StudioLot, successTitle: string, successMessage: string): void {
    const programme = this.programme();
    if (!programme) return;

    const request: LotProgrammeRequestBackend = {
      numeroLot: this.stripLotPrefix(lot.numeroLot),
      numeroIlot: lot.numeroIlot,
      numeroIlotLotissement: lot.numeroIlotLotissement,
      reference: lot.reference || undefined,
      superficie: lot.superficie,
      prix: lot.prix,
      facade: lot.facade,
      profondeur: lot.profondeur,
      statut: this.toBackendStatus(lot.statut),
      programmeId: programme.id,
      geometryJson: lot.geometry.length >= 3 ? JSON.stringify({ type: 'POLYGON', points: lot.geometry }) : undefined,
    };

    this.isSaving.set(true);
    this.saveStatus.set('idle');

    this.societeService.updateLotProgramme(lot.id, request).subscribe({
      next: (response) => {
        this.isSaving.set(false);
        if (response.data) {
          const mapped = this.mapBackendLot(response.data);
          this.lots.update((items) => items.map((item) => (item.id === mapped.id ? mapped : item)));
          this.selectedLot.set(mapped);
        }
        this.saveStatus.set('saved');
        this.isDirty.set(false);
        this.markSaved();
        this.toast.success(successTitle, successMessage);
        this.syncPlanSnapshot();
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.toast.error('Enregistrement impossible', this.apiErrorMessage(error, 'La modification n’a pas pu être enregistrée.'));
      },
    });
  }

  private ensurePlanMasse() {
    return this.societeService.upsertPlanMasse(this.planRequest());
  }

  savePlan(): void {
    const programme = this.programme();
    if (!programme) return;

    this.isSaving.set(true);
    this.saveStatus.set('idle');

    this.societeService.upsertPlanMasse(this.planRequest()).pipe(
      switchMap((response) => {
        const plan = response.data;
        if (!plan) throw new Error('Le backend n’a pas renvoyé le Plan de masse.');

        this.planMasse.set(plan);

        const lotRequests = this.lots()
          .filter((lot) => lot.geometry.length >= 3)
          .map((lot) => this.societeService.updateLotProgrammeGeometry(
            lot.id,
            JSON.stringify({ type: 'POLYGON', points: lot.geometry }),
          ));

        const elementRequests = this.elements().map((element) => this.societeService.updatePlanMasseElement(
          element.id,
          {
            type: element.type,
            nom: element.nom || undefined,
            description: element.description,
            geometryJson: JSON.stringify(element.geometry),
            styleJson: element.styleJson,
            visible: element.visible,
            zIndex: element.zIndex,
            planMasseId: plan.id,
          },
        ));

        return forkJoin({
          plan: of(plan),
          lots: lotRequests.length ? forkJoin(lotRequests) : of([]),
          elements: elementRequests.length ? forkJoin(elementRequests) : of([]),
        });
      }),
    ).subscribe({
      next: ({ plan }) => {
        this.isSaving.set(false);
        this.planMasse.set(plan);
        this.saveStatus.set('saved');
        this.markSaved();
        this.isDirty.set(false);
        this.toast.success('Plan enregistré', 'Le Plan de masse, les lots positionnés et les aménagements sont enregistrés côté serveur.');
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.isDirty.set(true);
        this.toast.error('Sauvegarde impossible', this.apiErrorMessage(error, 'Le Plan de masse n’a pas pu être enregistré complètement.'));
      },
    });
  }

  /**
   * Regroupe les mises à jour de l'aperçu du plan : chaque micro-modification (sommet, rotation…)
   * déclenchait un PUT complet, devenu coûteux avec un fond importé. Une demande explicite
   * (showToast) ou la fermeture de l'écran envoie immédiatement.
   */
  private syncPlanSnapshot(showToast = false): void {
    if (!this.programme()) return;
    if (showToast) {
      this.flushSnapshot(true);
      return;
    }
    this.isDirty.set(true);
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this.flushSnapshot(false), 1200);
  }

  private flushSnapshot(showToast: boolean): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (!this.programme()) return;
    this.isSaving.set(true);
    const request = this.planRequest();
    const existing = this.planMasse();
    const call = existing
      ? this.societeService.updatePlanMasse(existing.id, request)
      : this.societeService.upsertPlanMasse(request);
    call.subscribe({
      next: (response) => {
        this.isSaving.set(false);
        this.planMasse.set(response.data ?? existing ?? null);
        this.saveStatus.set('saved');
        this.markSaved();
        this.isDirty.set(false);
        if (showToast) this.toast.success('Plan enregistré', 'Le Plan de masse est enregistré côté serveur.');
      },
      error: (error) => {
        this.isSaving.set(false);
        this.saveStatus.set('error');
        this.isDirty.set(true);
        this.toast.error('Sauvegarde impossible', this.apiErrorMessage(error, 'Le Plan de masse n’a pas pu être sauvegardé.'));
      },
    });
  }

  ngOnDestroy(): void {
    if (this.moveFrame !== null) cancelAnimationFrame(this.moveFrame);
    if (this.nudgeTimer) {
      clearTimeout(this.nudgeTimer);
      this.nudgeTimer = null;
      const lot = this.selectedLot();
      if (lot && lot.geometry.length >= 3) this.persistLotGeometry(lot);
    }
    if (this.snapshotTimer) this.flushSnapshot(false);
  }

  // --- Import d'un plan SVG ---------------------------------------------------

  openImport(): void {
    this.isImportOpen.set(true);
  }

  onSvgImported(result: SvgImportResult): void {
    const programme = this.programme();
    this.isImportOpen.set(false);
    this.backgroundMarkup.set(result.backgroundMarkup);
    this.layerBackground.set(true);
    this.pixelsPerMeter.set(result.pixelsPerMeter);
    this.snapToGrid.set(false); // les sommets importés ne sont pas sur la grille
    // L'annulation locale ne peut pas défaire des lots déjà créés côté serveur : on repart d'un historique vide.
    this.historyStack.set([]);
    this.redoStack.set([]);
    this.selectedLot.set(null);
    this.selectedElement.set(null);
    this.resetView();
    if (!programme) return;

    this.isSaving.set(true);
    this.societeService.getLotsByProgrammeStrict(programme.id).subscribe({
      next: (lots) => {
        this.lots.set(lots.map((lot) => this.mapLot(lot)));
        this.flushSnapshot(true);
        const plan = this.planMasse();
        if (plan && result.elementsCreated > 0) {
          this.societeService.getPlanMasseElements(plan.id).subscribe((elements) =>
            this.elements.set(elements.map((element) => this.mapElement(element))),
          );
        }
        const equip = result.elementsCreated > 0 ? ` ${result.elementsCreated} équipement(s) ajouté(s).` : '';
        const detail = `${result.created} lot(s) créé(s), ${result.updated} mis à jour.${equip}`;
        if (result.failed > 0) {
          this.toast.warning('Import partiel', `${detail} ${result.failed} échec(s) : ${result.firstError ?? 'erreur inconnue'}`);
        } else {
          this.toast.success('Plan importé', `${detail} Renseignez ensuite les prix si nécessaire.`);
        }
      },
      error: (error) => {
        this.isSaving.set(false);
        this.toast.error('Actualisation impossible', this.apiErrorMessage(error, 'Les lots sont importés mais la liste n’a pas pu être rechargée. Rechargez le Studio.'));
      },
    });
  }

  removeBackground(): void {
    if (!window.confirm('Retirer le fond importé ? Les lots et leurs formes sont conservés.')) return;
    this.backgroundMarkup.set('');
    this.syncPlanSnapshot();
  }

  onBackgroundOpacity(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) this.backgroundOpacity.set(this.clamp(value, 0.1, 1));
    this.syncPlanSnapshot();
  }

  /** Relit le fond et l'échelle depuis l'aperçu enregistré (assaini de nouveau à la lecture). */
  private restoreFromSnapshot(svg: string | undefined): void {
    if (!svg || !svg.includes('fond-importe')) {
      const ppmOnly = /data-px-per-m="([\d.]+)"/.exec(svg ?? '');
      if (ppmOnly && Number(ppmOnly[1]) > 0) this.pixelsPerMeter.set(Number(ppmOnly[1]));
      return;
    }
    const result = sanitizeSvgText(svg);
    if (!result.root) return;
    const ppm = parseFloat(result.root.getAttribute('data-px-per-m') ?? '');
    if (Number.isFinite(ppm) && ppm > 0) this.pixelsPerMeter.set(ppm);
    const group = result.root.querySelector('[id="fond-importe"]');
    if (!group) return;
    const opacity = parseFloat(group.getAttribute('opacity') ?? '');
    if (Number.isFinite(opacity)) this.backgroundOpacity.set(this.clamp(opacity, 0.1, 1));
    const serializer = new XMLSerializer();
    const markup = Array.from(group.childNodes)
      .map((node) => serializer.serializeToString(node))
      .join('')
      .replace(/\sxmlns(?::\w+)?="[^"]*"/g, '');
    this.backgroundMarkup.set(markup);
  }

  private polygonAreaPx(points: GeometryPoint[]): number {
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum) / 2;
  }

  private planRequest(): PlanMasseRequestBackend {
    const programme = this.programme();
    if (!programme) throw new Error('Programme indisponible');
    return {
      programmeId: programme.id,
      version: `auto-${new Date().toISOString().slice(0, 19)}`,
      description: `Plan de masse interactif de ${programme.nom}`,
      plan: this.buildSvgSnapshot(),
    };
  }

  private buildSvgSnapshot(): string {
    const lots = this.lots()
      .filter((lot) => lot.geometry.length >= 3)
      .map(
        (lot) =>
          `<polygon points="${this.pointsToSvgInternal(lot.geometry)}" data-lot-id="${lot.id}" fill="${this.getLotFillColor(lot)}" fill-opacity="0.42" stroke="${this.getLotStrokeColor(lot)}" stroke-width="2"/>`,
      )
      .join('');
    const elements = this.elements().map((element) => this.elementToSvg(element)).join('');
    const background = this.backgroundMarkup()
      ? `<g id="fond-importe" opacity="${this.backgroundOpacity()}">${this.backgroundMarkup()}</g>`
      : '';
    const labels = this.lots()
      .filter((lot) => lot.geometry.length >= 3)
      .map((lot) => {
        const c = this.getLotCenter(lot);
        const size = this.clamp(Math.sqrt(this.polygonAreaPx(lot.geometry)) * 0.28, 6, 14);
        const text = lot.numeroLot.replace(/^Lot N° /, '').replace(/[<>&"']/g, '');
        return `<text x="${c.x.toFixed(1)}" y="${c.y.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${size.toFixed(1)}" font-weight="700" fill="#1A2B4C" pointer-events="none">${text}</text>`;
      })
      .join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.canvasWidth} ${this.canvasHeight}" data-px-per-m="${this.pixelsPerMeter()}"><rect width="100%" height="100%" fill="#f7f5ef"/>${background}${elements}${lots}${labels}</svg>`;
  }

  private elementToSvg(element: StudioElement): string {
    if (element.geometry.type === 'LINE') {
      return `<polyline points="${this.pointsToSvgInternal(element.geometry.points)}" fill="none" stroke="${this.elementStroke(element.type)}" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    if (element.geometry.type === 'POLYGON') {
      return `<polygon points="${this.pointsToSvgInternal(element.geometry.points)}" fill="${this.elementFill(element.type)}" fill-opacity="0.52" stroke="${this.elementStroke(element.type)}" stroke-width="2"/>`;
    }
    return `<circle cx="${element.geometry.x}" cy="${element.geometry.y}" r="10" fill="${this.elementStroke(element.type)}"/>`;
  }

  private pointsToSvgInternal(points: GeometryPoint[]): string {
    return points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  }

  toggleLayer(layer: 'lots' | 'roads'): void {
    if (layer === 'lots') this.layerLots.update((value) => !value);
    if (layer === 'roads') this.layerRoads.update((value) => !value);
  }

  undo(): void {
    const history = this.historyStack();
    if (!history.length) return;
    const previous = history[history.length - 1];
    this.redoStack.update((redo) => [...redo, this.snapshot()]);
    this.historyStack.update((items) => items.slice(0, -1));
    this.restore(previous);
  }

  redo(): void {
    const redo = this.redoStack();
    if (!redo.length) return;
    const next = redo[redo.length - 1];
    this.historyStack.update((history) => [...history, this.snapshot()]);
    this.redoStack.update((items) => items.slice(0, -1));
    this.restore(next);
  }

  private pushHistory(): void {
    this.isDirty.set(true);
    this.saveStatus.set('idle');
    this.historyStack.update((items) => [...items.slice(-39), this.snapshot()]);
    this.redoStack.set([]);
  }

  private snapshot(): EditorSnapshot {
    return JSON.parse(JSON.stringify({ lots: this.lots(), elements: this.elements() }));
  }

  private restore(snapshot: EditorSnapshot): void {
    const beforeLots = new Map(this.lots().map((l) => [l.id, JSON.stringify(l.geometry)]));
    const beforeElements = new Map(this.elements().map((e) => [e.id, JSON.stringify(e.geometry)]));
    this.saveStatus.set('idle');
    this.lots.set(snapshot.lots);
    this.elements.set(snapshot.elements);
    const selectedLotId = this.selectedLot()?.id;
    const selectedElementId = this.selectedElement()?.id;
    this.selectedLot.set(snapshot.lots.find((l) => l.id === selectedLotId) ?? null);
    const known = new Set(snapshot.lots.map((l) => l.id));
    this.extraSelectedIds.update((ids) => new Set([...ids].filter((id) => known.has(id))));
    this.selectedElement.set(snapshot.elements.find((e) => e.id === selectedElementId) ?? null);
    // Annuler doit aussi annuler côté serveur : chaque forme qui a changé est renvoyée.
    for (const lot of snapshot.lots) {
      if (lot.geometry.length >= 3 && beforeLots.get(lot.id) !== JSON.stringify(lot.geometry)) this.persistLotGeometry(lot);
    }
    for (const element of snapshot.elements) {
      if (beforeElements.has(element.id) && beforeElements.get(element.id) !== JSON.stringify(element.geometry)) {
        this.persistElementGeometry(element);
      }
    }
  }

  getLotFillColor(lot: StudioLot): string {
    switch (lot.statut) {
      case 'DISPONIBLE':
        return '#4A7A56';
      case 'RESERVE':
        return '#E5A96A';
      case 'VENDU':
        return '#C64B4B';
      default:
        return '#73808F';
    }
  }

  getLotStrokeColor(lot: StudioLot): string {
    return this.selectedLot()?.id === lot.id ? '#1A2B4C' : '#FFFFFF';
  }

  getElementPath(element: StudioElement): string {
    if (element.geometry.type === 'LINE' || element.geometry.type === 'POLYGON') {
      return this.pointsToSvgInternal(element.geometry.points);
    }
    return '';
  }

  pointsToSvg(points: GeometryPoint[]): string {
    return this.pointsToSvgInternal(points);
  }

  getLotCenter(lot: StudioLot): GeometryPoint {
    if (!lot.geometry.length) return { x: this.canvasWidth / 2, y: this.canvasHeight / 2 };
    return {
      x: lot.geometry.reduce((sum, point) => sum + point.x, 0) / lot.geometry.length,
      y: lot.geometry.reduce((sum, point) => sum + point.y, 0) / lot.geometry.length,
    };
  }

  /** Élément créé par l'import SVG : son dessin est déjà dans le fond du plan. */
  isImportedElement(element: StudioElement): boolean {
    return element.styleJson === ORIGINE_IMPORT_STYLE;
  }

  getElementIcon(element: StudioElement): string {
    const icons: Partial<Record<PlanElementTypeBackend, string>> = {
      MOSQUEE: '☪',
      EGLISE: '✝',
      ECOLE: '🎓',
      MARCHE: '⌂',
      COMMERCE: '▦',
      EQUIPEMENT_PUBLIC: '⚕',
      AUTRE: '●',
    };
    return icons[element.type] ?? '●';
  }

  getElementCenter(element: StudioElement): GeometryPoint {
    if (element.geometry.type === 'POINT') return { x: element.geometry.x, y: element.geometry.y };
    const points = element.geometry.points;
    if (!points.length) return { x: 0, y: 0 };
    return {
      x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
      y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
    };
  }

  elementStroke(type: PlanElementTypeBackend): string {
    if (type === 'ROUTE_GOUDRONNEE') return '#334155';
    if (type === 'ROUTE_NON_GOUDRONNEE') return '#A9773F';
    if (type === 'ESPACE_VERT') return '#4A7A56';
    return '#1A2B4C';
  }

  elementFill(type: PlanElementTypeBackend): string {
    return type === 'ESPACE_VERT' ? '#A9C59A' : '#E6E1D7';
  }

  getElementTypeOptions(): Array<{ value: PlanElementTypeBackend; label: string }> {
    return [
      { value: 'ROUTE_GOUDRONNEE', label: 'Route goudronnée' },
      { value: 'ROUTE_NON_GOUDRONNEE', label: 'Route non goudronnée' },
      { value: 'MOSQUEE', label: 'Mosquée' },
      { value: 'EGLISE', label: 'Église' },
      { value: 'ECOLE', label: 'École' },
      { value: 'ESPACE_VERT', label: 'Espace vert' },
      { value: 'MARCHE', label: 'Marché' },
      { value: 'COMMERCE', label: 'Commerce' },
      { value: 'EQUIPEMENT_PUBLIC', label: 'Équipement public' },
      { value: 'AUTRE', label: 'Autre point d’intérêt' },
    ];
  }

  /** Types proposés à la création : le studio ne trace plus que la voirie. */
  getRoadTypeOptions(): Array<{ value: PlanElementTypeBackend; label: string }> {
    return this.getElementTypeOptions().filter(
      (o) => o.value === 'ROUTE_GOUDRONNEE' || o.value === 'ROUTE_NON_GOUDRONNEE',
    );
  }

  /** Libellés de tous les types, y compris les éléments déjà enregistrés. */
  elementTypeLabel(type: PlanElementTypeBackend): string {
    return this.getElementTypeOptions().find((item) => item.value === type)?.label ?? 'Élément';
  }

  statusLabel(statut: LotStatutType): string {
    return {
      DISPONIBLE: 'Disponible',
      RESERVE: 'Réservé',
      VENDU: 'Vendu',
      INDISPONIBLE_LITIGE: 'Indisponible',
    }[statut];
  }

  private mapLot(lot: import('../../core/models/societe.models').ParcelleLot): StudioLot {
    const parsed = this.parseGeometry(lot.geometryJson);
    return {
      id: lot.id,
      numeroLot: lot.designation,
      numeroIlot: lot.numeroIlot ?? '',
      numeroIlotLotissement: lot.numeroIlotLotissement,
      reference: lot.titreFoncier || '',
      superficie: lot.superficieM2,
      prix: lot.prixFcfa,
      facade: lot.facade,
      profondeur: lot.profondeur,
      statut: lot.statut,
      geometry: parsed.type === 'POLYGON' ? parsed.points : [],
    };
  }

  private mapBackendLot(lot: LotProgrammeBackend): StudioLot {
    const parsed = this.parseGeometry(lot.geometryJson);
    return {
      id: lot.id,
      numeroLot: lot.numeroLot.startsWith('Lot') ? lot.numeroLot : `Lot N° ${lot.numeroLot}`,
      numeroIlot: lot.numeroIlot ?? '',
      numeroIlotLotissement: lot.numeroIlotLotissement,
      reference: lot.reference,
      superficie: lot.superficie,
      prix: lot.prix,
      facade: lot.facade,
      profondeur: lot.profondeur,
      statut:
        lot.statut === 'RESERVER'
          ? 'RESERVE'
          : lot.statut === 'VENDUE'
            ? 'VENDU'
            : lot.statut === 'INDISPONIBLE'
              ? 'INDISPONIBLE_LITIGE'
              : 'DISPONIBLE',
      geometry: parsed.type === 'POLYGON' ? parsed.points : [],
    };
  }

  private mapElement(element: PlanMasseElementBackend): StudioElement {
    return {
      id: element.id,
      type: element.type,
      nom: element.nom || this.elementTypeLabel(element.type),
      description: element.description,
      geometry: this.parseGeometry(element.geometryJson),
      styleJson: element.styleJson,
      visible: element.visible,
      zIndex: element.zIndex,
      planMasseId: element.planMasseId,
    };
  }

  private parseGeometry(value?: string): StudioGeometry {
    if (!value) return { type: 'POINT', x: 0, y: 0 };
    try {
      const parsed = JSON.parse(value) as StudioGeometry;
      if (parsed?.type === 'POLYGON' && Array.isArray(parsed.points)) {
        return { type: 'POLYGON', points: parsed.points.filter(this.isPoint) };
      }
      if (parsed?.type === 'LINE' && Array.isArray(parsed.points)) {
        return { type: 'LINE', points: parsed.points.filter(this.isPoint) };
      }
      if (parsed?.type === 'POINT' && this.isNumber(parsed.x) && this.isNumber(parsed.y)) {
        return { type: 'POINT', x: parsed.x, y: parsed.y };
      }
    } catch {
      // Geometry invalid: keep it invisible rather than invent a position.
    }
    return { type: 'POINT', x: 0, y: 0 };
  }

  private isPoint(value: unknown): value is GeometryPoint {
    const point = value as GeometryPoint;
    return !!point && typeof point.x === 'number' && typeof point.y === 'number';
  }

  private isNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
  }

  private refreshSelectedLot(id: number): void {
    this.selectedLot.set(this.lots().find((lot) => lot.id === id) ?? null);
  }

  private refreshSelectedElement(id: number): void {
    this.selectedElement.set(this.elements().find((element) => element.id === id) ?? null);
  }

  private translateGeometry(geometry: StudioGeometry, dx: number, dy: number): StudioGeometry {
    if (geometry.type === 'POINT') return { ...geometry, x: geometry.x + dx, y: geometry.y + dy };
    return { ...geometry, points: geometry.points.map((point) => ({ x: point.x + dx, y: point.y + dy })) };
  }

  private nextLotNumber(): string {
    const numbers = this.lots()
      .map((lot) => Number((lot.numeroLot.match(/(\d+)$/) ?? [])[1]))
      .filter((number) => Number.isFinite(number));
    return `Lot N° ${(numbers.length ? Math.max(...numbers) + 1 : 1)}`;
  }

  private stripLotPrefix(value: string): string {
    return value.trim().replace(/^Lot\s*N[°º]?\s*/i, '');
  }

  private toBackendStatus(status: LotStatutType): LotProgrammeRequestBackend['statut'] {
    return status === 'RESERVE'
      ? 'RESERVER'
      : status === 'VENDU'
        ? 'VENDUE'
        : status === 'INDISPONIBLE_LITIGE'
          ? 'INDISPONIBLE'
          : 'DISPONIBLE';
  }

  private getSuggestedDropPoint(lot: StudioLot): GeometryPoint {
    if (lot.geometry.length >= 3) return this.getLotCenter(lot);
    const index = Math.max(0, this.lots().findIndex((item) => item.id === lot.id));
    const col = index % 4;
    const row = Math.floor(index / 4);
    return {
      x: 190 + col * 245,
      y: 180 + row * 180,
    };
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
  }

  private findNearestSegment(points: GeometryPoint[], target: GeometryPoint, closed = true): number {
    if (points.length < 2) return -1;
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    const segmentCount = closed ? points.length : points.length - 1;
    for (let index = 0; index < segmentCount; index++) {
      const nextIndex = index + 1 < points.length ? index + 1 : 0;
      const distance = this.distanceToSegment(target, points[index], points[nextIndex]);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    }
    return bestDistance <= 28 ? bestIndex : -1;
  }

  private distanceToSegment(p: GeometryPoint, a: GeometryPoint, b: GeometryPoint): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (dx === 0 && dy === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
    const x = a.x + t * dx;
    const y = a.y + t * dy;
    return Math.hypot(p.x - x, p.y - y);
  }

  private snapPoint(point: GeometryPoint): GeometryPoint {
    if (!this.snapToGrid()) return point;
    const size = this.snapStep();
    return {
      x: this.clamp(Math.round(point.x / size) * size, 0, this.canvasWidth),
      y: this.clamp(Math.round(point.y / size) * size, 0, this.canvasHeight),
    };
  }

  private editorPoint(event: PointerEvent | MouseEvent | DragEvent): GeometryPoint {
    return this.snapPoint(this.toCanvasPoint(event));
  }

  private toCanvasPoint(event: PointerEvent | MouseEvent | DragEvent, clampToCanvas = true): GeometryPoint {
    const m = this.viewportMetrics();
    if (!m) return { x: this.canvasWidth / 2, y: this.canvasHeight / 2 };
    const x = this.viewBoxX() + (event.clientX - m.originX) / m.scale;
    const y = this.viewBoxY() + (event.clientY - m.originY) / m.scale;
    if (!clampToCanvas) return { x, y };
    return {
      x: this.clamp(x, 0, this.canvasWidth),
      y: this.clamp(y, 0, this.canvasHeight),
    };
  }

  private setZoomAroundCenter(nextZoom: number): void {
    const currentCenterX = this.viewBoxX() + this.getViewBoxWidth() / 2;
    const currentCenterY = this.viewBoxY() + this.getViewBoxHeight() / 2;
    this.zoom.set(this.clamp(nextZoom, ZOOM_MIN, ZOOM_MAX));
    this.setViewBox(currentCenterX - this.getViewBoxWidth() / 2, currentCenterY - this.getViewBoxHeight() / 2);
  }

  private setViewBox(x: number, y: number): void {
    const maxX = Math.max(0, this.canvasWidth - this.getViewBoxWidth());
    const maxY = Math.max(0, this.canvasHeight - this.getViewBoxHeight());
    this.viewBoxX.set(this.clamp(x, 0, maxX));
    this.viewBoxY.set(this.clamp(y, 0, maxY));
  }

  private alignLotGeometry(points: GeometryPoint[], lotId: number): GeometryPoint[] {
    let geometry = points.map((point) => this.snapToGrid() ? this.snapPoint(point) : point);
    if (geometry.length < 3) return geometry;

    const currentCenter = {
      x: geometry.reduce((sum, point) => sum + point.x, 0) / geometry.length,
      y: geometry.reduce((sum, point) => sum + point.y, 0) / geometry.length,
    };
    const threshold = 10;
    let dx = 0;
    let dy = 0;

    for (const other of this.lots()) {
      if (other.id === lotId || other.geometry.length < 3) continue;
      const otherCenter = this.getLotCenter(other);
      if (Math.abs(currentCenter.x - otherCenter.x) <= threshold) dx = otherCenter.x - currentCenter.x;
      if (Math.abs(currentCenter.y - otherCenter.y) <= threshold) dy = otherCenter.y - currentCenter.y;
    }

    geometry = geometry.map((point) => ({ x: point.x + dx, y: point.y + dy }));
    const minX = Math.min(...geometry.map((point) => point.x));
    const maxX = Math.max(...geometry.map((point) => point.x));
    const minY = Math.min(...geometry.map((point) => point.y));
    const maxY = Math.max(...geometry.map((point) => point.y));
    const edgeDx = minX < 8 ? 8 - minX : maxX > this.canvasWidth - 8 ? this.canvasWidth - 8 - maxX : 0;
    const edgeDy = minY < 8 ? 8 - minY : maxY > this.canvasHeight - 8 ? this.canvasHeight - 8 - maxY : 0;
    return geometry.map((point) => ({ x: point.x + edgeDx, y: point.y + edgeDy }));
  }

  private nextLotNumbers(count: number): string[] {
    const existing = new Set(this.lots().map((lot) => this.stripLotPrefix(lot.numeroLot)));
    const values: string[] = [];
    let candidate = 1;
    // Recalculate from numeric suffixes without depending on Number prototype.
    const numeric = this.lots()
      .map((lot) => Number((lot.numeroLot.match(/(\d+)$/) ?? [])[1]))
      .filter((number) => Number.isFinite(number));
    candidate = numeric.length ? Math.max(...numeric) + 1 : 1;
    while (values.length < count) {
      const value = String(candidate++);
      if (!existing.has(value) && !values.includes(value)) values.push(value);
    }
    return values.map((value) => `Lot N° ${value}`);
  }

  private groupLotsByAxis(lots: StudioLot[], axis: 'X' | 'Y'): StudioLot[][] {
    const sorted = [...lots].sort((a, b) => (axis === 'X' ? this.getLotCenter(a).x - this.getLotCenter(b).x : this.getLotCenter(a).y - this.getLotCenter(b).y));
    const groups: StudioLot[][] = [];
    const tolerance = 75;
    for (const lot of sorted) {
      const last = groups[groups.length - 1];
      if (!last) { groups.push([lot]); continue; }
      const lastValue = axis === 'X' ? this.getLotCenter(last[last.length - 1]).x : this.getLotCenter(last[last.length - 1]).y;
      const value = axis === 'X' ? this.getLotCenter(lot).x : this.getLotCenter(lot).y;
      if (Math.abs(value - lastValue) <= tolerance) last.push(lot);
      else groups.push([lot]);
    }
    return groups;
  }

  private minLotX(lots: StudioLot[]): number { return Math.min(...lots.flatMap((lot) => lot.geometry.map((point) => point.x))); }
  private maxLotX(lots: StudioLot[]): number { return Math.max(...lots.flatMap((lot) => lot.geometry.map((point) => point.x))); }
  private minLotY(lots: StudioLot[]): number { return Math.min(...lots.flatMap((lot) => lot.geometry.map((point) => point.y))); }
  private maxLotY(lots: StudioLot[]): number { return Math.max(...lots.flatMap((lot) => lot.geometry.map((point) => point.y))); }

  private hasSimilarRoad(candidate: StudioGeometry): boolean {
    if (candidate.type !== 'LINE' || candidate.points.length < 2) return false;
    const a = candidate.points[0];
    const b = candidate.points[candidate.points.length - 1];
    return this.elements().some((element) => {
      if (!['ROUTE_GOUDRONNEE', 'ROUTE_NON_GOUDRONNEE'].includes(element.type) || element.geometry.type !== 'LINE' || element.geometry.points.length < 2) return false;
      const c = element.geometry.points[0];
      const d = element.geometry.points[element.geometry.points.length - 1];
      return Math.abs(a.x - c.x) < 12 && Math.abs(a.y - c.y) < 12 && Math.abs(b.x - d.x) < 12 && Math.abs(b.y - d.y) < 12;
    });
  }

  private markSaved(): void {
    this.lastSavedLabel.set(
      new Date().toLocaleTimeString('fr-FR', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    );
  }

  lotFieldError(field: 'numeroLot' | 'numeroIlot' | 'superficie' | 'prix'): string {
    const control = this.lotForm.controls[field];
    if (!control.touched || !control.invalid) return '';
    if (control.hasError('required')) return 'Champ obligatoire.';
    if (control.hasError('maxlength')) return 'Valeur trop longue.';
    if (control.hasError('min')) return 'La valeur doit être supérieure à zéro.';
    return 'Valeur invalide.';
  }

  private apiErrorMessage(error: unknown, fallback: string): string {
    const item = error as {
      error?: {
        message?: string;
        data?: { message?: string };
        errors?: Record<string, string>;
      };
      message?: string;
      status?: number;
    };
    const validationErrors = item?.error?.errors;
    const validationMessage = validationErrors && Object.keys(validationErrors).length
      ? Object.entries(validationErrors).map(([field, message]) => `${field}: ${message}`).join(' · ')
      : '';

    const statusMessages: Record<number, string> = {
      400: 'La demande est invalide. Vérifiez les champs saisis.',
      401: 'Votre session a expiré. Reconnectez-vous puis réessayez.',
      403: 'Vous n’avez pas les droits nécessaires pour cette action.',
      404: 'La ressource demandée est introuvable.',
      409: 'Cette donnée existe déjà. Vérifiez les numéros et références.',
      500: 'Le serveur a rencontré une erreur. Vérifiez les logs Spring Boot.',
    };

    return validationMessage || item?.error?.message || item?.error?.data?.message || statusMessages[item?.status ?? 0] || item?.message || fallback;
  }
}
