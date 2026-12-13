import { useEffect, useMemo, useRef, useState } from 'react';
import { forceSimulation, forceLink, forceManyBody, forceCenter, forceCollide, type SimulationNodeDatum, type SimulationLinkDatum } from 'd3-force';
import type { GraphEdge, GraphNode, AgentConfig } from '../../../shared/types';
import { Cls } from './ui';

type N = GraphNode & SimulationNodeDatum;
type L = SimulationLinkDatum<N> & { relation: GraphEdge['relation'] };

const TYPE_STYLE: Record<GraphNode['type'], { color: string; r: number; label: string }> = {
  question: { color: '#ffffff', r: 18, label: 'Question' },
  finding: { color: '#7c8cff', r: 11, label: 'Finding' },
  hypothesis: { color: '#c084fc', r: 12, label: 'Hypothesis' },
  source: { color: '#3fc1a5', r: 7, label: 'Source' },
  critique: { color: '#e5b45a', r: 7, label: 'Critique' },
  contradiction: { color: '#ef6b7b', r: 6, label: 'Contradiction' },
};
const EDGE_COLOR: Partial<Record<GraphEdge['relation'], string>> = { supports: '#3fc1a5', contradicts: '#ef6b7b', conflicts: '#ef6b7b', critiques: '#e5b45a', challenges: '#ef6b7b' };

export function ResearchGraph({ nodes, edges, agents, onOpen }: { nodes: GraphNode[]; edges: GraphEdge[]; agents: AgentConfig[]; onOpen: (id: string) => void }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [tick, setTick] = useState(0);
  const [sel, setSel] = useState<N | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ node?: N; pan?: { x: number; y: number; vx: number; vy: number } } | null>(null);

  const { simNodes, simLinks, sim } = useMemo(() => {
    const simNodes: N[] = nodes.filter(n => !hidden.has(n.type)).map(n => ({ ...n }));
    const ids = new Set(simNodes.map(n => n.id));
    const simLinks: L[] = edges.filter(e => ids.has(e.source) && ids.has(e.target)).map(e => ({ source: e.source, target: e.target, relation: e.relation }));
    const sim = forceSimulation<N>(simNodes)
      .force('link', forceLink<N, L>(simLinks).id(d => d.id).distance(l => (l.relation === 'addresses' || l.relation === 'proposes' ? 130 : 70)).strength(0.5))
      .force('charge', forceManyBody().strength(-260))
      .force('center', forceCenter(0, 0))
      .force('collide', forceCollide<N>(d => TYPE_STYLE[d.type].r + 6));
    return { simNodes, simLinks, sim };
  }, [nodes, edges, hidden]);

  useEffect(() => {
    let frame = 0, fitted = false;
    // Fit the whole graph into the viewport once the layout has mostly settled.
    const fit = () => {
      const el = svgRef.current;
      if (!el || !simNodes.length) return;
      const xs = simNodes.map(n => n.x ?? 0), ys = simNodes.map(n => n.y ?? 0);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      const k = Math.min(1.4, Math.max(0.3, Math.min((el.clientWidth - 260) / Math.max(1, x1 - x0), (el.clientHeight - 120) / Math.max(1, y1 - y0))));
      setView({ k, x: -((x0 + x1) / 2) * k, y: -((y0 + y1) / 2) * k + 20 });
    };
    sim.on('tick', () => {
      if (!fitted && sim.alpha() < 0.08) { fitted = true; fit(); }
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; setTick(t => t + 1); });
    });
    return () => { sim.stop(); cancelAnimationFrame(frame); };
  }, [sim, simNodes]);

  const toWorld = (e: React.PointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left - r.width / 2 - view.x) / view.k, y: (e.clientY - r.top - r.height / 2 - view.y) / view.k };
  };
  void tick;
  const counts = nodes.reduce<Record<string, number>>((m, n) => ({ ...m, [n.type]: (m[n.type] ?? 0) + 1 }), {});

  return (
    <div className="graph-wrap">
      <svg ref={svgRef}
        onWheel={e => { const k = Math.min(3, Math.max(0.25, view.k * (e.deltaY < 0 ? 1.1 : 0.9))); setView(v => ({ ...v, k })); }}
        onPointerDown={e => { if ((e.target as Element).tagName === 'svg') drag.current = { pan: { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y } }; }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d) return;
          if (d.pan) setView(v => ({ ...v, x: d.pan!.vx + e.clientX - d.pan!.x, y: d.pan!.vy + e.clientY - d.pan!.y }));
          else if (d.node) { const p = toWorld(e); d.node.fx = p.x; d.node.fy = p.y; sim.alpha(0.3).restart(); }
        }}
        onPointerUp={() => { if (drag.current?.node) { drag.current.node.fx = null; drag.current.node.fy = null; } drag.current = null; }}
        onPointerLeave={() => { drag.current = null; }}>
        <g transform={`translate(${(svgRef.current?.clientWidth ?? 800) / 2 + view.x},${(svgRef.current?.clientHeight ?? 640) / 2 + view.y}) scale(${view.k})`}>
          {simLinks.map((l, i) => {
            const s = l.source as N, t = l.target as N;
            const hot = sel && (s.id === sel.id || t.id === sel.id);
            return <line key={i} x1={s.x} y1={s.y} x2={t.x} y2={t.y} stroke={EDGE_COLOR[l.relation] ?? 'var(--line-2)'} strokeOpacity={sel ? (hot ? 0.95 : 0.12) : 0.5} strokeWidth={hot ? 2 : 1.2} strokeDasharray={l.relation === 'context' || l.relation === 'critiques' ? '3 3' : undefined} />;
          })}
          {simNodes.map(n => {
            const st = TYPE_STYLE[n.type];
            const agentColor = n.agentId ? agents.find(a => a.id === n.agentId)?.color : undefined;
            const dim = sel && sel.id !== n.id && !simLinks.some(l => ((l.source as N).id === sel.id && (l.target as N).id === n.id) || ((l.target as N).id === sel.id && (l.source as N).id === n.id));
            return (
              <g key={n.id} transform={`translate(${n.x},${n.y})`} style={{ cursor: 'pointer', opacity: dim ? 0.25 : 1 }}
                onPointerDown={e => { e.stopPropagation(); drag.current = { node: n }; }}
                onClick={() => setSel(n)}>
                <circle r={st.r} fill={n.type === 'finding' && agentColor ? agentColor : st.color} stroke={n.type === 'question' ? 'var(--accent)' : 'var(--bg)'} strokeWidth={n.type === 'question' ? 3 : 1.5} />
                {(n.type === 'question' || n.type === 'hypothesis' || n.type === 'finding' || view.k > 1.3) &&
                  <text x={st.r + 4} y={4} fontSize={n.type === 'question' ? 12 : 10} fill="var(--muted)" style={{ pointerEvents: 'none' }}>{n.label.slice(0, n.type === 'question' ? 70 : 46)}</text>}
              </g>
            );
          })}
        </g>
      </svg>
      <div className="graph-legend">
        {(Object.keys(TYPE_STYLE) as GraphNode['type'][]).filter(t => counts[t]).map(t => (
          <span key={t} className={`chip click ${hidden.has(t) ? '' : 'on'}`} onClick={() => setHidden(h => { const n = new Set(h); n.has(t) ? n.delete(t) : n.add(t); return n; })}>
            <span className="dot" style={{ background: TYPE_STYLE[t].color }} />{TYPE_STYLE[t].label} {counts[t]}
          </span>))}
        <span className="chip">scroll to zoom · drag to pan</span>
      </div>
      {sel && (
        <div className="graph-detail">
          <div className="row between"><span className="chip">{TYPE_STYLE[sel.type].label}</span><button className="btn ghost sm" onClick={() => setSel(null)}>✕</button></div>
          {sel.classification && <div style={{ marginTop: 8 }}><Cls c={sel.classification} long /></div>}
          <p style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{sel.detail ?? sel.label}</p>
          <div className="faint tiny mono">{sel.id}</div>
          <div className="small" style={{ marginTop: 10 }}>
            <b>Connections</b>
            {simLinks.filter(l => (l.source as N).id === sel.id || (l.target as N).id === sel.id).map((l, i) => {
              const other = (l.source as N).id === sel.id ? (l.target as N) : (l.source as N);
              return <div key={i} className="item click" style={{ padding: '5px 4px' }} onClick={() => setSel(other)}><span className="chip" style={{ color: EDGE_COLOR[l.relation] }}>{l.relation}</span><span className="grow small">{other.label}</span></div>;
            })}
          </div>
          {!sel.id.includes('#') && sel.type !== 'question' && <button className="btn sm" style={{ marginTop: 10 }} onClick={() => onOpen(sel.id)}>Open details</button>}
        </div>
      )}
    </div>
  );
}
