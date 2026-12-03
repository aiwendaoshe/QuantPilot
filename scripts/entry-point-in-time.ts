/** v0.9.62 时点一致性护栏专项验证入口（纯函数，零 IO） */
export {
  POINT_IN_TIME_POLICY,
  pointInTimeBars,
  assertNoFutureBars,
  assertNoHistoryRewrite,
  auditPointInTime,
} from '../strategy/pointInTimeGuard';
