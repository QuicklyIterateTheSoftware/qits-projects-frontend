import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { QITS_API_BASE } from './api-base';
import type {
  AutomationRunResponse,
  CommitBuildStatusDto,
  CommitFileDiffDto,
  ListCommitBuildsResponse,
  ReleaseRequestChangesResponse,
  ReleaseArtifactsResponse,
  ReleasePipelinePhase,
  ReleaseRequestCommitsResponse,
  ReleaseRequestDto,
  ReleaseRequestResponse,
  ReleaseRequestsResponse,
  SubmoduleChangesDto,
} from './dto';

/**
 * The release-request surface: a repository's asks, a project's, and the verbs a person has over
 * them.
 *
 * <p><b>Read, withdraw, and re-declare what a branch is worth — and nothing else.</b> The other
 * route on that controller is the `POST` that *creates* a request, and it is deliberately absent
 * here: a release is asked for by pushing a branch and calling qits-workspaces' release door, which
 * is what mints the request. A create button on this page would be a second way in that skips the
 * branch the door resolves, so this SPA reads the record, can call one ask off, and can change the
 * priority of a branch already on it — the things a person looking at the list actually needs.
 *
 * <p><b>The derived reads are separate calls on purpose.</b> `commits` reaches the repository's git
 * mirror, `artifacts` reaches the git host and `builds` is addressed by commit rather than by
 * request, so none of them could ride on a list without putting a poll in front of it. The detail
 * page asks for each exactly once per answer that changes it — the commits and the verdicts per
 * distinct fold, the artifacts once a request has released — which is why they are methods of their
 * own rather than one fat read.
 *
 * <p><b>`approve` and `decline` are the second gate, and they are the only two verbs here a machine
 * may not use.</b> Every other route on this surface takes `qits:admin` or `qits:system`; these take
 * `qits:admin` alone, because a machine may ask for a release and call one off and may not sign off
 * the estate. A browser session carries the first, which is the whole reason they are offered in
 * this SPA at all.
 *
 * <p>Every route wants `qits:admin` or `qits:system`; a browser session carries the first, so
 * these are same-origin reads with the platform's forwarded identity and no token of their own.
 */
@Injectable({ providedIn: 'root' })
export class ReleaseRequestsApi {
  private readonly http = inject(HttpClient);
  private readonly base = inject(QITS_API_BASE);

  /**
   * One repository's release requests, newest first — the service's order, kept as it arrives.
   *
   * <p><b>The state is left off here too</b>: with none named the route answers the open requests
   * plus the last ten finalized, which is the page's whole question — what is happening on this
   * repository — and not the history a `state=all` would fetch.
   */
  async list(repoId: string): Promise<readonly ReleaseRequestDto[]> {
    const response = await firstValueFrom(
      this.http.get<ReleaseRequestsResponse>(
        `${this.base}/projects/api/repositories/${encodeURIComponent(repoId)}/release-requests`,
      ),
    );
    return response.requests ?? [];
  }

  /**
   * A whole project's release requests, across every repository it owns — most recently moved
   * first, which is the service's order and not this SPA's.
   *
   * <p><b>The state is left off, and that is the call.</b> The route answers the open requests
   * (PENDING, READY, RELEASED, FAILED, REJECTED, CONFLICTED — everything not yet finalized) plus the
   * last ten finalized when nobody names one, and that is exactly what a project-wide list is for:
   * the question it exists to answer is "is anything here waiting on me — and what has just gone
   * out", and a project with a year of releases behind it would otherwise answer it with a year of
   * history. `state=all` is the route's other
   * half and this SPA has no page that wants it yet.
   */
  async listByProject(projectId: string): Promise<readonly ReleaseRequestDto[]> {
    const response = await firstValueFrom(
      this.http.get<ReleaseRequestsResponse>(
        `${this.base}/projects/api/projects/${encodeURIComponent(projectId)}/release-requests`,
      ),
    );
    return response.requests ?? [];
  }

  /**
   * One release request by id, which is what the detail page is a view of.
   *
   * <p>Scoped by repository as well as by id because the address is: the page is reached from a
   * repository's list, and a request read through the wrong repository's route is a 404 rather than
   * somebody else's answer.
   */
  async get(repoId: string, requestId: string): Promise<ReleaseRequestDto> {
    const response = await firstValueFrom(
      this.http.get<ReleaseRequestResponse>(`${this.requestBase(repoId, requestId)}`),
    );
    return response.request;
  }

  /**
   * What this request's fold brought in — `mergedSha^1..mergedSha`, the octopus's own range.
   *
   * <p>Read once per **fold** rather than once per poll: the answer changes only when the request
   * re-folds onto a new sha, and this one reaches the service's git mirror.
   */
  async commits(repoId: string, requestId: string): Promise<ReleaseRequestCommitsResponse> {
    return firstValueFrom(
      this.http.get<ReleaseRequestCommitsResponse>(
        `${this.requestBase(repoId, requestId)}/commits`,
      ),
    );
  }

  /**
   * What this request's fold **changed** — the files, against the newest release tag that does not
   * contain the fold.
   *
   * <p>Read once per **fold**, exactly as {@link commits} is and for the same reason: the answer is
   * a fact about the folded commit, so it changes only when the request re-folds onto a new sha. A
   * poll that found the same `mergedSha` must not cost this read — it reaches the service's git
   * mirror and diffs two trees.
   *
   * <p><b>No base travels from here.</b> The service resolves it (the newest release tag not
   * containing the fold, by `merge-base`; the empty tree for a repository that has never released)
   * and names in `baseTag` the tag it used, which is what the page says out loud. A client that
   * could name a base would be a second answer to an arithmetic the service is the authority on.
   *
   * <p>Every empty case is a 200 with an empty list and a sentence, never an error: nothing folded
   * yet, a fold pruned out of history, a fold that changed nothing over the previous release.
   */
  async changes(repoId: string, requestId: string): Promise<ReleaseRequestChangesResponse> {
    return firstValueFrom(
      this.http.get<ReleaseRequestChangesResponse>(
        `${this.requestBase(repoId, requestId)}/changes`,
      ),
    );
  }

  /**
   * The unified diff of one path in that fold, against the same base {@link changes} listed.
   *
   * <p>Keyed on `(mergedSha, path)` by its caller — a second fact about the fold, so a poll costs
   * nothing here either and only opening a different file, or the fold moving under the reader, is
   * a reason to ask again.
   *
   * <p><b>The path rides in the query string</b> because a path holds slashes, which is the same
   * grammar every file address on this platform uses; `HttpParams` encodes it once and the service
   * reads it once.
   *
   * <p>An **empty `diff` is an answer** — binary, a pure rename, or a patch the service declined to
   * send for its size — and the viewer draws the sentence for it rather than an empty pane.
   */
  async fileDiff(repoId: string, requestId: string, path: string): Promise<CommitFileDiffDto> {
    return firstValueFrom(
      this.http.get<CommitFileDiffDto>(`${this.requestBase(repoId, requestId)}/changes/diff`, {
        params: { path },
      }),
    );
  }

  /**
   * One gitlink of this fold, expanded into the sibling repository's own commits and changed files
   * between the two pins — what a wrapper release actually *is*.
   *
   * <p><b>There is no repository parameter, and that absence is the authorisation.</b> `path`
   * addresses a gitlink of *this* fold; the service re-diffs the fold at that one path, demands a
   * `160000`-to-`160000` modification and resolves the sibling through the fold's own
   * `.gitmodules`. So the only repositories reachable here are the ones the request under review
   * pins, and a client that could name one would be a second, unchecked way in.
   *
   * <p>Keyed on the fold by its caller like every other read on that page, with the gitlink path as
   * the second coordinate: it is a fact about the pair of pins, so a poll that moved nothing must
   * not cost it. This one reaches a *second* repository's git mirror, which is exactly why it is
   * asked per expanded row and never for the whole change set at once.
   *
   * <p>**Nothing here is ever an error.** A path the fold does not move, a name no repository of
   * this project answers to, an added or removed gitlink with only one pin, a sibling that could
   * not be read — all answer 200 with the reason in `detail`, and the page draws the sentence.
   */
  async submoduleChanges(
    repoId: string,
    requestId: string,
    path: string,
  ): Promise<SubmoduleChangesDto> {
    return firstValueFrom(
      this.http.get<SubmoduleChangesDto>(
        `${this.requestBase(repoId, requestId)}/changes/submodule`,
        { params: { path } },
      ),
    );
  }

  /**
   * The patch of one file *inside* a submodule this fold moves, taken in the sibling between the
   * two pins — the patch {@link submoduleChanges} listed as a changed file.
   *
   * <p><b>Two parameters, because the address is two halves.</b> `path` selects the gitlink of this
   * fold and `file` selects a path within it, both in the query string for the reason every path on
   * this platform rides there: a path holds slashes. The pair cannot reach a repository the fold
   * does not pin, which is the same authorisation {@link submoduleChanges} has and the same reason
   * neither takes a repository id.
   *
   * <p>An empty `diff` is an answer here too — binary, a pure rename, a chain that stopped, or a
   * patch the service declined to send for its size.
   */
  async submoduleFileDiff(
    repoId: string,
    requestId: string,
    path: string,
    file: string,
  ): Promise<CommitFileDiffDto> {
    return firstValueFrom(
      this.http.get<CommitFileDiffDto>(
        `${this.requestBase(repoId, requestId)}/changes/submodule/diff`,
        { params: { path, file } },
      ),
    );
  }

  /**
   * What this release published, and whether anything deploys it — read out of the released tag's
   * own tree, so it is answerable for a release whose CI announced nothing at all.
   *
   * <p>Worth asking only once a tag has been cut — RELEASED or FINALIZED. Before that the service
   * answers the honest "not released yet" and the page has nothing to draw from it; after it the
   * tag does not move again, so the answer is the same at either end of the lifecycle.
   */
  async artifacts(repoId: string, requestId: string): Promise<ReleaseArtifactsResponse> {
    return firstValueFrom(
      this.http.get<ReleaseArtifactsResponse>(`${this.requestBase(repoId, requestId)}/artifacts`),
    );
  }

  /**
   * Every CI verdict recorded for one commit, newest first — what the build gate is actually
   * deciding on, said in qits-ci's own words.
   *
   * <p><b>It is addressed by the COMMIT, not by the request</b>, and that is the service's shape
   * rather than an inconvenience: a verdict is a fact about content, so the same fold answers the
   * same whichever request folded it, and a request whose sources are re-pushed is asking about a
   * different commit rather than about a changed answer. That is exactly why the caller keys the
   * read on the fold and asks once per distinct sha.
   *
   * <p>An **empty list is an answer** — no terminal run has announced this commit — and it is
   * unwrapped to one here so a caller cannot mistake a service build that answers no `builds` field
   * at all for a commit with a verdict it failed to read.
   */
  async builds(repoId: string, sha: string): Promise<readonly CommitBuildStatusDto[]> {
    const response = await firstValueFrom(
      this.http.get<ListCommitBuildsResponse>(
        `${this.base}/projects/api/repositories/${encodeURIComponent(repoId)}/commits/` +
          `${encodeURIComponent(sha)}/builds`,
      ),
    );
    return response.builds ?? [];
  }

  /**
   * Sign this request's current fold off, so it may release — the person's half of the second gate.
   *
   * <p><b>`mergedSha` is required and is the whole point of the call.</b> An approval is a statement
   * about *content*, and a push can land while the page is open, so the fold the reader was looking
   * at travels with the decision and a stale one is refused **409** naming the fold the request is on
   * now. The caller sends the sha it *rendered*, never the sha it holds at the moment of the click:
   * they are the same thing until they are not, and the whole gate is about that difference.
   *
   * <p>The gate is re-asked immediately on the service side, so a fold whose build is already green
   * releases on the click — which is why the answer is the whole request and is worth putting in
   * place of the row rather than following with a re-read.
   *
   * <p>The 409 is not a failure to report as one: a request that has concluded, one with no fold, a
   * repository that needs no approval at all and a fold that moved are all answered with it, and each
   * of them is a sentence the panel draws where it happened rather than a toast.
   */
  async approve(
    repoId: string,
    requestId: string,
    mergedSha: string,
    note?: string,
  ): Promise<ReleaseRequestDto> {
    return this.decide(repoId, requestId, 'approve', mergedSha, note);
  }

  /**
   * Refuse this request's current fold, answerably — the request is `REJECTED` carrying the decider's
   * own sentence as its detail.
   *
   * <p><b>This is not a withdrawal and the two must not be read as degrees of the same thing.</b> A
   * decline judges the *content* and is answered by a new fold: push a fix onto a participating
   * branch, the request re-folds, the decision no longer names the fold it is on, and both gates are
   * open again. A withdrawal judges the *ask*, is terminal, and frees the branches for a fresh
   * request. Same body, same `mergedSha` and the same refusals as {@link approve}.
   */
  async decline(
    repoId: string,
    requestId: string,
    mergedSha: string,
    note?: string,
  ): Promise<ReleaseRequestDto> {
    return this.decide(repoId, requestId, 'decline', mergedSha, note);
  }

  /**
   * The two decisions are one call with one word changed, because the service's two routes are: same
   * body, same envelope, same five refusals. Spelling them separately here would be two places for a
   * field to be forgotten in.
   */
  private async decide(
    repoId: string,
    requestId: string,
    verb: 'approve' | 'decline',
    mergedSha: string,
    note?: string,
  ): Promise<ReleaseRequestDto> {
    const trimmed = note?.trim();
    const response = await firstValueFrom(
      this.http.post<ReleaseRequestResponse>(`${this.requestBase(repoId, requestId)}/${verb}`, {
        mergedSha,
        ...(trimmed ? { note: trimmed } : {}),
      }),
    );
    return response.request;
  }

  /**
   * Run one phase of this request's release pipeline again — the third verb on this surface, beside
   * the two decisions, and the only one that is about the *machinery* rather than about the content.
   *
   * <p><b>The phase rides in the PATH, where the branch of {@link setSourcePriority} rides in the
   * body, and the difference is not a preference.</b> A branch name is user text: it holds slashes, so
   * a path segment would have to be escaped identically by both sides or would address the wrong row.
   * A phase is an enumerated segment — `QA`, `PUBLISH` or `DEPLOY`, and the type says so — so there is
   * nothing to escape away and the address reads as what it is: a sub-resource of the request. It is
   * still encoded on the way out, because every path segment on this client is, and a caller reaching
   * this method from untyped data must not be able to compose a second route out of it.
   *
   * <p><b>The whole request comes back, and it is worth putting in place of the row</b> — the same
   * replacement {@link approve} answers with, for the same reason. A rerun moves the phase to
   * `RUNNING` and clears whatever it failed with, so the pipeline on the answer is already the
   * pipeline to draw; asking again would be a second round trip for bytes the page is holding.
   *
   * <p><b>What a refusal means.</b> 409 is the service saying the request is not in the shape the
   * reader thought: the phase has already succeeded and there is nothing to run again, the pipeline
   * has not reached it, the request has concluded, or a run of it is in flight this moment. None of
   * those is an error — each is a sentence about a page that went stale under its reader — so they are
   * drawn calmly in the row that was pressed rather than reported. 404 is a request, or a pipeline,
   * that is not there at all; anything else really is a failure and reads as one.
   */
  async rerun(
    repoId: string,
    requestId: string,
    phase: ReleasePipelinePhase,
  ): Promise<ReleaseRequestDto> {
    const response = await firstValueFrom(
      this.http.post<ReleaseRequestResponse>(
        `${this.requestBase(repoId, requestId)}/pipeline/${encodeURIComponent(phase)}/rerun`,
        {},
      ),
    );
    return response.request;
  }

  /**
   * Run one release-request automation again, now, on this request's current fold — the forwarded
   * door `POST …/automations/{kind}/runs` (qits-978), which is what the gates panel's Re-run button
   * presses.
   *
   * <p><b>202, and an id rather than the request.</b> Unlike {@link rerun}'s phase, this one does not
   * settle inline: the run has only just been dispatched, and the automation's own row on the
   * request updates on the next poll, the way every other automation outcome does. Answering with
   * the whole request here would be a promise this door does not keep.
   *
   * <p><b>409 is not a failure to report as one</b> — the kind already has a run in flight for this
   * request, which the panel draws as "one is already running" rather than retrying or alarming.
   * 404 is a kind or a repository nothing here recognises.
   */
  async rerunAutomation(
    repoId: string,
    requestId: string,
    kind: string,
  ): Promise<AutomationRunResponse> {
    return firstValueFrom(
      this.http.post<AutomationRunResponse>(
        `${this.requestBase(repoId, requestId)}/automations/${encodeURIComponent(kind)}/runs`,
        {},
      ),
    );
  }

  /**
   * Waive the automations gate for one fold — `POST …/automations/waivers` (qits-978), `qits:admin`
   * only, and durable: the escape for when qits-maintenance itself is broken and its own fix would
   * otherwise hold behind it.
   *
   * <p><b>`foldSha` is required for {@link approve}'s own reason.</b> A waiver is a statement about
   * content, not about the request in the abstract, so the caller sends the fold it RENDERED and a
   * push that lands first is answered 409 naming the fold the request is on now — drawn exactly as a
   * moved-fold refusal on {@link approve} is.
   *
   * <p>The whole request comes back, with the automation rows and the `AUTOMATIONS` gate already
   * re-derived, for {@link approve}'s own reason: asking again would be a second round trip for bytes
   * the answer already carries.
   */
  async waiveAutomations(
    repoId: string,
    requestId: string,
    foldSha: string,
    reason: string,
  ): Promise<ReleaseRequestDto> {
    const response = await firstValueFrom(
      this.http.post<ReleaseRequestResponse>(
        `${this.requestBase(repoId, requestId)}/automations/waivers`,
        { foldSha, reason },
      ),
    );
    return response.request;
  }

  private requestBase(repoId: string, requestId: string): string {
    return (
      `${this.base}/projects/api/repositories/${encodeURIComponent(repoId)}/release-requests/` +
      `${encodeURIComponent(requestId)}`
    );
  }

  /**
   * Re-declare what one participating branch is worth. The whole request comes back, with its
   * effective priority — the highest of its branches — already recomputed.
   *
   * <p><b>The branch travels in the body rather than in the path</b>, which is the service's own
   * shape and not a preference: branch names contain slashes, so a path segment would either have to
   * be escaped by both sides in exactly the same way or would address the wrong row.
   *
   * <p>Nothing is re-folded and nothing is announced by this: the fold did not move, so the request
   * is the same release it was — only the signal on it changed.
   *
   * <p>A request whose tag is already cut — RELEASED, FINALIZED, WITHDRAWN or OBSOLETE — answers
   * **409**, exactly as the withdraw does: the mutating doors are guarded by the service's
   * `UNRELEASED` set, which is its open set minus the released ones. The
   * control is disabled in those states rather than hidden, and the refusal is still rendered where
   * it happens, because the usual cause is a page that went stale under the reader.
   */
  async setSourcePriority(
    repoId: string,
    requestId: string,
    branch: string,
    priority: string,
  ): Promise<ReleaseRequestDto> {
    const response = await firstValueFrom(
      this.http.post<ReleaseRequestResponse>(
        `${this.requestBase(repoId, requestId)}/sources/priority`,
        { branch, priority },
      ),
    );
    return response.request;
  }

  /**
   * Hold this request's deploy for a person's approval, or release the hold (qits-2268) — `PUT
   * …/deploy-hold` with `{ hold, reason }`.
   *
   * <p>The value is read when the request releases, so the service takes it only while the request
   * is `PENDING`, `READY`, `REJECTED` or `CONFLICTED`; any other state answers **409** with a sentence
   * saying the hold must be set before the request releases, which the control draws where it was
   * pressed. Any person or agent may switch it. Asking for the value the request already has changes
   * nothing, and nothing is re-folded either way.
   *
   * <p>The whole request comes back with `deployHoldBy` and `deployHoldAt` naming who switched it,
   * for {@link approve}'s own reason: it replaces the row rather than being followed by a re-read.
   *
   * <p>The reason (qits-2806) is optional and recorded as `deployHoldReason`. A blank one is left out
   * of the body rather than sent as null or empty: the door takes the key as optional, and a body
   * without it is exactly what the service's own recording of a reasonless switch holds.
   */
  async setDeployHold(
    repoId: string,
    requestId: string,
    hold: boolean,
    reason?: string | null,
  ): Promise<ReleaseRequestDto> {
    const given = reason?.trim();
    const body = given ? { hold, reason: given } : { hold };
    const response = await firstValueFrom(
      this.http.put<ReleaseRequestResponse>(
        `${this.requestBase(repoId, requestId)}/deploy-hold`,
        body,
      ),
    );
    return response.request;
  }

  /**
   * Call an ask off. The reason is recorded on the request as its `detail`; blank leaves the
   * service to name the caller instead, which is why it is optional rather than sent empty.
   *
   * <p>A request whose tag is already cut — RELEASED, FINALIZED, WITHDRAWN or OBSOLETE — answers
   * **409**: a released request is open, and is still past the point where calling the ask off
   * could mean anything. The page renders the refusal as a sentence rather than hiding it, because
   * the usual cause is a list that has gone stale under the reader and the refusal is the truthful
   * answer to what they pressed.
   */
  async withdraw(repoId: string, requestId: string, reason?: string): Promise<ReleaseRequestDto> {
    const body = reason && reason.trim() ? { reason: reason.trim() } : {};
    const response = await firstValueFrom(
      this.http.post<ReleaseRequestResponse>(
        `${this.requestBase(repoId, requestId)}/withdraw`,
        body,
      ),
    );
    return response.request;
  }
}
