export interface ExternalReference {
  title: string;
  url: string;
}

export interface CurriculumArc {
  id: string;
  title: string;
  shortTitle: string;
  description: string;
}

export interface CourseLesson {
  id: string;
  title: string;
  mainSubject: string;
  courseLessonNumber: number;
  type: 'concepts' | 'practical';
  estimatedMinutes: number;
  arcId: string;
  contentFile: string;
  prerequisites: string[];
  relatedLessons?: string[];
  milestone?: string;
  references: ExternalReference[];
  reference: string;
}

export interface CourseIndex {
  arcs: CurriculumArc[];
  lessons: CourseLesson[];
}

export interface TocHeading {
  id: string;
  text: string;
  level: 2 | 3;
}
