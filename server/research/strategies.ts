import type { StrategyId, StrategyInfo } from '../../shared/types.ts';

export interface Strategy extends StrategyInfo {
  /** Added to every independent-investigation task. */
  investigation: string;
  review: string;
  revision: string;
  synthesis: string;
  /** Number of review → revision cycles. */
  reviewRounds: number;
  /** 'one' = each finding reviewed by the next agent (round-robin); 'all' = by every other agent (capped). */
  reviewers: 'one' | 'all';
  /** Assign the last investigator an explicit minority / alternative-hypothesis brief. */
  minority?: boolean;
  /** Give each investigator a different disciplinary lens. */
  disciplines?: boolean;
}

export const STRATEGIES: Strategy[] = [
  {
    id: 'independent', name: 'Independent Review',
    description: 'Agents investigate in isolation, then each finding receives one independent peer review.',
    investigation: 'Work independently. Form your own view from the evidence you retrieve.',
    review: 'Give a balanced, independent assessment.', revision: 'Revise where the critique is right; maintain your position where it is not, and say why.',
    synthesis: 'Weigh the independent lines of evidence; note where they converge and diverge.', reviewRounds: 1, reviewers: 'one',
  },
  {
    id: 'adversarial', name: 'Adversarial Debate',
    description: 'Every finding is attacked by every other agent across two debate rounds.',
    investigation: 'Build the strongest evidence-backed case you can; expect it to be attacked.',
    review: 'Act as a determined opponent. Find the weakest link, the strongest counter-evidence and the best rival explanation. Do not concede points that the evidence does not force.',
    revision: 'Defend what survives the attack with evidence; concede what does not. Lower confidence where the attack landed.',
    synthesis: 'Report which positions survived adversarial scrutiny and which did not. Preserve unresolved disputes.', reviewRounds: 2, reviewers: 'all',
  },
  {
    id: 'consensus', name: 'Scientific Consensus',
    description: 'Identifies conclusions supported by converging, independent evidence.',
    investigation: 'Focus on the best-established evidence: systematic reviews, meta-analyses, replicated primary studies.',
    review: 'Assess whether the finding reflects the weight of evidence or an outlier. Identify convergent and conflicting lines.',
    revision: 'Align your classification with the weight of evidence; do not overstate consensus.',
    synthesis: 'Separate what is genuinely consensus (converging independent evidence) from what is merely majority opinion among agents. Agent agreement is not evidence.', reviewRounds: 1, reviewers: 'all',
  },
  {
    id: 'minority', name: 'Minority Hypothesis',
    description: 'One agent is assigned to develop the most credible alternative to the mainstream explanation.',
    investigation: 'Investigate the question on its merits.',
    review: 'Evaluate the finding, giving the minority hypothesis a fair hearing on evidence rather than popularity.',
    revision: 'Revise based on evidence, not on how many agents disagree with you.',
    synthesis: 'Give the minority hypothesis its own section: its evidence, what would vindicate it, and its current standing.', reviewRounds: 1, reviewers: 'all', minority: true,
  },
  {
    id: 'falsification', name: 'Falsification',
    description: 'Agents actively seek evidence that could disprove each proposed mechanism.',
    investigation: 'For every claim you make, state what observation would falsify it, and search for that disconfirming evidence (searchLiterature with negative / null-result / failed-replication phrasings).',
    review: 'Try to falsify the finding: search for null results, failed replications, contradicting data and boundary conditions.',
    revision: 'Report honestly whether the claim survived falsification attempts. A claim that was not tested is not "supported".',
    synthesis: 'For each conclusion, list the falsification attempts made and their outcome.', reviewRounds: 1, reviewers: 'one',
  },
  {
    id: 'mechanistic', name: 'Mechanistic Exploration',
    description: 'Agents build causal models and identify missing intermediate steps.',
    investigation: 'Develop an explicit causal chain (A → B → C). For each link, give evidence or mark it as a gap. Use proposeHypothesis for candidate mechanisms with tests.',
    review: 'Check each causal link: is it evidenced, assumed or missing? Identify confounders and alternative pathways.',
    revision: 'Repair or mark the broken links in your causal model.',
    synthesis: 'Present the best-supported causal model, its evidenced links, its gaps, and experiments that would close them.', reviewRounds: 1, reviewers: 'one',
  },
  {
    id: 'interdisciplinary', name: 'Interdisciplinary Exploration',
    description: 'Each agent investigates through a different disciplinary lens, then they cross-examine.',
    investigation: 'Approach the question primarily through your assigned discipline, then look for bridges to other fields.',
    review: 'Assess the finding from your own disciplinary perspective; identify what the other discipline misses or contributes.',
    revision: 'Integrate valid cross-disciplinary points.',
    synthesis: 'Map how the disciplines connect, where they conflict, and what new questions arise at the boundaries.', reviewRounds: 1, reviewers: 'all', disciplines: true,
  },
  {
    id: 'open', name: 'Open Research',
    description: 'Exploratory mode: generate possibilities without forcing a conclusion.',
    investigation: 'Explore broadly. Generate multiple candidate explanations and interesting directions; label speculation as speculation.',
    review: 'Assess which directions look most promising and why, and which rest on weak premises.',
    revision: 'Refine and expand promising directions; mark dead ends.',
    synthesis: 'Do not force a single conclusion. Map the possibility space, rank directions by promise and evidential support, and list next questions.', reviewRounds: 1, reviewers: 'one',
  },
];

export const getStrategy = (id: StrategyId | string) => STRATEGIES.find(s => s.id === id) ?? STRATEGIES[0];

export const DISCIPLINE_LENSES = ['molecular & cellular biology', 'physics & chemistry', 'systems & computational modelling', 'evolutionary & ecological perspective', 'clinical & epidemiological evidence', 'cognitive & behavioural science'];
