export type LessonType = 'concepts' | 'practical';
export type LessonStatus = 'published' | 'upcoming';

export interface CourseMetadata {
  title: string;
  subtitle: string;
  description: string;
  instructor: string;
  sourcePlaylistUrl: string;
  projectName: string;
  projectStack: string[];
  totalOriginalVideos: number;
  totalLessons: number;
  publishedLessons: number;
  totalVideoDurationFormatted: string;
  estimatedTotalHours: number;
}

export interface CurriculumArc {
  id: string;
  order: number;
  title: string;
  shortTitle: string;
  summary: string;
  originalLessonRange: [number, number];
  courseLessonRange: [number, number];
}

export interface CourseLesson {
  id: string;
  courseLessonNumber: number;
  originalLessonNumber: number;
  type: LessonType;
  title: string;
  originalVideoTitle: string;
  videoId: string;
  videoUrl: string;
  videoDurationFormatted: string;
  videoDurationSeconds: number;
  estimatedMinutes: number;
  arcId: string;
  domain: string;
  mainSubject: string;
  status: LessonStatus;
  contentFile: string | null;
  pairedLessonId: string;
  learningObjectives: string[];
  primaryConcepts: string[];
  engineeringProblems: string[];
  dependsOnOriginalLessons: number[];
}

export interface CourseIndex {
  schemaVersion: string;
  course: CourseMetadata;
  arcs: CurriculumArc[];
  lessons: CourseLesson[];
}

export interface TocHeading {
  id: string;
  text: string;
  level: 2 | 3;
}
