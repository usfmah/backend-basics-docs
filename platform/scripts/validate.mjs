import {readFileSync, readdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
const read=p=>readFileSync('../course/v2/'+p,'utf8')
const {arcs,lessons}=JSON.parse(read('course-index.json'))
const snapshots=JSON.parse(read('checkpoints.json'))
const ids=lessons.map(l=>l.id)
const dir=mkdtempSync(join(tmpdir(),'flow-examples-'))
const run=(cmd,args)=>execFileSync(cmd,args,{cwd:dir,encoding:'utf8',timeout:30000})
assert.deepEqual(arcs.map(a=>a.id),Array.from({length:12},(_,i)=>String(i)))
assert.deepEqual(ids.map(id=>id+'.md').sort(),readdirSync('../course/v2/lessons').sort())
assert.deepEqual(lessons.map(l=>l.checkpoint).filter(Boolean),Object.keys(snapshots))
let js=0
for(const [i,l] of lessons.entries()){
 assert.match(l.id,/^[a-z][a-z-]+$/)
 assert.equal(l.courseLessonNumber,i+1)
 assert.deepEqual(l.prerequisites,i?[ids[i-1]]:[])
 assert.equal(l.contentFile,'lessons/'+l.id+'.md')
 assert.ok(l.title && l.mainSubject && ['practical','concepts'].includes(l.type))
 assert.ok(Number.isInteger(l.estimatedMinutes)&&l.estimatedMinutes>0)
 assert.equal(new URL(l.reference).protocol,'https:')
 const phase=Number(l.arcId)
 assert.ok(arcs[phase] && (!i||phase>=Number(lessons[i-1].arcId)))
 const body=read(l.contentFile)
 assert.ok(body.length>900 && body.split('\n## ').length>=3,l.id)
 assert.equal((body.match(/^```/gm)||[]).length%2,0,l.id)
 for(const [,link] of body.matchAll(/\]\(([^)]+)\)/g)){
 if(!link.startsWith('https://'))assert.ok(ids.some(id=>link==='/lesson/'+id),link)
 }
 const files=snapshots[l.checkpoint]?.files
 if(l.checkpoint){
 assert.ok(files?.['test/app.spec.ts']&&files['package.json'])
 const pkg=JSON.parse(files['package.json'])
 assert.equal(pkg.type,'module')
 assert.match(pkg.scripts.test,/vitest run/)
 for(const [,name,v] of body.matchAll(/(?:^| )(@?[\w/-]+)@(\d+\.\d+\.\d+)/gm)){
 assert.equal(pkg.dependencies[name],'^'+v,name)
 }
 }
 for(const [,lang,code] of body.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)){
 assert.ok(['js','ts','sql','bash','mermaid','caddy'].includes(lang),lang)
 if(lang==='bash'){
 run('bash',['-n','-c',code])
 for(const [,name] of code.matchAll(/^npm (?:run )?(\w+)/gm))assert.ok(['install','init','pkg','test','start','ci'].includes(name),name)
 }
 if(lang==='ts')writeFileSync(join(dir,code.startsWith('export')?'store.ts':'check.ts'),code)
 if(lang==='js'){
 const file=l.id+'.mjs'
 writeFileSync(join(dir,file),code)
 if(['load','intake','persistence'].includes(l.id)&&!process.env.INTEGRATION){run('node',['--check',file]);console.log('syntax only',file);continue}
 if(l.id==='persistence'){
 const {symlinkSync}=await import('node:fs')
 symlinkSync(process.env.PROJECT+'/node_modules',join(dir,'node_modules'))
 }
 console.log(file,run('node',[file]).trim()); js++
 }
 }
}
writeFileSync(join(dir,'package.json'),'{"type":"module"}')
run(process.execPath,[process.cwd()+'/node_modules/typescript/bin/tsc','--strict','--target','es2023','--module','nodenext','store.ts','check.ts'])
assert.equal(run('node',['check.js']).trim(),'Rent')
if(process.env.CHECK_TAGS){
 const refs=run('git',['ls-remote','--tags','https://github.com/usfmah/Docuflow.git'])
 for(const [tag,s] of Object.entries(snapshots))assert.ok(refs.includes(s.commit+'\trefs/tags/'+tag+'\n'),tag)
}
console.log(lessons.length,'lessons,',js,'JS programs executed and TS pair passed')
