import assert from 'node:assert/strict';
import test from 'node:test';
import {classify,isTest,judge,splitOf} from '../harness/bugset_v1/collect.mjs';
const file=(path,n=5,changeType='MODIFIED')=>({path,additions:n,deletions:0,changeType});
const pr=(files,extra={})=>({number:1,title:'fix: retry loses cancellation',body:'',changedFiles:files.length,files:{nodes:files},...extra});
test('only small single-source fixes with a test and a runtime category are kept',()=>{
  assert.equal(judge('a/b',pr([file('src/x.py'),file('tests/test_x.py')])).category,'B_retry_idempotency');
  assert.equal(judge('a/b',pr([file('src/x.py')])),'no_test');
  assert.equal(judge('a/b',pr([file('src/x.py'),file('src/y.py'),file('tests/test_x.py')])),'source_file_count');
  assert.equal(judge('a/b',pr([file('src/x.py',81),file('tests/test_x.py')])),'diff_too_large');
  assert.equal(judge('a/b',pr([file('src/x.py',5,'ADDED'),file('tests/test_x.py')])),'source_not_modified');
  assert.equal(judge('a/b',pr([file('src/x.py'),file('tests/test_x.py')],{title:'fix typo'})),'no_category');
  assert.equal(judge('a/b',pr([file('src/x.py'),file('tests/test_x.py')],{title:'prefix retry'})),'title');
});
test('split is by repo and case-insensitive; helpers count as tests, not source',()=>{
  assert.equal(splitOf('Foo/Bar'),splitOf('foo/bar'));
  assert.ok(isTest('tests/helpers.py')&&isTest('pkg/x_test.py')&&!isTest('src/latest.py'));
  assert.equal(classify('fix crash','stream stopped mid chunk'),'A_streaming');
});
