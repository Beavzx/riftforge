// SITE-REVIEW: the page's copy of a review, filled in part by part (types only: nothing of the engine loads here).
import type { ReviewInput, ReviewPart, ReviewState } from './types.ts';

export function newReviewState(input: ReviewInput): ReviewState {
  return { input, timeline: null, log: [], facts: null, status: 'running', searchLeft: 0 };
}

/** Merge one streamed part into the page's copy of the review. */
export function applyPart(s: ReviewState, p: ReviewPart): void {
  switch (p.part) {
    case 'timeline': s.timeline = p.timeline; s.log = p.log; break;
    case 'policy': for (const x of p.decisions) if (s.timeline?.decisions[x.index]) s.timeline.decisions[x.index].policy = x.policy; break;
    case 'facts': s.facts = p.report; break;
    case 'search': if (s.timeline?.decisions[p.index]) s.timeline.decisions[p.index].search = p.search; s.searchLeft = p.left; break;
    case 'done': if (s.status === 'running') s.status = s.timeline ? 'done' : 'error'; s.searchLeft = 0; break;
    case 'error': s.error = p.message; break;
  }
}
