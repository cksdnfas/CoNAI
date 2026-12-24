import type { ChatExecutionContext } from '@conai/shared'
import { countRepeatedCall, repeatedCallCount } from './chatReplyRegistry'
import { USE_SKILL_TOOL } from './chatSkills'

/**
 * How often in a row a reply gets the same use_skill call answered. The second is for a model that lost the text: its
 * session was folded in between, or a code-mode script did not print it.
 */
const SAME_SKILL_CALLS = 2

/** Refuses a use_skill call the reply keeps making with the same arguments; any other tool call in between starts over. */
export function refuseSkillLoop(context: ChatExecutionContext | undefined, tool: string, args: Record<string, unknown> | undefined) {
  countRepeatedCall(context, tool === USE_SKILL_TOOL ? JSON.stringify([args?.name, args?.section, args?.query, args?.offset ?? 0]).toLowerCase() : null)
  if (repeatedCallCount(context) <= SAME_SKILL_CALLS) return
  throw new Error(`You made this same ${USE_SKILL_TOOL} call ${SAME_SKILL_CALLS} times in a row already, so it was not run again: the result would be the same. Use what it returned, call something else, or answer the user now.`)
}

/** The reply was refused once and made the same call yet again: it will not stop by itself, so its tools end. */
export const skillLoopStuck = (context: ChatExecutionContext | undefined) => repeatedCallCount(context) > SAME_SKILL_CALLS + 1
