import { courseIndex, getLessonsByArc } from '../data/courseLoader';

interface Props {
  onSelectLesson: (id: string) => void;
  isCompleted: (id: string) => boolean;
  completedCount: number;
  totalCount: number;
  percentComplete: number;
  getArcStats: (id: string) => { completed: number; total: number; percent: number };
}

export function CourseOverview({
  isCompleted,
  onSelectLesson,
  completedCount,
  totalCount,
  percentComplete,
  getArcStats,
}: Props) {
  const next = courseIndex.lessons.find((l) => !isCompleted(l.id));
  const totalHours = Math.round(
    courseIndex.lessons.reduce((sum, l) => sum + l.estimatedMinutes, 0) / 60,
  );
  const conceptCount = courseIndex.lessons.filter((l) => l.type === 'concepts').length;
  const practicalCount = courseIndex.lessons.filter((l) => l.type === 'practical').length;

  return (
    <div className="overview-container">
      <header className="overview-hero">
        <div className="overview-eyebrow mono">
          STANDALONE CURRICULUM · {courseIndex.arcs.length} MODULES · {totalCount} LESSONS
        </div>
        <h1>Backend Engineering from First Principles</h1>
        <p className="overview-desc">
          A complete, self-contained backend engineering textbook and hands-on implementation
          course. Master operating systems, networking, HTTP, Node.js, TypeScript, NestJS,
          PostgreSQL, security, object storage, background processing, caching, search,
          observability, distributed systems, and production operations while progressively
          building DocuFlow in your own editor.
        </p>
        <p className="overview-stats">
          {completedCount} of {totalCount} completed ({percentComplete}%) · {conceptCount} concept
          chapters · {practicalCount} practical builds · ~{totalHours} hours estimated
        </p>
        <div className="resources">
          {next && (
            <button
              type="button"
              className="complete-btn"
              onClick={() => onSelectLesson(next.id)}
            >
              {completedCount ? 'Continue' : 'Start Course'} · {next.title}
            </button>
          )}
        </div>
      </header>

      {courseIndex.arcs.map((arc) => {
        const arcLessons = getLessonsByArc(arc.id);
        const stats = getArcStats(arc.id);
        const moduleHours = (
          arcLessons.reduce((sum, l) => sum + l.estimatedMinutes, 0) / 60
        ).toFixed(1);

        return (
          <section className="unit" key={arc.id}>
            <span className="arc-kicker mono">
              Module {arc.id} · {stats.completed}/{stats.total} completed · ~{moduleHours} hrs
            </span>
            <h2>{arc.shortTitle}</h2>
            <p className="module-desc">{arc.description}</p>
            {arcLessons.map((lesson) => (
              <button
                type="button"
                key={lesson.id}
                className="unit-row"
                onClick={() => onSelectLesson(lesson.id)}
              >
                <span className={`mono ${lesson.type}`}>
                  {isCompleted(lesson.id)
                    ? '✓'
                    : String(lesson.courseLessonNumber).padStart(2, '0')}
                </span>
                <span>
                  {lesson.title}
                  {lesson.milestone && (
                    <span className="milestone-pill mono">{lesson.milestone}</span>
                  )}
                  <small>{lesson.mainSubject}</small>
                </span>
                <small className="mono">{lesson.estimatedMinutes} min</small>
              </button>
            ))}
          </section>
        );
      })}
    </div>
  );
}
