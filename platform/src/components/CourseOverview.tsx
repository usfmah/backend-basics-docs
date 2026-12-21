import { archive, courseIndex, getLessonsByArc } from '../data/courseLoader'
interface Props {
 onSelectLesson:(id:string)=>void
 isCompleted:(id:string)=>boolean
 completedCount:number
 totalCount:number
 percentComplete:number
 getArcStats:(id:string)=>{completed:number;total:number;percent:number}
}
export function CourseOverview({isCompleted,onSelectLesson,completedCount,totalCount,getArcStats}:Props){
 const next=courseIndex.lessons.find(l=>!isCompleted(l.id))
 return <div className="overview-container">
 <header className="overview-hero">
 <div className="overview-eyebrow mono">DOCUFLOW · {archive?'V1 ARCHIVE':'CURRICULUM V2'}</div>
 <h1>Backend Engineering from First Principles</h1>
 <p className="overview-desc">{archive?'Original concept and practical pairs based on Sriniously’s series. These examples are historical and may be incomplete.':'Take a text document from a terminal to a private, searchable workspace. Build and test each change locally, then practice deployment and recovery.'}</p>
 <p>{completedCount} of {totalCount} completed · {Math.round(courseIndex.lessons.reduce((n,l)=>n+l.estimatedMinutes,0)/60)} hours estimated</p>
 <div className="resources">{next && <button className="complete-btn" onClick={()=>onSelectLesson(next.id)}>{completedCount?'Continue':'Start'} · {next.title}</button>}
 <a href={archive?'./':'?archive'}>{archive?'Open V2':'Original 62 lessons'}</a></div>
 </header>
 {courseIndex.arcs.map(a=><section className="unit" key={a.id}>
 <span className="arc-kicker mono">{archive?'Archive':'Phase '+a.id} · {getArcStats(a.id).completed}/{getArcStats(a.id).total}</span>
 <h2>{a.shortTitle}</h2>
 {getLessonsByArc(a.id).map(l=><button key={l.id} className="unit-row" onClick={()=>onSelectLesson(l.id)}>
 <span className={'mono '+l.type}>{isCompleted(l.id)?'✓':String(l.courseLessonNumber).padStart(2,'0')}</span>
 <span>{l.title}<small>{l.mainSubject}</small></span><small>{l.estimatedMinutes} min</small>
 </button>)}</section>)}
 </div>
}
