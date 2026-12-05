import type { QitsNavTree } from '@qits/ui-components';
import { appAt } from './githost';

function tree(partial: Partial<QitsNavTree>): QitsNavTree {
  return {
    entries: [],
    environmentOrigin: undefined,
    projectOrigin: undefined,
    apiDocs: {},
    origins: {},
    exposures: {},
    legacy: [],
    ...partial,
  };
}

describe('appAt', () => {
  it('finds the git host by its origin, whatever its name (qits-3133)', () => {
    const answer = tree({ origins: { 'qits-githost-goservice': 'https://githost.qits.example' } });
    expect(appAt(answer, 'githost')).toBe('qits-githost-goservice');
  });

  it('prefers a navigation entry with that host', () => {
    const answer = tree({
      entries: [
        {
          app: 'qits-git',
          label: 'Git',
          host: 'githost',
          origin: 'http://localhost:1',
          path: '',
          position: 1,
          slot: 'platform',
          subpath: '',
        },
      ],
      origins: { 'qits-other': 'https://githost.qits.example' },
    });
    expect(appAt(answer, 'githost')).toBe('qits-git');
  });

  it('answers the host itself with no match or no navigation yet', () => {
    expect(appAt(tree({}), 'githost')).toBe('githost');
    expect(appAt(undefined, 'githost')).toBe('githost');
  });
});
