export interface PacingOptimisticShape {
  auto: unknown;
  phase: unknown;
  nextTickAt: unknown;
}

export interface PendingPacingRollback<P extends PacingOptimisticShape = PacingOptimisticShape> {
  token: number;
  sid: string;
  pacing: P;
  status: string;
  expectedStatus: string;
  expectedPacing: { auto: unknown; phase: unknown; nextTickAt: unknown };
}

export function beginPacingRollback<P extends PacingOptimisticShape>(token: number, sid: string, before: P, beforeStatus: string, optimistic: P, optimisticStatus: string): PendingPacingRollback<P> {
  return {
    token,
    sid,
    pacing: { ...before },
    status: beforeStatus,
    expectedStatus: optimisticStatus,
    expectedPacing: { auto: optimistic.auto, phase: optimistic.phase, nextTickAt: optimistic.nextTickAt },
  };
}

export function canRollbackPacing<P extends PacingOptimisticShape>(pending: PendingPacingRollback<P> | null, token: number, sid: string, activeSid: string, pacing: P | null | undefined, status: string): pending is PendingPacingRollback<P> {
  return !!pending
    && pending.token === token
    && pending.sid === sid
    && sid === activeSid
    && status === pending.expectedStatus
    && !!pacing
    && pacing.auto === pending.expectedPacing.auto
    && pacing.phase === pending.expectedPacing.phase
    && pacing.nextTickAt === pending.expectedPacing.nextTickAt;
}

export function reconnectDelay(nextAttempt: number): number {
  const attempt = Math.max(1, Math.floor(Number(nextAttempt) || 1));
  return Math.min(2500, 350 * attempt);
}
