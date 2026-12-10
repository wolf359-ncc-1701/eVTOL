import {
  dispatchTool,
  safePath,
  toolAccess,
  workspaceOperation,
} from './agent-runtime.mjs';

const maximumBatch = 6;
const maximumCalls = 24;
const maximumRounds = 10;
const maximumResultBytes = 96000;

const operations = new Map([
  ['workspace_list', 'list'],
  ['workspace_search', 'search'],
  ['workspace_read', 'read'],
  ['workspace_check', 'check'],
]);

const descriptions = {
  list: 'List readable entries under a room-relative directory. Use an empty key for the root.',
  search: 'Search the current discussion workspace for a literal phrase.',
  read: 'Read a text excerpt from one room-relative file in the inventory.',
  check: 'Get the character count, line count and SHA-256 of a readable excerpt.',
};

function definition(name, operation) {
  const properties = {
    key: { type: 'string' },
  };
  if (operation === 'read' || operation === 'check') {
    properties.offset = { type: 'integer', minimum: 0 };
  }
  return {
    name,
    description: descriptions[operation],
    parameters: {
      type: 'object',
      properties,
      required: ['key'],
      additionalProperties: false,
    },
  };
}

function argumentsFor(call, operation) {
  if (typeof call.arguments !== 'string' || Buffer.byteLength(call.arguments) > 4096) {
    throw Error('无效的工具参数。');
  }
  const value = JSON.parse(call.arguments);
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw Error('工具参数必须为对象。');
  }
  const supportsOffset = operation === 'read' || operation === 'check';
  const allowed = supportsOffset ? ['key', 'offset'] : ['key'];
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw Error('工具参数包含未知字段。');
  }
  if (typeof value.key !== 'string' || value.key.length > 300) {
    throw Error('无效的工作区键。');
  }
  if (
    operation !== 'search' &&
    (value.key || operation !== 'list') &&
    !safePath(value.key)
  ) {
    throw Error('无效的工作区路径。');
  }
  const offset = value.offset === undefined ? 0 : value.offset;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw Error('无效的偏移。');
  }
  return { key: value.key, offset };
}

function toolMessage(id, result) {
  return {
    role: 'tool',
    tool_call_id: id,
    content: JSON.stringify(result),
  };
}

export function createToolExecutor({
  scope,
  profile,
  signal,
  createArtifact,
  openVsp,
  emit = () => {},
}) {
  let writeQueue = Promise.resolve();
  const canWriteArtifact =
    typeof createArtifact === 'function' &&
    profile.mode !== 'plan' &&
    profile.permissions.includes('artifact.create');
  const canUseOpenVsp = canWriteArtifact && Boolean(openVsp);
  const receipts = new Map();
  const previousReads = new Map();
  let totalCalls = 0;
  let resultBytes = 0;

  const tools = [];
  for (const [name, operation] of operations) {
    if (toolAccess(profile, 'workspace.' + operation)) {
      tools.push(definition(name, operation));
    }
  }

  if (canWriteArtifact) {
    tools.push({
      name: 'artifact_create',
      description:
        'Deliver a downloadable file to this room now. Put the complete document body in content, without chat introductions. A successful call returns the file ID.',
      parameters: {
        type: 'object',
        properties: {
          filename: {
            type: 'string',
            description: 'A basename ending in the selected extension.',
          },
          format: { type: 'string', enum: ['docx', 'md', 'csv', 'txt'] },
          content: {
            type: 'string',
            description: 'Document body, Markdown for Word, or CSV rows.',
          },
        },
        required: ['filename', 'format', 'content'],
        additionalProperties: false,
      },
    });
  }

  if (canUseOpenVsp) tools.push(openVsp.definition);

  async function createVspModel(call) {
    signal?.throwIfAborted();
    try {
      if (typeof call.arguments !== 'string' || Buffer.byteLength(call.arguments) > 16000)
        throw Error('OpenVSP 参数无效。');
      return toolMessage(
        call.id,
        await openVsp.create(JSON.parse(call.arguments), call.id),
      );
    } catch {
      signal?.throwIfAborted();
      return toolMessage(call.id, {
        ok: false,
        error: 'OpenVSP 未生成模型。请检查组件参数或联系主持人检查安装。',
      });
    }
  }

  async function writeArtifact(call) {
    signal?.throwIfAborted();
    try {
      if (!canWriteArtifact) throw Error('计划模式不能交付文件。');
      if (
        typeof call.arguments !== 'string' ||
        Buffer.byteLength(call.arguments) > 600000
      ) {
        throw Error('文件工具参数无效。');
      }
      const args = JSON.parse(call.arguments);
      const receipt = await createArtifact(args, call.id);
      return toolMessage(call.id, receipt);
    } catch {
      signal?.throwIfAborted();
      return toolMessage(call.id, {
        ok: false,
        error: '文件未生成。请检查权限、文件名、格式、正文、重复名称和大小限制。',
      });
    }
  }

  async function executeOne(call) {
    if (call.name === 'artifact_create') {
      const pending = writeQueue.then(() => writeArtifact(call));
      writeQueue = pending.catch(() => {});
      return pending;
    }
    if (canUseOpenVsp && call.name === openVsp.definition.name) {
      const pending = writeQueue.then(() => createVspModel(call));
      writeQueue = pending.catch(() => {});
      return pending;
    }
    const operation = operations.get(call.name);
    if (!operation || !toolAccess(profile, 'workspace.' + operation)) {
      return toolMessage(call.id, { ok: false, error: '工具不可用。' });
    }

    let args;
    try {
      args = argumentsFor(call, operation);
    } catch {
      return toolMessage(call.id, { ok: false, error: '工具参数无效。' });
    }

    const key = JSON.stringify([operation, args.key, args.offset]);
    let result = previousReads.get(key);
    if (!result) {
      result = Promise.resolve().then(async () => {
        signal?.throwIfAborted();
        try {
          const value = await dispatchTool({
            profile,
            tool: 'workspace.' + operation,
            callId: call.id,
            path: operation === 'read' || operation === 'check' ? args.key : '',
            emit,
            invoke: () =>
              workspaceOperation(scope, operation, args.key, args.offset, call.id),
          });
          signal?.throwIfAborted();
          return { ok: true, text: String(value).slice(0, 10000) };
        } catch {
          signal?.throwIfAborted();
          return { ok: false, error: '此项资料不可读。' };
        }
      });
      previousReads.set(key, result);
    }
    const data = await result;
    signal?.throwIfAborted();
    const size = Buffer.byteLength(JSON.stringify(data));
    if (resultBytes + size > maximumResultBytes) {
      return toolMessage(call.id, { ok: false, error: '本任务的资料额度已用尽。' });
    }
    resultBytes += size;
    return toolMessage(call.id, data);
  }

  async function execute(calls) {
    signal?.throwIfAborted();
    if (!Array.isArray(calls) || calls.length < 1 || calls.length > maximumBatch) {
      throw Error('本轮工具数量超限。');
    }
    if (totalCalls + calls.length > maximumCalls) {
      throw Error('本任务的工具调用额度已用尽。');
    }

    const entries = new Map();
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(call.id)) {
        throw Error('工具调用缺少有效 ID。');
      }
      const fingerprint = JSON.stringify([call.name, call.arguments]);
      if (
        entries.has(call.id) ||
        (receipts.has(call.id) && receipts.get(call.id).fingerprint !== fingerprint)
      ) {
        throw Error('工具调用 ID 冲突。');
      }
      entries.set(call.id, fingerprint);
    }

    totalCalls += calls.length;
    const batch = calls.map((call) => {
      if (!receipts.has(call.id)) {
        receipts.set(call.id, {
          fingerprint: entries.get(call.id),
          result: executeOne(call),
        });
      }
      return receipts.get(call.id).result;
    });
    return Promise.all(batch);
  }

  return { tools, execute, remaining: () => maximumCalls - totalCalls };
}

export async function runNativeSession({
  initial,
  executor,
  generate,
  signal,
  emit = () => {},
}) {
  const messages = [...initial];
  for (let round = 1; round <= maximumRounds; round += 1) {
    signal?.throwIfAborted();
    const finalOnly = round === maximumRounds || executor.remaining() === 0;
    const tools = finalOnly ? [] : executor.tools;
    emit({ type: 'model.start', label: '正在请求模型', outcome: 'running' });
    const response = await generate({ messages: [...messages], tools, finalOnly });
    signal?.throwIfAborted();
    if (!Array.isArray(response.calls)) throw Error('模型返回的工具列表无效。');
    if (!response.calls.length) {
      if (!response.text?.trim()) throw Error('模型未返回正文。');
      return response.text;
    }
    if (finalOnly) throw Error('已到收尾轮，模型仍请求工具。');

    const assistant = {
      role: 'assistant',
      content: response.text || null,
      tool_calls: response.calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    };
    if (response.items) assistant.responseItems = response.items;
    messages.push(assistant);

    if (response.calls.length > Math.min(maximumBatch, executor.remaining())) {
      if (response.calls.length > maximumCalls) throw Error('模型提交过多的工具调用。');
      for (const call of response.calls) {
        messages.push(
          toolMessage(call.id, { ok: false, error: '本批超出额度，未执行。' }),
        );
      }
      round = maximumRounds - 1;
      continue;
    }

    const results = await executor.execute(response.calls);
    messages.push(...results);
  }
  throw Error('智能体未在轮次预算内完成任务。');
}

export const createReadExecutor = createToolExecutor;
