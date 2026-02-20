/**
 * A320 procedural DEMO scenario — public barrel.
 *
 * NOT CERTIFIED A320 LOGIC.  See docs/a320-procedure-demo.md.
 */
export { A320Scenario } from './A320Scenario';
export type { A320ScenarioOptions, A320ScenarioPatch } from './A320Scenario';
export {
  SCENARIO_DISCLAIMER,
  STEP_COUNT,
  PROCEDURE_STEPS,
  PHASE_LABELS,
  nextFlapConfig,
  nextPullUpState,
  pullUpSinkThresholdFpm,
} from './constants';
export type { ProcedureStep, ScenarioPhaseId } from './constants';
