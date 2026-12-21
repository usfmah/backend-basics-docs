import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
const git=(...args)=>execFileSync('git',['-C',process.argv[2],...args],{encoding:'utf8'}).trimEnd()
const dir='../course/v2/'
const catalog=JSON.parse(readFileSync(dir+'course-index.json'))
const snapshots={}
let prev
for (const id of 'nest pages persistence access objects recovery cache shutdown events release'.split(' ')){
 const tag='v2-'+id
 const commit=git('rev-parse',tag+'^{commit}')
 catalog.lessons.find(l=>l.id===id).checkpoint=tag
 const names=git('ls-tree','-r','--name-only',commit).split('\n').filter(n=>/^(src\/|test\/|migrations\/|\.github\/|Dockerfile|\.dockerignore|.*\.(mjs|ts|yaml|json|sh)$)/.test(n)&&!n.includes('package-lock')&&!n.startsWith('.ox'))
 const files={}
 for(const n of names){
 const code=git('show',commit+':'+n)
 if(!prev||git('diff',prev,commit,'--',n)||n==='package.json')files[n]=code
 }
 snapshots[tag]={commit,files}
 prev=commit
}
writeFileSync(dir+'checkpoints.json',JSON.stringify(snapshots,null,2)+'\n')
writeFileSync(dir+'course-index.json',JSON.stringify(catalog,null,2)+'\n')
