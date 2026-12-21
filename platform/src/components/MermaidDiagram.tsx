import { useEffect, useId, useState } from 'react';
import mermaid from 'mermaid';

let mermaidInitialized = false;

function ensureMermaidInit() {
  if (mermaidInitialized) return;
  mermaid.initialize({
    startOnLoad: false,
    theme: 'dark',
    securityLevel: 'strict',
    fontFamily: 'Source Sans 3, system-ui, sans-serif',
    themeVariables: {
      darkMode: true,
      background: '#181818',
      primaryColor: '#222222',
      primaryTextColor: '#efefef',
      primaryBorderColor: '#3a3a3a',
      lineColor: '#757575',
      secondaryColor: '#20181b',
      tertiaryColor: '#1c1c1c',
      clusterBkg: '#141414',
      clusterBorder: '#303030',
      edgeLabelBackground: '#181818',
    },
  });
  mermaidInitialized = true;
}

interface MermaidDiagramProps {
  chart: string;
}

export function MermaidDiagram({ chart }: MermaidDiagramProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    ensureMermaidInit();

    async function renderChart() {
      try {
        const { svg: rendered } = await mermaid.render(`mermaid-${reactId}`, chart);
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
  }, [chart, reactId]);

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
      <div
        className="diagram-svg"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  );
}
