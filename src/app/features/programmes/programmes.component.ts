import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, signal, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { forkJoin } from 'rxjs';
import { MediaCible } from '../../core/models/media.models';
import { MediaManagerComponent } from '../../shared/components/media-manager/media-manager.component';
import { SocieteService } from '../../core/services/societe.service';
import { ToastService } from '../../core/services/toast.service';
import { ParcelleLot, Programme } from '../../core/models/societe.models';
import { StatusBadgeComponent } from '../../shared/components/status-badge/status-badge.component';
import { PaginationComponent } from '../../shared/components/pagination/pagination.component';
import { EmptyStateComponent } from '../../shared/components/empty-state/empty-state.component';
import { LoadingSkeletonComponent } from '../../shared/components/loading-skeleton/loading-skeleton.component';
import { PlanMasseComponent } from '../../shared/components/plan-masse/plan-masse.component';
import { ConfirmDialogComponent } from '../../shared/components/confirm-dialog/confirm-dialog.component';
import { MatIcon } from '@angular/material/icon';
import { lireEchellePlan, lirePointsGeometrie, resumerProblemes, verifierPlan } from '../../core/utils/plan-coherence';
import { ApercuMediasService, PanoramaAffichable } from '../../core/services/apercu-medias.service';
import { FoncierCardComponent } from '../../shared/components/foncier-card/foncier-card.component';
import { PanoramaModalComponent } from '../../shared/components/panorama-modal/panorama-modal.component';
import { CarteActionComponent } from '../../shared/components/carte-action/carte-action.component';
import { CouvertureDialogComponent } from '../../shared/components/couverture-dialog/couverture-dialog.component';
import { ChampTitreFoncierComponent } from '../../shared/components/champ-titre-foncier/champ-titre-foncier.component';
import { titreFoncierValide } from '../../core/utils/titre-foncier';


type ProgrammeFilter = 'TOUS' | 'PUBLIES' | 'BROUILLONS';


@Component({
  selector: 'app-programmes',
  standalone: true,
  imports: [
    ChampTitreFoncierComponent,
    CommonModule,
    ReactiveFormsModule,
    RouterModule,
    StatusBadgeComponent,
    PaginationComponent,
    EmptyStateComponent,
    LoadingSkeletonComponent,
    PlanMasseComponent,
    MediaManagerComponent,
    ConfirmDialogComponent,
    MatIcon,
    FoncierCardComponent,
    PanoramaModalComponent,
    CarteActionComponent,
    CouvertureDialogComponent,
],
  providers: [ApercuMediasService],
  templateUrl: './programmes.component.html',
  styleUrl: './programmes.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProgrammesComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly societeService = inject(SocieteService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  readonly isLoading = signal(false);
  readonly isSubmitting = signal(false);
  readonly submitError = signal<string | null>(null);
  readonly currentFilter = signal<ProgrammeFilter>('TOUS');
  readonly searchQuery = signal('');
  readonly isCreateModalOpen = signal(false);
  readonly isEditModalOpen = signal(false);
  readonly programmeToEdit = signal<Programme | null>(null);
  readonly currentPage = signal(1);

  readonly selectedProgrammeForPlan = signal<Programme | null>(null);
  readonly selectedProgrammeLots = signal<ParcelleLot[]>([]);
  readonly programmeToDeleteId = signal<number | null>(null);
  /** Programme dont on ouvre les photos et panoramas 360°. */
  readonly mediaCible = signal<MediaCible | null>(null);

  openMedias(prog: Programme): void {
    this.mediaCible.set({ kind: 'programme', id: prog.id, titre: prog.nom });
  }

  /** Photos de couverture et panoramas 360° des cartes. */
  readonly apercu = inject(ApercuMediasService);
  /** Visite 360° en cours d'affichage. */
  readonly visite360 = signal<{ titre: string; panoramas: PanoramaAffichable[] } | null>(null);

  private readonly chargementApercus = effect(() => {
    const programmes = this.programmes();
    untracked(() =>
      this.apercu.charger(programmes.map((p) => ({ kind: 'programme' as const, id: p.id, titre: p.nom }))),
    );
  });

  /** Ouvre la visite 360° ; sans panorama, invite à en ajouter depuis la médiathèque. */
  ouvrir360(prog: Programme): void {
    const panoramas = this.apercu.panoramas(prog.id);
    if (panoramas.length === 0) {
      this.toast.info('Aucune vue 360°', 'Ajoutez un panorama 360° pour proposer la visite virtuelle de la cité.');
      this.openMedias(prog);
      return;
    }
    this.visite360.set({ titre: prog.nom, panoramas });
  }


  /** Cible dont on choisit la photo de couverture. */
  readonly couvertureCible = signal<MediaCible | null>(null);

  ouvrirCouverture(item: Programme): void {
    this.couvertureCible.set({ kind: 'programme', id: item.id, titre: item.nom });
  }

  fermerCouverture(modifiee: boolean): void {
    const cible = this.couvertureCible();
    if (cible && modifiee) this.apercu.rafraichir(cible);
    this.couvertureCible.set(null);
  }

  /** Ferme la médiathèque et met à jour la couverture / les panoramas de la carte. */
  fermerMedias(): void {
    const cible = this.mediaCible();
    if (cible) this.apercu.rafraichir(cible);
    this.mediaCible.set(null);
  }
  /** Résumé affiché dans la confirmation de suppression (nom du programme et nombre de lots concernés). */
  readonly deleteSummary = signal<{ nom: string; lots: number } | null>(null);
  readonly isCheckingDelete = signal<boolean>(false);
  readonly deleteMessage = computed(() => {
    const s = this.deleteSummary();
    if (!s) return 'Cette action est irréversible.';
    const lots = s.lots === 0 ? 'aucun lot' : `${s.lots} lot${s.lots > 1 ? 's' : ''}`;
    return `Le programme « ${s.nom} » sera définitivement supprimé, avec son plan de masse (routes, espaces verts, équipements) et ${lots}. Cette action est irréversible.`;
  });

  readonly programmes = this.societeService.programmes;
  readonly parcelles = this.societeService.parcelles;

  readonly programmeForm = this.fb.nonNullable.group({
    nom: ['', [Validators.required, Validators.minLength(3)]],
    localisation: ['', [Validators.required, Validators.minLength(2)]],
    latitude: this.fb.control<number | null>(null, [Validators.min(-90), Validators.max(90)]),
    longitude: this.fb.control<number | null>(null, [Validators.min(-180), Validators.max(180)]),
    superficieTotale: [0, [Validators.required, Validators.min(100)]],
    titreFoncierRef: ['', [Validators.required, Validators.minLength(4), titreFoncierValide]],
    description: ['', [Validators.maxLength(500)]],
    eauSomapep: [false],
    electriciteEdm: [false],
    voirieBitumee: [false],
    avancement: [0, [Validators.min(0), Validators.max(100)]],
  });

  ngOnInit(): void {
    this.loadProgrammes();
  }

  loadProgrammes(): void {
    this.isLoading.set(true);
    this.societeService.getProgrammes().subscribe({
      next: () => {
        this.isLoading.set(false);
        const editId = Number(this.route.snapshot.queryParamMap.get('edit'));
        if (editId) {
          const programme = this.programmes().find((item) => item.id === editId);
          if (programme) {
            this.openEditModal(programme);
          }
        }
      },
      error: (error) => {
        this.isLoading.set(false);
        this.toast.error('Chargement impossible', this.apiErrorMessage(error, 'Les programmes n’ont pas pu être récupérés.'));
      },
    });
  }

  readonly filteredProgrammes = computed(() => {
    const filter = this.currentFilter();
    const query = this.searchQuery().trim().toLocaleLowerCase('fr-FR');
    let list = this.programmes();

    if (filter === 'PUBLIES') {
      list = list.filter((programme) => programme.statut === 'PUBLIE');
    } else if (filter === 'BROUILLONS') {
      list = list.filter((programme) => programme.statut === 'BROUILLON');
    }

    if (query) {
      list = list.filter((programme) =>
        [programme.nom, programme.localisation, programme.titreFoncierRef, programme.description]
          .some((value) => (value ?? '').toLocaleLowerCase('fr-FR').includes(query)),
      );
    }

    return list;
  });

  readonly countTous = computed(() => this.programmes().length);
  readonly countPublies = computed(() => this.programmes().filter((p) => p.statut === 'PUBLIE').length);
  readonly countBrouillons = computed(() => this.programmes().filter((p) => p.statut === 'BROUILLON').length);
  readonly lotsForSelectedProgramme = computed(() => this.selectedProgrammeLots());

  setFilter(filter: ProgrammeFilter): void {
    this.currentFilter.set(filter);
    this.currentPage.set(1);
  }

  onSearchChange(value: string): void {
    this.searchQuery.set(value);
    this.currentPage.set(1);
  }

  openCreateModal(): void {
    this.submitError.set(null);
    this.isSubmitting.set(false);
    this.programmeForm.reset({
      nom: '',
      localisation: '',
      latitude: null,
      longitude: null,
      superficieTotale: 0,
      titreFoncierRef: '',
      description: '',
      eauSomapep: false,
      electriciteEdm: false,
      voirieBitumee: false,
      avancement: 0,
    });
    this.isCreateModalOpen.set(true);
  }

  closeCreateModal(): void {
    if (this.isSubmitting()) return;
    this.isCreateModalOpen.set(false);
    this.submitError.set(null);
  }

  openEditModal(prog: Programme): void {
    this.programmeToEdit.set(prog);
    this.submitError.set(null);
    this.programmeForm.reset({
      nom: prog.nom ?? '',
      localisation: prog.localisation ?? '',
      latitude: prog.latitude ?? null,
      longitude: prog.longitude ?? null,
      superficieTotale: prog.superficieTotale ?? 0,
      titreFoncierRef: prog.titreFoncierRef ?? '',
      description: prog.description ?? '',
      eauSomapep: prog.eauSomapep ?? false,
      electriciteEdm: prog.electriciteEdm ?? false,
      voirieBitumee: prog.voirieBitumee ?? false,
      avancement: prog.avancement ?? 0,
    });
    this.isEditModalOpen.set(true);
  }

  closeEditModal(): void {
    if (this.isSubmitting()) return;
    this.isEditModalOpen.set(false);
    this.programmeToEdit.set(null);
    this.submitError.set(null);
  }

  saveEditedProgramme(): void {
    const prog = this.programmeToEdit();
    if (!prog) return;

    if (this.programmeForm.invalid) {
      this.programmeForm.markAllAsTouched();
      this.toast.warning('Formulaire incomplet', 'Veuillez corriger les champs obligatoires avant d’enregistrer.');
      return;
    }

    const value = this.programmeForm.getRawValue();
    this.isSubmitting.set(true);
    this.submitError.set(null);

    this.societeService.updateProgramme(prog.id, {
      nom: value.nom.trim(),
      localisation: value.localisation.trim(),
      latitude: value.latitude,
      longitude: value.longitude,
      titreFoncierRef: value.titreFoncierRef.trim(),
      superficieTotale: value.superficieTotale,
      description: value.description.trim(),
      eauSomapep: value.eauSomapep,
      electriciteEdm: value.electriciteEdm,
      voirieBitumee: value.voirieBitumee,
      avancement: value.avancement,
    }).subscribe({
      next: (response) => {
        this.isSubmitting.set(false);
        this.isEditModalOpen.set(false);
        this.programmeToEdit.set(null);
        this.societeService.getProgrammes().subscribe();
        this.toast.success(
          'Programme modifié',
          response.data
            ? `Les informations de « ${response.data.nom} » ont été mises à jour.`
            : 'Les informations du programme ont été mises à jour.',
        );
      },
      error: (error) => {
        this.isSubmitting.set(false);
        const message = this.apiErrorMessage(error, 'Impossible de modifier le programme pour le moment.');
        this.submitError.set(message);
        this.toast.error('Modification impossible', message);
      },
    });
  }

  /** Le programme est toujours créé en brouillon : la société le publie quand il est prêt. */
  creerProgramme(): void {
    this.submitError.set(null);
    if (this.programmeForm.invalid) {
      this.programmeForm.markAllAsTouched();
      this.toast.warning('Formulaire incomplet', 'Veuillez renseigner les champs obligatoires avant de continuer.');
      return;
    }

    const value = this.programmeForm.getRawValue();
    this.isSubmitting.set(true);

    this.societeService.createProgramme({
      nom: value.nom.trim(),
      localisation: value.localisation.trim(),
      latitude: value.latitude,
      longitude: value.longitude,
      titreFoncierRef: value.titreFoncierRef.trim(),
      superficieTotale: value.superficieTotale,
      lotsTotal: 0,
      eauSomapep: value.eauSomapep,
      electriciteEdm: value.electriciteEdm,
      voirieBitumee: value.voirieBitumee,
      avancement: value.avancement,
      description: value.description.trim(),
    }).subscribe({
      next: (created) => {
        this.isSubmitting.set(false);
        this.closeCreateModal();
        this.societeService.getProgrammes().subscribe();
        const createdId = created.data?.id;
        this.toast.success(
          'Programme créé en brouillon',
          `« ${value.nom.trim()} » n’est pas encore visible des acquéreurs. Créez ses lots dans le Studio, puis publiez-le quand il est prêt.`,
        );
        if (createdId) {
          this.router.navigate(['/societe/programmes', createdId, 'plan-masse']);
        }
      },
      error: (error) => {
        this.isSubmitting.set(false);
        const message = this.apiErrorMessage(error, 'Impossible d’enregistrer le programme pour le moment.');
        this.submitError.set(message);
        this.toast.error('Enregistrement impossible', message);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Publication
  // ---------------------------------------------------------------------------

  /** Programme dont on confirme la publication ou le retrait. */
  readonly programmeAPublier = signal<Programme | null>(null);
  readonly publicationEnCours = signal(false);

  readonly publicationTitre = computed(() =>
    this.programmeAPublier()?.statut === 'PUBLIE' ? 'Retirer ce programme de la publication ?' : 'Publier ce programme ?',
  );

  readonly publicationMessage = computed(() => {
    const prog = this.programmeAPublier();
    if (!prog) return '';
    if (prog.statut === 'PUBLIE') {
      return `« ${prog.nom} » repassera en brouillon : les acquéreurs ne le verront plus. Impossible s’il a déjà des lots réservés ou vendus.`;
    }
    const sansLots = prog.lotsTotal === 0 ? ' Attention : il n’a encore aucun lot.' : '';
    const base = `« ${prog.nom} » et ses ${prog.lotsTotal} lot(s) seront visibles des acquéreurs, qui pourront demander une visite et réserver.${sansLots}`;
    const controle = this.controlePublication();
    if (!controle) return `${base}\n\nVérification du plan en cours…`;
    if (!controle.resume) return `${base}\n\n✓ Plan vérifié : aucun problème détecté.`;
    const details = controle.details.map((d) => `• ${d}`).join('\n');
    return `${base}\n\n⚠ À vérifier : ${controle.resume}.\n${details}\n\nVous pouvez publier quand même, ou corriger d’abord dans le Studio plan de masse.`;
  });

  /** Points relevés sur le plan du programme à publier (null pendant le contrôle). */
  readonly controlePublication = signal<{ resume: string; details: string[] } | null>(null);

  demanderPublication(prog: Programme): void {
    this.controlePublication.set(null);
    this.programmeAPublier.set(prog);
    if (prog.statut === 'PUBLIE') return;
    forkJoin({
      lots: this.societeService.getLotsByProgramme(prog.id),
      plan: this.societeService.getPlanMasseByProgramme(prog.id),
    }).subscribe(({ lots, plan }) => {
      if (this.programmeAPublier()?.id !== prog.id) return;
      const problemes = verifierPlan(
        lots.map((l) => ({
          id: l.id,
          numero: l.designation,
          ilot: l.numeroIlot ?? '',
          superficie: l.superficieM2,
          prix: l.prixFcfa,
          points: lirePointsGeometrie(l.geometryJson),
        })),
        lireEchellePlan(plan?.plan),
      );
      this.controlePublication.set({
        resume: resumerProblemes(problemes),
        details: problemes.slice(0, 4).map((p) => p.message),
      });
    });
  }

  annulerPublication(): void {
    if (!this.publicationEnCours()) this.programmeAPublier.set(null);
  }

  confirmerPublication(): void {
    const prog = this.programmeAPublier();
    if (!prog || this.publicationEnCours()) return;
    const publier = prog.statut !== 'PUBLIE';
    this.publicationEnCours.set(true);
    this.societeService.changerPublication(prog.id, publier).subscribe({
      next: () => {
        this.publicationEnCours.set(false);
        this.programmeAPublier.set(null);
        if (publier) {
          this.toast.success('Programme publié', `« ${prog.nom} » est maintenant visible des acquéreurs.`);
        } else {
          this.toast.info('Programme en brouillon', `« ${prog.nom} » n’est plus visible des acquéreurs.`);
        }
      },
      error: (error) => {
        this.publicationEnCours.set(false);
        this.programmeAPublier.set(null);
        this.toast.error(
          publier ? 'Publication impossible' : 'Retrait impossible',
          this.apiErrorMessage(error, 'L’opération n’a pas pu aboutir.'),
        );
      },
    });
  }

  openPlanMasseStudio(prog: Programme): void {
    this.router.navigate(['/societe/programmes', prog.id, 'plan-masse']);
  }

  togglePlanMasse(prog: Programme): void {
    if (this.selectedProgrammeForPlan()?.id === prog.id) {
      this.selectedProgrammeForPlan.set(null);
      this.selectedProgrammeLots.set([]);
      return;
    }

    this.selectedProgrammeForPlan.set(prog);
    this.selectedProgrammeLots.set([]);
    this.societeService.getLotsByProgramme(prog.id).subscribe({
      next: (lots) => {
        this.selectedProgrammeLots.set(lots);
        this.toast.info('Aperçu du plan', `${lots.length} lot(s) chargé(s) depuis le backend.`);
      },
      error: (error) => this.toast.error('Erreur de chargement', this.apiErrorMessage(error, 'Impossible de charger les lots de ce programme.')),
    });
  }

  attachPlanMasseHint(): void {
    this.toast.info('Plan de masse', 'Le plan se construit dans le Studio Plan de masse.');
  }

  /**
   * Suppression possible pour tout programme, sauf si des lots sont réservés/vendus
   * ou si des réservations actives existent : le backend supprimerait tout en cascade.
   */
  requestDeleteProgramme(prog: Programme): void {
    this.isCheckingDelete.set(true);
    forkJoin({
      lots: this.societeService.getLotsByProgrammeStrict(prog.id),
      reservations: this.societeService.getReservations(),
    }).subscribe({
      next: ({ lots, reservations }) => {
        this.isCheckingDelete.set(false);
        const lotsEngages = lots.filter((l) => l.statut === 'RESERVE' || l.statut === 'VENDU').length;
        const reservationsActives = reservations.filter((r) => r.programmeNom === prog.nom && r.statut !== 'ANNULEE').length;
        if (lotsEngages > 0 || reservationsActives > 0) {
          const motifs = [
            lotsEngages ? `${lotsEngages} lot(s) réservé(s) ou vendu(s)` : '',
            reservationsActives ? `${reservationsActives} réservation(s) active(s)` : '',
          ].filter(Boolean).join(' et ');
          this.toast.warning('Suppression impossible', `« ${prog.nom} » comporte ${motifs}. Traitez ces dossiers avant de supprimer le programme.`);
          return;
        }
        this.deleteSummary.set({ nom: prog.nom, lots: lots.length });
        this.programmeToDeleteId.set(prog.id);
      },
      error: (error) => {
        this.isCheckingDelete.set(false);
        this.toast.error('Vérification impossible', this.apiErrorMessage(error, 'Impossible de vérifier le contenu du programme.'));
      },
    });
  }

  confirmDeleteProgramme(): void {
    const id = this.programmeToDeleteId();
    if (!id) return;

    this.isLoading.set(true);
    this.societeService.deleteProgramme(id).subscribe({
      next: () => {
        this.isLoading.set(false);
        this.programmeToDeleteId.set(null);
        this.deleteSummary.set(null);
        this.societeService.getProgrammes().subscribe();
        this.toast.success('Programme supprimé', 'Le programme a été retiré de votre catalogue.');
      },
      error: (error) => {
        this.isLoading.set(false);
        this.programmeToDeleteId.set(null);
        this.deleteSummary.set(null);
        this.toast.error('Suppression impossible', this.apiErrorMessage(error, 'Impossible de supprimer ce programme.'));
      },
    });
  }

  cancelDeleteProgramme(): void {
    this.programmeToDeleteId.set(null);
    this.deleteSummary.set(null);
  }

  handleLotAction(event: { lot: ParcelleLot; action: 'RESERVER' | 'TOGGLE_LITIGE' | 'VOIR' }): void {
    if (event.action === 'VOIR' && event.lot.programmeId) {
      this.router.navigate(['/societe/programmes', event.lot.programmeId, 'plan-masse']);
      return;
    }

    this.toast.info('Action disponible dans le Studio', 'La gestion graphique et métier des lots se fait désormais dans le Studio Plan de masse.');
  }

  getProgressionPercent(prog: Programme): number {
    return Math.max(0, Math.min(100, prog.avancement ?? 0));
  }

  private apiErrorMessage(error: unknown, fallback: string): string {
    const item = error as {
      error?: { message?: string; data?: { message?: string } };
      message?: string;
    };
    return item?.error?.message || item?.error?.data?.message || item?.message || fallback;
  }
}
