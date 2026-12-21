import { ArrowRight, Check, ExternalLink } from 'lucide-react';
import { courseIndex, getLessonsByArc } from '../data/courseLoader';
import type { CourseLesson } from '../types/course';

interface CourseOverviewProps {
  onSelectLesson: (lessonId: string) => void;
  isCompleted: (lessonId: string) => boolean;
  completedCount: number;
  totalCount: number;
  percentComplete: number;
  getArcStats: (arcId: string) => { completed: number; total: number; percent: number };
}

interface LessonPair {
  originalNumber: number;
  durationFormatted: string;
  concepts: CourseLesson;
  practical: CourseLesson;
}

function groupIntoPairs(lessons: CourseLesson[]): LessonPair[] {
  const pairs: LessonPair[] = [];
  for (let i = 0; i < lessons.length; i += 2) {
    const concepts = lessons[i];
    const practical = lessons[i + 1];
    if (concepts && practical) {
      pairs.push({
        originalNumber: concepts.originalLessonNumber,
        durationFormatted: concepts.videoDurationFormatted,
        concepts,
        practical,
      });
    }
  }
  return pairs;
}

export function CourseOverview({
  onSelectLesson,
  isCompleted,
  completedCount,
  totalCount,
  percentComplete,
  getArcStats,
}: CourseOverviewProps) {
  const { course, arcs } = courseIndex;

  const nextRecommended =
    courseIndex.lessons.find((l) => l.status === 'published' && !isCompleted(l.id)) ??
    courseIndex.lessons[0];

  return (
    <div className="overview-container">
      <header className="overview-hero">
        <div className="overview-eyebrow mono">
          BACKEND ENGINEERING · NESTJS + TYPESCRIPT
        </div>

        <h1>{course.title}</h1>
        <p className="overview-desc">{course.description}</p>

        <div className="overview-stats-strip">
          <span>
            <strong>{course.totalLessons}</strong> lessons (31 Concepts + 31 Practical)
          </span>
          <span className="dot-sep">·</span>
          <span>
            <strong>~{course.estimatedTotalHours}h</strong> guided journey
          </span>
          <span className="dot-sep">·</span>
          <span>
            <strong>
              {completedCount}/{totalCount}
            </strong>{' '}
            completed ({percentComplete}%)
          </span>
        </div>

        <div className="hero-actions">
          <button
            type="button"
            className="btn-primary"
            onClick={() => onSelectLesson(nextRecommended.id)}
          >
            <span>
              {completedCount === 0
                ? 'Start Lesson 01'
                : `Continue Lesson ${String(nextRecommended.courseLessonNumber).padStart(2, '0')}`}
            </span>
            <ArrowRight size={15} />
          </button>

          <a
            href={course.sourcePlaylistUrl}
            target="_blank"
            rel="noreferrer"
            className="btn-ghost"
          >
            <span>Original Playlist ({course.instructor})</span>
            <ExternalLink size={14} />
          </a>
        </div>
      </header>

      <section className="model-strip" aria-label="Lesson structure">
        <div className="model-item">
          <span className="type-indicator dot-concepts" />
          <div>
            <strong>Concepts Lessons (Odd)</strong> — Faithful to the instructor&apos;s lecture
            sequence, terminology, and mental models, plus deep-dive extensions.
          </div>
        </div>
        <div className="model-item">
          <span className="type-indicator dot-practical" />
          <div>
            <strong>Practical Application (Even)</strong> — Step-by-step guidance to build{' '}
            <strong>DocuFlow</strong> progressively in NestJS without premature complexity.
          </div>
        </div>
      </section>

      <section className="arcs-section">
        {arcs.map((arc) => {
          const pairs = groupIntoPairs(getLessonsByArc(arc.id));
          const stats = getArcStats(arc.id);

          return (
            <div key={arc.id} className="arc-section-block">
              <div className="arc-section-head">
                <div>
                  <span className="arc-kicker mono">ARC 0{arc.order}</span>
                  <h2>{arc.shortTitle}</h2>
                  <p className="arc-summary">{arc.summary}</p>
                </div>
                <span className="mono arc-stat-pill">
                  {stats.completed}/{stats.total}
                </span>
              </div>

              <div className="curriculum-list">
                {pairs.map((pair) => {
                  const cDone = isCompleted(pair.concepts.id);
                  const pDone = isCompleted(pair.practical.id);

                  return (
                    <div key={pair.originalNumber} className="curriculum-pair">
                      <button
                        type="button"
                        className="curriculum-row row-concepts"
                        onClick={() => onSelectLesson(pair.concepts.id)}
                      >
                        <span className="type-indicator dot-concepts" />
                        <span className="mono row-num">
                          {String(pair.concepts.courseLessonNumber).padStart(2, '0')}
                        </span>
                        <span className="row-type mono">Concepts</span>
                        <span className="row-title">{pair.concepts.title}</span>
                        <span className="row-end mono">
                          {cDone ? <Check size={14} className="icon-done" /> : pair.durationFormatted}
                        </span>
                      </button>

                      <button
                        type="button"
                        className="curriculum-row row-practical"
                        onClick={() => onSelectLesson(pair.practical.id)}
                      >
                        <span className="type-indicator dot-practical" />
                        <span className="mono row-num">
                          {String(pair.practical.courseLessonNumber).padStart(2, '0')}
                        </span>
                        <span className="row-type mono">Practical</span>
                        <span className="row-title">{pair.practical.title}</span>
                        <span className="row-end mono">
                          {pDone ? (
                            <Check size={14} className="icon-done" />
                          ) : (
                            `~${pair.practical.estimatedMinutes}m`
                          )}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </section>
    </div>
  );
}
