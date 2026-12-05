import { inject } from '@angular/core';
import { QITS_NAVIGATION, type QitsNavTree } from '@qits/ui-components';

/**
 * The git host's host label. Find the git host by its host, never by its application name: the
 * name changed when the Go githost replaced the Java one (epic qits-3133), the host did not.
 */
export const GITHOST_HOST = 'githost';

/**
 * The name of the application served at host label `host` in `tree`: a navigation entry with that
 * `host` (or an origin on it) first, then an `applications.<app>.origin` whose hostname starts with it. With no match,
 * or no tree yet, the answer is `host` itself — an application the navigation does not name.
 *
 * The same rule as `QitsAppLinks.appAt` in @qits/ui-components, kept here until this app's
 * pinned library version has it.
 */
export function appAt(tree: QitsNavTree | undefined, host: string): string {
  if (!tree) return host;
  const entry = tree.entries.find(
    (candidate) => candidate.host === host || hostLabelOf(candidate.origin) === host,
  );
  if (entry) return entry.app;
  const declared = Object.entries(tree.origins ?? {}).find(
    ([, origin]) => hostLabelOf(origin) === host,
  );
  return declared?.[0] ?? host;
}

/** The first label of an origin's hostname — `githost` for `https://githost.qits.example`. */
function hostLabelOf(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).hostname.split('.', 1)[0] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The git host's application name, read from the navigation — call in an injection context. The
 * answer is a function so a `computed` re-reads it when the navigation answers.
 */
export function injectGithostApp(): () => string {
  const navigation = inject(QITS_NAVIGATION, { optional: true });
  return () => appAt(navigation?.tree(), GITHOST_HOST);
}
