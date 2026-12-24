// COACH: explanations for a practice partner. See docs/agents/coach.md.
export { analyse, looseKey, type Analysis, type AnalyseOptions, type CandidateResult, type LineStep } from './analyse.ts';
export { analyseWith, analyseNet, netLine, publicState, NET_DEFAULT_SIMS, MATCHUP_SHARE_EARLY, type NetEvaluator, type NetAnalysis, type NetCandidate, type NetStep } from './analyse.ts';
export { labelAction, describeSituation, cardNameOf, bfName, abilityText } from './labels.ts';
export { handReads, categoriesOf, CATEGORY_LABEL, type HandReads, type Category, type CardRead } from './handreads.ts';
export { winProb, calibration, setCalibration, type Calibration } from './winprob.ts';
export { loadNNCalibration, parseNNCalibration, calibrate, calibratedWinProb, matchupPrior, matchupShare, checkpointNote, NNCalibrationError, type NNCalibration, type NNWinProb } from './nn-calibration.ts';
