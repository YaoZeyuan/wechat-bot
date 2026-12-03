import type { RunMessage } from './contracts.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

interface MessageAliases {
  messageId?: string;
  memberId?: string;
  displayName?: string;
  timeMs?: number;
  role?: string;
  sender?: { username?: string; display_name?: string };
}

type FeatureMessage = RunMessage & MessageAliases;

export function diagnosticError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

export function evidenceId(message: FeatureMessage): string {
  return message.evidenceId ?? message.id ?? message.messageId;
}

export function memberId(message: FeatureMessage) {
  return message.memberId ?? message.senderId ?? message.sender?.username;
}

export function messageSummary(message: FeatureMessage) {
  return {
    evidenceId: evidenceId(message),
    memberId: memberId(message),
    name: message.senderName ?? message.displayName ?? message.sender?.display_name,
    timestampMs: message.timestampMs ?? message.timeMs,
    kind: message.kind ?? 'text',
    source: message.source,
    text: message.text,
  };
}

export function safeReply(value: unknown) {
  if (typeof value !== 'string') return '';
  return value.trim()
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[手机号已隐藏]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[证件号码已隐藏]');
}

export function sourceLinks(value: unknown) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item: unknown): item is string => {
    if (typeof item !== 'string') return false;
    try {
      return ['https:', 'http:'].includes(new URL(item).protocol);
    } catch {
      return false;
    }
  }))].slice(0, 10);
}

export function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isGroupMemberMessage(message: FeatureMessage) {
  return Boolean(memberId(message)) && !['system', 'bot'].includes(message.role ?? '')
    && !['system', 'notice'].includes(message.kind ?? '');
}

export function hasBotMention(mentions: unknown, id: string) {
  return Array.isArray(mentions) && mentions.some((target: unknown) => {
    const member = recordOf(target);
    return target === id || member?.id === id || member?.memberId === id;
  });
}

export function questionText(text: unknown) {
  return typeof text === 'string'
    ? text.trim().replace(/^@\s*(?:机器人|群聊助手|bot(?=$|\s|[，,：:、]))\s*[，,：:、]?\s*/iu, '').trim()
    : '';
}

export function hasEvidenceIds(value: unknown, known: { has(id: string): boolean }): value is string[] {
  return Array.isArray(value) && value.every((id: unknown) => typeof id === 'string' && known.has(id));
}
