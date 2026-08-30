import { RunStateSchema, type RunState } from './domain.js'

const transitions: Record<RunState, readonly RunState[]> = {
  received:['classified','cancelled','failed'], classified:['recon','cancelled','failed'], recon:['planned','cancelled','failed'], planned:['ready','cancelled','failed'], ready:['implementing','cancelled','failed'], implementing:['verifying','repairing','escalating','failed','cancelled'], verifying:['reviewing','repairing','escalating','failed','cancelled'], reviewing:['done','repairing','escalating','failed','cancelled'], repairing:['implementing','verifying','escalating','failed','cancelled'], escalating:['ready','failed','cancelled'], done:[], cancelled:[], failed:[]
}
export function canTransition(from: RunState, to: RunState): boolean { RunStateSchema.parse(from); RunStateSchema.parse(to); return transitions[from].includes(to) }
export function transition(from: RunState, to: RunState): RunState { if (!canTransition(from,to)) throw new Error(`Invalid run transition: ${from} -> ${to}`); return to }
export function nextStates(state: RunState): RunState[] { RunStateSchema.parse(state); return [...transitions[state]] }
export { transitions }
