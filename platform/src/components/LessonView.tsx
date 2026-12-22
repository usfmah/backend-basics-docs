import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  Terminal,
} from 'lucide-react';
import {
  courseIndex,
  extractTocHeadings,
  getAdjacentLessons,
  getArcById,
  getLessonById,
  getLessonMarkdown,
} from '../data/courseLoader';
import type { CourseLesson } from '../types/course';
import { MarkdownRenderer } from './MarkdownRenderer';

interface LessonViewProps {
  lesson: CourseLesson;
  onSelectLesson: (lessonId: string) => void;
  onSelectOverview: () => void;
  isCompleted: boolean;
  onToggleComplete: () => void;
}

export function LessonView({
  lesson,
  onSelectLesson,
  onSelectOverview,
  isCompleted,
  onToggleComplete,
}: LessonViewProps) {
  const arc = getArcById(lesson.arcId);
  const { prev, next } = getAdjacentLessons(lesson);
  const markdown = useMemo(() => getLessonMarkdown(lesson), [lesson]);
  const headings = useMemo(
    () => (markdown ? extractTocHeadings(markdown) : []),
    [markdown],
  );
  const [activeHeadingId, setActiveHeadingId] = useState<string>('');

  useEffect(() => {
    if (headings.length === 0) return;
    setActiveHeadingId(headings[0].id);

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((e) => e.isIntersecting);
        if (visible?.target.id) {
          setActiveHeadingId(visible.target.id);
        }
      },
      { rootMargin: '-80px 0px -70% 0px', threshold: 0.1 },
    );

    const elements = headings
      .map((h) => document.getElementById(h.id))
      .filter((el): el is HTMLElement => Boolean(el));

    elements.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [headings, lesson.id]);

  const isConcepts = lesson.type === 'concepts';
  const related = (lesson.relatedLessons ?? [])
    .map((id) => getLessonById(id))
    .filter((l): l is CourseLesson => Boolean(l));

  return (
    <div className={`lesson-shell lesson-shell-${lesson.type}`}>
      <div className="lesson-grid">
        <article className="lesson-article">
          <div className={`lesson-identity-bar bar-${lesson.type}`} />

          <div className="lesson-breadcrumbs">
            <button type="button" className="crumb-link" onClick={onSelectOverview}>
              Curriculum
            </button>
            <span>/</span>
            <span>
              Module {lesson.arcId} · {arc?.shortTitle}
            </span>
          </div>

          <header className="lesson-header">
            <div className="lesson-header-badges">
              <span className={`lesson-badge badge-${lesson.type}`}>
                {isConcepts ? <BookOpen size={13} /> : <Terminal size={13} />}
                <span>
                  {isConcepts
                    ? 'CONCEPTS CHAPTER'
                    : lesson.milestone
                      ? `PRACTICAL · ${lesson.milestone.toUpperCase()}`
                      : 'PRACTICAL IMPLEMENTATION'}
                </span>
              </span>
              <span className="mono lesson-num-badge">
                LESSON {String(lesson.courseLessonNumber).padStart(2, '0')} /{' '}
                {courseIndex.lessons.length}
              </span>
            </div>

            <h1>{lesson.title}</h1>
            <p className="lesson-subject">{lesson.mainSubject}</p>

            <div className="lesson-meta-bar">
              <span className="meta-item">
                <Clock size={14} />
                <span>~{lesson.estimatedMinutes} min study time</span>
              </span>
              <div className="meta-spacer" />
              <button
                type="button"
                className={`complete-btn ${isCompleted ? 'completed' : ''}`}
                onClick={onToggleComplete}
              >
                {isCompleted ? <CheckCircle2 size={15} /> : <Circle size={15} />}
                <span>{isCompleted ? 'Completed' : 'Mark Complete'}</span>
              </button>
            </div>

            {lesson.prerequisites.length > 0 && (
              <div className="prereq-strip">
                <span className="mono prereq-label">Prerequisites:</span>
                {lesson.prerequisites.map((id) => {
                  const target = getLessonById(id);
                  return target ? (
                    <button
                      type="button"
                      key={id}
                      className="crumb-link"
                      onClick={() => onSelectLesson(id)}
                    >
                      {String(target.courseLessonNumber).padStart(2, '0')}. {target.title}
                    </button>
                  ) : null;
                })}
              </div>
            )}
          </header>

          {headings.length > 0 && (
            <details key={lesson.id} className="mobile-toc">
              <summary>On this page</summary>
              {headings.map((h) => (
                <button
                  type="button"
                  key={h.id}
                  onClick={() => document.getElementById(h.id)?.scrollIntoView()}
                >
                  {h.text}
                </button>
              ))}
              <div className="mobile-toc-links">
                <a href={`https://github.com/usfmah/backend-basics-docs/edit/curriculum-v2/course/curriculum/${lesson.contentFile}`} target="_blank" rel="noreferrer">Edit this lesson</a>
                <a href="https://github.com/usfmah/backend-basics-docs/issues/new" target="_blank" rel="noreferrer">Report an issue</a>
              </div>
            </details>
          )}

          {markdown && (
            <MarkdownRenderer
              markdown={markdown}
              lessonId={lesson.id}
              onNavigateLesson={onSelectLesson}
            />
          )}

          {(related.length > 0 || lesson.references.length > 0) && (
            <section className="lesson-extra-links">
              {related.length > 0 && (
                <div className="related-box">
                  <span className="mono extra-label">Related Lessons</span>
                  <div className="resources">
                    {related.map((rel) => (
                      <button
                        type="button"
                        key={rel.id}
                        className="crumb-link"
                        onClick={() => onSelectLesson(rel.id)}
                      >
                        Lesson {String(rel.courseLessonNumber).padStart(2, '0')} · {rel.title}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {lesson.references.length > 0 && (
                <div className="references-box">
                  <span className="mono extra-label">Optional External References</span>
                  <div className="resources">
                    {lesson.references.map((ref) => (
                      <a key={ref.url} href={ref.url} target="_blank" rel="noreferrer">
                        <span>{ref.title}</span> <ExternalLink size={12} />
                      </a>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          <footer className="lesson-footer-nav">
            {prev ? (
              <button
                type="button"
                className="footer-nav-card prev"
                onClick={() => onSelectLesson(prev.id)}
              >
                <span className="footer-nav-dir">
                  <ArrowLeft size={14} />
                  <span>Previous Lesson</span>
                </span>
                <span className="footer-nav-meta mono">
                  Lesson {String(prev.courseLessonNumber).padStart(2, '0')} ·{' '}
                  {prev.type === 'concepts' ? 'Concepts' : 'Practical'}
                </span>
                <span className="footer-nav-title">{prev.title}</span>
              </button>
            ) : (
              <button
                type="button"
                className="footer-nav-card prev"
                onClick={onSelectOverview}
              >
                <span className="footer-nav-dir">
                  <ArrowLeft size={14} />
                  <span>Back to Overview</span>
                </span>
                <span className="footer-nav-title">Course Curriculum Map</span>
              </button>
            )}

            {next && (
              <button
                type="button"
                className="footer-nav-card next"
                onClick={() => onSelectLesson(next.id)}
              >
                <span className="footer-nav-dir">
                  <span>Next Lesson</span>
                  <ArrowRight size={14} />
                </span>
                <span className="footer-nav-meta mono">
                  Lesson {String(next.courseLessonNumber).padStart(2, '0')} ·{' '}
                  {next.type === 'concepts' ? 'Concepts' : 'Practical'}
                </span>
                <span className="footer-nav-title">{next.title}</span>
              </button>
            )}
          </footer>
        </article>

        {headings.length > 0 && (
          <aside className="lesson-toc" aria-label="On this page">
            <div className="toc-sticky">
              <div className="toc-title mono">ON THIS PAGE</div>
              <ul className="toc-list">
                {headings.map((h) => (
                  <li
                    key={h.id}
                    className={`toc-item level-${h.level} ${
                      activeHeadingId === h.id ? 'active' : ''
                    }`}
                  >
                    <a
                      href={`#${h.id}`}
                      aria-current={activeHeadingId === h.id ? 'location' : undefined}
                      onClick={(e) => {
                        e.preventDefault();
                        const target = document.getElementById(h.id);
                        if (target) {
                          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          setActiveHeadingId(h.id);
                        }
                      }}
                    >
                      {h.text}
                    </a>
                  </li>
                ))}
              </ul>
              <div className="toc-contribute">
                <a
                  href={`https://github.com/usfmah/backend-basics-docs/edit/curriculum-v2/course/curriculum/${lesson.contentFile}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Edit this lesson <ExternalLink size={12} />
                </a>
                <a
                  href={`https://github.com/usfmah/backend-basics-docs/issues/new?title=${encodeURIComponent(`Lesson feedback: ${lesson.title}`)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Report an issue <ExternalLink size={12} />
                </a>
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
