import { describe, expect, it } from 'vitest'
import { classifyTask, TaskSchema } from '../src/domain.js'
describe('domain',()=>{it('validates task and classifies deterministically',()=>{expect(TaskSchema.parse({id:'1',title:'fix typo',repoPath:'/tmp'}).description).toBe('');expect(classifyTask({title:'Add feature',description:''}).level).toBe('L2');expect(classifyTask({title:'Delete production data',description:''}).level).toBe('L5')})})
