import { describe, expect, it } from 'vitest'; import { canTransition, transition } from '../src/router.js'
describe('router',()=>{it('enforces state machine',()=>{expect(canTransition('received','classified')).toBe(true);expect(canTransition('done','ready')).toBe(false);expect(()=>transition('done','ready')).toThrow()})})
