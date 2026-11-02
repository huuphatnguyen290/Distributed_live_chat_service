import { parseArgs } from 'node:util';
import { z } from 'zod';

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const schema = z.object({
  clients: int(1, 100000).default(10000),
  channels: int(1, 10000).default(100),
  publishers: int(1, 100000).default(100),
  'messages-per-second': int(0, 5000).default(100),
  duration: int(1, 3600).default(300),
  'ramp-up': int(0, 3600).default(60),
  'settle-seconds': int(1, 180).default(10),
  'client-offset': int(0, 10000000).default(0),
  seed: int(0, 4294967295).default(42),
  urls: z.string().default('ws://127.0.0.1:8080/ws').transform((value) => value.split(','))
    .pipe(z.array(z.url({ protocol: /^wss?$/ })).min(1)),
  output: z.string().min(1).default('benchmarks/results/websocket.json'),
});

export type Workload = z.infer<typeof schema>;

export function parseWorkload(args: string[]): Workload {
  const { values } = parseArgs({
    args,
    options: {
      clients: { type: 'string' }, channels: { type: 'string' }, publishers: { type: 'string' },
      'messages-per-second': { type: 'string' }, duration: { type: 'string' }, 'ramp-up': { type: 'string' },
      'settle-seconds': { type: 'string' }, 'client-offset': { type: 'string' }, seed: { type: 'string' },
      urls: { type: 'string' }, output: { type: 'string' },
    },
  });
  const workload = schema.parse(values);
  if (workload.channels > workload.clients || workload.publishers > workload.clients) {
    throw new Error('Channels and publishers cannot exceed the client count');
  }
  const maxRecipients = Math.ceil(workload.clients / workload.channels);
  const estimatedLedgerBytes = (240 + Math.ceil(maxRecipients / 32) * 4) * workload.duration * workload['messages-per-second'];
  if (estimatedLedgerBytes > 384 * 1024 * 1024) throw new Error('Reduce duration, message rate, or viewers per channel');
  return workload;
}
