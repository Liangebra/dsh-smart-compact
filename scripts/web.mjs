// Package a separate opt-in copy of Standard. Never rewrite a user's presets.
import { readFileSync, writeFileSync, copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
const dir = mkdtempSync(join(tmpdir(), 'smart-web-'))
const pkg = JSON.parse(readFileSync('package.json'))
try {
  const upstream = resolve(process.argv[2])
  const version = JSON.parse(readFileSync(join(upstream,'package.json'))).version
  if (version !== pkg.peerDependencies['@deepseek-ai/dsh-compaction']) throw Error('Web version mismatch')
  let yaml = readFileSync(join(upstream,'presets/standard.patch.yml'),'utf8')
  for (const [from,to] of [
    ['id: preset-standard','id: preset-smart-compact'], ['id: standard','id: smart-compact'],
    ['order: 1\n','order: 90\n'],
    ["name: '@deepseek-ai/dsh-compaction-basic'", "name: dsh-smart-compact\n                inject: [llm, tokenMeter, tools, systemPrompt]"],
  ]) {
    if (yaml.split(from).length !== 2) throw Error('Unexpected Web preset: '+from)
    yaml = yaml.replace(from,to)
  }
  for (const f of pkg.files) if (f !== 'cordis.patch.yml') cpSync(f,join(dir,f),{recursive:true})
  copyFileSync(join(upstream,'LICENSE'),join(dir,'LICENSE.deepseek'))
  pkg.files.push('LICENSE.deepseek')
  writeFileSync(join(dir,'package.json'),JSON.stringify(pkg,null,2))
  writeFileSync(join(dir,'cordis.patch.yml'),yaml)
  const file=execFileSync('npm',['pack','--silent'],{cwd:dir,encoding:'utf8'}).trim()
  copyFileSync(join(dir,file),file.replace('compact-','compact-web-'))
} finally { rmSync(dir,{recursive:true,force:true}) }
