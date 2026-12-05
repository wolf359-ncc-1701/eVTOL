import { zip } from '../src/runtime/zip-entries.mjs';
export { zip };
export function office(ext, method = 8) {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    pkg = 'http://schemas.openxmlformats.org/package/2006',
    w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    x = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    p = 'http://schemas.openxmlformats.org/presentationml/2006/main',
    a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const relationships = (...links) =>
    '<Relationships xmlns="' +
    pkg +
    '/relationships">' +
    links
      .map(
        ([id, type, target]) =>
          '<Relationship Id="' +
          id +
          '" Type="' +
          rel +
          '/' +
          type +
          '" Target="' +
          target +
          '"/>',
      )
      .join('') +
    '</Relationships>';
  let root,
    parts = {},
    types = {},
    relations = {};
  const mime = 'application/vnd.openxmlformats-officedocument.';
  if (ext === 'docx') {
    root = 'word/document.xml';
    types[root] = mime + 'wordprocessingml.document.main+xml';
    parts[root] =
      '<w:document xmlns:w="' +
      w +
      '"><w:body><w:p><w:r><w:t>Word &amp; text</w:t></w:r></w:p><w:sectPr/></w:body></w:document>';
  } else if (ext === 'xlsx') {
    root = 'xl/workbook.xml';
    types[root] = mime + 'spreadsheetml.sheet.main+xml';
    types['xl/worksheets/sheet1.xml'] = mime + 'spreadsheetml.worksheet+xml';
    parts[root] =
      '<workbook xmlns="' +
      x +
      '" xmlns:r="' +
      rel +
      '"><sheets><sheet name="Values" sheetId="1" r:id="rId1"/></sheets></workbook>';
    parts['xl/worksheets/sheet1.xml'] =
      '<worksheet xmlns="' +
      x +
      '"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Sheet label</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>';
    relations['xl/_rels/workbook.xml.rels'] = relationships([
      'rId1',
      'worksheet',
      'worksheets/sheet1.xml',
    ]);
  } else {
    root = 'ppt/presentation.xml';
    types[root] = mime + 'presentationml.presentation.main+xml';
    types['ppt/slides/slide1.xml'] = mime + 'presentationml.slide+xml';
    parts[root] =
      '<p:presentation xmlns:p="' +
      p +
      '" xmlns:r="' +
      rel +
      '"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>';
    parts['ppt/slides/slide1.xml'] =
      '<p:sld xmlns:p="' +
      p +
      '" xmlns:a="' +
      a +
      '"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Caption"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide caption</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
    relations['ppt/_rels/presentation.xml.rels'] = relationships([
      'rId1',
      'slide',
      'slides/slide1.xml',
    ]);
  }
  const ct =
    '<Types xmlns="' +
    pkg +
    '/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    Object.entries(types)
      .map(([n, m]) => '<Override PartName="/' + n + '" ContentType="' + m + '"/>')
      .join('') +
    '</Types>';
  return zip(
    {
      '[Content_Types].xml': ct,
      '_rels/.rels': relationships(['rId1', 'officeDocument', root]),
      ...parts,
      ...relations,
    },
    method,
  );
}
