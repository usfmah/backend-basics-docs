import {useState} from 'react'
import snapshots from '../../../course/v2/checkpoints.json'
import {MarkdownRenderer} from './MarkdownRenderer'

export function Comparison({tag}:{tag:string}){
 const [file,setFile]=useState('')
 const snapshot=snapshots[tag as keyof typeof snapshots]
 const files:Record<string,string>=snapshot.files
 const language=file==='Dockerfile'?'dockerfile':file.split('.').pop()
 return <section className="comparison">
 <h2>Compare your implementation</h2>
 <p>Try the exercise first. Open one file at a time to check the changes since the previous milestone. Paths start at the DocuFlow project root.</p>
 <select aria-label="Checkpoint file" value={file} onChange={e=>setFile(e.target.value)}>
 <option value="">Choose a file · {tag}</option>
 {Object.keys(files).map(name=><option key={name}>{name}</option>)}
 </select>
 {file && <MarkdownRenderer lessonId={tag} onNavigateLesson={()=>{}} markdown={'```'+language+'\n'+files[file]+'\n```'}/>}
 </section>
}
