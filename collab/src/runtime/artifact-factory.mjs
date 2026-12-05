import { wantsWord, makeWordDelivery } from './word-delivery.mjs';
import { publicAnswer } from '../providers/public-answer.mjs';
import { dispatchTool } from './agent-runtime.mjs';
const formats = {
  docx: { wanted: wantsWord, make: makeWordDelivery },
  md: {
    wanted: (s) =>
      String(s)
        .normalize('NFKC')
        .split(/[\n。！？!?；;，,]/)
        .some(
          (c) =>
            !/(?:不要|无需|不用|不必|如何|怎样|怎么|do not|don't|without|how (?:to|can|do))/i.test(
              c,
            ) &&
            /(?:生成|导出|交付|保存|存为|制作|创建|写成|提供|输出)(?:为|一份|一个|可下载的|可编辑的|的|成|\s){0,12}(?:markdown\s*(?:文档|文件|附件)|[\w.-]*\.md\b)|\b(?:create|generate|deliver|save|export|provide|write)\s+(?:(?:as|to|a|an|the|downloadable|editable)\s+)*(?:markdown\s+(?:file|document|attachment)|[\w.-]*\.md\b)/i.test(
              c,
            ),
        ),
    make: (text) => {
      const clean = publicAnswer(text).trim();
      if (!clean || clean.startsWith('【回复已截断】'))
        throw Error('没有可导出的完整正文。');
      return { name: '交付文档.md', bytes: Buffer.from(clean + '\n') };
    },
  },
};
export const requestedFormats = (instruction) =>
  Object.keys(formats).filter((k) => formats[k].wanted(instruction));
export function publishArtifact({ profile, emit, publish, make }) {
  return dispatchTool({
    profile,
    origin: 'host',
    tool: 'artifact.create',
    emit,
    invoke: (meta) => {
      const doc = make(),
        file = publish(doc);
      emit({
        ...meta,
        type: 'file.write',
        label: '已写入 ' + doc.name,
        outcome: 'ok',
        path: doc.name,
      });
      emit({
        ...meta,
        type: 'artifact',
        label: '已交付 ' + doc.name,
        outcome: 'ok',
        path: doc.name,
        fileId: file.id,
      });
      return file;
    },
  });
}
export const createArtifact = (format, text, instruction) =>
  formats[format].make(text, instruction);

const artifactFormats = new Set(['docx', 'md', 'txt', 'csv']);
const sourceLimit = 256 * 1024;
const reservedNames = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;
const filenamePattern = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u;
const invalidControls = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uD800-\uDFFF]/u;

export function validateArtifact(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('交付文件参数无效。');
  }
  const { filename, format, content } = input;
  if (!artifactFormats.has(format)) {
    throw Error('交付格式必须是 docx、md、txt 或 csv。');
  }
  if (
    typeof filename !== 'string' ||
    !filenamePattern.test(filename) ||
    filename.length > 100 ||
    Buffer.byteLength(filename) > 230 ||
    !filename.toLowerCase().endsWith('.' + format) ||
    reservedNames.test(filename.split('.')[0].trimEnd()) ||
    /[ .]$/.test(filename.slice(0, -format.length - 1))
  ) {
    throw Error('请提供扩展名与格式一致的有效文件名。');
  }
  if (
    typeof content !== 'string' ||
    content.length > sourceLimit ||
    Buffer.byteLength(content) > sourceLimit ||
    !content.trim() ||
    invalidControls.test(content)
  ) {
    throw Error('交付正文为空、格式无效或超过大小上限。');
  }
  return { filename, format, content };
}

function protectedCsv(content) {
  const cell = /("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|\r|\n|$)/gy;
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  cell.lastIndex = bom.length;
  const output = [bom];
  for (;;) {
    const token = cell.exec(content);
    if (!token) throw Error('CSV 正文包含未闭合或无效的引号。');
    const [, raw, delimiter] = token;
    const value = raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
    const plain = value.replace(/^[\s\p{Cf}]+/u, '');
    const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i.test(plain);
    const dangerous =
      /^[\t\r\n]/.test(value) || (!number && /^[=+\-@＝＋－＠]/u.test(plain));
    output.push(dangerous ? '"\'' + value.replaceAll('"', '""') + '"' : raw, delimiter);
    if (delimiter !== ',' && cell.lastIndex === content.length) break;
  }
  return Buffer.from(output.join(''));
}

export function renderExplicitArtifact(format, content) {
  if (format === 'docx') return makeWordDelivery(content, '').bytes;
  if (format === 'csv') return protectedCsv(content);
  return Buffer.from(content);
}
