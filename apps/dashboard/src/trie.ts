import { normalizeText } from '@live-chat/aho-corasick';

type Node = { prefix: string; parent: number; failure: number; children: Map<string, number>; terminal: boolean };
type Step = { state: number; failed: number[] };

function node(prefix: string, parent: number): Node {
  return { prefix, parent, failure: 0, children: new Map(), terminal: false };
}

export function traceTrie(dictionary: string[], message: string) {
  const nodes = [node('', 0)];
  let truncated = false;
  for (const phrase of dictionary) {
    const pattern = normalizeText(phrase);
    let current = 0;
    let complete = true;
    for (let i = 0; i < pattern.length; i++) {
      const character = pattern[i]!;
      const existing = nodes[current]!.children.get(character);
      if (existing !== undefined) {
        current = existing;
      } else {
        if (nodes.length >= 82) {
          truncated = true;
          complete = false;
          break;
        }
        const next = nodes.length;
        nodes[current]!.children.set(character, next);
        nodes.push(node(pattern.slice(0, i + 1), current));
        current = next;
      }
    }
    if (pattern && complete) nodes[current]!.terminal = true;
  }
  const queue = [...nodes[0]!.children.values()];
  for (let i = 0; i < queue.length; i++) {
    const parent = nodes[queue[i]!]!;
    for (const [character, child] of parent.children) {
      let suffix = parent.failure;
      while (suffix && !nodes[suffix]!.children.has(character)) suffix = nodes[suffix]!.failure;
      nodes[child]!.failure = nodes[suffix]!.children.get(character) ?? 0;
      queue.push(child);
    }
  }
  const input = normalizeText(message);
  const steps: Step[] = [{ state: 0, failed: [] }];
  let state = 0;
  for (let i = 0; i < input.length; i++) {
    const character = input[i]!;
    const failed: number[] = [];
    while (state && !nodes[state]!.children.has(character)) {
      state = nodes[state]!.failure;
      failed.push(state);
    }
    state = nodes[state]!.children.get(character) ?? 0;
    steps.push({ state, failed });
  }
  return { nodes, truncated, input, steps };
}
