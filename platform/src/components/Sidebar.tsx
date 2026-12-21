import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { courseIndex, getLessonMarkdown } from '../data/courseLoader';
import type { CourseLesson } from '../types/course';

interface SidebarProps {
  activeLessonId: string | null;
  onSelectOverview: () => void;
  onSelectLesson: (lessonId: string) => void;
  isCompleted: (lessonId: string) => boolean;
  completedCount: number;
  totalCount: number;
  percentComplete: number;
  getArcStats: (arcId: string) => { completed: number; total: number; percent: number };
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function Sidebar({
  activeLessonId,
  onSelectOverview,
  onSelectLesson,
  isCompleted,
  completedCount,
  totalCount,
  percentComplete,
  getArcStats,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [openArcs, setOpenArcs] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    courseIndex.arcs.forEach((arc, idx) => {
      initial[arc.id] =
        idx === 0 ||
        courseIndex.lessons.some((l) => l.id === activeLessonId && l.arcId === arc.id);
    });
    return initial;
  });

  useEffect(() => {
    if (!activeLessonId) return;
    const active = courseIndex.lessons.find((l) => l.id === activeLessonId);
    if (active) {
      setOpenArcs((prev) => (prev[active.arcId] ? prev : { ...prev, [active.arcId]: true }));
    }
  }, [activeLessonId]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredByArc = useMemo(() => {
    const map = new Map<string, CourseLesson[]>();
    for (const arc of courseIndex.arcs) {
      const arcLessons = courseIndex.lessons.filter((l) => {
        if (l.arcId !== arc.id) return false;
        if (!normalizedQuery) return true;
        return (
          l.title.toLowerCase().includes(normalizedQuery) ||
          l.mainSubject.toLowerCase().includes(normalizedQuery) ||
          (l.milestone ?? '').toLowerCase().includes(normalizedQuery) ||
          (getLessonMarkdown(l) ?? '').toLowerCase().includes(normalizedQuery) ||
          String(l.courseLessonNumber).padStart(2, '0').includes(normalizedQuery)
        );
      });
      map.set(arc.id, arcLessons);
    }
    return map;
  }, [normalizedQuery]);

  const toggleArc = (arcId: string) => {
    setOpenArcs((prev) => ({ ...prev, [arcId]: !prev[arcId] }));
  };

  return (
    <>
      {mobileOpen && (
        <div className="sidebar-backdrop" onClick={onCloseMobile} aria-hidden="true" />
      )}
      <aside className={`sidebar ${mobileOpen ? 'sidebar-open' : ''}`}>
        <div className="sidebar-brand">
          <button
            type="button"
            className="brand-btn"
            onClick={() => {
              onSelectOverview();
              onCloseMobile();
            }}
          >
            <span className="brand-dot" />
            <span className="brand-title">Backend First Principles</span>
          </button>
          <button
            type="button"
            className="mobile-close-btn"
            onClick={onCloseMobile}
            aria-label="Close navigation"
          >
            <X size={18} />
          </button>
        </div>

        <div className="sidebar-search-wrap">
          <div className="sidebar-search">
            <Search size={14} className="search-icon" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search lessons..."
              aria-label="Search lessons"
            />
            {query && (
              <button
                type="button"
                className="search-clear"
                onClick={() => setQuery('')}
                aria-label="Clear search"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="Course curriculum">
          <button
            type="button"
            className={`nav-root-link ${activeLessonId === null ? 'active' : ''}`}
            onClick={() => {
              onSelectOverview();
              onCloseMobile();
            }}
          >
            <span>Curriculum Overview</span>
            <span className="mono nav-progress-tag">
              {completedCount}/{totalCount}
            </span>
          </button>

          <div className="sidebar-divider" />

          {courseIndex.arcs.map((arc) => {
            const arcLessons = filteredByArc.get(arc.id) ?? [];
            if (normalizedQuery && arcLessons.length === 0) return null;

            const isOpen = normalizedQuery ? true : Boolean(openArcs[arc.id]);
            const stats = getArcStats(arc.id);

            return (
              <div key={arc.id} className="arc-group">
                <button
                  type="button"
                  className="arc-header"
                  onClick={() => toggleArc(arc.id)}
                  aria-expanded={isOpen}
                >
                  <span className="arc-name">
                    {arc.id}. {arc.shortTitle}
                  </span>
                  <span className="arc-right">
                    {stats.completed > 0 && (
                      <span className="mono arc-count">
                        {stats.completed}/{stats.total}
                      </span>
                    )}
                    {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                </button>

                {isOpen && (
                  <div className="arc-lessons">
                    {arcLessons.map((lesson) => {
                      const done = isCompleted(lesson.id);
                      const isActive = activeLessonId === lesson.id;

                      return (
                        <button
                          key={lesson.id}
                          type="button"
                          className={`lesson-nav-item type-${lesson.type} ${
                            isActive ? 'active' : ''
                          }`}
                          onClick={() => {
                            onSelectLesson(lesson.id);
                            onCloseMobile();
                          }}
                          title={`${lesson.type === 'concepts' ? 'Concepts' : 'Practical'}: ${lesson.title}`}
                        >
                          <span className={`type-indicator dot-${lesson.type}`} />
                          <span className="mono lesson-num">
                            {String(lesson.courseLessonNumber).padStart(2, '0')}
                          </span>
                          <span className="lesson-nav-title">{lesson.title}</span>
                          {done && <Check size={13} className="icon-done" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-legend">
            <span className="legend-item">
              <span className="type-indicator dot-concepts" />
              Concepts
            </span>
            <span className="legend-item">
              <span className="type-indicator dot-practical" />
              Practical
            </span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${percentComplete}%` }} />
          </div>
        </div>
      </aside>
    </>
  );
}
