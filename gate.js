import {classifyTool, isMentorTool} from './complexity.js'

// Tools whose observed result never counts as a possible state change. This is
// deliberately tool-level: the plugin does not parse shell commands or infer
// whether an arbitrary command writes. Any exec/mutate/other tool counts.
const nonMutating = new Set(['read','read_image','glob','grep','skill','cordis_inspect',
  'todo_write','ask_user_question','job_list','job_output','wait_agent','web_fetch','web_search',
  'session_search','session_trace','session_event_read','session_event_search','session_event_trace',
  'list_mcp_resources','list_mcp_resource_templates','read_mcp_resource','list_agents','get_goal',
  'list_subagent_models','schedule_list','schedule_view','peers','peers_read','present'])

export function mayChangeState(name) {
  if (isMentorTool(name) || nonMutating.has(name)) return false
  const kind = classifyTool(name)
  return kind !== 'inspect' && kind !== 'web' && kind !== 'plan'
}

// Implementation authority is state as well as prose: only an engineering plan
// approved in this collaboration grants bounded work, and never while paused.
export const grantBinding = (job,state) => !!job?.grant && Number.isInteger(job.grant.wave) && !job?.paused &&
  state.mode === 'engineering' && !!state.plan &&
  job.grant.version === state.version && job.grant.plan === state.plan.version &&
  ['working','revise','passed'].includes(state.phase)

export const currentGrant = (job,state,wave) => grantBinding(job,state) &&
  Number.isInteger(wave) && job.grant.wave < wave
