import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runDialogue } from './dist/dialogue.js';
import { DAY_MS } from './dist/feature-utils.js';
import { runMemory } from './dist/memory.js';
import { runTrial } from './dist/trial.js';

const now = 1_796_280_000_000;
const message = (id, overrides = {}) => ({
  id, evidenceId: id, senderId: 'member-a', text: '介绍最新的交通消息',
  timestampMs: now - 2000, kind: 'text', source: 'fixture', ...overrides,
});

function createContext(overrides = {}) {
  return {
    runId: 'test', groupId: 'group-a', accountRef: 'fixture-account', source: 'fixture',
    actorId: 'member-a', botId: 'bot', cutoffMs: now, messages: [], members: [{ id: 'member-a', name: '小甲' }],
    trace: () => {}, request: { text: '@机器人，我的档案是什么？', mentions: ['bot'] },
    history: async () => ({ items: [], hasMore: false }),
    ...overrides,
  };
}

test('trial checks history with the frozen cutoff and validates current and historical evidence', async () => {
  const current = message('current', { kind: 'link', text: '第三次转发' });
  const history = message('history', { kind: 'link', text: '前一次转发' });
  const context = createContext({
    messages: [current],
    history: async filters => {
      assert.equal(filters.memberId, 'member-a');
      assert.equal(filters.endMs, now);
      assert.equal(filters.startMs, now - 90 * DAY_MS);
      return { items: [history], hasMore: false };
    },
    generate: async ({ tools, submission, allowWeb }) => {
      assert.equal(allowWeb, undefined);
      const memberTool = tools.find(tool => tool.name === 'read_trial_member_history');
      const page = await memberTool.execute({ memberId: 'member-a', startMs: 0, endMs: now + 1 });
      assert.equal(page.items[0].evidenceId, 'history');
      return {
        value: submission.validate({
          status: 'ok', summary: '建议人工复核',
          findings: [{
            memberId: 'member-a', action: 'warning', ruleId: 'R6', reason: '连续转发',
            primaryEvidenceIds: ['current'], supportingEvidenceIds: ['history'],
          }],
        }),
      };
    },
  });
  const result = await runTrial(context);
  assert.equal(result.status, 'ok');
  assert.equal(result.findings[0].ruleTitle, '避免troll');
  assert.deepEqual(result.evidence.map(item => item.evidenceId), ['current', 'history']);
});

test('trial handles an empty finding list and rejects invented evidence', async () => {
  const messages = [message('current')];
  const valid = await runTrial(createContext({
    messages,
    generate: async ({ submission }) => ({
      value: submission.validate({ status: 'ok', summary: '未见违规', findings: [] }),
    }),
  }));
  assert.equal(valid.status, 'ok');
  assert.deepEqual(valid.findings, []);
  const invalid = await runTrial(createContext({
    messages,
    generate: async () => ({
      value: {
        status: 'ok', summary: '警告', findings: [{
          memberId: 'member-a', ruleId: 'R6', action: 'warning', reason: '理由',
          primaryEvidenceIds: ['invented'], supportingEvidenceIds: [],
        }],
      },
    }),
  }));
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.code, 'INVALID_TRIAL_RESULT');
});

test('trial sends at most 20 ordinary images and counts unavailable images separately', async () => {
  const messages = Array.from({ length: 21 }, (_, index) => message(`image-${index}`, { kind: 'image', text: '' }));
  const seen = [];
  const result = await runTrial(createContext({
    messages,
    getImage: async record => {
      seen.push(record.evidenceId);
      return record.evidenceId === 'image-1' ? null : { mimeType: 'image/png', data: 'ZmFrZQ==' };
    },
    generate: async ({ images, submission }) => {
      assert.equal(images.length, 19);
      return { value: submission.validate({ status: 'ok', summary: '未见违规', findings: [] }) };
    },
  }));
  assert.equal(result.status, 'ok');
  assert.equal(seen.length, 20);
  assert.equal(result.missingImages, 1);
  assert.equal(result.omittedImages, 1);
});

test('dialogue requires a direct mention and preserves accepted DSH tool references', async () => {
  const noMention = await runDialogue(createContext({
    request: { text: '请总结一下', mentions: ['someone-else'] },
    generate: () => assert.fail('model should not be called'),
  }));
  assert.equal(noMention.status, 'no_reply');
  const irrelevant = await runDialogue(createContext({
    request: { text: '@机器人，什么时候', mentions: ['bot'] },
    generate: async ({ submission }) => {
      assert.equal(submission.name, 'submit_dialogue_intent');
      return { value: submission.validate({ route: 'no_reply', summary: '缺少时间所指事项' }) };
    },
  }));
  assert.equal(irrelevant.status, 'no_reply');
  const replied = await runDialogue(createContext({
    messages: [message('older')],
    request: { text: '@机器人，请总结上文并核对公开网页。', mentions: ['bot'] },
    generate: async ({ allowWeb, tools, submission }) => {
      if (submission.name === 'submit_dialogue_intent') {
        assert.equal(allowWeb, false);
        assert.equal(tools, undefined);
        return { value: submission.validate({ route: 'public', summary: '总结上文并核对公开网页' }) };
      }
      assert.equal(allowWeb, true);
      assert.equal(tools, undefined);
      return { value: submission.validate({
        status: 'ok', reply: '大家前面在聊交通。', evidenceIds: ['older'],
        sources: ['https://example.org/news', 'javascript:bad'], sourceTime: '北京时间上午十点',
      }) };
    },
  }));
  assert.deepEqual(replied.sources, ['https://example.org/news']);
  assert.equal(replied.evidence[0].evidenceId, 'older');
});

test('dialogue keeps casual follow-ups on the current interaction without history or web access', async () => {
  const traceEvents = [];
  const result = await runDialogue(createContext({
    messages: [
      message('previous-request', { role: 'request', text: '@机器人，锐评一下我' }),
      message('previous-reply', { senderId: 'bot', role: 'bot', text: '刚刚那段讲得有点严肃。' }),
    ],
    request: { text: '@机器人，夸我两句', mentions: ['bot'] },
    history: () => assert.fail('casual request should not look up history'),
    trace: event => traceEvents.push(event),
    async generate({ prompt, tools, allowWeb, submission }) {
      assert.equal(allowWeb, false);
      assert.equal(tools, undefined);
      assert.match(prompt, /"role":"bot","text":"刚刚那段讲得有点严肃。"/);
      if (submission.name === 'submit_dialogue_intent') {
        assert.match(prompt, /口语里的「说两句」/);
        return { value: submission.validate({ route: 'casual', summary: '接住上一轮，给一点轻松的正反馈' }) };
      }
      assert.equal(submission.name, 'submit_group_reply');
      assert.match(prompt, /自然接话/);
      assert.throws(() => submission.validate({ status: 'ok', reply: '答复', evidenceIds: ['previous-reply'] }));
      assert.throws(() => submission.validate({ status: 'ok', reply: '答复', evidenceIds: ['previous-request'] }));
      return { value: submission.validate({ status: 'ok', reply: '刚才说重啦。跟你聊着还挺自在的，有话都能摊开说。' }) };
    },
  }));
  assert.equal(result.status, 'ok');
  assert.equal(result.intent.route, 'casual');
  assert.equal(traceEvents.find(event => event.phase === 'dialogue_intent').summary, '延续当前互动');
});

test('dialogue gives contextual feedback access to the relevant member’s history', async () => {
  const historyQuery = [];
  const result = await runDialogue(createContext({
    members: [{ id: 'member-a', name: '小甲' }, { id: 'member-b', name: '小李' }, { id: 'member-c', name: '小李' }],
    messages: [
      message('previous-request', { role: 'request', text: '@机器人，锐评一下我' }),
      message('previous-reply', { senderId: 'bot', role: 'bot', text: '刚才聊到了整理报名表。' }),
    ],
    request: { text: '@机器人，结合我之前在群里的发言，夸一件具体做过的事。', mentions: ['bot'] },
    async history(query) {
      historyQuery.push(query);
      return { items: [message('earlier', { text: '我把报名表整理好了，缺的三项已经单独标记。' })], hasMore: false };
    },
    async generate({ allowWeb, prompt, tools, submission }) {
      assert.equal(allowWeb, false);
      assert.match(prompt, /"senderId":"member-a","senderName":"小甲","text":"结合我之前在群里的发言/);
      assert.match(prompt, /"role":"bot","text":"刚才聊到了整理报名表。"/);
      if (submission.name === 'submit_dialogue_intent') {
        assert.equal(tools, undefined);
        return { value: submission.validate({ route: 'history', summary: '用过往群聊中的具体事情给反馈' }) };
      }
      const history = tools.find(tool => tool.name === 'read_dialogue_history');
      assert.match((await history.execute({ memberName: '小李' })).explanation, /群昵称重名/);
      const page = await history.execute({ memberName: '小甲', limit: 10 });
      return { value: submission.validate({
        status: 'ok', reply: '报名表你整理得挺细，缺的几项还单独标出来了，接手的人省不少事。',
        evidenceIds: [page.items[0].evidenceId],
      }) };
    },
  }));
  assert.deepEqual(historyQuery, [{ limit: 10, memberId: 'member-a' }]);
  assert.equal(result.status, 'ok');
  assert.equal(result.evidence[0].evidenceId, 'earlier');
});

async function testDataRoot(testContext) {
  const base = resolve('local-data');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'dsh-feature-test-'));
  testContext.after(async () => {
    const profiles = join(root, 'profiles');
    try {
      for (const entry of await readdir(profiles)) await unlink(join(profiles, entry));
      await rmdir(profiles);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await rmdir(root);
  });
  return root;
}

test('memory persists a validated profile, reuses it through day seven and isolates groups', async t => {
  const dataRoot = await testDataRoot(t);
  let lookups = 0;
  const context = createContext({
    dataRoot,
    history: async filters => {
      assert.equal(filters.memberId, 'member-a');
      lookups++;
      return { items: [message('history')], hasMore: false };
    },
    generate: async ({ submission }) => {
      if (submission.name === 'submit_memory_reply') {
        return { value: submission.validate({ reply: '你经常聊交通。', evidenceIds: [] }) };
      }
      return { value: submission.validate({
        summary: '常聊交通', topics: ['交通'], style: '简洁', activityPeriods: [],
        publicViews: [], interactions: [], reply: '你经常聊交通。', evidenceIds: ['history'],
      }) };
    },
  });
  const created = await runMemory(context);
  assert.equal(created.memoryState, 'created');
  assert.equal(created.profile.statistics.recent30Count, 1);
  assert.equal(created.evidence[0].evidenceId, 'history');
  assert.equal((await runMemory({ ...context, cutoffMs: now + 7 * DAY_MS })).memoryState, 'hit');
  assert.equal(lookups, 1);
  assert.equal((await runMemory({ ...context, groupId: 'group-b' })).memoryState, 'created');
  assert.equal(lookups, 2);
  const refreshed = await runMemory({
    ...context, cutoffMs: now + 7 * DAY_MS + 1,
    history: async filters => {
      assert.equal(filters.startMs, now);
      return { items: [], hasMore: false };
    },
  });
  assert.equal(refreshed.memoryState, 'refreshed');
});

test('memory does not build another member profile and can fall back to current member history', async t => {
  const dataRoot = await testDataRoot(t);
  const ignored = await runMemory(createContext({
    dataRoot, request: { text: '@机器人，帮我分析张三', mentions: ['bot'] },
    history: () => assert.fail('must not query another member'),
  }));
  assert.equal(ignored.status, 'no_reply');
  const result = await runMemory(createContext({
    dataRoot,
    history: async filters => {
      assert.equal(filters.memberId, 'member-a');
      return { items: [message('history')], hasMore: false };
    },
    generate: async ({ submission }) => {
      if (submission.name === 'submit_member_profile') throw new Error('模型未返回可用档案');
      return { value: submission.validate({ reply: '查到一条交通发言。', evidenceIds: ['history'] }) };
    },
  }));
  assert.equal(result.memoryState, 'fallback');
  assert.equal(result.evidence[0].evidenceId, 'history');
});
