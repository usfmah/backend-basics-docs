import { useCallback, useEffect, useState } from 'react';
import { Github, Menu, Moon, Search, Sun } from 'lucide-react';
import { getLessonById } from './data/courseLoader';
import { useProgress } from './hooks/useProgress';
import { Sidebar } from './components/Sidebar';
import { CourseOverview } from './components/CourseOverview';
import { LessonView } from './components/LessonView';

function parseLessonIdFromHash(): string | null {
  const hash = window.location.hash.replace(/^#\/?/, '');
  if (hash.startsWith('lesson/')) {
    const id = hash.slice('lesson/'.length).split('#')[0];
    return getLessonById(id) ? id : null;
  }
  return null;
}

export function App() {
  const [light, setLight] = useState(() => {
    try {
      const saved = localStorage.getItem('flow-theme');
      if (saved === 'dark') return false;
      if (saved === 'light') return true;
      return !window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
      return !window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  });

  useEffect(() => {
    document.documentElement.classList.toggle('light', light);
    document.documentElement.classList.toggle('dark', !light);
    try {
      localStorage.setItem('flow-theme', light ? 'light' : 'dark');
    } catch {
      // Ignore storage errors
    }
  }, [light]);

  const [activeLessonId, setActiveLessonId] = useState<string | null>(() =>
    parseLessonIdFromHash(),
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  const focusSearch = useCallback(() => {
    if (window.matchMedia('(max-width: 1050px)').matches) {
      setMobileMenuOpen(true);
      window.setTimeout(() => window.dispatchEvent(new Event('focus-course-search')), 80);
    } else {
      document.querySelector<HTMLInputElement>('.header-search-input')?.focus();
    }
  }, []);

  const {
    completedCount,
    totalCount,
    percentComplete,
    isCompleted,
    toggleComplete,
    getArcStats,
  } = useProgress();

  useEffect(() => {
    const handleHashChange = () => {
      setActiveLessonId(parseLessonIdFromHash());
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        focusSearch();
      } else if (event.key === 'Escape') {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [focusSearch]);

  const navigateToOverview = useCallback(() => {
    window.location.hash = '/';
    setActiveLessonId(null);
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const navigateToLesson = useCallback((lessonId: string) => {
    window.location.hash = `/lesson/${lessonId}`;
    setActiveLessonId(lessonId);
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const activeLesson = activeLessonId ? (getLessonById(activeLessonId) ?? null) : null;

  return (
    <div className="app-layout">
      <header className="site-header">
        <button
          type="button"
          className="mobile-menu-btn"
          onClick={() => setMobileMenuOpen(true)}
          aria-label="Open course navigation"
        >
          <Menu size={18} />
        </button>
        <button type="button" className="site-brand" onClick={navigateToOverview}>
          <span className="brand-mark mono">be/</span>
          <span className="brand-copy">Backend Engineering <span>from first principles</span></span>
        </button>
        <label className="header-search">
          <Search size={15} />
          <input
            className="header-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') setQuery(''); }}
            aria-label="Search the handbook"
            placeholder="Search lessons and topics"
          />
          <kbd>Ctrl / ⌘ K</kbd>
        </label>
        <button type="button" className="header-search-mobile" onClick={focusSearch} aria-label="Search the handbook (Control or Command K)">
          <Search size={16} />
        </button>
        <span className="header-progress mono">{completedCount}/{totalCount} lessons · {percentComplete}%</span>
        <button
          type="button"
          className="theme-switch"
          aria-label={light ? 'Switch to dark theme' : 'Switch to light theme'}
          aria-pressed={!light}
          onClick={() => setLight((prev) => !prev)}
        >
          {light ? <Moon size={15} /> : <Sun size={15} />}
          <span>{light ? 'Dark theme' : 'Light theme'}</span>
        </button>
        <a className="header-github" href="https://github.com/usfmah/backend-basics-docs" target="_blank" rel="noreferrer" aria-label="Backend Engineering handbook on GitHub">
          <Github size={16} /><span>GitHub</span>
        </a>
      </header>

      <Sidebar
        query={query}
        onQueryChange={setQuery}
        activeLessonId={activeLesson?.id ?? null}
        onSelectOverview={navigateToOverview}
        onSelectLesson={navigateToLesson}
        isCompleted={isCompleted}
        completedCount={completedCount}
        totalCount={totalCount}
        percentComplete={percentComplete}
        getArcStats={getArcStats}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <main className="main-content">
        {activeLesson ? (
          <LessonView
            lesson={activeLesson}
            onSelectLesson={navigateToLesson}
            onSelectOverview={navigateToOverview}
            isCompleted={isCompleted(activeLesson.id)}
            onToggleComplete={() => toggleComplete(activeLesson.id)}
          />
        ) : (
          <CourseOverview
            onSelectLesson={navigateToLesson}
            isCompleted={isCompleted}
            completedCount={completedCount}
            totalCount={totalCount}
            percentComplete={percentComplete}
            getArcStats={getArcStats}
          />
        )}
      </main>
    </div>
  );
}
