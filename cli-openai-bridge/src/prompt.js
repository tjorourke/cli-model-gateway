// OpenAI messages -> one plain-text prompt.

import { badRequest } from './errors.js';

const LABELS = {
  system: 'System',
  developer: 'System',
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool',
  function: 'Tool',
};

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && (part.type === 'text' || part.type === 'input_text')) {
          return typeof part.text === 'string' ? part.text : '';
        }
        return '';
      })
      .filter((text) => text !== '')
      .join('\n');
  }
  throw badRequest('message "content" must be a string or an array of parts');
}

export function buildPrompt(messages) {
  const instructions = [];
  const conversation = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string') {
      throw badRequest('each message must be an object with a "role"');
    }
    const role = message.role.toLowerCase();
    const text = contentToText(message.content).trim();
    if (text === '') continue;
    const label = LABELS[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
    const block = `${label}: ${text}`;
    if (role === 'system' || role === 'developer') instructions.push(block);
    else conversation.push(block);
  }
  const blocks = [...instructions, ...conversation];
  if (blocks.length === 0) throw badRequest('messages contain no text content');
  return blocks.join('\n\n');
}
