import rawCourseIndex from '@content/course-index.json';
import type { CourseIndex, CourseLesson, CurriculumArc, TocHeading } from '../types/course';

import modern from '../../../course/v2/course-index.json';
export const archive = new URLSearchParams(location.search).has('archive')
export const courseIndex:CourseIndex = archive ? {
 arcs:rawCourseIndex.arcs,
 lessons:rawCourseIndex.lessons.map(l=>({...l,reference:l.videoUrl,prerequisites:[],contentFile:l.contentFile!}))
} : modern;


// Dynamically load all published markdown lessons from course/content/lessons/*.md
const lessonMarkdownModules = import.meta.glob<string>(
  ['../../../course/content/lessons/*.md','../../../course/v2/lessons/*.md'],
  {
    query: '?raw',
    import: 'default',
    eager: true,
  },
);

const markdownByFilename = new Map<string, string>();
for (const [fullPath, content] of Object.entries(lessonMarkdownModules)) {
  const filename = fullPath.split('/').pop();
  if (filename) {
    markdownByFilename.set(filename, content);
  }
}

export function getLessonMarkdown(lesson: CourseLesson): string | null {
  if (!lesson.contentFile) return null;
  const filename = lesson.contentFile.split('/').pop();
  if (!filename) return null;
  return markdownByFilename.get(filename) ?? null;
}

export function getLessonById(id: string): CourseLesson | undefined {
  return courseIndex.lessons.find((l) => l.id === id);
}

export function getArcById(arcId: string): CurriculumArc | undefined {
  return courseIndex.arcs.find((a) => a.id === arcId);
}

export function getLessonsByArc(arcId: string): CourseLesson[] {
  return courseIndex.lessons.filter((l) => l.arcId === arcId);
}

export function getAdjacentLessons(lesson: CourseLesson): {
  prev: CourseLesson | null;
  next: CourseLesson | null;
} {
  const idx = courseIndex.lessons.findIndex((l) => l.id === lesson.id);
  return {
    prev: idx > 0 ? courseIndex.lessons[idx - 1] : null,
    next: idx >= 0 && idx < courseIndex.lessons.length - 1 ? courseIndex.lessons[idx + 1] : null,
  };
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

export function extractTocHeadings(markdown: string): TocHeading[] {
  const headings: TocHeading[] = [];
  let inCodeBlock = false;
  for (const line of markdown.split('\n')) {
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const match = /^(#{2,3})\s+(.+)$/.exec(line.trim());
    if (match) {
      const level = match[1].length as 2 | 3;
      const text = match[2].replace(/`/g, '').trim();
      headings.push({
        id: slugifyHeading(text),
        text,
        level,
      });
    }
  }
  return headings;
}
