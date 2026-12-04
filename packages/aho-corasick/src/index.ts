type TrieNode = {
  next: Map<number, TrieNode>;
  failure?: TrieNode;
  output?: TrieNode;
  pattern?: string;
};

export type ModerationMatch = { pattern: string; startIndex: number; endIndex: number };
export type ModerationAction = 'block' | 'replace' | 'flag';
export type ModerationResult =
  | { status: 'blocked' }
  | { status: 'accepted' | 'flagged'; content: string };

export function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().normalize('NFKC');
}

export class AhoCorasick {
  private readonly root: TrieNode = { next: new Map() };

  constructor(patterns: Iterable<string>) {
    for (const value of patterns) {
      const pattern = normalizeText(value);
      if (!pattern) continue;
      let node = this.root;
      for (let index = 0; index < pattern.length; index++) {
        const code = pattern.charCodeAt(index);
        let child = node.next.get(code);
        if (!child) {
          child = { next: new Map() };
          node.next.set(code, child);
        }
        node = child;
      }
      node.pattern = pattern;
    }
    this.buildFailureLinks();
  }

  private buildFailureLinks() {
    const queue = [...this.root.next.values()];
    for (const node of queue) node.failure = this.root;
    for (let i = 0; i < queue.length; i++) {
      const parent = queue[i]!;
      for (const [code, child] of parent.next) {
        child.failure = this.advance(parent.failure ?? this.root, code);
        const suffixMatch = child.failure.pattern ? child.failure : child.failure.output;
        if (suffixMatch) child.output = suffixMatch;
        queue.push(child);
      }
    }
  }

  private advance(node: TrieNode, code: number): TrieNode {
    while (true) {
      const next = node.next.get(code);
      if (next) return next;
      if (!node.failure) return this.root;
      node = node.failure;
    }
  }

  containsBannedPhrase(message: string): boolean {
    if (!this.root.next.size) return false;
    const input = normalizeText(message);
    let node = this.root;
    for (let i = 0; i < input.length; i++) {
      node = this.advance(node, input.charCodeAt(i));
      if (node.pattern || node.output) return true;
    }
    return false;
  }

  search(message: string): ModerationMatch[] {
    return this.searchNormalized(normalizeText(message));
  }

  searchNormalized(input: string): ModerationMatch[] {
    const result: ModerationMatch[] = [];
    let node = this.root;
    for (let index = 0; index < input.length; index++) {
      node = this.advance(node, input.charCodeAt(index));
      for (let match = node.pattern ? node : node.output; match?.pattern; match = match.output) {
        result.push({ pattern: match.pattern, startIndex: index + 1 - match.pattern.length, endIndex: index + 1 });
      }
    }
    return result;
  }
}

export function compileModeration(patterns: Iterable<string>, action: ModerationAction, maxOutputBytes = Infinity) {
  const matcher = new AhoCorasick(patterns);
  return (message: string): ModerationResult => {
    if (action !== 'replace') {
      if (!matcher.containsBannedPhrase(message)) return { status: 'accepted', content: message };
      return action === 'block' ? { status: 'blocked' } : { status: 'flagged', content: message };
    }

    const text = normalizeText(message);
    const matches = matcher.searchNormalized(text).sort((a, b) => a.startIndex - b.startIndex);
    if (!matches.length) return { status: 'accepted', content: message };
    let content = '';
    let end = 0;
    for (const { startIndex, endIndex } of matches) {
      if (!content || startIndex > end) content += text.slice(end, startIndex) + '[removed]';
      end = Math.max(end, endIndex);
    }
    content += text.slice(end);
    return new TextEncoder().encode(content).length <= maxOutputBytes
      ? { status: 'accepted', content }
      : { status: 'blocked' };
  };
}
