#!/usr/bin/env node
// Generates agentgateway/agentgateway.no-openrouter.yaml from agentgateway.yaml: the same
// configuration without the OpenRouter models and without the failover targets that
// point at them. run-agentgateway.sh uses the result when OPENROUTER_API_KEY is not set.
// The grok-web models are local (cli-openai-bridge), so they stay: each tier then ends
// codex-astra -> grok-web-expert, and the "grok" alias keeps grok-web-expert as its only
// target. The optional Vertex models and targets stay too, with their placeholders:
// run-agentgateway.sh fills them in or removes them when it renders the runtime file.
// The remaining targets keep their priority numbers; only their order matters.
//
//   node agentgateway/scripts/generate-no-openrouter.mjs           write the file
//   node agentgateway/scripts/generate-no-openrouter.mjs --check   exit 1 if it is out of date
//
// The source is handled as text (no YAML library needed). It relies on the layout of
// agentgateway.yaml: entries of llm.models are separated by blank lines, and a failover
// target is a "- model: <name>" line followed by its "priority:" line.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('../agentgateway.yaml', import.meta.url));
const TARGET = fileURLToPath(new URL('../agentgateway.no-openrouter.yaml', import.meta.url));

const NOTICE = [
  '# GENERATED FILE, DO NOT EDIT. Source: agentgateway.yaml, generator:',
  '# agentgateway/scripts/generate-no-openrouter.mjs. This variant has no OpenRouter',
  '# models (or-high, or-medium, or-low, or-super-high-fable, or-super-high-gemini, or-grok,',
  '# image) and no OpenRouter failover targets,',
  '# so nothing is ever sent to OpenRouter: the tiers end codex-astra -> grok-web-expert (with',
  '# the optional Vertex models in between when a Vertex project is set) and',
  '# the grok alias routes to grok-web-expert only. run-agentgateway.sh uses it when',
  '# OPENROUTER_API_KEY is not set. Remarks about OpenRouter in the comments below',
  '# describe agentgateway.yaml and do not apply here.',
];

/** Text of the no-OpenRouter variant for the given agentgateway.yaml text. */
export function generate(source) {
  // 1. Drop every blank-line-separated block that defines an OpenRouter model.
  const removed = [];
  const blocks = source.split(/\n{2,}/).filter((block) => {
    if (!/^\s+provider:\s*openrouter\s*$/m.test(block)) return true;
    const name = /^\s+-\s+name:\s*(\S+)\s*$/m.exec(block)?.[1];
    if (!name) throw new Error('an OpenRouter block without a model name was found');
    removed.push(name);
    return false;
  });
  if (removed.length === 0) throw new Error('no OpenRouter models found in agentgateway.yaml');

  // 2. Drop the failover targets that point at a removed model.
  const out = [];
  const lines = blocks.join('\n\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const target = /^\s+-\s+model:\s*(\S+)\s*$/.exec(lines[i])?.[1];
    if (target && removed.includes(target)) {
      if (/^\s+priority:/.test(lines[i + 1] ?? '')) i += 1;
      continue;
    }
    out.push(lines[i]);
  }

  // Only provider-specific aliases may disappear. Other empty tiers are errors.
  const pruned = out.join('\n').split(/\n{2,}/).filter(block =>
    !/^    - name: (?:pin-or|responses-[a-z-]+)$/m.test(block) || /^            - model: /m.test(block)
  ).join('\n\n').trimEnd();
  out.length = 0;
  out.push(...pruned.split('\n'), '');

  // 3. Nothing outside a comment may still refer to OpenRouter or a removed model.
  for (const line of out) {
    const code = line.replace(/#.*$/, '');
    if (/openrouter/i.test(code) || removed.some((name) => new RegExp(`:\\s*${name}\\s*$`).test(code))) {
      throw new Error(`a reference to OpenRouter is left over: ${line.trim()}`);
    }
  }
  // Every virtual model must keep at least one target.
  const text = out.join('\n');
  if (/targets:\s*\n(?!\s+-\s+model:)/.test(text)) throw new Error('a virtual model would be left without targets');
  // grok-web must survive: last target of every tier, and the only target of "grok".
  const targetsOf = (name) => {
    const body = new RegExp(`^ {4}- name: ${name}\\n {6}routing:\\n {8}failover:\\n {10}targets:\\n((?: {12,}\\S.*\\n?)+)`, 'm').exec(text)?.[1];
    if (!body) throw new Error(`virtual model "${name}" was not found`);
    return [...body.matchAll(/- model: (\S+)/g)].map((match) => match[1]);
  };
  for (const tier of ['super-high', 'high', 'medium', 'low']) {
    if (targetsOf(tier).at(-1) !== 'grok-web-expert') throw new Error(`tier "${tier}" must end with grok-web-expert`);
  }
  if (targetsOf('grok').join() !== 'grok-web-expert') throw new Error('the grok alias must route to grok-web-expert only');

  // The schema line stays first, then the notice.
  const [first, ...rest] = text.split('\n');
  return [first, ...NOTICE, ...rest].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const expected = generate(readFileSync(SOURCE, 'utf8'));
  if (process.argv.includes('--check')) {
    let current = null;
    try {
      current = readFileSync(TARGET, 'utf8');
    } catch {
      // missing
    }
    if (current !== expected) {
      console.error('agentgateway.no-openrouter.yaml is out of date. Run: node agentgateway/scripts/generate-no-openrouter.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(TARGET, expected);
    console.log(`wrote ${TARGET}`);
  }
}
