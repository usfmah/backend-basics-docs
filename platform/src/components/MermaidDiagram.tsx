import { useEffect, useId, useState } from 'react';
import mermaid from 'mermaid';

function getThemeMode(): 'light' | 'dark' {
  return document.documentElement.classList.contains('light') ? 'light' : 'dark';
}

function configureMermaid(mode: 'light' | 'dark') {
  if (mode === 'light') {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'base',
      securityLevel: 'strict',
      fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif',
      themeVariables: {
        darkMode: false,
        background: '#ffffff',
        primaryColor: '#f1f5f9',
        primaryTextColor: '#0f172a',
        primaryBorderColor: '#94a3b8',
        lineColor: '#475569',
        secondaryColor: '#eff6ff',
        tertiaryColor: '#f8fafc',
        clusterBkg: '#f8fafc',
        clusterBorder: '#cbd5e1',
        edgeLabelBackground: '#ffffff',
        actorBkg: '#f1f5f9',
        actorBorder: '#64748b',
        actorTextColor: '#0f172a',
        signalColor: '#334155',
        signalTextColor: '#0f172a',
        noteBkgColor: '#fef9c3',
        noteBorderColor: '#ca8a04',
        noteTextColor: '#0f172a',
      },
    });
  } else {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'dark',
      securityLevel: 'strict',
      fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif',
      themeVariables: {
        darkMode: true,
        background: '#0f172a',
        primaryColor: '#1e293b',
        primaryTextColor: '#f1f5f9',
        primaryBorderColor: '#475569',
        lineColor: '#94a3b8',
        secondaryColor: '#172554',
        tertiaryColor: '#0f172a',
        clusterBkg: '#0b1120',
        clusterBorder: '#334155',
        edgeLabelBackground: '#0f172a',
        actorBkg: '#1e293b',
        actorBorder: '#64748b',
        actorTextColor: '#f1f5f9',
        signalColor: '#cbd5e1',
        signalTextColor: '#f1f5f9',
        noteBkgColor: '#1e293b',
        noteBorderColor: '#64748b',
        noteTextColor: '#f1f5f9',
      },
    });
  }
}

interface MermaidDiagramProps {
  chart: string;
}

export function MermaidDiagram({ chart }: MermaidDiagramProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [mode, setMode] = useState<'light' | 'dark'>(() => getThemeMode());
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setMode(getThemeMode());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    configureMermaid(mode);

    async function renderChart() {
      try {
        const renderId = `mermaid-${reactId}-${mode}-${Date.now()}`;
        const { svg: rendered } = await mermaid.render(renderId, chart);
        if (!cancelled) {
          setSvg(rendered);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Diagram rendering failed');
        }
      }
    }

    renderChart();
    return () => {
      cancelled = true;
    };
  }, [chart, reactId, mode]);

  if (error) {
    return (
      <div className="diagram-frame diagram-error">
        <div className="diagram-label">Architecture Diagram</div>
        <pre>{chart}</pre>
      </div>
    );
  }

  return (
    <div className="diagram-frame">
      <div className="diagram-label">Technical Diagram</div>
      <div className="diagram-svg" dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  );
}
