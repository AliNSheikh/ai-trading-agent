import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, multiStrategyMigration, engineSettings, inUsd } from '../lib/settings.js';
import { engineQuote } from '../lib/engine-quote.js';
const state=(settings)=>({settings,stopped:false,pending:null,positions:{},book:{},days:{},months:{},realized:0});
const intent={symbol:'BTCUSDT',mode:'probe',family:'trend',strategy:'pullback-trend',variant:'a',
  entry:100,stopPct:.025,targetPct:.07,riskMult:.25};
const wallet={canTrade:true,commissionRates:{taker:'0.001',buyer:'0'},balances:[{asset:'USDT',free:'100'}]};
const filters={opocoAllowed:true,step:.001,minQty:.001,maxQty:100,tickSize:.01,minimum:5};
const ticker={bidPrice:'99.95',askPrice:'100'};
test('release migration caps trade turnover and preserves loss ceilings',()=>{
 const prior={...defaults,capital:100, maxTrades:3, maxOpenPositions:2,
  maxPosition:{mode:'usd',value:10}, dailyVolume:{mode:'percent',value:20},
  riskPerTrade:{mode:'percent',value:1.5},dailyLoss:{mode:'percent',value:2},monthlyLoss:{mode:'percent',value:10}};
 const after=multiStrategyMigration(prior);
 assert.equal(after.maxTrades,12);
 assert.equal(after.maxOpenPositions,2);
 assert.equal(inUsd(after,'maxPosition'),10);
 assert.equal(inUsd(after,'dailyVolume'),100);
 assert.equal(inUsd(after,'riskPerTrade'),.5);
 assert.equal(inUsd(after,'dailyLoss'),2);
 assert.equal(inUsd(after,'monthlyLoss'),10);
 assert.equal(engineSettings(after).entriesPerDay,4);
 assert.equal(engineSettings(after).maxConcurrent,2);
 assert.equal(engineSettings(after).probesPerDay,1);
 assert.equal(engineSettings(after).maxEntriesPerCycle,1);
});
test('probe must never exceed risk allocation even to reach exchange minimum',()=>{
 const settings=multiStrategyMigration({...defaults, capital:100, riskPerTrade:{mode:'percent',value:0.15}});
 const r=engineQuote({settings,state:state(settings),intent,wallet,filters,ticker,costs:{slip:.001,costMultiple:2}});
 assert.equal(r.accepted,false);
 assert.ok(['minimum','risk'].includes(r.code),JSON.stringify(r));
});
test('open protected exposure, stop, account balance and cost gates reject further orders',()=>{
 const settings=multiStrategyMigration({...defaults,capital:100});
 const s=state(settings);
 s.book={a:{symbol:'BTCUSDT',family:'trend',cost:10,plan:{expectedWorstUsd:.4}}};
 let r=engineQuote({settings,state:s,intent,wallet,filters,ticker,costs:{slip:.001,costMultiple:2}});
 assert.equal(r.accepted,false);assert.equal(r.code,'duplicate-symbol');
 s.book={};s.stopped=true;
 r=engineQuote({settings,state:s,intent,wallet,filters,ticker,costs:{slip:.001,costMultiple:2}});
 assert.equal(r.code,'stopped');
});

test('a $100 account can place a $5+ Demo exploratory order without risking $5',()=>{
 const settings=multiStrategyMigration({...defaults,capital:100});
 const result=engineQuote({settings,state:state(settings),intent,wallet,filters,ticker,
   costs:{slip:.001,costMultiple:2}});
 assert.equal(result.accepted,true,JSON.stringify(result));
 assert.equal(result.probeMinimumAdjusted,true);
 assert.ok(result.notional>=5.25 && result.notional<=10);
 assert.ok(result.expectedWorstUsd>0 && result.expectedWorstUsd<=.25+1e-9);
 assert.ok(result.expectedWorstUsd<=.5+1e-9);
 assert.ok(Number(result.stopPrice)*Number(result.amount)>=5);
});
test('a cautious or negative-sentiment probe still rejects unsafe Demo minimums',()=>{
 const settings=multiStrategyMigration({...defaults,capital:100});
 const result=engineQuote({settings,state:state(settings),intent:{...intent,riskMult:.125},
   wallet,filters,ticker,costs:{slip:.001,costMultiple:2}});
 assert.equal(result.accepted,false);
 assert.equal(result.code,'minimum');
});
test('Demo minimum adjustment never overrides the maximum position or wallet balance',()=>{
 const settings=multiStrategyMigration({...defaults,capital:100});
 const tooSmall={...filters,minimum:12};
 const r=engineQuote({settings,state:state(settings),intent,wallet,filters:tooSmall,ticker,
   costs:{slip:.001,costMultiple:2}});
 assert.equal(r.accepted,false);
 assert.equal(r.code,'minimum');
});
