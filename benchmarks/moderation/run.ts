import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { AhoCorasick, normalizeText } from '../../packages/aho-corasick/src/index.ts';

const sampleCount = 512;
const repetitions = 3;
const targetTrialMs = 60;

function phrase(index: number): string {
  return 'promo code ' + index.toString(36).padStart(5, '0');
}

function dataset(size: number, length: number) {
  const clean = 'Good game! Café chat is moving quickly and everyone is catching the stream. ';
  return Array.from({ length: sampleCount }, (_, index) => {
    const candidate = phrase((index * 7907) % (size - 2));
    const match = ['', candidate, candidate + ' spam link', 'ＳＰＡＭ link'][index % 16 - 12] ?? '';
    return {
      message: (clean.repeat(10).slice(0, length - match.length) + match),
      expected: match.length > 0,
    };
  });
}

function percentile(values: number[], quantile: number) {
  return values[Math.ceil(values.length * quantile) - 1]!;
}

function measure(name: string, create: () => (message: string) => boolean, size: number, length: number) {
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const constructionStart = performance.now();
  const match = create();
  const constructionMs = performance.now() - constructionStart;
  global.gc?.();
  const heapDeltaBytes = process.memoryUsage().heapUsed - before;
  const examples = dataset(size, length);
  for (const { message, expected } of examples) {
    if (match(message) !== expected) throw new Error('Benchmark output mismatch in ' + name);
  }

  let batches = 0;
  const warmup = performance.now();
  do {
    for (const { message } of examples) match(message);
    batches++;
  } while (performance.now() - warmup < targetTrialMs && batches < 256);

  const runs = [];
  const expectedMatches = examples.filter(({ expected }) => expected).length * batches;
  for (let run = 0; run < repetitions; run++) {
    let matches = 0;
    const start = performance.now();
    for (let batch = 0; batch < batches; batch++) {
      for (const { message } of examples) if (match(message)) matches++;
    }
    const elapsed = performance.now() - start;
    if (matches !== expectedMatches) throw new Error('Unexpected match count in ' + name);
    runs.push(batches * sampleCount * 1000 / elapsed);
  }

  let totalLatency = 0;
  const latencies = examples.map(({ message }) => {
    const start = performance.now();
    match(message);
    const microseconds = (performance.now() - start) * 1000;
    totalLatency += microseconds;
    return microseconds;
  }).sort((a, b) => a - b);
  const median = percentile([...runs].sort((a, b) => a - b), 0.5);

  return {
    name, size, length, constructionMs, heapDeltaBytes,
    messagesPerSecond: median, charactersPerSecond: median * length, runs,
    averageLatencyUs: totalLatency / sampleCount,
    p95LatencyUs: percentile(latencies, 0.95), p99LatencyUs: percentile(latencies, 0.99),
  };
}

const results = [];
for (const size of [100, 1000, 10000, 50000]) {
  const patterns = ['spam', 'spam link', ...Array.from({ length: size - 2 }, (_, index) => phrase(index))];
  for (const length of [50, 128, 250, 500]) {
    results.push(measure('includes', () => (message) => {
      const normalized = normalizeText(message);
      return patterns.some((pattern) => normalized.includes(pattern));
    }, size, length));
    results.push(measure('regex', () => {
      // The generated phrases contain only literals and spaces.
      const regex = new RegExp(patterns.join('|'));
      return (message) => regex.test(normalizeText(message));
    }, size, length));
    results.push(measure('aho-corasick', () => {
      const automaton = new AhoCorasick(patterns);
      return (message) => automaton.containsBannedPhrase(message);
    }, size, length));
  }
}

const artifact = {
  recordedAt: new Date().toISOString(),
  environment: {
    node: process.versions.node, platform: platform(), release: release(),
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(),
  },
  workload: { sampleCount, repetitions, targetTrialMs, matchFraction: 3 / 16, lengthUnits: 'UTF-16 code units' },
  results,
};
const output = new URL('../results/moderation.json', import.meta.url);
mkdirSync(new URL('.', output), { recursive: true });
writeFileSync(output, JSON.stringify(artifact, null, 2) + '\n');
console.table(results.filter((result) => result.length === 128).map((result) => ({
  algorithm: result.name, dictionary: result.size, messagesPerSecond: Math.round(result.messagesPerSecond),
})));
