import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkDirective from 'remark-directive';
import { toString as mdastToString } from 'mdast-util-to-string';
import rawCurriculum from '@curriculum/course-index.json';
import { remarkLearningBlocks } from './remarkLearningBlocks';
import type { CourseIndex, CourseLesson, CurriculumArc, TocHeading } from '../types/course';

export const courseIndex = rawCurriculum as CourseIndex;

const lessonMarkdownModules = import.meta.glob<string>(
  '../../../course/curriculum/lessons/*.md',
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

interface AstNode {
  type: string;
  name?: string;
  depth?: number;
  value?: string;
  children?: AstNode[];
}

const HIDDEN_CONTAINERS = new Set(['hint', 'solution', 'complete-implementation']);
const mdParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkDirective)
  .use(remarkLearningBlocks);

function parseLessonAst(markdown: string): AstNode {
  const parsed = mdParser.parse(markdown);
  return mdParser.runSync(parsed) as unknown as AstNode;
}

const searchableTextCache = new Map<string, string>();

function collectVisibleSearchText(node: AstNode, parts: string[]) {
  if (node.type === 'containerDirective' && node.name && HIDDEN_CONTAINERS.has(node.name)) {
    return;
  }
  if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'text') {
    if (node.value) parts.push(node.value);
    return;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectVisibleSearchText(child, parts);
    }
  }
}

export function getLessonMarkdown(lesson: CourseLesson): string | null {
  if (!lesson.contentFile) return null;
  const filename = lesson.contentFile.split('/').pop();
  if (!filename) return null;
  return markdownByFilename.get(filename) ?? null;
}

/**
 * Returns lowercased searchable text for a lesson while excluding hidden
 * hint, solution, and collapsed complete-implementation blocks so search
 * never leaks answers prematurely.
 */
export function getSearchableLessonText(lesson: CourseLesson): string {
  const cached = searchableTextCache.get(lesson.id);
  if (cached !== undefined) return cached;
  const markdown = getLessonMarkdown(lesson);
  if (!markdown) {
    searchableTextCache.set(lesson.id, '');
    return '';
  }
  const tree = parseLessonAst(markdown);
  const parts: string[] = [];
  collectVisibleSearchText(tree, parts);
  const text = parts.join(' ').toLowerCase();
  searchableTextCache.set(lesson.id, text);
  return text;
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

/**
 * Extracts visible H2/H3 headings from the Markdown AST while ignoring
 * headings inside collapsed hint, solution, or complete-implementation blocks.
 */
export function extractTocHeadings(markdown: string): TocHeading[] {
  const tree = parseLessonAst(markdown);
  const headings: TocHeading[] = [];

  function walk(node: AstNode) {
    if (
      node.type === 'containerDirective' &&
      node.name &&
      HIDDEN_CONTAINERS.has(node.name)
    ) {
      return;
    }
    if (node.type === 'heading' && (node.depth === 2 || node.depth === 3)) {
      const text = mdastToString(node as never).trim();
      if (text) {
        headings.push({
          id: slugifyHeading(text),
          text,
          level: node.depth,
        });
      }
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  walk(tree);
  return headings;
}
