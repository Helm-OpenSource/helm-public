export function olderMeetingInteraction(startsAt: Date) {
  return { OR: [{ lastInteractionAt: null }, { lastInteractionAt: { lt: startsAt } }] };
}

export function olderMeetingProgress(startsAt: Date) {
  return { OR: [{ lastProgressAt: null }, { lastProgressAt: { lt: startsAt } }] };
}
