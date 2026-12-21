type GroupRef = {
  id: string;
  source: 'real' | 'fixture';
  accountRef?: string;
};

type Group = GroupRef & { name?: string; botId?: string };
type Member = { id: string; name?: string };

interface DefaultSelection {
  groupId: string;
  accountRef?: string;
  memberId?: string;
  memberName?: string;
}

interface GroupList {
  items?: Group[];
  warnings?: unknown[];
  defaultSelection?: DefaultSelection | null;
}

interface MemberList {
  items?: Member[];
  botId?: string;
}

interface ImageAttachment {
  mimeType: 'image/jpeg';
  data: string;
}

interface TimelineMessage {
  type: 'trigger' | 'request' | 'reply' | 'message';
  senderId: string;
  text: string;
  mentions?: string[];
  image?: ImageAttachment;
}

interface TraceEvent {
  phase?: string;
  kind?: string;
  type?: string;
  summary?: string;
  message?: string;
  name?: string;
  toolName?: string;
  tool?: string;
  status?: string;
  at?: string;
  step?: number;
  sessionId?: string;
  callId?: string;
  durationMs?: number;
  details?: { label: string; text: string }[];
}

interface Finding {
  name?: string;
  memberId?: string;
  action?: string;
  reason?: string;
  ruleId?: string;
  primaryEvidenceIds?: string[];
  supportingEvidenceIds?: string[];
}

interface Evidence {
  evidenceId: string;
  source?: string;
  memberId?: string;
  name?: string;
  text?: string;
}

interface Profile {
  summary?: string;
  topics?: string | string[];
  style?: string | string[];
  activityPeriods?: string | string[];
}

type Reference = string | {
  url?: string;
  title?: string;
  date?: string;
  timestamp?: string | number;
};

interface FeatureResult {
  status?: string;
  error?: unknown;
  reply?: string;
  summary?: string;
  reason?: string;
  profile?: Profile;
  findings?: Finding[];
  evidence?: Evidence[];
  sources?: Reference[];
  trace?: TraceEvent[];
  missingImages?: number;
  memoryState?: string;
}

interface RunResponse extends FeatureResult {
  result?: FeatureResult;
  runId?: string;
  dshSessions?: string[];
  nativeSessionIds?: string[];
  detailAvailable?: boolean;
  logError?: string;
  events?: TraceEvent[];
}

interface Session {
  group: Group;
  members: Member[];
  senderId: string;
  botId: string;
  timeline: TimelineMessage[];
  draft: string;
  run: RunResponse | null;
  loadingMembers?: boolean;
  memberError?: string;
  draftImage?: ImageAttachment | null;
  imageVersion?: number;
  imageBusy?: boolean;
  imageError?: string;
  pending?: boolean;
}

interface DomElements {
  'group-query': HTMLInputElement;
  group: HTMLSelectElement;
  member: HTMLSelectElement;
  message: HTMLTextAreaElement;
  mention: HTMLInputElement;
  'image-preview': HTMLImageElement;
  'image-file': HTMLInputElement;
  'log-id': HTMLInputElement;
  composer: HTMLFormElement;
  'search-button': HTMLButtonElement;
  'add-message': HTMLButtonElement;
  'submit-run': HTMLButtonElement;
  'start-trial': HTMLButtonElement;
  'clear-messages': HTMLButtonElement;
  'attach-image': HTMLButtonElement;
  'log-button': HTMLButtonElement;
}

interface DebugState {
  groups: Map<string, Group>;
  sessions: Map<string, Session>;
  groupRequest: number;
  warnings: string[];
  groupKey: string;
}

const features = {
  trial: {
    title: '审判验证',
    description: '用不同群成员的身份发送模拟消息，然后触发审判并核对证据。',
    label: '输入发言',
    placeholder: '输入一条模拟发言或「审判」',
    submit: '发送发言',
  },
  dialogue: {
    title: '对话验证',
    description: '模拟直接 @ 机器人，检查它如何结合群历史和公开来源回答。',
    label: '输入问题或背景消息',
    placeholder: '例如：群里之前怎么讨论这个问题？',
    submit: '发送并验证回复',
  },
  memory: {
    title: '群友档案验证',
    description: '以群成员的身份询问自己的发言特点，检查档案建立、复用和取证。',
    label: '输入关于自己的问题',
    placeholder: '例如：我平时在群里关注什么话题？',
    submit: '发送并验证档案',
  },
};

const route = location.pathname.split('/').filter(Boolean).at(-1);
const mode = route === 'dialogue' || route === 'memory' ? route : 'trial';
const feature = features[mode];
const apiRoot = '/group-chat/api';
const acceptedImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const maxImageBytes = 96 * 1024;
const state: DebugState = {
  groups: new Map(),
  sessions: new Map(),
  groupRequest: 0,
  warnings: [],
  groupKey: '',
};

const statusLabels: Record<string, string> = {
  queued: '等待执行',
  running: '正在运行',
  preparing: '正在准备',
  ok: '运行完成',
  replied: '回复完成',
  no_reply: '无需回复',
  insufficient_evidence: '证据不足',
  failed: '运行失败',
};

const actionLabels: Record<string, string> = {
  verbal_reminder: '建议口头提醒',
  warning: '建议警告',
  no_escalation: '建议无需升级',
};

const sourceLabels: Record<string, string> = {
  real: '真实历史',
  fixture: '合成历史',
  simulation: '模拟发言',
  simulated: '模拟发言',
};

const memoryLabels: Record<string, string> = {
  hit: '复用已有档案',
  created: '已建立档案',
  refreshed: '已刷新档案',
  fallback: '使用历史片段',
  empty: '暂无档案',
};

const trialCommands = ['审判', '自动审判'];

function byId<Key extends keyof DomElements>(id: Key): DomElements[Key];
function byId(id: string): HTMLElement;
function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`调试页面缺少元素 #${id}。`);
  return node;
}

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className?: string, value?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function showStatus(id: string, message: string, status = '') {
  const target = byId(id);
  target.textContent = message;
  target.dataset.state = status;
}

function readableError(value: unknown) {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) {
    if ('message' in value && typeof value.message === 'string' && value.message) return value.message;
    if ('detail' in value && typeof value.detail === 'string' && value.detail) return value.detail;
    if ('code' in value && typeof value.code === 'string' && value.code) return value.code;
  }
  return '请求失败，请重试。';
}

class RequestError extends Error {
  constructor(message: string, readonly result: RunResponse) {
    super(message);
    this.name = 'RequestError';
  }
}

async function request<Payload>(path: string, options?: RequestInit): Promise<Payload> {
  const response = await fetch(apiRoot + path, { cache: 'no-store', ...options });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`调试服务返回了无法读取的内容（HTTP ${response.status}）。`);
  }
  if (!response.ok) {
    const result = (body && typeof body === 'object' ? body : {}) as RunResponse & { message?: string; detail?: string };
    throw new RequestError(readableError(result.error || result.message || result.detail), result);
  }
  return body as Payload;
}

function groupKey(group: GroupRef) {
  return JSON.stringify([group.source, group.accountRef ?? '', group.id]);
}

function currentSession() {
  return state.sessions.get(state.groupKey);
}

function selectedMember(session?: Session) {
  return session?.members.find((member) => member.id === session.senderId);
}

function displayName(session?: Session, memberId?: string) {
  return session?.members.find((member) => member.id === memberId)?.name || memberId || '未知成员';
}

function setOptions(target: HTMLSelectElement, options: { value: string; text: string }[], selected: string | undefined, emptyLabel: string) {
  const nodes = options.map(({ value, text }) => {
    const option = element('option', '', text);
    option.value = value;
    return option;
  });
  if (!nodes.length) {
    const option = element('option', '', emptyLabel);
    option.value = '';
    nodes.push(option);
  }
  target.replaceChildren(...nodes);
  target.disabled = options.length === 0;
  if (selected !== undefined && options.some(({ value }) => value === selected)) target.value = selected;
}

async function loadGroups(query = '', preferDefaults = false) {
  const requestVersion = ++state.groupRequest;
  byId('search-button').disabled = true;
  showStatus('connection', '正在读取群聊');
  try {
    const params = new URLSearchParams({ q: query });
    if (preferDefaults) params.set('defaults', '1');
    const data = await request<GroupList | Group[]>(`/groups?${params}`);
    if (requestVersion !== state.groupRequest) return;
    const response: GroupList = Array.isArray(data) ? { items: data } : data;
    const groups = response.items ?? [];
    state.groups = new Map(groups.map((group) => [groupKey(group), group]));
    state.warnings = Array.isArray(response.warnings) ? response.warnings.map(readableError) : [];
    const preferences = preferDefaults ? response.defaultSelection : null;
    const preferredKey = preferences
      ? groupKey({ id: preferences.groupId, accountRef: preferences.accountRef, source: 'real' })
      : '';
    setOptions(byId('group'), groups.map((group) => ({
      value: groupKey(group),
      text: `${group.name || group.id} · ${group.source === 'fixture' ? '合成群' : '真实群'}`,
    })), state.groups.has(preferredKey) ? preferredKey : state.groupKey, '没有符合条件的群聊');
    showStatus('connection', groups.length ? '群列表可用' : '没有可选群聊', groups.length ? 'ready' : '');
    const selected = byId('group').value;
    await chooseGroup(selected, selected === preferredKey ? preferences : null);
  } catch (error) {
    if (requestVersion === state.groupRequest) {
      showStatus('connection', '群列表读取失败', 'error');
      showStatus('group-status', readableError(error), 'error');
    }
  } finally {
    if (requestVersion === state.groupRequest) byId('search-button').disabled = false;
  }
}

async function chooseGroup(key: string, preferences?: DefaultSelection | null) {
  state.groupKey = key;
  const group = state.groups.get(key);
  if (!group) {
    setOptions(byId('member'), [], '', '先选择群聊');
    showStatus('group-status', '');
    render();
    return;
  }
  let session = state.sessions.get(key);
  if (!session) {
    session = { group, members: [], senderId: '', botId: '', timeline: [], draft: '', run: null };
    state.sessions.set(key, session);
  }
  byId('message').value = session.draft;
  render();
  if (session.members.length || session.loadingMembers) return;
  session.loadingMembers = true;
  setOptions(byId('member'), [], '', '正在加载成员…');
  const params = new URLSearchParams({
    accountRef: group.accountRef ?? '',
    groupId: group.id,
    source: group.source,
  });
  try {
    const data = await request<MemberList | Member[]>(`/members?${params}`);
    const response: MemberList = Array.isArray(data) ? { items: data } : data;
    session.members = response.items ?? [];
    session.botId = response.botId || group.botId || '';
    const preferredId = preferences?.memberId
      ? session.members.find((member) => member.id === preferences.memberId)?.id
      : null;
    const matchingNames = preferences?.memberName
      ? session.members.filter((member) => member.name === preferences.memberName)
      : [];
    const preferredNameId = matchingNames.length === 1 ? matchingNames[0]?.id : undefined;
    session.senderId = preferredId || preferredNameId || session.members[0]?.id || '';
    session.memberError = '';
  } catch (error) {
    session.memberError = readableError(error);
  } finally {
    session.loadingMembers = false;
    if (state.groupKey === key) render();
  }
}

function render() {
  const session = currentSession();
  setOptions(byId('member'), (session?.members ?? []).map((member) => ({
    value: member.id,
    text: member.name || member.id,
  })), session?.senderId, session?.loadingMembers ? '正在加载成员…' : '没有可用的发言身份');
  showStatus('group-status', session?.memberError || state.warnings.join(' '), session?.memberError ? 'error' : '');
  const member = selectedMember(session);
  byId('conversation-context').textContent = session && member
    ? `${session.group.name || session.group.id} / ${member.name || member.id}`
    : '请选择群聊和发言身份。';
  byId('mention').disabled = !session?.botId;
  byId('mention-field').hidden = mode === 'trial';
  renderAttachment(session);
  renderTimeline(session);
  renderRun(session?.run, session);
  updateButtons();
}

function updateButtons() {
  const session = currentSession();
  const ready = Boolean(selectedMember(session));
  const text = byId('message').value.trim();
  const active = Boolean(session?.pending);
  const hasImage = Boolean(session?.draftImage);
  const willRun = mode !== 'trial' || (trialCommands.includes(text) && !hasImage);
  byId('add-message').disabled = !ready || !text;
  const imageBusy = Boolean(session?.imageBusy);
  byId('submit-run').disabled = !ready || !(text || hasImage) || imageBusy || (active && willRun);
  byId('submit-run').classList.toggle('primary', willRun);
  byId('submit-run').classList.toggle('quiet', !willRun);
  byId('submit-run').textContent = mode === 'trial' && willRun ? '发送审判指令' : feature.submit;
  byId('start-trial').disabled = !ready || active || hasImage || imageBusy;
  byId('clear-messages').disabled = !session?.timeline.length;
  byId('attach-image').disabled = !ready;
}

function renderTimeline(session?: Session) {
  const timeline = byId('timeline');
  if (!session?.timeline.length) {
    timeline.replaceChildren(element('p', 'empty', '加入一条模拟发言后，它会出现在这里。'));
    return;
  }
  const entries = session.timeline.map((message) => {
    const item = element('article', 'message-item');
    item.dataset.type = message.type;
    const meta = element('div', 'message-meta');
    const label = message.type === 'reply' ? 'Agent' : displayName(session, message.senderId);
    const category = { trigger: '审判指令', request: '模拟请求', reply: '回复', message: '模拟发言' };
    meta.append(element('strong', '', label), element('span', 'message-type', category[message.type]));
    const body = message.mentions?.length ? `@机器人 ${message.text}` : message.text;
    item.append(meta);
    if (body) item.append(element('p', 'message-content', body));
    if (message.image) {
      const image = element('img', 'message-image');
      image.alt = '模拟发言中的图片';
      image.src = imageUrl(message.image);
      item.append(image);
    }
    return item;
  });
  timeline.replaceChildren(...entries);
  timeline.scrollTop = timeline.scrollHeight;
}

function mentionIds(session: Session) {
  return mode !== 'trial' && byId('mention').checked && session.botId ? [session.botId] : [];
}

function clearDraft(session: Session) {
  session.draft = '';
  clearImage(session);
  byId('message').value = '';
}

function appendDraft() {
  const session = currentSession();
  const text = byId('message').value.trim();
  if (!session || !selectedMember(session) || session.imageBusy || !(text || session.draftImage)) return;
  const message: TimelineMessage = { type: 'message', senderId: session.senderId, text, mentions: [] };
  if (session.draftImage) message.image = session.draftImage;
  session.timeline.push(message);
  clearDraft(session);
  renderAttachment(session);
  renderTimeline(session);
  updateButtons();
  byId('message').focus();
}

function imageUrl(image: ImageAttachment) {
  return `data:image/jpeg;base64,${image.data}`;
}

function clearImage(session: Session) {
  session.imageVersion = (session.imageVersion ?? 0) + 1;
  session.draftImage = null;
  session.imageBusy = false;
  session.imageError = '';
}

function renderAttachment(session?: Session) {
  const image = session?.draftImage;
  const preview = byId('image-preview');
  byId('image-attachment').hidden = !image && !session?.imageBusy && !session?.imageError;
  byId('remove-image').hidden = !image && !session?.imageBusy;
  preview.hidden = !image;
  if (image) preview.src = imageUrl(image);
  else preview.removeAttribute('src');
  const status = session?.imageError || (session?.imageBusy ? '正在压缩图片…' : (image ? '图片已加入本条模拟发言。' : ''));
  showStatus('image-status', status, session?.imageError ? 'error' : '');
}

async function compressImage(file: File): Promise<ImageAttachment> {
  if (!acceptedImageTypes.has(file.type)) throw new Error('请选择 JPEG、PNG、WEBP、GIF 或 AVIF 图片。');
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('当前浏览器无法处理图片。');
    let ratio = Math.min(1, 960 / Math.max(bitmap.width, bitmap.height));
    for (let attempt = 0; attempt < 7; attempt += 1) {
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
      canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', .8));
      if (blob?.size && blob.size <= maxImageBytes) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === 'string') resolve(reader.result);
            else reject(new Error('读取压缩图片失败。'));
          };
          reader.onerror = () => reject(new Error('读取压缩图片失败。'));
          reader.readAsDataURL(blob);
        });
        const data = dataUrl.split(',')[1];
        if (!data) throw new Error('读取压缩图片失败。');
        return { mimeType: 'image/jpeg', data };
      }
      ratio *= .7;
    }
    throw new Error('图片无法压缩到调试大小，请换一张。');
  } finally {
    bitmap.close();
  }
}

async function selectImage(file?: File) {
  const session = currentSession();
  if (mode !== 'trial' || !session || !selectedMember(session) || !file) return;
  clearImage(session);
  const version = session.imageVersion;
  session.imageBusy = true;
  renderAttachment(session);
  updateButtons();
  try {
    const image = await compressImage(file);
    if (session.imageVersion === version) session.draftImage = image;
  } catch (error) {
    if (session.imageVersion === version) session.imageError = readableError(error);
  } finally {
    if (session.imageVersion === version) session.imageBusy = false;
    if (currentSession() === session) {
      renderAttachment(session);
      updateButtons();
    }
  }
}

function pendingStatus(status?: string) {
  return status === 'queued' || status === 'running' || status === 'preparing';
}

async function awaitRun(result: RunResponse): Promise<RunResponse> {
  for (let tries = 0; pendingStatus(result.status) && result.runId && tries < 120; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    result = await request<RunResponse>(`/runs/${encodeURIComponent(result.runId)}`, { signal: AbortSignal.timeout(15000) });
  }
  if (pendingStatus(result.status)) {
    return { ...result, status: 'failed', error: '等待运行超时。请通过运行 ID 查看日志。' };
  }
  return result;
}

async function run(text: string, { useDraft = true } = {}) {
  const session = currentSession();
  if (!session || !selectedMember(session) || session.pending) return;
  const mentions = mentionIds(session);
  const messages = session.timeline
    .filter(({ type }) => type === 'message' || type === 'request' || (mode === 'dialogue' && type === 'reply'))
    .map(({ type, senderId, text: line, mentions: targets, image }) => ({
      senderId, text: line, mentions: targets, ...(image ? { image } : {}),
      ...(mode === 'dialogue' && type !== 'message' ? { role: type === 'reply' ? 'bot' : 'request' } : {}),
    }));
  const body = {
    mode,
    source: session.group.source,
    accountRef: session.group.accountRef ?? '',
    groupId: session.group.id,
    senderId: session.senderId,
    messages,
    text,
    mentions,
  };
  session.timeline.push({ type: mode === 'trial' ? 'trigger' : 'request', senderId: session.senderId, text, mentions });
  if (useDraft) clearDraft(session);
  session.pending = true;
  session.run = { status: 'running' };
  render();
  try {
    const response = await request<RunResponse>('/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180000),
    });
    session.run = await awaitRun(response);
    const result = unwrapResult(session.run);
    if (mode !== 'trial' && result.reply) {
      session.timeline.push({ type: 'reply', text: result.reply, senderId: session.botId });
    }
  } catch (error) {
    session.run = {
      ...(error instanceof RequestError ? error.result : {}),
      status: 'failed',
      error: error instanceof Error && error.name === 'TimeoutError' ? '等待运行超时。' : readableError(error),
    };
  } finally {
    session.pending = false;
    if (currentSession() === session) render();
  }
}

function unwrapResult(runResult: RunResponse): FeatureResult {
  return runResult?.result && typeof runResult.result === 'object' ? runResult.result : runResult || {};
}

function resultSummary(result: FeatureResult, runResult: RunResponse) {
  if (runResult.error || result.error) return readableError(runResult.error || result.error);
  return result.reply || result.summary || result.reason || result.profile?.summary || '';
}

function appendFindings(target: HTMLElement, result: FeatureResult, session?: Session) {
  if (!Array.isArray(result.findings) || !result.findings.length) return;
  const evidence = new Map((Array.isArray(result.evidence) ? result.evidence : []).map((item) => [item.evidenceId, item]));
  const list = element('ul', 'result-list');
  for (const finding of result.findings) {
    const card = element('li', 'result-item');
    const name = finding.name || displayName(session, finding.memberId);
    const action = actionLabels[finding.action ?? ''] || finding.action || '处理建议';
    card.append(element('h4', '', `${name} · ${action}`));
    if (finding.reason) card.append(element('p', 'result-text', finding.reason));
    if (finding.ruleId) card.append(element('p', 'result-meta', `群规 ${finding.ruleId}`));
    const references = [...new Set([...(finding.primaryEvidenceIds ?? []), ...(finding.supportingEvidenceIds ?? [])])];
    for (const id of references) {
      const item = evidence.get(id);
      const label = [sourceLabels[item?.source ?? ''], item?.name || (item?.memberId && displayName(session, item.memberId)), id].filter(Boolean).join(' · ');
      const detail = element('details', 'evidence-detail');
      detail.append(element('summary', 'result-meta', label));
      detail.append(element('p', 'result-text', item?.text || '此结果只提供证据编号。'));
      card.append(detail);
    }
    list.append(card);
  }
  target.append(list);
}

function appendProfile(target: HTMLElement, profile?: Profile) {
  if (!profile || typeof profile !== 'object') return;
  const card = element('section', 'result-item');
  card.append(element('h4', '', '档案摘要'));
  if (profile.summary) card.append(element('p', 'result-text', profile.summary));
  const fields = [
    ['常聊话题', profile.topics],
    ['发言风格', profile.style],
    ['活跃时间', profile.activityPeriods],
  ];
  for (const [label, value] of fields) {
    const text = Array.isArray(value) ? value.join('、') : value;
    if (typeof text === 'string' && text) card.append(element('p', 'result-meta', `${label} · ${text}`));
  }
  target.append(card);
}

function appendSources(target: HTMLElement, sources?: Reference[]) {
  if (!Array.isArray(sources) || !sources.length) return;
  const box = element('div', 'result-item');
  box.append(element('h4', '', '参考来源'));
  for (const source of sources) {
    const metadata = typeof source === 'string' ? undefined : source;
    const url = typeof source === 'string' ? source : metadata?.url;
    if (typeof url !== 'string') continue;
    let link;
    try {
      link = new URL(url);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(link.protocol)) continue;
    const row = element('p', 'result-meta');
    const anchor = element('a', '', metadata?.title || url);
    anchor.href = link.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    row.append(anchor);
    const observedAt = metadata?.date || metadata?.timestamp;
    if (observedAt) row.append(` · ${observedAt}`);
    box.append(row);
  }
  if (box.childElementCount > 1) target.append(box);
}

const traceLabels: Record<string, string> = {
  start: '接收触发', plugin_input: '组装业务输入', model: '创建 DSH 会话',
  model_request: '发送模型请求', model_response: '收到模型输出', model_error: '模型调用失败',
  tool_call: '请求调用工具', tool: '工具返回', mcp: '读取 MCP 历史', mcp_error: 'MCP 读取失败',
  image: '图片取证', validation: '审判结果校验', dialogue_intent: '判断对话意图',
  dialogue: '对话结果校验', memory: '档案处理', finish: '结束运行',
};

function renderTrace(events: TraceEvent[], detailAvailable?: boolean) {
  const list = byId('trace-list');
  const rows = (Array.isArray(events) ? events : []).map((event) => {
    const item = element('li');
    const phase = event.phase || event.kind || event.type || '';
    const label = event.tool || event.toolName || event.summary || event.message || event.name;
    const detail = element('details', 'trace-detail');
    const heading = element('summary');
    heading.append(element('strong', '', traceLabels[phase] ?? (phase || '运行步骤')));
    if (label) heading.append(element('span', 'trace-caption', label));
    const meta = [
      typeof event.durationMs === 'number' ? `${event.durationMs} ms` : '',
      event.status === 'error' ? '失败' : statusLabels[event.status ?? ''],
    ].filter(Boolean).join(' · ');
    if (meta) {
      const status = element('span', 'trace-state', meta);
      if (event.status === 'error' || event.status === 'failed') status.dataset.state = 'error';
      heading.append(status);
    }
    detail.append(heading);
    const payload = element('div', 'trace-payload');
    // Long request history is rendered only when its step is opened.
    detail.addEventListener('toggle', () => {
      if (!detail.open || payload.hasChildNodes()) return;
      for (const block of event.details ?? []) {
        payload.append(element('h4', '', block.label), element('pre', '', block.text || '（空）'));
      }
      const { details: _details, ...metadata } = event;
      const raw = element('details', 'trace-metadata');
      raw.open = !event.details?.length;
      raw.append(element('summary', '', '记录字段'), element('pre', '', JSON.stringify(metadata, null, 2)));
      payload.append(raw);
    });
    detail.append(payload);
    item.append(detail);
    return item;
  });
  list.replaceChildren(...rows);
  byId('empty-trace').hidden = rows.length > 0;
  showStatus('trace-note', !rows.length ? '' : detailAvailable === false
    ? '已载入本机摘要。模型输入和工具正文仅在服务运行期间的最近记录中可查看。'
    : '展开步骤查看实际模型输入、工具参数和返回内容。');
}

function renderRun(runResult?: RunResponse | null, session?: Session) {
  const target = byId('result');
  target.replaceChildren();
  byId('raw-details').hidden = true;
  if (!runResult) {
    showStatus('run-status', '等待发起运行。');
    renderTrace([]);
    return;
  }
  const result = unwrapResult(runResult);
  const status = result.status || runResult.status || 'ok';
  const trace = runResult.trace || runResult.events || result.trace || [];
  const modelError = status === 'failed' && Array.isArray(trace)
    ? trace.findLast((event) => event.phase === 'model_error')?.summary
    : undefined;
  const summary = modelError || resultSummary(result, runResult);
  showStatus('run-status', statusLabels[status] || status, status === 'failed' ? 'error' : '');
  if (runResult.runId) {
    target.append(element('div', 'run-id', `运行 ID · ${runResult.runId}`));
    byId('log-id').value = runResult.runId;
  }
  if (trace.length) {
    const jump = element('a', 'result-meta', '查看本轮轨迹');
    jump.href = '#trace-heading';
    target.append(jump);
  }
  const sessions = Array.isArray(runResult.dshSessions) ? runResult.dshSessions : [];
  const nativeSessions = new Set(runResult.nativeSessionIds);
  for (const id of new Set(sessions.filter((value) => typeof value === 'string' && value))) {
    const row = element('div', 'run-id', `DSH 会话 · ${id}`);
    if (nativeSessions.has(id)) appendNativeSessionLink(row, id);
    target.append(row);
  }
  if (runResult.logError) target.append(element('p', 'hint', `本机日志写入失败（${runResult.logError}），本轮轨迹仍可查看。`));
  if (summary) {
    const statusText = element('p', 'result-text status-box', summary);
    statusText.dataset.state = status === 'failed' ? 'error' : status === 'insufficient_evidence' ? 'warning' : '';
    target.append(statusText);
  }
  if (typeof result.missingImages === 'number' && Number.isInteger(result.missingImages) && result.missingImages > 0) {
    target.append(element('p', 'hint', `有 ${result.missingImages} 张图片未取得可用画面。`));
  }
  if (result.memoryState && memoryLabels[result.memoryState]) {
    target.append(element('p', 'hint', memoryLabels[result.memoryState]));
  }
  appendFindings(target, result, session);
  appendProfile(target, result.profile);
  appendSources(target, result.sources);
  renderTrace(trace, runResult.detailAvailable);
  if (!pendingStatus(status) && runResult.detailAvailable !== false) {
    byId('raw-result').textContent = JSON.stringify(result, null, 2);
    byId('raw-details').hidden = false;
  }
}

function appendNativeSessionLink(target: HTMLElement, id: string) {
  if (!/^group-chat-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
  const link = element('a', 'native-session-link', '打开 DSH 会话');
  link.href = `/?groupChatSession=${encodeURIComponent(id)}`;
  target.append(link);
}

document.title = `${feature.title} · 群聊 Agent`;
byId('page-title').textContent = feature.title;
byId('page-description').textContent = feature.description;
byId('message-label').textContent = feature.label;
byId('message').placeholder = feature.placeholder;
byId('submit-run').textContent = feature.submit;
byId('start-trial').hidden = mode !== 'trial';
byId('attach-image').hidden = mode !== 'trial';
byId('mention-field').hidden = mode === 'trial';
byId('add-message').hidden = mode === 'trial';
document.querySelector(`[data-mode="${mode}"]`)?.setAttribute('aria-current', 'page');

byId('group-search').addEventListener('submit', (event) => {
  event.preventDefault();
  void loadGroups(byId('group-query').value.trim());
});
byId('group').addEventListener('change', () => { void chooseGroup(byId('group').value); });
byId('member').addEventListener('change', () => {
  const session = currentSession();
  if (session) session.senderId = byId('member').value;
  render();
});
byId('message').addEventListener('input', () => {
  const session = currentSession();
  if (session) session.draft = byId('message').value;
  updateButtons();
});
byId('message').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    byId('composer').requestSubmit();
  }
});
byId('attach-image').addEventListener('click', () => byId('image-file').click());
byId('image-file').addEventListener('change', () => {
  const input = byId('image-file');
  const file = input.files?.[0];
  input.value = '';
  void selectImage(file);
});
byId('remove-image').addEventListener('click', () => {
  const session = currentSession();
  if (!session) return;
  clearImage(session);
  renderAttachment(session);
  updateButtons();
});
byId('add-message').addEventListener('click', appendDraft);
byId('clear-messages').addEventListener('click', () => {
  const session = currentSession();
  if (!session) return;
  session.timeline = [];
  renderTimeline(session);
  updateButtons();
});
byId('start-trial').addEventListener('click', () => { void run('审判', { useDraft: false }); });
byId('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = byId('message').value.trim();
  const hasImage = Boolean(currentSession()?.draftImage);
  if (!(text || hasImage)) return;
  if (mode === 'trial' && (!trialCommands.includes(text) || hasImage)) {
    appendDraft();
  } else {
    void run(text);
  }
});
byId('log-search').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = byId('log-id').value.trim();
  if (!id) return;
  byId('log-button').disabled = true;
  showStatus('log-status', '正在读取排障日志。');
  try {
    const response = await request<RunResponse>(`/runs/${encodeURIComponent(id)}`);
    renderRun(response, currentSession());
    showStatus('log-status', response.detailAvailable ? '已载入本轮运行详情。' : '已载入本机排障摘要。');
  } catch (error) {
    showStatus('log-status', readableError(error), 'error');
  } finally {
    byId('log-button').disabled = false;
  }
});
void loadGroups('', true);

export {};
