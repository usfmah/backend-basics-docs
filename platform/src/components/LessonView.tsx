import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FileText,
  Terminal,
  Video,
} from 'lucide-react';
import {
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
  const pairedLesson = getLessonById(lesson.pairedLessonId);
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

  return (
    <div className={`lesson-shell lesson-shell-${lesson.type}`}>
      <div className="lesson-grid">
        <article className="lesson-article">
          <div className={`lesson-identity-bar bar-${lesson.type}`} />

          <div className="lesson-breadcrumbs mono">
            <button type="button" className="crumb-link" onClick={onSelectOverview}>
              Course
            </button>
            <span>/</span>
            <span>{arc ? `Arc 0${arc.order}: ${arc.shortTitle}` : lesson.arcId}</span>
            <span>/</span>
            <span>Video {String(lesson.originalLessonNumber).padStart(2, '0')}</span>
          </div>

          <header className="lesson-header">
            <div className="lesson-header-badges">
              <span className={`lesson-badge badge-${lesson.type}`}>
                {isConcepts ? <BookOpen size={13} /> : <Terminal size={13} />}
                <span>
                  {isConcepts ? 'CONCEPTS LESSON' : 'PRACTICAL APPLICATION · DOCUFLOW'}
                </span>
              </span>
              <span className="mono lesson-num-badge">
                LESSON {String(lesson.courseLessonNumber).padStart(2, '0')} / 62
              </span>
              <span className="domain-badge">{lesson.domain}</span>
            </div>

            <h1>{lesson.title}</h1>
            <p className="lesson-subject">{lesson.mainSubject}</p>

            <div className="lesson-meta-bar">
              <span className="meta-item">
                <Clock size={14} />
                <span>~{lesson.estimatedMinutes} min</span>
              </span>
              <a
                href={lesson.videoUrl}
                target="_blank"
                rel="noreferrer"
                className="meta-item meta-link"
              >
                <Video size={14} />
                <span>
                  Original Video {String(lesson.originalLessonNumber).padStart(2, '0')} (
                  {lesson.videoDurationFormatted})
                </span>
                <ExternalLink size={12} />
              </a>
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

            {pairedLesson && (
              <div className={`pair-banner pair-banner-${pairedLesson.type}`}>
                <div className="pair-banner-text">
                  <span className="mono pair-banner-label">
                    {isConcepts ? 'PAIRED PRACTICAL LESSON' : 'PAIRED CONCEPTS LESSON'}
                  </span>
                  <span className="pair-banner-title">
                    Lesson {String(pairedLesson.courseLessonNumber).padStart(2, '0')}:{' '}
                    {pairedLesson.title}
                  </span>
                </div>
                <button
                  type="button"
                  className="pair-jump-btn"
                  onClick={() => onSelectLesson(pairedLesson.id)}
                >
                  <span>{isConcepts ? 'Apply in DocuFlow' : 'Review Concepts'}</span>
                  <ArrowRight size={14} />
                </button>
              </div>
            )}
          </header>

          {markdown ? (
            <MarkdownRenderer
              markdown={markdown}
              lessonId={lesson.id}
              onNavigateLesson={onSelectLesson}
            />
          ) : (
            <section className="upcoming-preview">
              <div className="upcoming-banner">
                <FileText size={18} />
                <div>
                  <div className="upcoming-title">
                    Curriculum Preview · Full Lesson Guide Upcoming
                  </div>
                  <p>
                    This lesson is part of the verified 62-lesson curriculum, grounded in Phase 0
                    transcript analysis of <strong>{lesson.originalVideoTitle}</strong>. Full
                    written prose and DocuFlow exercises are authored progressively rather than
                    fabricated.
                  </p>
                </div>
              </div>

              <div className="preview-block">
                <h2>Verified Learning Objectives</h2>
                <ul>
                  {lesson.learningObjectives.map((obj, idx) => (
                    <li key={idx}>{obj}</li>
                  ))}
                </ul>
              </div>

              <div className="preview-block">
                <h2>Primary Concepts Covered in Original Video</h2>
                <div className="preview-chips">
                  {lesson.primaryConcepts.map((c) => (
                    <span key={c} className="preview-chip">
                      {c}
                    </span>
                  ))}
                </div>
              </div>

              {lesson.engineeringProblems.length > 0 && (
                <div className="preview-block">
                  <h2>Engineering Problems Addressed</h2>
                  <ul>
                    {lesson.engineeringProblems.map((prob, idx) => (
                      <li key={idx}>{prob}</li>
                    ))}
                  </ul>
                </div>
              )}

              {lesson.dependsOnOriginalLessons.length > 0 && (
                <div className="preview-block">
                  <h2>Prerequisite Original Lessons</h2>
                  <div className="preview-chips">
                    {lesson.dependsOnOriginalLessons.map((depOrig) => {
                      const targetNum = (depOrig - 1) * 2 + 1;
                      const targetId = `${String(targetNum).padStart(2, '0')}-concepts`;
                      return (
                        <button
                          key={depOrig}
                          type="button"
                          className="preview-dep-btn mono"
                          onClick={() => onSelectLesson(targetId)}
                        >
                          Original Lesson {String(depOrig).padStart(2, '0')} →
                        </button>
                      );
                    })}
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
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
