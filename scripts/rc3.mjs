// Materialize an isolated 0.3.0-rc.5 source tree, never mutate the primary checkout.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
const out = resolve(process.argv[2])
mkdirSync(out)
cpSync('scripts/rc3-lock.json',join(out,'package-lock.json'))
for (const path of ['src','tests','tsconfig.json','tsconfig.build.json','tsup.config.ts','LICENSE','README.md','README.zh.md','cordis.patch.yml']) {
  cpSync(path,join(out,path),{recursive:true})
}
function edit(path, transform) {
  const input = readFileSync(path,'utf8')
  const output = transform(input)
  if (input === output) throw Error('Missing adaptation: '+path)
  writeFileSync(join(out,path),output)
}
edit('package.json', text=>text.replaceAll('0.4.0-rc.1','0.3.0-rc.5').replaceAll('~4.3.0','~4.2.1'))
edit('src/index.ts',text=>{
  const a=text.indexOf("    ctx.on('agent/request-finish'")
  const b=text.indexOf('      if (!buildCompressibleSeqRanges',a)
  if(a<0 || b<a) throw Error('Unexpected lifecycle structure')
  return text.slice(0,a)+`    ctx.on('session/event', (session, event) => {
      if (event.type === 'assistant/message') this.overflowRetried.delete(session)
    })
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      const session = agent.session
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted || this.overflowRetried.has(session)) return next()
`+text.slice(b).replace(/      \/\/ A capped response.*\n      if \(cut\).*\n/,'')
})
edit('tests/engine.test.ts', text=>text.replaceAll('agent/request-finish','agent/request-error')
  .replace("reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } }","failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE }"))
