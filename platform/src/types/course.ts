export interface CurriculumArc {id:string;shortTitle:string}
export interface CourseLesson {
 id:string
 title:string
 mainSubject:string
 courseLessonNumber:number
 type:string
 estimatedMinutes:number
 arcId:string
 contentFile:string
 reference:string
 prerequisites:string[]
 checkpoint?:string
}
export interface CourseIndex {arcs:CurriculumArc[];lessons:CourseLesson[]}
export interface TocHeading {id:string;text:string;level:2|3}
