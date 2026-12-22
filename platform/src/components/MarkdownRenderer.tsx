import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkDirective from 'remark-directive';
import rehypeHighlight from 'rehype-highlight';
import {
  AlertTriangle,
  BookMarked,
  Check,
  Copy,
  Info,
  Lightbulb,
  Sparkles,
} from 'lucide-react';
import { slugifyHeading } from '../data/courseLoader';
import { remarkLearningBlocks } from '../data/remarkLearningBlocks';
import { MermaidDiagram } from './MermaidDiagram';
import { TraceVisualization } from './TraceVisualization';
import {
  CompleteImplementationBlock,
  ExerciseBlock,
  HintItem,
  SolutionItem,
} from './ExerciseBlock';

interface MarkdownRendererProps {
  markdown: string;
  lessonId: string;
  onNavigateLesson: (lessonId: string) => void;
}

function extractPlainText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return '';
}

const CALLOUT_META: Record<
  string,
  { label: string; className: string; Icon: React.ComponentType<{ size?: number }> }
> = {
  INSTRUCTOR: {
    label: 'Instructor Note',
    className: 'callout-instructor',
    Icon: BookMarked,
  },
  EXTENSION: {
    label: 'Deep Dive',
    className: 'callout-extension',
    Icon: Sparkles,
  },
  IMPORTANT: {
    label: 'Important',
    className: 'callout-important',
    Icon: AlertTriangle,
  },
  NOTE: {
    label: 'Note',
    className: 'callout-note',
    Icon: Info,
  },
  TIP: {
    label: 'Tip',
    className: 'callout-tip',
    Icon: Lightbulb,
  },
  WARNING: {
    label: 'Warning',
    className: 'callout-important',
    Icon: AlertTriangle,
  },
};

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([a-z0-9_-]+)/i.exec(className ?? '');
  const lang = langMatch ? langMatch[1] : '';
  const rawText = extractPlainText(children).replace(/\n$/, '');

  if (lang === 'mermaid') {
    return <MermaidDiagram chart={rawText} />;
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-lang">{lang || 'text'}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={handleCopy}
          aria-label="Copy code"
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? 'Copied' : 'Copy Code'}</span>
        </button>
      </div>
      <pre className="code-pre">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

type CustomDirectiveComponents = Record<string, React.ComponentType<Record<string, unknown>>>;

export function MarkdownRenderer({
  markdown,
  lessonId,
  onNavigateLesson,
}: MarkdownRendererProps) {
  const [checkedBoxes, setCheckedBoxes] = useState<Record<string, boolean>>(() => {
    try {
      const saved = window.localStorage.getItem(`bffp_checks_${lessonId}`);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  const toggleBox = (key: string) => {
    setCheckedBoxes((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        window.localStorage.setItem(`bffp_checks_${lessonId}`, JSON.stringify(next));
      } catch {
        // Ignore
      }
      return next;
    });
  };

  let checkboxIndex = 0;

  const directiveComponents: CustomDirectiveComponents = {
    'learning-exercise': (props) => (
      <ExerciseBlock
        key={String(props['data-exercise-id'])}
        exerciseId={String(props['data-exercise-id'] ?? '')}
        exerciseType={String(props['data-exercise-type'] ?? 'your-turn')}
        title={String(props['data-exercise-title'] ?? 'Practice Exercise')}
      >
        {props.children as React.ReactNode}
      </ExerciseBlock>
    ),
    'learning-hint': HintItem,
    'learning-solution': SolutionItem,
    'learning-complete-impl': (props) => (
      <CompleteImplementationBlock
        implId={String(props['data-impl-id'] ?? '')}
        filePath={String(props['data-impl-file'] ?? '')}
        title={String(props['data-impl-title'] ?? 'Complete Implementation')}
      >
        {props.children as React.ReactNode}
      </CompleteImplementationBlock>
    ),
    'learning-visualization': (props) => (
      <TraceVisualization
        key={String(props['data-visualization-id'])}
        id={String(props['data-visualization-id'] ?? '')}
        kind={String(props['data-visualization-kind'] ?? 'http')}
        title={String(props['data-visualization-title'] ?? 'Interactive system trace')}
      />
    ),
  };

  return (
    <div className="prose-content">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkDirective, remarkLearningBlocks]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          ...directiveComponents,
          h2({ children }) {
            const text = extractPlainText(children);
            const id = slugifyHeading(text);
            return <h2 id={id}>{children}</h2>;
          },
          h3({ children }) {
            const text = extractPlainText(children);
            const id = slugifyHeading(text);
            return <h3 id={id}>{children}</h3>;
          },
          a({ href, children }) {
            if (href && href.startsWith('/lesson/')) {
              const targetId = href.replace('/lesson/', '');
              return (
                <a
                  href={`#${href}`}
                  className="inline-lesson-link"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigateLesson(targetId);
                  }}
                >
                  {children}
                </a>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
          pre({ children }) {
            const child = React.Children.only(children) as React.ReactElement<{
              className?: string;
              children?: React.ReactNode;
            }>;
            return (
              <CodeBlock className={child?.props?.className}>
                {child?.props?.children}
              </CodeBlock>
            );
          },
          blockquote({ children }) {
            const rawText = extractPlainText(children).trim();
            const match = /^\[!(INSTRUCTOR|EXTENSION|IMPORTANT|NOTE|TIP|WARNING)\]\s*/.exec(
              rawText,
            );
            if (match) {
              const kind = match[1];
              const meta = CALLOUT_META[kind] ?? CALLOUT_META.NOTE;
              const Icon = meta.Icon;

              const cleaned = React.Children.map(children, (child, idx) => {
                if (idx === 0 && React.isValidElement<{ children?: React.ReactNode }>(child)) {
                  const inner = React.Children.toArray(child.props.children);
                  if (inner.length > 0 && typeof inner[0] === 'string') {
                    inner[0] = inner[0].replace(
                      /^\[!(INSTRUCTOR|EXTENSION|IMPORTANT|NOTE|TIP|WARNING)\]\s*\n?/,
                      '',
                    );
                  }
                  return React.cloneElement(child, {}, ...inner);
                }
                return child;
              });

              return (
                <div className={`callout ${meta.className}`}>
                  <div className="callout-title">
                    <Icon size={15} />
                    <span>{meta.label}</span>
                  </div>
                  <div className="callout-body">{cleaned}</div>
                </div>
              );
            }
            return <blockquote>{children}</blockquote>;
          },
          input({ type, checked }) {
            if (type === 'checkbox') {
              const idx = checkboxIndex++;
              const key = `cb_${idx}`;
              const isChecked = checkedBoxes[key] ?? Boolean(checked);
              return (
                <input
                  type="checkbox"
                  className="criteria-checkbox"
                  checked={isChecked}
                  onChange={() => toggleBox(key)}
                />
              );
            }
            return <input type={type} defaultChecked={checked} />;
          },
          table({ children }) {
            return (
              <div className="table-scroll">
                <table>{children}</table>
              </div>
            );
          },
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
