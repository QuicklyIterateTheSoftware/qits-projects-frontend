import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink, convertToParamMap } from '@angular/router';
import {
  QITS_REPOSITORIES,
  QITS_SCOPE,
  QitsAppLinks,
  QitsBadge,
  QitsCommitMessage,
  QitsRunReports,
} from '@qits/ui-components';
import type { QitsScope } from '@qits/ui-components';
import type {
  CommitBuildStatusDto,
  ReleaseArtifactDto,
  ReleaseArtifactsResponse,
  ReleasePhaseDto,
  ReleaseRequestCommitsResponse,
  ReleaseRequestDto,
} from '../api/dto';
import { ReleaseRequestsApi } from '../api/release-requests-api';
import { NotFound } from '../not-found/not-found';
import { Async } from '../ui/async';
import { Empty } from '../ui/empty';
import { NONE, formatInstant, formatRelativeTime, shortSha } from '../ui/format';
import { LOADING, failed, ready, type Loadable } from '../ui/loadable';
import { ReleaseConflict } from './release-conflict';
import { ReleaseDeployHold } from './release-deploy-hold';
import { ReleaseRequestChanges } from './release-request-changes';
import { ReleasePipelinePanel } from './release-pipeline-panel';
import { releaseArtifactLinks, type ReleaseArtifactLink } from './release-artifact-links';
import {
  RELEASE_REQUESTS_POLL_MS,
  hasReleased,
  isSettled,
  mergedShaLabel,
  releaseDetail,
  releasePriorityBadge,
  releaseStateBadge,
  unattendedBadge,
  UNATTENDED_TITLE,
  requestRef,
  supersedingRef,
} from './release-requests-model';
import { ReleaseSources } from './release-sources';
import { injectGithostApp } from '../ui/githost';

/** One artifact with the addresses this platform can actually spell for it. */
interface DrawnArtifact {
  readonly artifact: ReleaseArtifactDto;
  readonly links: readonly (ReleaseArtifactLink & { readonly href?: string })[];
}

/**
 * The QA phase states that mean its run has stopped moving — never `PENDING` or `RUNNING` — which is
 * when the run's reports, if it has any, are actually complete. Mirrors {@link
 * ReleasePipelinePanel}'s own `phaseTone`: `CANCELLED` and `UNKNOWN` are terminal in the same sense
 * `FAILED` is — nothing further is coming — even though neither is a verdict.
 */
const QA_TERMINAL_STATES: ReadonlySet<ReleasePhaseDto['state']> = new Set([
  'SUCCESS',
  'FAILED',
  'CANCELLED',
  'UNKNOWN',
]);

function isQaPhaseTerminal(state: ReleasePhaseDto['state'] | null): boolean {
  return state !== null && QA_TERMINAL_STATES.has(state);
}

/** What the QA-terminal effect last saw: the run it was about, and whether it had stopped moving. */
interface QaReloadState {
  readonly runId: string | null;
  readonly terminal: boolean;
}

/**
 * One release request, whole.
 *
 * <p><b>Why a page and not a taller row.</b> The two lists answer "what is happening" and are read
 * by scanning; three of the four things somebody wants once they have found their request — what is
 * actually in it, what it published, where the deployment of it got to — are each a request of their
 * own against a different service, and none of them can ride on a list that polls. Splitting them
 * off is what keeps the lists costing one read and lets this page cost four.
 *
 * <p><b>Every read here is asked once per answer that could change it, never once per tick.</b> The
 * request itself is polled while it is unsettled, exactly as the lists poll. The commits and the CI
 * verdicts are keyed on the fold: both are facts about the folded commit, so they change only when
 * the request re-folds onto a new sha and a new `mergedSha` is the whole trigger for either. The
 * artifacts are read once, as soon as a tag has been cut — before that the service answers an honest
 * "not released yet" and there is nothing to draw. That is both released states and not the word
 * `RELEASED`: the tag is still there once the request finalizes, and a panel that vanished at the
 * moment the release completed would be the one reading nobody would believe.
 *
 * <p><b>A released request is still open, and this page keeps polling it.</b> The tag is the middle
 * of the lifecycle: the publish run and the deployment are answered after it and the request is
 * finished only when the tag reaches `main`, so the poll runs until the row says `FINALIZED` rather
 * than stopping the moment a version appeared.
 *
 * <p><b>Why the verdicts are read here rather than by the panel that draws them.</b> The gates panel
 * is redrawn by every poll, and a component that fetched on its own would have to re-derive the
 * fold-keying this page already does — two answers to one question, one of which would eventually put
 * a request behind a six-second timer. The page owns the reads; the panel is handed what they said
 * and owns the two verbs.
 *
 * <p><b>The repository is resolved through the chrome</b>, the arm {@code
 * RepositoryReleaseRequestsPage} states at length: the address names a repository by NAME and every
 * API here is keyed by its row id, and the chrome's repository list is the one place that mapping is
 * already in memory. The two alternatives cost a git fetch and a 403 respectively.
 *
 * <p><b>Two addresses reach this page, and the project-scoped one is the project's own release.</b>
 * `/<project>/release-requests/<id>` carries no repository segment because the repository it is
 * about cannot be spelled as one: the project repository is in no component and in no archetype
 * category — it is the tree the components hang in — so every group segment invented for it would
 * say it was a service. At that address the page frames itself as the estate release it is, and the
 * gates are drawn above the fold rather than below it, because on the estate the outstanding
 * question is the approval and not which branches folded together. Nothing else differs: the
 * panels are the same panels, every read is keyed by the row id either arm resolves, and the two
 * addresses are one page because a release request is one thing.
 *
 * <p><b>Two tabs, and which one is open rides in `?tab=`, not in a trailing segment.</b> This is the
 * rule `app.routes.ts` states for the refining page, and every clause of it holds here with
 * "request" in place of "epic": a trailing segment would make a tab switch free — Angular reuses a
 * component across a parameter change — and it would make a *request* switch free too, which is the
 * bug and not the feature. On this page that bug has a name: a component kept alive across a
 * `:requestId` change draws the previous request's fold under the new request's approve button, and
 * an approval of the wrong fold is precisely what this page exists to prevent. Keeping the tab in
 * the query string leaves the path meaning "which request", makes a bare URL mean the overview by
 * simple absence, and keeps both tabs shareable links. The open file rides in `?path=` for a second
 * reason on top of that one: a path holds slashes, which is the grammar the git host's SPA uses
 * everywhere.
 *
 * <p><b>The two tabs share everything except scroll.</b> The request read, its poll and the gates
 * panel stay on this component and run on both — on a wrapper request the outstanding question is
 * still the approval, and a reader who opens Changes has not stopped being at the gate, they have
 * started reading it. What the tabs do not share is the viewport: the overview is a column of
 * `.panel` sections read by scrolling, and the two-pane diff wants the screen, so the changes body
 * owns its own scrolling and the overview keeps the page's.
 *
 * <p><b>An anchor whose href this platform cannot spell is dropped, never drawn dead.</b> That is the
 * established rule (see `repository-page.ts`): `QitsAppLinks.href` answers `undefined` both for an
 * application the platform serves nowhere and for a navigation tree that has not arrived, and a link
 * to nowhere is worse than a name. The same rule covers a pre-V13 release, whose `releasedSha` is
 * null: the tag link still works from the version and the commit link simply is not there.
 */
@Component({
  selector: 'app-release-request-detail-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Async,
    Empty,
    NgTemplateOutlet,
    NotFound,
    QitsBadge,
    QitsCommitMessage,
    QitsRunReports,
    ReleaseConflict,
    ReleaseDeployHold,
    ReleasePipelinePanel,
    ReleaseRequestChanges,
    ReleaseSources,
    RouterLink,
  ],
  template: `
    @if (chromeFailed()) {
      <p class="state">
        The platform navigation is unavailable, so this repository cannot be identified.
      </p>
    } @else if (chromePending()) {
      <p class="state">Loading the repositories…</p>
    } @else if (!repoId()) {
      <app-not-found />
    } @else {
      <p class="back">
        <a [routerLink]="['..']">← Release requests</a>
      </p>

      <app-async
        [state]="request()"
        loadingLabel="Loading the release request"
        errorLabel="Could not load the release request"
        (retry)="reload()"
      />

      @if (row(); as request) {
        @let badge = stateBadge(request);
        <header class="head">
          <qits-badge [label]="badge.label" [tone]="badge.tone" />
          @if (priorityBadge(request.priority); as priority) {
            <span class="priority" [title]="priorityTitle">
              <qits-badge [label]="priority.label" [tone]="priority.tone" />
            </span>
          }
          @if (unattended(request); as alone) {
            <span class="unattended" [title]="unattendedTitle">
              <qits-badge [label]="alone.label" [tone]="alone.tone" />
            </span>
          }
          <h1>{{ request.summary }}</h1>
          <code class="ref request-id">{{ ref(request) }}</code>
          @if (watching()) {
            <span class="watching" role="status">Watching for changes…</span>
          }
        </header>

        @if (wrapper()) {
          <p class="estate">
            This is the project's own estate release. What it releases is the project repository —
            the declaration of which commit of every component this project is made of — rather than
            a version of any one of them.
          </p>

          <!-- On the estate the outstanding question is the approval, so it is asked first. -->
          <ng-container [ngTemplateOutlet]="gatesSection" />
        }

        @if (obsolete(request)) {
          <p class="superseded" role="status">
            A later release request for this repository took this one over before it finished, so
            nothing here is waiting on anybody and nothing on it can be changed.
            @if (supersedingId(request); as replacement) {
              <a class="successor" [routerLink]="['..', replacement]">
                Open the request that superseded it
              </a>
            }
          </p>
        }

        <!--
          The tab strip. Both links address the path this page is already at and change only
          ?tab=, merging the rest of the query string so the open file survives a switch away and
          back. "Overview" is named explicitly and is also what an address with no ?tab= at all
          means, by simple absence.
        -->
        <nav class="tabs" aria-label="Release request views">
          <a
            class="tab"
            [class.current]="tab() !== 'changes'"
            [routerLink]="[]"
            [queryParams]="{ tab: 'overview' }"
            queryParamsHandling="merge"
            >Overview</a
          >
          <a
            class="tab"
            [class.current]="tab() === 'changes'"
            [routerLink]="[]"
            [queryParams]="{ tab: 'changes' }"
            queryParamsHandling="merge"
            >Changes</a
          >
        </nav>

        @if (tab() === 'changes') {
          <!--
            The approval keeps running on this tab. A reader who opened Changes has not stopped
            being at the gate, they have started reading it — so on a repository request, whose
            gates sit below the fold in the overview, they are drawn above the panes here rather
            than below a pane that scrolls on its own. On the estate they are already above.
          -->
          @if (!wrapper()) {
            <ng-container [ngTemplateOutlet]="gatesSection" />
          }

          <app-release-request-changes [request]="request" />
        } @else {
          <app-release-sources [request]="request" editable (changed)="prioritised($event)" />

          <div class="facts">
            <span class="fact">
              folded onto
              <span class="ref">{{ request.backingBranch }}</span>
            </span>
            <span class="fact">
              merged
              <span class="ref" [title]="foldTitle(request)">{{ mergedSha(request) }}</span>
            </span>
            <span class="fact">asked by {{ request.requester || none }}</span>
            @if (request.gateTicketId) {
              <a
                class="fact ticket"
                [routerLink]="['/', addressed().project, 'work']"
                [queryParams]="{ archetype: 'ticket' }"
              >
                a bug ticket was filed for this failure
              </a>
            }
            <span class="fact" [title]="instant(request.createdAt)">
              asked {{ ago(request.createdAt) }}
            </span>
            <span class="fact" [title]="instant(request.updatedAt)">
              last change {{ ago(request.updatedAt) }}
            </span>
          </div>

          @if (detail(request); as sentence) {
            <p class="detail">{{ sentence }}</p>
          }

          @if (!wrapper()) {
            <ng-container [ngTemplateOutlet]="gatesSection" />
          }

          <!--
            The QA run's reports, keyed on the pipeline's own QA phase — never the DEPLOY phase,
            whose runId names a deployment request in a different service entirely. qaRunId is a
            computed signal of a primitive id, not of the phase object, which is what keeps the
            6-second poll from handing the area a "changed" input every tick: the area itself reads
            again only when the id it was bound to actually changes.
          -->
          <section class="panel reports">
            <h2>Reports</h2>
            @if (qaRunId(); as runId) {
              <qits-run-reports [runId]="runId" />
            } @else {
              <app-empty message="No QA run yet" />
            }
          </section>

          <app-release-conflict [request]="request" />

          @if (released(request)) {
            <section class="panel released">
              <h2>{{ request.state === 'FINALIZED' ? 'Released and finalized' : 'Released' }}</h2>
              <p class="lead">
                <span class="version">{{ request.version || none }}</span>
                <span class="on-main">{{ mainState(request) }}</span>
              </p>
              <ul class="links">
                @if (tagHref(); as href) {
                  <li><a [href]="href">View the tag in Code</a></li>
                }
                @if (releasedCommitHref(); as href) {
                  <li>
                    <a [href]="href">
                      The released commit
                      <span class="ref">{{ short(request.releasedSha) }}</span>
                    </a>
                  </li>
                }
                @if (deploymentHref(); as href) {
                  <li><a [href]="href">The deployment of this release</a></li>
                }
                @if (trainHref(); as href) {
                  <li><a [href]="href">The release train of this version</a></li>
                }
              </ul>
            </section>
          }

          <section class="panel">
            <h2>What this release folds in</h2>
            <app-async
              [state]="commits()"
              loadingLabel="Loading the commits"
              errorLabel="Could not load the commits"
              (retry)="reloadCommits()"
            />
            @if (foldedIn(); as fold) {
              @if (fold.commits.length === 0) {
                <app-empty [message]="fold.detail || 'Nothing was folded in.'" />
              } @else {
                <ul class="commits">
                  @for (commit of fold.commits; track commit.hash) {
                    <li class="commit">
                      <span class="ref" [title]="commit.hash">{{ commit.shortHash }}</span>
                      <span class="message"
                        ><qits-commit-message
                          [message]="commit.message"
                          [project]="addressed().project"
                      /></span>
                      <span class="author">{{ commit.author }}</span>
                      <span class="when" [title]="instant(commit.date)">{{
                        ago(commit.date)
                      }}</span>
                    </li>
                  }
                </ul>
              }
            }
          </section>

          @if (released(request)) {
            <section class="panel">
              <h2>What it published</h2>
              <app-async
                [state]="artifacts()"
                loadingLabel="Loading the artifacts"
                errorLabel="Could not load the artifacts"
                (retry)="reloadArtifacts()"
              />
              @if (published(); as published) {
                @if (published.detail) {
                  <p class="detail">{{ published.detail }}</p>
                }
                @if (drawnArtifacts().length === 0) {
                  @if (!published.detail) {
                    <app-empty message="This repository publishes nothing of its own." />
                  }
                } @else {
                  <ul class="artifacts">
                    @for (drawn of drawnArtifacts(); track drawn.artifact.name) {
                      <li class="artifact">
                        <span class="kind">{{ drawn.artifact.type }}</span>
                        @for (link of drawn.links; track link.label) {
                          @if (link.href) {
                            <a [href]="link.href">{{ link.label }}</a>
                          } @else {
                            <span class="unlinked">{{ link.label }}</span>
                          }
                        }
                        <span class="ref">{{ drawn.artifact.version }}</span>
                      </li>
                    }
                  </ul>
                }
              }
            </section>
          }
        }

        <!--
          Declared once and placed three times: the gates are the same gates wherever they are
          drawn, and only their position says which question this page is about. Copies of the panel
          would be as many places to change the approval affordance.
        -->
        <ng-template #gatesSection>
          <!--
            Whether the deploy waits for a person (qits-2268) is a gate of its own kind, so it is
            drawn with the gates wherever they are: switched before the release, and said out loud
            with a link to the deployment request while a released deploy is held.
          -->
          <app-release-deploy-hold
            [request]="request"
            [project]="addressed().project"
            (changed)="decided($event)"
          />
          <app-async
            [state]="gates()"
            loadingLabel="Loading the gates"
            errorLabel="Could not load the CI verdicts"
            (retry)="reloadGates()"
          />
          @if (verdicts(); as verdicts) {
            <app-release-pipeline-panel
              [request]="request"
              [builds]="verdicts"
              (decided)="decided($event)"
            />
          }
        </ng-template>
      }
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .back {
      margin: 0 0 0.75rem;
    }
    .head {
      display: flex;
      align-items: baseline;
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    h1 {
      flex: 1;
      min-width: 12rem;
      margin: 0;
      font-size: 1.25rem;
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    h2 {
      margin: 0 0 0.4rem;
      font-size: 0.95rem;
      font-weight: 600;
    }
    .priority {
      display: inline-flex;
    }
    .unattended {
      display: inline-flex;
    }
    .ticket {
      color: #b45309;
      text-decoration: underline;
    }
    .watching {
      font-size: 0.8rem;
      color: #6b7280;
      white-space: nowrap;
    }
    .state {
      margin: 0.15rem 0;
      color: #6b7280;
    }
    .tabs {
      display: flex;
      gap: 0.25rem;
      margin: 0.6rem 0 0;
      border-bottom: 1px solid #e5e7eb;
    }
    .tab {
      padding: 0.3rem 0.7rem;
      border-bottom: 2px solid transparent;
      color: #4b5563;
      font-size: 0.85rem;
      text-decoration: none;
    }
    .tab:hover {
      color: #111827;
    }
    .tab.current {
      border-bottom-color: #1d4ed8;
      color: #111827;
      font-weight: 600;
    }
    .facts {
      display: flex;
      align-items: baseline;
      gap: 0.5rem 0.9rem;
      flex-wrap: wrap;
      margin-top: 0.35rem;
      font-size: 0.8rem;
      color: #6b7280;
    }
    .fact {
      display: inline-flex;
      align-items: baseline;
      gap: 0.25rem;
    }
    .ref {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      overflow-wrap: anywhere;
    }
    .request-id {
      font-size: 0.85rem;
      color: #6b7280;
    }
    .detail {
      margin: 0.35rem 0 0;
      font-size: 0.85rem;
      color: #374151;
      overflow-wrap: anywhere;
    }
    .estate {
      margin: 0.35rem 0 0;
      font-size: 0.85rem;
      color: #374151;
      overflow-wrap: anywhere;
    }
    .superseded {
      margin: 0.5rem 0 0;
      border-radius: 0.3rem;
      border: 1px solid #e5e7eb;
      background: #f9fafb;
      padding: 0.35rem 0.5rem;
      font-size: 0.85rem;
      color: #374151;
      overflow-wrap: anywhere;
    }
    .successor {
      color: #1d4ed8;
    }
    .successor:hover {
      text-decoration: underline;
    }
    .panel {
      margin-top: 0.9rem;
      border: 1px solid #e5e7eb;
      border-radius: 0.4rem;
      background: #fff;
      padding: 0.6rem 0.75rem;
    }
    .released .lead {
      display: flex;
      align-items: baseline;
      gap: 0.5rem;
      flex-wrap: wrap;
      margin: 0 0 0.35rem;
    }
    .version {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-weight: 600;
      color: #111827;
    }
    .on-main {
      font-size: 0.8rem;
      font-style: italic;
      color: #6b7280;
    }
    .links,
    .commits,
    .artifacts {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }
    .links a {
      color: #1d4ed8;
    }
    .links a:hover,
    .artifact a:hover {
      text-decoration: underline;
    }
    .commit,
    .artifact {
      display: flex;
      align-items: baseline;
      gap: 0.5rem;
      flex-wrap: wrap;
      font-size: 0.85rem;
    }
    .commit .message {
      flex: 1;
      min-width: 12rem;
      color: #111827;
      overflow-wrap: anywhere;
    }
    .commit .author,
    .commit .when {
      color: #6b7280;
      font-size: 0.8rem;
      white-space: nowrap;
    }
    .artifact .kind {
      border: 1px solid #e5e7eb;
      border-radius: 0.25rem;
      padding: 0.05rem 0.35rem;
      font-size: 0.75rem;
      color: #6b7280;
      background: #f9fafb;
    }
    .artifact a {
      color: #1d4ed8;
      overflow-wrap: anywhere;
    }
    .artifact .unlinked,
    .artifact .ref {
      color: #6b7280;
    }
  `,
})
export class ReleaseRequestDetailPage {
  private readonly api = inject(ReleaseRequestsApi);

  private readonly appLinks = inject(QitsAppLinks);
  /** The git host's application name, found by its host `githost` (qits-3133). */
  private readonly githostApp = injectGithostApp();

  /** Optional exactly as the shared layout has it: an application always has one, a spec need not. */
  private readonly source = inject(QITS_REPOSITORIES, { optional: true });

  /** What the address says is on screen — never the route parameters, which is the platform rule. */
  private readonly scope = inject(QITS_SCOPE).scope;

  private readonly route = inject(ActivatedRoute);

  private readonly params = toSignal(this.route.paramMap, {
    initialValue: convertToParamMap({}),
  });

  private readonly query = toSignal(this.route.queryParamMap, {
    initialValue: convertToParamMap({}),
  });

  /**
   * Which tab is open. Anything that is not `changes` — including the absent parameter a bare URL
   * has — is the overview, because "no tab pinned" and "the overview" are the same screen and a
   * word this page does not know is not worth a third one.
   */
  protected readonly tab = computed(() => this.query().get('tab') ?? 'overview');

  protected readonly none = NONE;
  protected readonly stateBadge = releaseStateBadge;
  protected readonly priorityBadge = releasePriorityBadge;

  /** Nobody is waiting on this one and it has stopped; see the model for when that is drawn. */
  protected readonly unattended = unattendedBadge;
  protected readonly unattendedTitle = UNATTENDED_TITLE;
  protected readonly detail = releaseDetail;
  protected readonly mergedSha = mergedShaLabel;

  /**
   * What the request's own priority badge means, said once on hover: it is the maximum of the
   * branches below it — which is why it can rise when one of them is escalated and never falls on
   * its own — and it reorders nothing yet.
   */
  protected readonly priorityTitle =
    'The highest priority among this request’s branches. Nothing is reordered by it yet.';
  protected readonly ago = (iso: string) => formatRelativeTime(iso);
  protected readonly instant = formatInstant;
  protected readonly short = (sha: string | null) => (sha ? shortSha(sha) : NONE);

  /**
   * The address, with this route's own segments standing in until the scope settles — the same
   * fallback its list does, and for the same reason: the middle segment is a component now, so
   * `parseScope` names no repository until the chrome's list has proved the word.
   */
  protected readonly addressed = computed<QitsScope>(() => {
    const scope = this.scope();
    if (scope.repository) {
      return scope;
    }
    const params = this.params();
    return {
      project: params.get('project') ?? scope.project,
      group: params.get('group') ?? undefined,
      repository: params.get('repository') ?? undefined,
    };
  });

  protected readonly repository = computed(() => this.addressed().repository ?? '');

  /** The chrome will never answer — a broken platform, distinct from a name it does not hold. */
  protected readonly chromeFailed = computed(() => this.source?.failed() ?? false);

  /** Still waiting for the one list this page needs to turn a name into an id. */
  protected readonly chromePending = computed(
    () => !!this.source && !this.chromeFailed() && this.source.repositories() === undefined,
  );

  /**
   * The row id every API here is keyed by, or empty for a request this project cannot place.
   *
   * <p><b>Two arms, because there are two addresses, and neither is a fallback for the other.</b>
   * `/<project>/<group>/<repository>/release-requests/<id>` names a repository by NAME, and the arm
   * that resolves it against the chrome's list is the one {@code RepositoryReleaseRequestsPage}
   * states at length. `/<project>/release-requests/<id>` names no repository at all, and that is not
   * an omission: it is the project's own address, and a release request asked at it is by
   * construction about the project's estate — the project repository, which holds every component as
   * a submodule. So the second arm reads the chrome's `wrapperRepositoryId`, which arrives from the
   * very same read the first arm resolves names against.
   *
   * <p>Both arms wait for that read: an id guessed before the list has arrived would be a page
   * drawing the ordinary not-found for half a second on every load. A chrome that has answered and
   * names no wrapper leaves this empty, and the project-scoped address is then the 404 it is — a
   * project with no project repository has no estate to release.
   */
  protected readonly repoId = computed(() => {
    const rows = this.source?.repositories();
    if (!rows) return '';
    const name = this.repository();
    if (!name) return this.source?.wrapperRepositoryId() ?? '';
    return rows.find((row) => row.name === name)?.id ?? '';
  });

  /**
   * Whether what is being released is the project itself.
   *
   * <p>True of the project-scoped address by construction, and true of the five-segment one too
   * where it happens to name the wrapper — this is a fact about the repository, not about the URL
   * that reached it, so the page says the same thing whichever door it was opened by.
   */
  protected readonly wrapper = computed(() => {
    const repoId = this.repoId();
    return !!repoId && repoId === this.source?.wrapperRepositoryId();
  });

  private readonly requestId = computed(() => this.params().get('requestId') ?? '');

  protected readonly request = signal<Loadable<ReleaseRequestDto>>(LOADING);

  protected readonly commits = signal<Loadable<ReleaseRequestCommitsResponse>>(LOADING);

  protected readonly artifacts = signal<Loadable<ReleaseArtifactsResponse>>(LOADING);

  /**
   * The CI verdicts for the fold — the build half of what is holding this request, read here because
   * the page owns every read and keyed on the fold exactly as the commits are.
   */
  protected readonly gates = signal<Loadable<readonly CommitBuildStatusDto[]>>(LOADING);

  /** The request once there is one — the template's `@if` subject, so waiting draws no panels. */
  protected readonly row = computed(() => {
    const state = this.request();
    return state.kind === 'ready' ? state.value : null;
  });

  protected readonly foldedIn = computed(() => {
    const state = this.commits();
    return state.kind === 'ready' ? state.value : null;
  });

  protected readonly verdicts = computed(() => {
    const state = this.gates();
    return state.kind === 'ready' ? state.value : null;
  });

  protected readonly published = computed(() => {
    const state = this.artifacts();
    return state.kind === 'ready' ? state.value : null;
  });

  /**
   * The pipeline's QA phase, by NAME rather than by position. `ReleasePhaseDto.runId` names a
   * qits-ci run for `QA` and `PUBLISH` but a deployment request for `DEPLOY` — a fact the DTO itself
   * documents — so a phase found any other way risks handing `<qits-run-reports>` an id from the
   * wrong service entirely.
   */
  protected readonly qaPhase = computed<ReleasePhaseDto | null>(
    () => this.row()?.pipeline?.phases.find((phase) => phase.phase === 'QA') ?? null,
  );

  /**
   * The QA run's id, held as a signal of its own rather than read off {@link qaPhase} in the
   * template.
   *
   * <p>The six-second poll replaces the whole request, so every object reached off {@link row} —
   * {@link qaPhase} included — gets a new reference on every tick whether or not anything in it
   * actually changed. A `computed` that answered with the phase object would therefore hand
   * `<qits-run-reports>` a "new" `runId` input every tick by reference alone. Shedding that down to
   * the bare string is what a `computed` can do that nothing upstream can: two ticks that answer the
   * same QA run id produce the *same* primitive, so this signal does not change and the bound input
   * does not either — which is what the area's own "reads when `runId` changes, and only then" rule
   * needs to actually hold here.
   */
  protected readonly qaRunId = computed<string | null>(() => this.qaPhase()?.runId ?? null);

  /** The mounted report area, so the QA phase turning terminal can tell it to read again. */
  private readonly reportsArea = viewChild(QitsRunReports);

  /** Still moving, so the timer is armed. Said out loud, because it costs requests. */
  protected readonly watching = computed(() => {
    const request = this.row();
    return !!request && !isSettled(request);
  });

  /**
   * The released tag, in the code browser. Composed from the VERSION rather than from the sha,
   * because a tag is what a release is — so this link works on a release made before the service
   * recorded the sha at all.
   */
  protected readonly tagHref = computed(() => {
    const version = this.row()?.version;
    return version
      ? this.appLinks.href(
          this.githostApp(),
          `tags/${encodeURIComponent(version)}`,
          this.addressed(),
        )
      : undefined;
  });

  /** The commit the tag points at. Absent on a pre-V13 release, and then simply not drawn. */
  protected readonly releasedCommitHref = computed(() => {
    const sha = this.row()?.releasedSha;
    return sha
      ? this.appLinks.href(this.githostApp(), `commit/${encodeURIComponent(sha)}`, this.addressed())
      : undefined;
  });

  /**
   * The deployment request this release produced, in qits-deployments — offered **only** where the
   * released tree declares a deployment, because a library has no deployment to look at and a link
   * to one would be a promise this platform cannot keep.
   *
   * <p><b>The scope is the PROJECT alone, and that is not a simplification.</b> qits-deployments
   * serves `deployment-requests/by-release/:repoId/:version` under its bare and its per-project
   * addresses and under no repository-scoped one, so spelling the group and the repository into it
   * would compose a URL that 404s. The repository is already in the path, by id.
   */
  protected readonly deploymentHref = computed(() => {
    const request = this.row();
    const published = this.published();
    if (!request?.version || !published?.deployable) {
      return undefined;
    }
    return this.appLinks.href(
      'qits-deployments',
      `deployment-requests/by-release/${encodeURIComponent(request.repoId)}/` +
        `${encodeURIComponent(request.version)}`,
      { project: this.addressed().project },
    );
  });

  /**
   * The release train this version opened, in qits-platform-maintenance — what followed the release
   * *outwards*: which repositories pin this version, which of them were bumped for it, and how far
   * the wave got.
   *
   * <p>Offered for every released version, unlike the deployment link: a library that deploys
   * nothing is precisely the case a train is *most* about, because a library's whole effect on the
   * platform is the hops its release opens.
   *
   * <p><b>It is addressed by repository NAME</b>, not by the row id every route in this application
   * is keyed on. qits-platform-maintenance inventories the catalog by name — its own repository
   * pages are `repositories/<name>` — so the name is the coordinate the two services share, and a
   * release request carries it. A request from before the service recorded one has no address here
   * and gets no anchor.
   *
   * <p><b>The scope is the PROJECT alone</b>, the same shape and the same reason as the deployment
   * link: that application serves its addresses bare and under a project slug and under no
   * repository-scoped one, so spelling the group and the repository into it would compose a URL that
   * 404s.
   */
  protected readonly trainHref = computed(() => {
    const request = this.row();
    if (!request?.version || !hasReleased(request) || !request.repoName) {
      return undefined;
    }
    return this.appLinks.href(
      'qits-platform-maintenance',
      `trains/by-release/${encodeURIComponent(request.repoName)}/` +
        `${encodeURIComponent(request.version)}`,
      { project: this.addressed().project },
    );
  });

  /** Each published artifact with the addresses this platform can spell, and no dead anchors. */
  protected readonly drawnArtifacts = computed<readonly DrawnArtifact[]>(() => {
    const scope = this.addressed();
    return (this.published()?.artifacts ?? []).map((artifact) => ({
      artifact,
      links: releaseArtifactLinks(artifact).map((link) => ({
        ...link,
        // A wire path is served at the application's root; scoping it would address nothing.
        href:
          link.app && link.path
            ? this.appLinks.href(link.app, link.path, link.wire ? undefined : scope)
            : undefined,
      })),
    }));
  });

  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Which read is current, so a slow answer for a request left behind is dropped. */
  private reading = '';

  /** The fold the commits on screen are about, so a poll that changed nothing costs no read. */
  private loadedFold: string | null = null;

  /**
   * The fold the verdicts on screen are about — the same key as the commits and for the same reason,
   * kept apart from it so a failed read of one is retried without re-reading the other.
   */
  private loadedGates: string | null = null;

  /** Whether the artifacts have been asked for, so a settled request asks exactly once. */
  private loadedArtifacts = false;

  /**
   * Undefined until the first QA phase is seen at all, which is deliberate — a QA run that is
   * already terminal on the page's very first answer must not trigger a second read on top of the
   * one `<qits-run-reports>` makes for itself the moment `runId` is first bound.
   */
  private qaReloadTracking: QaReloadState | undefined;

  protected foldTitle(request: ReleaseRequestDto): string {
    const sha = request.mergedSha;
    return sha
      ? `${sha} — the fold of this request's sources onto ${request.backingBranch}`
      : `Nothing has been folded onto ${request.backingBranch} yet`;
  }

  /**
   * Where a released request stands against `main` — the gap the whole flow is arranged around, and
   * the gap the request stays **open** across. The tag is cut first and merged once everything the
   * release promised has happened, which is the moment the request finalizes.
   */
  protected mainState(request: ReleaseRequestDto): string {
    return request.mergedToMainAt ? 'on main' : 'not on main yet';
  }

  /**
   * Whether a tag has been cut, which is what the release panels are about — both released states,
   * for the reason the model states: a panel keyed on `RELEASED` alone would take the version, the
   * artifacts and the tag link away at the moment the release actually completed.
   */
  protected readonly released = hasReleased;

  /** A request a later one took over. The page says so rather than leaving a reader to wonder. */
  protected obsolete(request: ReleaseRequestDto): boolean {
    return request.state === 'OBSOLETE';
  }

  /**
   * The request that superseded this one, or nothing — a service build older than the field says
   * nothing, and the sentence stands without the link rather than pointing at an address built from
   * an empty id.
   */
  protected supersedingId(request: ReleaseRequestDto): string | null {
    return supersedingRef(request);
  }

  /** The logical id the header names the request by. */
  protected readonly ref = requestRef;

  constructor() {
    effect(() => {
      const repoId = this.repoId();
      const requestId = this.requestId();
      untracked(() => {
        this.cancelTimer();
        this.loadedFold = null;
        this.loadedGates = null;
        this.loadedArtifacts = false;
        this.commits.set(LOADING);
        this.gates.set(LOADING);
        this.artifacts.set(LOADING);
        this.qaReloadTracking = undefined;
        if (!repoId || !requestId) {
          this.request.set(LOADING);
          return;
        }
        void this.load(repoId, requestId, false);
      });
    });

    /**
     * Tell the mounted report area to read again the one time the QA run it is showing actually
     * finishes — never per poll tick, and never merely because the page's first answer already
     * found it terminal (the area's own bind-time read covers that case).
     *
     * <p>Runs on every change to {@link qaPhase}, which is every poll tick regardless of whether the
     * phase changed: the request is replaced whole every six seconds, so the phase object found in
     * it is a new reference each time even when nothing about it differs. The guard inside
     * {@link trackQaTerminal} is what turns that into "once", not this effect.
     */
    effect(() => {
      const phase = this.qaPhase();
      const runId = phase?.runId ?? null;
      const state = phase?.state ?? null;
      untracked(() => this.trackQaTerminal(runId, state));
    });

    inject(DestroyRef).onDestroy(() => this.cancelTimer());
  }

  /**
   * Call {@link QitsRunReports.reload} exactly once per QA run, the moment that run's `state` is
   * first seen terminal — and never for a run whose very first sighting already was terminal, which
   * `<qits-run-reports>` has already read once for itself by binding `runId`.
   */
  private trackQaTerminal(runId: string | null, state: ReleasePhaseDto['state'] | null): void {
    const previous = this.qaReloadTracking;
    const sameRun = !!previous && previous.runId === runId;
    const wasTerminal = sameRun && previous.terminal;
    const terminal = isQaPhaseTerminal(state);
    this.qaReloadTracking = { runId, terminal };
    if (sameRun && !wasTerminal && terminal) {
      this.reportsArea()?.reload();
    }
  }

  protected reload(): void {
    const repoId = this.repoId();
    const requestId = this.requestId();
    if (!repoId || !requestId) return;
    this.cancelTimer();
    void this.load(repoId, requestId, this.row() !== null);
  }

  /**
   * The request as the service answered a change to one of its branches' priorities.
   *
   * <p>The answer replaces the row rather than triggering a re-read, exactly as the withdraw does on
   * the lists: the whole request came back, so asking again would be a second round trip for bytes
   * already held. Nothing else on the page is stale — a priority does not move the fold, so the
   * commits are the same commits and are deliberately not asked for again.
   */
  protected prioritised(request: ReleaseRequestDto): void {
    this.request.set(ready(request));
  }

  /**
   * The request as the service answered an approval or a decline — the same row replacement, and
   * deliberately the same one.
   *
   * <p>The whole request comes back with its approval fields already re-derived at the fold, so a
   * re-read would be a second round trip for bytes the page is holding. Nothing else on screen is
   * stale either: a decision does not move the fold, so the commits and the verdicts are the same
   * commits and the same verdicts and are not asked for again. What *may* move is the state — an
   * approval of a fold whose build is already green releases on the click — and the poll the state
   * change re-arms is what follows that outwards.
   *
   * <p>A deploy-hold switch (qits-2268) answers the same way and is taken the same way: it moves
   * neither the fold nor the state, only the three hold fields on the row.
   */
  protected decided(request: ReleaseRequestDto): void {
    this.request.set(ready(request));
  }

  /** The reader asking again for a fold whose read failed — the same read the answer triggers. */
  protected reloadCommits(): void {
    const request = this.row();
    if (!request) return;
    this.loadedFold = null;
    void this.loadCommits(this.repoId(), request);
  }

  /** The reader asking again for the verdicts of the fold on screen, the read having failed. */
  protected reloadGates(): void {
    const request = this.row();
    if (!request) return;
    this.loadedGates = null;
    void this.loadGates(this.repoId(), request);
  }

  protected reloadArtifacts(): void {
    const request = this.row();
    if (!request) return;
    this.loadedArtifacts = false;
    void this.loadArtifacts(this.repoId(), request);
  }

  /**
   * @param quiet keep whatever is on screen while the read is in flight. Every read but the first is
   *     quiet: a timer tick that blanked the page would make it flicker for as long as the request
   *     was still moving, which is exactly when a reader is looking.
   */
  private async load(repoId: string, requestId: string, quiet: boolean): Promise<void> {
    const key = `${repoId}/${requestId}`;
    this.reading = key;
    if (!quiet) {
      this.request.set(LOADING);
    }
    try {
      const answer = await this.api.get(repoId, requestId);
      if (this.reading !== key) return;
      this.request.set(ready(answer));
      await this.loadCommits(repoId, answer);
      await this.loadGates(repoId, answer);
      await this.loadArtifacts(repoId, answer);
    } catch (error) {
      if (this.reading !== key) return;
      this.request.set(failed(error));
    } finally {
      if (this.reading === key) {
        this.schedule();
      }
    }
  }

  /**
   * The commits, once per distinct fold. A request with no fold yet is still asked, because the
   * service answers that shape with the sentence that explains it rather than with an error.
   */
  private async loadCommits(repoId: string, request: ReleaseRequestDto): Promise<void> {
    const fold = request.mergedSha ?? '';
    if (this.loadedFold === fold) {
      return;
    }
    this.loadedFold = fold;
    try {
      const answer = await this.api.commits(repoId, request.id);
      if (this.loadedFold !== fold) return;
      this.commits.set(ready(answer));
    } catch (error) {
      if (this.loadedFold !== fold) return;
      this.commits.set(failed(error));
    }
  }

  /**
   * The CI verdicts, once per distinct fold — the same key as the commits, because a verdict is a
   * fact about a commit and the route is addressed by one.
   *
   * <p><b>A request with no fold is not asked at all</b>, and this is the one place the two reads
   * differ: the commits route takes the request and answers a sentence explaining why there are none,
   * while this one takes a *commit hash* there is nothing to put in. An empty list is the honest
   * answer and the panel draws it as "no verdict yet", which is exactly true of a fold that does not
   * exist yet.
   */
  private async loadGates(repoId: string, request: ReleaseRequestDto): Promise<void> {
    const fold = request.mergedSha ?? '';
    if (this.loadedGates === fold) {
      return;
    }
    this.loadedGates = fold;
    if (!fold) {
      this.gates.set(ready([]));
      return;
    }
    try {
      const answer = await this.api.builds(repoId, fold);
      if (this.loadedGates !== fold) return;
      this.gates.set(ready(answer));
    } catch (error) {
      if (this.loadedGates !== fold) return;
      this.gates.set(failed(error));
    }
  }

  /** The artifacts, once, and only once a tag has been cut — released or finalized. */
  private async loadArtifacts(repoId: string, request: ReleaseRequestDto): Promise<void> {
    if (this.loadedArtifacts || !hasReleased(request)) {
      return;
    }
    this.loadedArtifacts = true;
    try {
      this.artifacts.set(ready(await this.api.artifacts(repoId, request.id)));
    } catch (error) {
      this.artifacts.set(failed(error));
    }
  }

  /** Arm the next read, but only while the request can still change by itself. */
  private schedule(): void {
    this.cancelTimer();
    if (!this.watching()) return;
    const repoId = this.repoId();
    const requestId = this.requestId();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.load(repoId, requestId, true);
    }, RELEASE_REQUESTS_POLL_MS);
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
