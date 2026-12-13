/** Create one timer for the existing session on both sides of the Schedule API change. */
export function scheduleReport(schedule, sessionId, title, prompt) {
  // Standalone tasks and deliveryLimits arrived together, already in 0.2.2.
  // Decide before creating anything: retrying a failed write could duplicate the task.
  if (typeof schedule.deliveryLimits === 'function') {
    return schedule.create({
      title, prompt, timing: { kind: 'after', after_seconds: 2 },
      target: { kind: 'session', sessionId },
    }, sessionId)
  }
  return schedule.create(sessionId, { title, prompt, after_seconds: 2 })
}
