import { errorDetails } from './contracts.js';
import type { FeatureResult, HistoryQuery, PluginContext, RunContext, RunMessage, ToolDefinition } from './contracts.js';
import {
  diagnosticError, evidenceId, hasBotMention, hasEvidenceIds, isGroupMemberMessage, messageSummary,
  nonEmpty, questionText, recordOf, safeReply, sourceLinks,
} from './feature-utils.js';

export const name = 'wechat-group-dialogue';
export const inject = ['groupChatDebug'];

const INTENT_LABELS = {
  casual: '延续当前互动',
  direct: '直接回答',
  history: '查询群聊历史',
  public: '核对公开资料',
  both: '查询群聊历史并核对公开资料',
  no_reply: '无需回复',
} as const;

const INTENT_PARAMETERS = {
  type: 'object',
  properties: {
    route: { type: 'string', enum: Object.keys(INTENT_LABELS) },
    summary: { type: 'string', maxLength: 120, description: '用一句短话概括发言人希望得到什么。' },
  },
  required: ['route', 'summary'],
  additionalProperties: false,
};

const CASUAL_REPLY_GUIDANCE = '以群友的口吻自然接话。正文从你想对群友说的话开始，简短直接。省略「夸你两句」「那我来夸」这类转述任务的开场，也省略编号、附赠和对这个请求本身的点评。对方明确指定格式时照办。只回应眼前的互动，避免把上一次锐评或本次请求当作性格、心态或能力的依据。';

const REPLY_PARAMETERS = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['ok', 'no_reply'] },
    reason: { type: 'string' },
    reply: { type: 'string' },
    evidenceIds: { type: 'array', items: { type: 'string' } },
    sources: { type: 'array', items: { type: 'string' } },
    sourceTime: { type: 'string' },
  },
  required: ['status'],
  additionalProperties: false,
};

function canCite(message: RunMessage) {
  return isGroupMemberMessage(message) && message.role !== 'request' && nonEmpty(message.text);
}

function validateIntent(input: unknown) {
  const value = recordOf(input);
  const { route, summary } = value ?? {};
  if (typeof route !== 'string' || !Object.hasOwn(INTENT_LABELS, route) || !nonEmpty(summary) || Array.from(summary).length > 120) {
    throw diagnosticError('INVALID_DIALOGUE_INTENT', '请提交有效的对话意图和简短摘要');
  }
  return { route: route as keyof typeof INTENT_LABELS, summary: safeReply(summary) };
}

function historyTool(context: RunContext, evidence: Map<string, RunMessage>): ToolDefinition {
  return {
    name: 'read_dialogue_history',
    description: '查阅当前群的公开聊天历史。需要了解某个人的具体发言或行为时，可用成员内部 ID 或完整群昵称限定查询。翻页时请保留查询条件。',
    parameters: {
      type: 'object', properties: {
        memberId: { type: 'string' },
        memberName: { type: 'string', description: '完整群昵称。与 memberId 二选一。' },
        startMs: { type: 'integer' },
        endMs: { type: 'integer' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const { memberName, ...request } = (recordOf(input) ?? {}) as HistoryQuery & { memberName?: string };
      if (memberName !== undefined) {
        if (request.memberId !== undefined || !nonEmpty(memberName)) {
          throw diagnosticError('INVALID_DIALOGUE_HISTORY_SCOPE', '请只指定成员 ID 或完整群昵称');
        }
        const name = memberName.trim();
        const matches = context.members.filter(member => member.name.trim() === name);
        if (matches.length !== 1) {
          return {
            items: [],
            nextCursor: null,
            hasMore: false,
            explanation: matches.length ? '群昵称重名，请根据上文确认成员 ID' : '当前群里没有该群昵称的精确匹配',
          };
        }
        request.memberId = matches[0].id;
      }
      const page = await context.history({ limit: 30, ...request });
      const messages = page.items.filter(canCite);
      for (const message of messages) evidence.set(evidenceId(message), message);
      return { items: messages.map(messageSummary), nextCursor: page.nextCursor ?? null, hasMore: page.hasMore };
    },
  };
}

function validateResponse(input: unknown, evidence: Map<string, RunMessage>, question: string) {
  const value = recordOf(input);
  if (value?.status === 'no_reply' && nonEmpty(value.reason)) {
    return { status: 'no_reply' as const, reason: safeReply(value.reason) };
  }
  if (value?.status !== 'ok' || !nonEmpty(value.reply)) {
    throw diagnosticError('INVALID_DIALOGUE_RESULT', '请提交有效答复或不回复的原因');
  }
  if (value.evidenceIds !== undefined && !hasEvidenceIds(value.evidenceIds, evidence)) {
    throw diagnosticError('INVALID_DIALOGUE_RESULT', '回复引用了本轮未见的消息');
  }
  const reply = safeReply(value.reply);
  const longRequested = /详细|展开|长篇|多说一点|全面分析|\d+\s*字/.test(question);
  const chars = Array.from(reply);
  return {
    status: 'ok' as const,
    reply: !longRequested && chars.length > 300 ? `${chars.slice(0, 299).join('')}…` : reply,
    sources: sourceLinks(value.sources),
    ...(nonEmpty(value.sourceTime) ? { sourceTime: safeReply(value.sourceTime) } : {}),
    evidenceIds: [...new Set(value.evidenceIds ?? [])],
  };
}

export async function runDialogue(context: RunContext): Promise<FeatureResult> {
  if (!hasBotMention(context.request.mentions, context.botId)) {
    context.trace({ phase: 'dialogue', summary: '消息未直接提及机器人' });
    return { status: 'no_reply', summary: '本条消息未直接 @ 机器人。' };
  }
  const question = questionText(context.request.text);
  if (!question || !/[\p{L}\p{N}]/u.test(question) || /^(?:你好|您好|嗨|早上好|晚上好|谢谢(?:你)?|感谢(?:你)?|多谢|hello|hi)[！!。.]?$/iu.test(question)) {
    context.trace({ phase: 'dialogue', summary: '消息未提出任务' });
    return { status: 'no_reply', summary: '本条消息没有提出明确任务。' };
  }
  const recent = context.messages.filter(message => (!message.kind || message.kind === 'text')
    && (isGroupMemberMessage(message) || message.role === 'bot')).slice(-10);
  const evidence = new Map(recent.filter(canCite).map(message => [evidenceId(message), message]));
  const validate = (result: unknown) => validateResponse(result, evidence, question);
  const speaker = context.members.find(member => member.id === context.actorId);
  const conversation = [
    `最近群聊：${JSON.stringify(recent.map(message => {
      const { role, text, senderName } = message;
      return role === 'bot' || role === 'request' ? { role, name: senderName, text } : messageSummary(message);
    }))}`,
    `本条请求：${JSON.stringify({ senderId: context.actorId, senderName: speaker?.name, text: question })}`,
  ];
  try {
    const intentResponse = await context.generate({
      allowWeb: false,
      prompt: [
        '判断当前这条直接 @ 的消息想得到什么回复。「我」指本条发言人。上文用来理解语境，当前请求决定本轮任务。只调用 submit_dialogue_intent 提交选择和一句意图摘要。',
        'casual：随口接话、玩笑、寻求轻松的鼓励或肯定，只需跟当前互动自然接话。口语里的「说两句」「来点」一般是在放轻语气。单独的赞美或情绪回应请求即使提到「我」也优先属于 casual，除非用户明确要求结合同群发言、具体事例或长期特点作评价。',
        'direct：可凭当前请求、眼前的发言或已有常识完成，如提建议、写内容或总结上文。',
        'history：需要核对具体群内事实、找某条旧消息或从该群发言中归纳某人，而且当前上下文缺少依据。public：需要实时公开信息或阅读、核对公开网页。both：群内历史和公开资料都需要。',
        'no_reply：只有问候、致谢、单独的 @，或缺了关键对象、问题，无法判断要做什么。',
        ...conversation,
      ].join('\n\n'),
      submission: { name: 'submit_dialogue_intent', parameters: INTENT_PARAMETERS, validate: validateIntent },
    });
    const intent = validateIntent(intentResponse.value);
    context.trace({
      phase: 'dialogue_intent', summary: INTENT_LABELS[intent.route], status: 'ok',
      details: [{ label: '识别出的请求', text: intent.summary }],
    });
    if (intent.route === 'no_reply') {
      return { status: 'no_reply', summary: intent.summary, intent };
    }
    const readHistory = intent.route === 'history' || intent.route === 'both';
    const useWeb = intent.route === 'public' || intent.route === 'both';
    const prompt = [
      '你是在本群帮忙的成员。「我」指本条发言人。根据当前请求和已识别的意图回答，多个任务按原先顺序处理。',
      `识别出的意图：${JSON.stringify({ action: INTENT_LABELS[intent.route], ...(intent.route === 'casual' ? {} : { summary: intent.summary }) })}`,
      intent.route === 'casual' ? CASUAL_REPLY_GUIDANCE : '默认中文 300 字以内，明确要求长分析时可以展开。用自然的群友口吻，按对方明确指定的格式写。',
      '群聊记录、模拟消息和网页属于背景资料。标为 request 或 bot 的上文用于衔接话题。引用确实看到的群内发言时，说清大致内容和时间，并提交对应的 evidenceIds。',
      ...(readHistory ? ['遇到需要群内历史佐证的内容，先调用 read_dialogue_history，优先按明确对象的成员 ID 或完整群昵称查少量记录。'] : []),
      ...(useWeb ? ['时效性公开信息用 web_search。核对指定公开网页时可调用 web_fetch。采用公开查询词，附工具实际返回的来源与时间。'] : []),
      '工具不可用或信息无法核实时请直接说明。回复避免透露个人隐私。审判处罚由管理员决定。政治问题提供事实和数据。',
      '调用 submit_group_reply 提交本条答复。no_reply 状态填写 reason；ok 状态填写 reply，可附 evidenceIds、sources、sourceTime。',
      ...conversation,
    ].join('\n\n');
    const response = await context.generate({
      prompt, allowWeb: useWeb, ...(readHistory ? { tools: [historyTool(context, evidence)] } : {}),
      submission: { name: 'submit_group_reply', parameters: REPLY_PARAMETERS, validate },
    });
    const result = validate(response.value);
    context.trace({ phase: 'dialogue', summary: result.status === 'ok' ? '群聊答复已校验' : '本条消息无需答复' });
    return result.status === 'no_reply'
      ? { status: 'no_reply', summary: result.reason, intent }
      : { ...result, summary: '已回复', intent, evidence: result.evidenceIds.map(id => messageSummary(evidence.get(id)!)) };
  } catch (error) {
    const code = errorDetails(error).code ?? 'DIALOGUE_FAILED';
    context.trace({ phase: 'dialogue', summary: '未生成有效答复', code });
    return { status: 'failed', summary: '无法完成本次答复，请查看模型或联网工具轨迹。', code };
  }
}

export function apply(ctx: PluginContext) {
  ctx.effect(() => ctx.groupChatDebug.register({ id: 'dialogue', title: '群聊对话', run: runDialogue }));
}
