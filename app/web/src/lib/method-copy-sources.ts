import type { Strategy } from '@/types/strategy';

/*
 * Apart from the rule editor (23 Dec 2026, speed audit): the strategies list needs it on every draw, and importing it from
 * SignalRuleEditor put the whole editor in the list's first download. SignalRuleEditor re-exports it.
 */

/** The strategies whose methods can be copied in: signal ones with methods picked, not the one being edited, by name. */
export function copySources(strategies: readonly Strategy[], self: string | null): Strategy[] {
  return strategies
    .filter((s) => s.id !== self && s.config.trigger === 'signal' && (s.config.signal?.methods.length ?? 0) > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}
