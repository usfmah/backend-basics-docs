import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
const {Client}=createRequire(process.env.PROJECT+'/package.json')('pg')
const db=()=>new Client({connectionString:process.env.DATABASE_URL})
const a=db(),b=db()
await a.connect()
await b.connect()
const schema='flow_lab_'+process.pid
try{
 await a.query('CREATE SCHEMA '+schema)
 for(const conn of [a,b])await conn.query('SET search_path TO '+schema)
 const blocks=id=>[...readFileSync('../course/v2/lessons/'+id+'.md','utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map(m=>m[1])
 const execute=id=>a.query(blocks(id)[0])
 assert.equal((await execute('rows')).at(-1).rows[0].name,'Acme')
 assert.equal((await execute('plans')).length,6)
 const [lock,wait]=blocks('isolation')
 await a.query(lock)
 const competing=b.query(wait)
 await new Promise(r=>setTimeout(r,200))
 await a.query('COMMIT')
 await assert.rejects(competing,{code:'23505'})
 assert.equal((await execute('outbox')).at(-1).rows[0].id,1)
 const result=await execute('search')
 assert.deepEqual(result.slice(1).map(r=>Object.values(r.rows[0])[0]),[true,false])
 console.log('SQL examples and duplicate reservation passed')
}finally{
 await a.query('ROLLBACK')
 await a.query('DROP SCHEMA '+schema+' CASCADE')
 await Promise.all([a.end(),b.end()])
}
