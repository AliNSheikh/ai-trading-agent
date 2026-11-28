import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newsAnalyst } from '../lib/agents.js';

test('news agent reuses the most recent verified sentiment without contacting OpenAI',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected external API call');});
  const original=new Date(Date.now()-10*60000).toISOString();
  let input=null;
  const result=await newsAnalyst('unused',v=>{input=v;},{
    at:original,output:{sentiment:'neutral',explanation:'Verified historical news',revision:'a'}
  });
  assert.equal(result.output.sentiment,'neutral');
  assert.equal(result.output.cached,true);
  assert.equal(result.output.reusedFrom,original);
  assert.equal(input.cached,true);
});
test('news cache keeps its original verification timestamp across repeated reuse',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected external API call');});
  const original=new Date(Date.now()-35*60000).toISOString();
  const cached={at:new Date().toISOString(),output:{
    sentiment:'mixed',explanation:'Previous verified headlines',revision:'b',cached:true,reusedFrom:original
  }};
  const result=await newsAnalyst('unused',()=>{},cached);
  assert.equal(result.output.reusedFrom,original);
});
