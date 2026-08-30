import { z } from 'zod'
export const LedgerEntrySchema = z.object({ runId:z.string(), workerId:z.string().optional(), inputTokens:z.number().nonnegative().default(0), outputTokens:z.number().nonnegative().default(0), cachedTokens:z.number().nonnegative().default(0), model:z.string().optional(), rates:z.record(z.string(),z.number().nonnegative()).optional(), at:z.string().datetime().optional() })
export type LedgerEntry=z.infer<typeof LedgerEntrySchema>
export interface LedgerMetrics { inputTokens:number; outputTokens:number; cachedTokens:number; totalTokens:number; cost?:number }
export class TokenLedger {
 private entries: LedgerEntry[]=[]
 add(entry: LedgerEntry): LedgerEntry { const valid=LedgerEntrySchema.parse(entry); this.entries.push(valid); return valid }
 all(): LedgerEntry[]{return this.entries.map(e=>({...e}))}
 metrics(runId?:string): LedgerMetrics {const es=runId?this.entries.filter(e=>e.runId===runId):this.entries;const m={inputTokens:0,outputTokens:0,cachedTokens:0,totalTokens:0} as LedgerMetrics;let cost=0,priced=false;for(const e of es){m.inputTokens+=e.inputTokens;m.outputTokens+=e.outputTokens;m.cachedTokens+=e.cachedTokens;m.totalTokens+=e.inputTokens+e.outputTokens+e.cachedTokens;if(e.rates){const ir=e.rates['input'];const or=e.rates['output'];if(ir!==undefined){cost+=e.inputTokens*ir;priced=true}if(or!==undefined){cost+=e.outputTokens*or;priced=true}}}if(priced)m.cost=cost;return m}
 clear():void{this.entries=[]}
}
