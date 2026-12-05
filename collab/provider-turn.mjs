const validName = /^[A-Za-z0-9_-]{1,64}$/;

export function invalidNativeCall() {
  return Error('模型返回了无效或未完成的工具调用。');
}

export function nativeWireFormats(wire, turn) {
  if (wire !== 'auto') return [wire];
  const previous = turn?.messages.findLast((message) => message.role === 'assistant');
  const item = previous?.responseItems?.[0];
  if (item?.type) return ['responses'];
  if (item?.role === 'assistant') return ['chat'];
  return ['responses', 'chat'];
}

export function nativeTurnBody(turn, wire, attachmentParts, instructions) {
  const { messages, tools, finalOnly } = turn;
  const userIndex = messages.findLastIndex((message) => message.role === 'user');
  const history = messages.flatMap((message, index) => {
    if (index === userIndex && attachmentParts) {
      const [first, ...attachments] = attachmentParts;
      return [
        { role: 'user', content: [{ ...first, text: message.content }, ...attachments] },
      ];
    }
    if (message.role === 'user' || message.role === 'system') {
      return [{ role: message.role, content: message.content }];
    }
    if (message.role === 'assistant') {
      if (wire === 'responses') {
        if (!Array.isArray(message.responseItems)) throw invalidNativeCall();
        return message.responseItems;
      }
      const saved = message.responseItems?.[0];
      if (saved?.role === 'assistant') return [saved];
      return [
        {
          role: 'assistant',
          content: message.content || null,
          tool_calls: message.tool_calls,
        },
      ];
    }
    if (message.role === 'tool') {
      const { tool_call_id, content } = message;
      if (wire === 'responses') {
        return [{ type: 'function_call_output', call_id: tool_call_id, output: content }];
      }
      return [{ role: 'tool', tool_call_id, content }];
    }
    throw invalidNativeCall();
  });
  let toolOptions = {};
  if (tools.length) {
    toolOptions = finalOnly
      ? { tool_choice: 'none' }
      : { tool_choice: 'auto', parallel_tool_calls: true };
  }
  if (wire === 'responses') {
    return {
      input: history,
      ...(tools.length
        ? { tools: tools.map((tool) => ({ type: 'function', ...tool })) }
        : {}),
      ...toolOptions,
    };
  }
  return {
    messages: instructions
      ? [{ role: 'system', content: instructions }, ...history]
      : history,
    ...(tools.length
      ? { tools: tools.map((tool) => ({ type: 'function', function: tool })) }
      : {}),
    ...toolOptions,
  };
}

export function normalizeNativeCalls(items, wire, turn) {
  if (!Array.isArray(items) || !items.length || turn.finalOnly) throw invalidNativeCall();
  const names = new Set(turn.tools.map((tool) => tool.name));
  const ids = new Set();
  return items.map((item) => {
    const chat = wire === 'chat';
    const id = chat ? item?.id : item?.call_id;
    const fn = chat ? item?.function : item;
    const name = fn?.name;
    const args = fn?.arguments;
    if (
      item?.type !== (chat ? 'function' : 'function_call') ||
      (item.status != null && item.status !== 'completed') ||
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,256}$/.test(id) ||
      ids.has(id) ||
      typeof name !== 'string' ||
      !validName.test(name) ||
      !names.has(name) ||
      typeof args !== 'string'
    ) {
      throw invalidNativeCall();
    }
    let parsed;
    try {
      parsed = JSON.parse(args);
    } catch {
      throw invalidNativeCall();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw invalidNativeCall();
    }
    ids.add(id);
    return { id, name, arguments: args };
  });
}

export function nativeChatItem(message) {
  const { content, tool_calls, refusal } = message;
  return {
    role: 'assistant',
    content: content || null,
    ...(refusal ? { refusal } : {}),
    ...(tool_calls ? { tool_calls } : {}),
  };
}

export function collectChatCallDeltas(calls, fragments) {
  if (!Array.isArray(fragments)) throw invalidNativeCall();
  for (const fragment of fragments) {
    const {
      index,
      id,
      type,
      function: part,
      extra_content,
      thought_signature,
    } = fragment || {};
    if (!Number.isSafeInteger(index) || index < 0 || index >= 1024) {
      throw invalidNativeCall();
    }
    const call = calls.get(index) || { function: { name: '', arguments: '' } };
    if (id != null) {
      if (typeof id !== 'string' || (call.id && call.id !== id))
        throw invalidNativeCall();
      call.id = id;
    }
    if (type != null) {
      if (type !== 'function') throw invalidNativeCall();
      call.type = type;
    }
    if (part != null) {
      if (typeof part !== 'object' || Array.isArray(part)) throw invalidNativeCall();
      for (const field of ['name', 'arguments']) {
        if (part[field] == null) continue;
        if (typeof part[field] !== 'string') throw invalidNativeCall();
        call.function[field] += part[field];
      }
    }
    if (extra_content != null) call.extra_content = extra_content;
    if (thought_signature != null) call.thought_signature = thought_signature;
    calls.set(index, call);
  }
}

export function completeChatCallDeltas(calls) {
  const indices = [...calls.keys()].sort((left, right) => left - right);
  return indices.map((index, expected) => {
    if (index !== expected) throw invalidNativeCall();
    return calls.get(index);
  });
}
