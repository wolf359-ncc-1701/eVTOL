import { zip } from './zip-entries.mjs';
import { publicAnswer } from '../providers/public-answer.mjs';

// Only explicit output requests should create downloadable files. Names in the
// request and model text never become paths, package parts, fields or relationships.
function hasChineseOutput(clause) {
  // Examine only a short phrase between an output verb and the target format.
  // A filename may occur before ".docx". Simple, nonrecursive tokenization keeps
  // long user input from triggering exponential regex backtracking.
  const verbs =
    /生成|导出|输出|交付|提供|下载|保存|存储|存为|另存|转换|转为|转成|写成|整理成|整理为|合并成|制作|做成|给我|给出|发我|写|创建/g;
  const modifiers =
    /一[个份篇版套本]|详尽|详细|完整|分析|总结|技术|标准|正式|独立|简明|中文版|中英文|英文版|中文|英文|可编辑|可下载|最终|新的|格式|成品|文件|附件|成|为|份|个|的|[\s：:“"'《]/g;
  for (const m of clause.matchAll(verbs)) {
    const tail = clause.slice(m.index + m[0].length, m.index + m[0].length + 96);
    const fmt = /(?<![a-z])word(?![a-z])|\.?docx\b/.exec(tail);
    if (!fmt) continue;
    let before = tail.slice(0, fmt.index);
    if (fmt[0] === '.docx') before = before.replace(/[\w.-]+$/, '');
    if (!before.replace(modifiers, '')) return true;
  }
  return false;
}
export function wantsWord(instruction) {
  if (typeof instruction !== 'string') return false;
  const clauses = instruction
    .normalize('NFKC')
    .toLowerCase()
    .split(/[\n。！？!?；;，,]/);
  let wanted = false;
  for (const s of clauses) {
    if (!/(?:\bword\b|(?<![a-z])word(?![a-z])|\.?docx\b)/i.test(s)) continue;
    if (
      /(?:不要|不用|无需|不必|禁止|不需要|别|do not|don't|without|no need to).{0,25}(?:word|docx)/i.test(
        s,
      )
    ) {
      wanted = false;
      continue;
    }
    if (/(?:怎么|如何|怎样|步骤|教程|how (?:do|to|can)|explain how)/i.test(s)) continue;
    if (
      /(?:word|docx).{0,40}(?:\b(?:as|to)\s+(?:a\s+)?|转成|转为|导出为|转换成|保存为)\s*(?:pdf|xlsx|excel|html|csv|pptx|markdown|txt)\b/i.test(
        s,
      )
    )
      continue;
    if (
      hasChineseOutput(s) ||
      /(?:以|用|要|需要)\s*(?:一份)?\s*(?:word|\.?docx)\s*(?:文档|檔案|文件|报告|格式|形式|版本)(?:.{0,12}(?:输出|提供|交付|返回|给我|提交)|\s*$)/i.test(
        s,
      ) ||
      /\b(?:generate|create|deliver|provide|give me|produce|prepare|write|export|save)\s+(?:(?:as|to|a|an|the|downloadable|editable|microsoft|final|new)\s+)*(?:word\s+(?:document|file|report)|\.?docx\b)/i.test(
        s,
      ) ||
      /\b(?:export|save|convert|deliver|provide|return)\b.{0,100}\b(?:as|to|in)\s+(?:(?:a|an|the|microsoft)\s+)*(?:word\b(?!\s+count)|\.?docx\b)/i.test(
        s,
      )
    )
      wanted = true;
  }
  return wanted;
}

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006';
const xml = (s) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + s;
const esc = (s) =>
  s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const tag = (name, body) => '<w:' + name + '>' + body + '</w:' + name + '>';
const val = (name, v) => '<w:' + name + ' w:val="' + v + '"/>';
const font = (latin = 'Times New Roman') =>
  '<w:rFonts w:ascii="' + latin + '" w:hAnsi="' + latin + '" w:eastAsia="宋体"/>';
const rels = (...pairs) =>
  xml(
    '<Relationships xmlns="' +
      pkg +
      '/relationships">' +
      pairs
        .map(
          ([type, target], i) =>
            '<Relationship Id="rId' +
            (i + 1) +
            '" Type="' +
            office +
            '/' +
            type +
            '" Target="' +
            target +
            '"/>',
        )
        .join('') +
      '</Relationships>',
  );

function run(text, props = '') {
  return tag(
    'r',
    (props ? tag('rPr', props) : '') +
      text
        .split('\t')
        .map((t) => '<w:t xml:space="preserve">' + esc(t) + '</w:t>')
        .join('<w:tab/>'),
  );
}
function runs(text) {
  const result = [];
  let last = 0;
  for (const m of text.matchAll(/\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60/g)) {
    if (m.index > last) result.push(run(text.slice(last, m.index)));
    result.push(m[1] !== undefined ? run(m[1], '<w:b/>') : run(m[2], font('Consolas')));
    last = m.index + m[0].length;
  }
  return result.join('') + run(text.slice(last));
}
const paragraph = (s, props = '', literal = false) =>
  tag('p', (props ? tag('pPr', props) : '') + (literal ? run(s) : runs(s)));
const cells = (s) =>
  s
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((x) => x.trim().replace(/\\\|/g, '|'));
const border =
  '<w:tblBorders>' +
  ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((k) => '<w:' + k + ' w:val="single" w:sz="4" w:color="D9D9D9"/>')
    .join('') +
  '</w:tblBorders>';
const margins =
  '<w:tblCellMar>' +
  ['top', 'left', 'bottom', 'right']
    .map((k) => '<w:' + k + ' w:w="80" w:type="dxa"/>')
    .join('') +
  '</w:tblCellMar>';
function table(rows, align) {
  const width = Math.floor(9360 / align.length);
  return tag(
    'tbl',
    tag('tblPr', '<w:tblW w:w="9360" w:type="dxa"/>' + border + margins) +
      tag('tblGrid', align.map(() => '<w:gridCol w:w="' + width + '"/>').join('')) +
      rows
        .map((r, i) =>
          tag(
            'tr',
            (i === 0 ? tag('trPr', '<w:tblHeader/>') : '') +
              r
                .map((s, j) =>
                  tag(
                    'tc',
                    tag(
                      'tcPr',
                      '<w:tcW w:w="' +
                        width +
                        '" w:type="dxa"/>' +
                        (i === 0 ? '<w:shd w:fill="E9EDF0"/>' : ''),
                    ) +
                      paragraph(
                        s,
                        (i === 0 ? '<w:keepNext/>' : '') + val('jc', align[j]),
                      ),
                  ),
                )
                .join(''),
          ),
        )
        .join(''),
  );
}
const styles = xml(
  '<w:styles xmlns:w="' +
    ns +
    '">' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
    val('name', 'Normal') +
    tag('pPr', '<w:spacing w:after="120" w:line="264" w:lineRule="auto"/>') +
    tag('rPr', font() + val('sz', 24)) +
    '</w:style>' +
    ['Title', ...Array.from({ length: 6 }, (_, i) => 'Heading' + (i + 1)), 'Code']
      .map((id, i) => {
        const code = id === 'Code';
        return (
          '<w:style w:type="paragraph" w:styleId="' +
          id +
          '">' +
          val('name', code || !i ? id : 'heading ' + i) +
          val('basedOn', 'Normal') +
          tag(
            'pPr',
            code
              ? '<w:spacing w:after="0"/>'
              : '<w:keepNext/><w:keepLines/><w:spacing w:before="200" w:after="120"/>' +
                  (i ? val('outlineLvl', i - 1) : ''),
          ) +
          tag(
            'rPr',
            code
              ? font('Consolas') + val('sz', 21)
              : '<w:b/>' + val('sz', i === 0 ? 36 : i === 1 ? 30 : 26),
          ) +
          '</w:style>'
        );
      })
      .join('') +
    '</w:styles>',
);
function numbering(series) {
  return xml(
    '<w:numbering xmlns:w="' +
      ns +
      '">' +
      ['bullet', 'decimal']
        .map(
          (kind, i) =>
            '<w:abstractNum w:abstractNumId="' +
            i +
            '">' +
            val('multiLevelType', 'singleLevel') +
            '<w:lvl w:ilvl="0">' +
            val('start', 1) +
            val('numFmt', kind) +
            val('lvlText', i ? '%1.' : '•') +
            val('lvlJc', 'left') +
            tag(
              'pPr',
              '<w:tabs><w:tab w:val="num" w:pos="720"/></w:tabs><w:ind w:left="720" w:hanging="360"/>',
            ) +
            '</w:lvl></w:abstractNum>',
        )
        .join('') +
      series
        .map(
          ({ id, ordered, start }) =>
            '<w:num w:numId="' +
            id +
            '">' +
            val('abstractNumId', ordered ? 1 : 0) +
            (ordered
              ? '<w:lvlOverride w:ilvl="0">' +
                val('startOverride', start) +
                '</w:lvlOverride>'
              : '') +
            '</w:num>',
        )
        .join('') +
      '</w:numbering>',
  );
}
function documentBlocks(text) {
  const lines = text.split('\n'),
    out = [],
    series = [];
  let fence = null,
    title = false,
    current = null,
    tableCells = 0;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i],
      f = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(s);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim())
        fence = null;
      else out.push(paragraph(s, val('pStyle', 'Code'), true));
      continue;
    }
    if (f) {
      fence = f[1];
      current = null;
      continue;
    }
    const list = /^\s*(?:([-+*])|(\d{1,8})[.)])\s+(.+)$/.exec(s);
    if (list) {
      const ordered = !list[1],
        start = ordered ? Number(list[2]) : 1;
      if (
        !current ||
        current.ordered !== ordered ||
        (ordered && current.next !== start)
      ) {
        current = { id: series.length + 1, ordered, start };
        series.push(current);
      }
      current.next = start + 1;
      out.push(
        paragraph(list[3], tag('numPr', val('ilvl', 0) + val('numId', current.id))),
      );
      continue;
    }
    current = null;
    if (!s.trim()) continue;
    const h = /^ {0,3}(#{1,6})\s+(.+)$/.exec(s);
    if (h) {
      const isTitle = !out.length && h[1].length === 1;
      if (isTitle) title = true;
      out.push(
        paragraph(
          h[2],
          val(
            'pStyle',
            isTitle ? 'Title' : 'Heading' + Math.max(1, h[1].length - (title ? 1 : 0)),
          ),
        ),
      );
      continue;
    }
    if (s.includes('|') && i + 1 < lines.length) {
      const header = cells(s),
        sep = cells(lines[i + 1]);
      if (
        header.length === sep.length &&
        sep.length >= 1 &&
        sep.length <= 63 &&
        sep.every((v) => /^:?-{3,}:?$/.test(v))
      ) {
        const rows = [header];
        tableCells += header.length;
        i++;
        while (i + 1 < lines.length && lines[i + 1].includes('|')) {
          const r = cells(lines[i + 1]);
          if (r.length !== header.length) break;
          tableCells += r.length;
          if (tableCells > 12000) throw Error('表格超出 Word 导出上限，未生成文件。');
          rows.push(r);
          i++;
        }
        out.push(
          table(
            rows,
            sep.map((v) =>
              v.endsWith(':') ? (v.startsWith(':') ? 'center' : 'right') : 'left',
            ),
          ),
        );
        continue;
      }
    }
    out.push(paragraph(s));
  }
  return { body: out.join(''), series };
}

export function makeWordDelivery(text, instruction) {
  // The caller must check successful, terminal provider status. Only public final
  // text belongs here. Refuse known incomplete markers and never silently clip.
  const clean = publicAnswer(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[^\u0009\u000A\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
  if (
    !clean.trim() ||
    /^(?:【回复已截断】|模型未返回可显示的(?:最终)?(?:答复|正文)|(?:模型请求失败|任务失败|执行失败)[：:])/u.test(
      clean.trimStart(),
    )
  )
    throw Error('没有可导出的完整正文。');
  if (clean.length > 1024 * 1024 || clean.split('\n').length > 16000)
    throw Error('正文超出 Word 导出上限，未生成文件。');
  const { body, series } = documentBlocks(clean);
  if (!body) throw Error('没有可导出的完整正文。');
  const types = 'application/vnd.openxmlformats-officedocument.wordprocessingml.';
  const entries = {
    '[Content_Types].xml': xml(
      '<Types xmlns="' +
        pkg +
        '/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        Object.entries({
          document: 'document.main',
          styles: 'styles',
          numbering: 'numbering',
        })
          .map(
            ([part, type]) =>
              '<Override PartName="/word/' +
              part +
              '.xml" ContentType="' +
              types +
              type +
              '+xml"/>',
          )
          .join('') +
        '</Types>',
    ),
    '_rels/.rels': rels(['officeDocument', 'word/document.xml']),
    'word/document.xml': xml(
      '<w:document xmlns:w="' +
        ns +
        '">' +
        tag(
          'body',
          body +
            tag(
              'sectPr',
              '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>',
            ),
        ) +
        '</w:document>',
    ),
    'word/_rels/document.xml.rels': rels(
      ['styles', 'styles.xml'],
      ['numbering', 'numbering.xml'],
    ),
    'word/styles.xml': styles,
    'word/numbering.xml': numbering(series),
  };
  return { name: '交付文档.docx', bytes: zip(entries, 8) };
}
