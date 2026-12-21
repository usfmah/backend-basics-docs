import { useCallback, useEffect, useState } from 'react';
import { Menu } from 'lucide-react';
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
  const [light,setLight]=useState(()=>{try{return localStorage.getItem("flow-theme")==="light"}catch{return false}})
  useEffect(()=>{document.documentElement.classList.toggle("light",light);try{localStorage.setItem("flow-theme",light?"light":"dark")}catch{}},[light])
  const [activeLessonId, setActiveLessonId] = useState<string | null>(() =>
    parseLessonIdFromHash(),
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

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

  const activeLesson = activeLessonId ? getLessonById(activeLessonId) ?? null : null;

  return (
    <div className="app-layout">
      <header className="mobile-topbar">
        <button
          type="button"
          className="mobile-menu-btn"
          onClick={() => setMobileMenuOpen(true)}
          aria-label="Open course navigation"
        >
          <Menu size={18} />
        </button>
        <button
          type="button"
          className="mobile-topbar-title"
          onClick={navigateToOverview}
        >
          Backend First Principles · DocuFlow
        </button>
        <span className="mono mobile-progress">{percentComplete}%</span>
      </header>

      <Sidebar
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
        <button className="theme-switch" aria-pressed={light} onClick={()=>setLight(!light)}>{light?"Dark":"Light"} theme</button>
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
