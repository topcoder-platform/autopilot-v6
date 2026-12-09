import type { PhaseTransitionPayload } from '../interfaces/autopilot.interface';

/** A retry belongs to one state and one version of the challenge timeline. */
export function hasPendingPhaseRetry(
  job: PhaseTransitionPayload | undefined,
  state: PhaseTransitionPayload['state'],
  timelineDate: string | undefined,
): boolean {
  return Boolean(
    job?.retryForDate &&
    job.date &&
    timelineDate &&
    job.state === state &&
    Date.parse(job.date) > Date.now() &&
    Date.parse(job.retryForDate) === Date.parse(timelineDate),
  );
}

/** Compare the queued transition with the current challenge timeline. */
export function matchesPhaseSchedule(
  job: PhaseTransitionPayload,
  state: PhaseTransitionPayload['state'],
  timelineDate: string,
): boolean {
  if (job.retryForDate) return hasPendingPhaseRetry(job, state, timelineDate);
  return (
    job.state === state &&
    !!job.date &&
    Date.parse(job.date) === Date.parse(timelineDate)
  );
}
