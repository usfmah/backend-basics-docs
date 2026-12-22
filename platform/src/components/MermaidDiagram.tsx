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
      fontFamily: 'IBM Plex Sans, Arial, sans-serif',
      themeVariables: {
        darkMode: false,
        background: '#fcfcfa',
        primaryColor: '#f5f5f2',
        primaryTextColor: '#212421',
        primaryBorderColor: '#c9cdc5',
        lineColor: '#626762',
        secondaryColor: '#e9eff2',
        tertiaryColor: '#f7f8f5',
        clusterBkg: '#f5f5f2',
        clusterBorder: '#dddfd9',
        edgeLabelBackground: '#fcfcfa',
        actorBkg: '#f5f5f2',
        actorBorder: '#c9cdc5',
        actorTextColor: '#212421',
        signalColor: '#284f70',
        signalTextColor: '#212421',
        noteBkgColor: '#f7f8f5',
        noteBorderColor: '#c9cdc5',
        noteTextColor: '#212421',
      },
    });
  } else {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'dark',
      securityLevel: 'strict',
      fontFamily: 'IBM Plex Sans, Arial, sans-serif',
      themeVariables: {
        darkMode: true,
        background: '#181a1c',
        primaryColor: '#202326',
        primaryTextColor: '#e4e7e9',
        primaryBorderColor: '#454c51',
        lineColor: '#a3abb1',
        secondaryColor: '#273641',
        tertiaryColor: '#141618',
        clusterBkg: '#141618',
        clusterBorder: '#33383c',
        edgeLabelBackground: '#181a1c',
        actorBkg: '#202326',
        actorBorder: '#454c51',
        actorTextColor: '#e4e7e9',
        signalColor: '#90b6d2',
        signalTextColor: '#e4e7e9',
        noteBkgColor: '#202326',
        noteBorderColor: '#454c51',
        noteTextColor: '#e4e7e9',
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
