import { useCallback, useEffect, useState } from 'react';
import { archive,courseIndex } from '../data/courseLoader';

const STORAGE_KEY = archive ? 'bffp_docuflow_completed_lessons_v1' : 'docuflow.v2';

function readInitial(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => courseIndex.lessons.some(l=>l.id===x)) : [];
  } catch {
    return [];
  }
}

export function useProgress() {
  const [completedIds, setCompletedIds] = useState<Set<string>>(() => new Set(readInitial()));

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(completedIds)));
    } catch {
      // Ignore storage quota errors
    }
  }, [completedIds]);

  const toggleComplete = useCallback((lessonId: string) => {
    setCompletedIds((prev) => {
      const next = new Set(prev);
      if (next.has(lessonId)) {
        next.delete(lessonId);
      } else {
        next.add(lessonId);
      }
      return next;
    });
  }, []);

  const isCompleted = useCallback(
    (lessonId: string) => completedIds.has(lessonId),
    [completedIds],
  );

  const completedCount = completedIds.size;
  const totalCount = courseIndex.lessons.length;
  const percentComplete = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const getArcStats = useCallback(
    (arcId: string) => {
      const arcLessons = courseIndex.lessons.filter((l) => l.arcId === arcId);
      const done = arcLessons.filter((l) => completedIds.has(l.id)).length;
      return {
        completed: done,
        total: arcLessons.length,
        percent: arcLessons.length > 0 ? Math.round((done / arcLessons.length) * 100) : 0,
      };
    },
    [completedIds],
  );

  return {
    completedIds,
    completedCount,
    totalCount,
    percentComplete,
    toggleComplete,
    isCompleted,
    getArcStats,
  };
}
