import React, { useId, useState } from 'react';
import {
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Compass,
  Eye,
  EyeOff,
  FileCode2,
  FlaskConical,
  Lightbulb,
  Wrench,
} from 'lucide-react';

const EXERCISE_TYPE_META: Record<
  string,
  { label: string; badgeClass: string; Icon: React.ComponentType<{ size?: number }> }
> = {
  'your-turn': {
    label: 'Your Turn',
    badgeClass: 'ex-badge-your-turn',
    Icon: Code2,
  },
  'predict-output': {
    label: 'Predict the Output',
    badgeClass: 'ex-badge-predict',
    Icon: Compass,
  },
  'find-the-bug': {
    label: 'Find the Bug',
    badgeClass: 'ex-badge-bug',
    Icon: Bug,
  },
  'design-challenge': {
    label: 'Design Challenge',
    badgeClass: 'ex-badge-design',
    Icon: Lightbulb,
  },
  refactoring: {
    label: 'Refactoring Exercise',
    badgeClass: 'ex-badge-refactor',
    Icon: Wrench,
  },
  'testing-challenge': {
    label: 'Testing Challenge',
    badgeClass: 'ex-badge-testing',
    Icon: FlaskConical,
  },
};

export interface HintItemProps {
  'data-hint-title'?: string;
  children?: React.ReactNode;
}

export function HintItem({ children }: HintItemProps) {
  return <>{children}</>;
}

export interface SolutionItemProps {
  'data-solution-title'?: string;
  children?: React.ReactNode;
}

export function SolutionItem({ children }: SolutionItemProps) {
  return <>{children}</>;
}

export interface ExerciseBlockProps {
  exerciseId: string;
  exerciseType: string;
  title: string;
  children?: React.ReactNode;
}

export function ExerciseBlock({
  exerciseId,
  exerciseType,
  title,
  children,
}: ExerciseBlockProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [revealedHints, setRevealedHints] = useState(0);
  const [showSolution, setShowSolution] = useState(false);

  const promptNodes: React.ReactNode[] = [];
  const hints: Array<{ title: string; content: React.ReactNode }> = [];
  const solutions: Array<{ title: string; content: React.ReactNode }> = [];

  React.Children.forEach(children, (child) => {
    if (React.isValidElement<HintItemProps & SolutionItemProps>(child)) {
      if (child.type === HintItem) {
        hints.push({
          title: child.props['data-hint-title'] || '',
          content: child.props.children,
        });
        return;
      }
      if (child.type === SolutionItem) {
        solutions.push({
          title: child.props['data-solution-title'] || 'Reference Solution',
          content: child.props.children,
        });
        return;
      }
    }
    promptNodes.push(child);
  });

  const meta = EXERCISE_TYPE_META[exerciseType] ?? EXERCISE_TYPE_META['your-turn'];
  const Icon = meta.Icon;
  const headingId = `exercise-heading-${exerciseId || uid}`;
  const hintsRegionId = `exercise-hints-${exerciseId || uid}`;
  const solutionRegionId = `exercise-solution-${exerciseId || uid}`;

  const totalHints = hints.length;
  const hasMoreHints = revealedHints < totalHints;

  const handleRevealHint = () => {
    if (revealedHints < totalHints) {
      setRevealedHints((n) => n + 1);
    }
  };

  return (
    <section
      className="exercise-card"
      data-exercise-id={exerciseId}
      data-exercise-type={exerciseType}
      aria-labelledby={headingId}
    >
      <header className="exercise-header">
        <div className="exercise-header-top">
          <span className={`exercise-type-badge mono ${meta.badgeClass}`}>
            <Icon size={13} />
            <span>{meta.label}</span>
          </span>
          {exerciseId && <span className="exercise-id mono">{exerciseId}</span>}
        </div>
        <h3 id={headingId} className="exercise-title">
          {title}
        </h3>
      </header>

      <div className="exercise-prompt">{promptNodes}</div>

      <div className="exercise-controls" role="group" aria-label={`Controls for ${title}`}>
        {totalHints > 0 && hasMoreHints && (
          <button
            type="button"
            className="exercise-btn exercise-btn-hint"
            aria-expanded={revealedHints > 0}
            aria-controls={revealedHints ? hintsRegionId : undefined}
            onClick={handleRevealHint}
          >
            <Lightbulb size={14} />
            <span>
              {revealedHints === 0
                ? 'Show Hint'
                : `Next Hint (${revealedHints}/${totalHints})`}
            </span>
          </button>
        )}

        {totalHints > 0 && revealedHints > 0 && (
          <button
            type="button"
            className="exercise-btn exercise-btn-secondary"
            aria-expanded="true"
            aria-controls={revealedHints ? hintsRegionId : undefined}
            onClick={() => setRevealedHints(0)}
          >
            <span>Hide Hints</span>
          </button>
        )}

        {solutions.length > 0 && (
          <button
            type="button"
            className={`exercise-btn exercise-btn-solution ${showSolution ? 'is-open' : ''}`}
            aria-expanded={showSolution}
            aria-controls={showSolution ? solutionRegionId : undefined}
            onClick={() => setShowSolution((prev) => !prev)}
          >
            {showSolution ? <EyeOff size={14} /> : <Eye size={14} />}
            <span>{showSolution ? 'Hide Solution' : 'Show Solution'}</span>
          </button>
        )}
      </div>

      {totalHints > 0 && revealedHints > 0 && (
        <div id={hintsRegionId} aria-live="polite" className="exercise-hints-list">
          {hints.slice(0, revealedHints).map((hint, idx) => (
            <div key={idx} className="exercise-hint-item">
              <div className="exercise-hint-label mono">
                <Lightbulb size={13} />
                <span>
                  Hint {idx + 1} of {totalHints}
                  {hint.title ? ` · ${hint.title}` : ''}
                </span>
              </div>
              <div className="exercise-hint-body">{hint.content}</div>
            </div>
          ))}
        </div>
      )}

      {solutions.length > 0 && showSolution && (
        <div id={solutionRegionId} className="exercise-solution-panel">
          {solutions.map((sol, idx) => (
            <div key={idx} className="exercise-solution-inner">
              <div className="exercise-solution-label mono">
                <CheckCircle2 size={14} />
                <span>{sol.title}</span>
              </div>
              <div className="exercise-solution-body">{sol.content}</div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export interface CompleteImplementationBlockProps {
  implId: string;
  filePath: string;
  title: string;
  children?: React.ReactNode;
}

export function CompleteImplementationBlock({
  implId,
  filePath,
  title,
  children,
}: CompleteImplementationBlockProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [open, setOpen] = useState(false);
  const panelId = `complete-impl-${implId || uid}`;

  return (
    <section
      className="complete-impl-card"
      data-impl-id={implId}
      data-impl-file={filePath}
    >
      <button
        type="button"
        className="complete-impl-toggle"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="complete-impl-toggle-left">
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <FileCode2 size={15} />
          <span className="complete-impl-action">
            {open ? 'Hide Complete Implementation' : 'Show Complete Implementation'}
          </span>
          {title && <span className="complete-impl-title">· {title}</span>}
        </span>
        {filePath && <code className="complete-impl-file mono">{filePath}</code>}
      </button>

      {open && (
        <div id={panelId} className="complete-impl-body">
          {children}
        </div>
      )}
    </section>
  );
}
