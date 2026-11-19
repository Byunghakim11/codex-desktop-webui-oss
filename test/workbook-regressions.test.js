import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkbook } from '../server/workbook-parser.js';
import { buildXlsx,worksheetXml,rowXml,cellXml,defaultRootRelsXml } from '../test-support/workbook-fixture.js';
test('normal ZIP directory entries are accepted without allowing empty path segments',async()=>{
  const bytes=buildXlsx({extraEntries:[{name:'xl/',data:''},{name:'xl/worksheets/',data:''}]});
  assert.equal((await parseWorkbook(bytes)).kind,'workbook');
  await assert.rejects(parseWorkbook(buildXlsx({extraEntries:[{name:'xl//bad/',data:''}]})),{code:'WORKBOOK_INVALID'});
});
test('phonetic annotation text is omitted from shared and inline cell values',async()=>{
  const shared='<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>東</t><rPh sb="0" eb="1"><t>ヒガシ</t></rPh></si></sst>';
  const xml=worksheetXml({sheetData:rowXml(1,[cellXml('A1',{type:'s',value:'0'}),cellXml('B1',{type:'inlineStr',inlineRaw:'<t>山</t><rPh sb="0" eb="1"><t>ヤマ</t></rPh>'})])});
  const result=await parseWorkbook(buildXlsx({sheets:[{name:'Fixture',xml}],sharedStringsRaw:shared}));
  assert.deepEqual(result.rows[0].cells.map(cell=>cell.value),['東','山']);
});
test('OPC package-root absolute relationship targets resolve within the archive',async()=>{
  const result=await parseWorkbook(buildXlsx({rootRelsXml:defaultRootRelsXml('/xl/workbook.xml')}));
  assert.equal(result.kind,'workbook');
});
test('empty numeric formula v is not a saved result; cached empty strings stay distinct',async()=>{
  const xml=worksheetXml({sheetData:rowXml(1,[cellXml('A1',{formula:'1+1',value:''}),cellXml('B1',{type:'str',formula:'""',value:''})])});
  const result=await parseWorkbook(buildXlsx({sheets:[{name:'Fixture',xml}]}));
  assert.equal(result.rows[0].cells[0].cached,false);assert.equal(result.rows[0].cells[0].value,null);
  assert.equal(result.rows[0].cells[1].cached,true);assert.equal(result.rows[0].cells[1].value,'');
});
test('last Excel row/column page is clipped and invalid start coordinates are rejected',async()=>{
  const bytes=buildXlsx();const result=await parseWorkbook(bytes,{rowStart:1048576,columnStart:16384,rowCount:100,columnCount:30});
  assert.equal(result.rowCount,1);assert.equal(result.columnCount,1);
  for(const request of [{rowStart:1048577},{columnStart:16385}])await assert.rejects(parseWorkbook(bytes,request),{code:'WORKBOOK_INVALID'});
});
test('invalid boolean text is refused rather than silently converted into false',async()=>{
  const xml=worksheetXml({sheetData:rowXml(1,[cellXml('A1',{type:'b',value:'invalid'})])});
  await assert.rejects(parseWorkbook(buildXlsx({sheets:[{name:'Fixture',xml}]})),{code:'WORKBOOK_INVALID'});
});
