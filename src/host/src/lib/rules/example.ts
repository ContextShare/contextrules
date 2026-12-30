import type { RuleInput, RuleNode } from './index.mjs';

// Fixed demonstration data. The browser supplies only a subset of these
// sample paths and a byte limit. Neither side reads the user's workspace.
export const samplePaths = ['src/ui/Cart.tsx', 'src/api/cart.ts', 'docs/checkout.md', 'README.md'] as const;
export type SamplePath = typeof samplePaths[number];
export const maxSampleBytes = 512;
export const sampleProject = 'checkout';
export const sampleRules: RuleNode[] = [
  {
    id: 'team', revision: 3, projectId: null, status: 'published', mandatory: true,
    source: 'Testing', text: 'When changing code, run the affected tests.',
    children: [{ id: 'checkout', revision: 2 }],
  },
  {
    id: 'checkout', revision: 2, projectId: sampleProject, status: 'published', mandatory: false,
    source: 'Sample payments', text: 'When testing checkout, use the payment sandbox.',
    children: [{ id: 'api', revision: 2 }, { id: 'docs', revision: 1 }, { id: 'ui', revision: 4 }],
  },
  {
    id: 'api', revision: 2, projectId: sampleProject, status: 'published', mandatory: true,
    source: 'Payment API', paths: ['src/api/**'], text: 'When changing the API, test empty carts and expired payments.',
  },
  {
    id: 'docs', revision: 1, projectId: sampleProject, status: 'published', mandatory: false,
    source: 'Documentation', paths: ['docs/**'], text: 'When updating instructions, test each step in a fresh cart.',
  },
  {
    id: 'ui', revision: 4, projectId: sampleProject, status: 'published', mandatory: false,
    source: 'Keyboard access', paths: ['src/ui/**'], text: 'When changing the cart, check focus after removing its last item.',
  },
];

export function sampleInput(paths: SamplePath[] | null, maxBytes: number): RuleInput {
  return {
    projectId: sampleProject, nodes: sampleRules,
    bindings: [{ projectId: sampleProject, id: 'team', revision: 3 }],
    paths, maxBytes,
  };
}
