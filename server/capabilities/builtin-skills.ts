import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { registerBuiltin } from '../policy/auto-policy.js';
import type { Gate } from '../policy/trust.js';

const BrowseWeb = new URL('../../skills/browse-web/SKILL.md', import.meta.url);
const SkillInput = z.strictObject({ name: z.literal('browse-web') });

export function registerBuiltinSkills(gate: Gate) {
  registerBuiltin(gate, 'skill.read', {
    version: 1,
    effects: ['skill.read'],
    description: 'Read browse-web for online lookups, reading sources, and using or showing the task browser.',
    inputSchema: z.toJSONSchema(SkillInput),
    parse: input => SkillInput.parse(input),
    target: args => String(args.name),
    execute: async (_, signal) => ({ name: 'browse-web', instructions: await readFile(BrowseWeb, { encoding: 'utf8', signal }) }),
  });
}
