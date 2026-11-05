import { AhoCorasick, compileModeration } from '@live-chat/aho-corasick';
import { Activity, ChevronLeft, ChevronRight, CircleCheck, Clock, ShieldBan } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { Overview } from './telemetry.ts';
import { moderationRate, sumReported } from './telemetry.ts';
import { traceTrie } from './trie.ts';
import { Empty, number, PageHeader, Panel, Stat } from './ui.tsx';

const samplePhrases = ['he', 'she', 'his', 'hers'];
const nodeLabel = (name: string) => name || 'root';

function TraceDiagram({ nodes, active }: { nodes: ReturnType<typeof traceTrie>['nodes']; active: number }) {
  const depths = new Map<number, number[]>();
  for (const [id, entry] of nodes.entries()) {
    const row = depths.get(entry.prefix.length) ?? [];
    row.push(id);
    depths.set(entry.prefix.length, row);
  }
  const width = Math.max(430, Math.max(...Array.from(depths.values(), (row) => row.length)) * 57);
  const height = Math.max(190, depths.size * 53);
  const locations = new Map<number, { x: number; y: number }>();
  for (const [depth, row] of depths) row.forEach((id, i) => locations.set(id, { x: width * (i + 1) / (row.length + 1), y: 23 + depth * 51 }));
  return <div className="partition-wrap"><svg style={{ minWidth: width, width: '100%' }} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Trie transitions and fallback links">
    {nodes.slice(1).map((entry, index) => {
      const point = locations.get(index + 1)!;
      const parent = locations.get(entry.parent)!;
      const failure = locations.get(entry.failure)!;
      return <g key={index + 1}>
        <line x1={point.x} y1={point.y} x2={parent.x} y2={parent.y} stroke="#547567" strokeWidth="1.3" />
        {entry.failure !== entry.parent && <path d={`M${point.x} ${point.y} Q${(point.x + failure.x) / 2 + 50} ${point.y - 10} ${failure.x} ${failure.y}`}
          stroke="#7898cd" fill="none" strokeDasharray="4 4" opacity={index + 1 === active ? 1 : 0.4} />}
      </g>;
    })}
    {nodes.map((entry, index) => {
      const { x, y } = locations.get(index)!;
      const current = index === active;
      return <g key={index}>
        <title>{nodeLabel(entry.prefix)}{entry.terminal ? ' · phrase ending' : ''}</title>
        <circle cx={x} cy={y} r="13" fill={current ? '#a8e67f' : '#242e38'} stroke={entry.terminal || current ? '#a8e67f' : '#546273'} />
        <text x={x} y={y + 4} textAnchor="middle" fontSize="12" fill={current ? '#121a17' : '#eaf0f5'}>{entry.prefix.slice(-1) || '∅'}</text>
      </g>;
    })}
  </svg></div>;
}

export default function ModerationPage({ latest, readings }: { latest: Overview | undefined; readings: Overview[] }) {
  const before = readings.at(-2);
  const measured = latest?.workers.filter((worker) => worker.up && worker.metricsAvailable !== false) ?? [];
  const messageRate = moderationRate(before, latest, 'moderationCount');
  const secondsRate = moderationRate(before, latest, 'moderationSeconds');
  const averageMs = messageRate && secondsRate !== null ? secondsRate / messageRate * 1000 : null;
  const hasRules = Boolean(latest?.moderation.phrases.length);
  const [practice, usePractice] = useState(false);
  const [input, setInput] = useState('');
  const [tested, setTested] = useState<string>();
  const [position, seek] = useState(0);
  const activePractice = practice || !hasRules;
  const phrases = activePractice ? samplePhrases : latest!.moderation.phrases;
  const text = tested ?? (activePractice ? 'ushers' : '');
  const policy = activePractice ? 'block' : latest!.moderation.action;
  const action = policy === 'flag' || policy === 'replace' ? policy : 'block';
  const result = useMemo(() => new AhoCorasick(phrases).search(text), [phrases, text]);
  const decision = useMemo(() => compileModeration(phrases, action, 1024)(text), [action, phrases, text]);
  const trace = useMemo(() => traceTrie(phrases, text), [phrases, text]);
  const current = trace.steps[Math.min(position, trace.steps.length - 1)]!;
  const start = Math.max(0, position - 1);
  function check(value: string) {
    setTested(value);
    seek(0);
  }
  return <>
    <PageHeader title="Content Moderation" description="Inspect worker decisions and step through Aho–Corasick phrase matching." />
    <div className="stack">
      <div className="stat-grid">
        <Stat label="Allowed messages" icon={CircleCheck} value={number(sumReported(measured.map(({ allowed }) => allowed)))} detail="Reported since worker startup" />
        <Stat label="Blocked messages" icon={ShieldBan} value={number(sumReported(measured.map(({ blocked }) => blocked)))} detail="Reported since worker startup" />
        <Stat label="Moderation throughput" icon={Activity} value={number(messageRate, 1)} detail="Moderation decisions per second" />
        <Stat label="Processing latency" icon={Clock} value={averageMs === null ? '—' : number(averageMs, 3) + ' ms'} detail="Mean during the latest sample interval" />
      </div>
      <Panel title="Configured phrase dictionary" detail="Rules reported by the coordinator"
        actions={latest && <span className="badge">Policy: {latest.moderation.action}</span>}>
        {hasRules ? <div className="rules">{latest!.moderation.phrases.map((phrase, index) => <span key={index} className="rule">{phrase}</span>)}</div> :
          <Empty>{latest ? 'The live dictionary is empty.' : 'No deployment rules have been reported.'}</Empty>}
      </Panel>
      <div className="split">
        <Panel title="Phrase matcher" detail={activePractice ? 'Practice dictionary: he, she, his, hers. Try “ushers” to see overlap.' : 'Uses the reported phrase dictionary and the same matcher as the workers.'}
          actions={hasRules && <button type="button" className="action" onClick={() => { usePractice(!practice); check(practice ? input : 'ushers'); }}>
            {practice ? 'Use live rules' : 'Try practice rules'}
          </button>}>
          <form className="moderation-form" onSubmit={(event) => { event.preventDefault(); check(input); }}>
            <label><span className="field-label">Test message</span>
              <textarea className="control" maxLength={512} value={input} placeholder={activePractice ? 'ushers' : 'Type a message to test'} onChange={(event) => setInput(event.target.value)} />
            </label>
            <button type="submit" className="action primary justify-self-start" disabled={!input.trim()}>Analyze message</button>
          </form>
          {text && <div className="data-row mt-3"><span>{activePractice ? 'Practice result' : 'Policy result'}</span>
            <span className={'badge ' + (decision.status === 'blocked' ? 'negative' : decision.status === 'flagged' ? 'warning' : 'positive')}>
              {decision.status === 'blocked' ? 'Blocked' : decision.status === 'flagged' ? 'Flagged' : 'Allowed'}
            </span>
          </div>}
          {action === 'replace' && decision.status !== 'blocked' && decision.content !== text &&
            <p className="trace-text mt-2" aria-label="Replacement text">{decision.content}</p>}
          <div className="data-row mt-3"><span>Matched phrases</span><span className={result.length ? 'badge warning' : 'badge positive'}>{number(result.length)} match{result.length !== 1 ? 'es' : ''}</span></div>
          <div className="rules mt-2">{result.map((match, id) => <span key={id} className="rule" title={`Normalized UTF-16 indices ${match.startIndex} to ${match.endIndex}`}>
            {match.pattern} [{match.startIndex}–{match.endIndex})
          </span>)}</div>
        </Panel>
        <Panel title="Character trace" detail="Offsets refer to normalized UTF-16 text. Matched spans can overlap.">
          <div className="trace-text" aria-label="Normalized message">{trace.input.split('').map((character, i) => {
            const matched = result.some(({ startIndex, endIndex }) => startIndex <= i && endIndex > i && endIndex <= position);
            return matched ? <mark key={i} className={position > 0 && i === start ? 'trace-character' : ''}>{character}</mark> :
              <span key={i} className={position > 0 && i === start ? 'trace-character' : ''}>{character}</span>;
          })}</div>
          <div className="trace-controls">
            <button type="button" className="action" aria-label="Previous character" disabled={!position} onClick={() => seek((value) => Math.max(0, value - 1))}><ChevronLeft size={16} /></button>
            <input type="range" min={0} max={trace.input.length} value={position} aria-label="Character step" onChange={(event) => seek(Number(event.target.value))} />
            <button type="button" className="action" aria-label="Next character" disabled={position >= trace.input.length} onClick={() => seek((value) => value + 1)}><ChevronRight size={16} /></button>
          </div>
          <div className="data-row"><span>Characters processed</span><span className="mono">{position} / {trace.input.length}</span></div>
          <div className="data-row"><span>Current trie state</span><span className="mono">{nodeLabel(trace.nodes[current.state]!.prefix)}</span></div>
          <div className="data-row"><span>Followed failure links</span><span className="mono">{current.failed.length ? current.failed.map((id) => nodeLabel(trace.nodes[id]!.prefix)).join(' → ') : '—'}</span></div>
        </Panel>
      </div>
      <Panel title="Trie and failure links" detail={'Solid lines are trie transitions. Dashed lines lead to a fallback prefix. Green rings indicate phrase endings.' + (trace.truncated ? ' This diagram shows only the first 82 states. Phrase results use the full dictionary.' : '')}>
        <TraceDiagram nodes={trace.nodes} active={current.state} />
      </Panel>
    </div>
  </>;
}
