import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction } from '../rules.js';
import { notation, openingDemo, sandboxSettings as settings, Timeline } from '../timeline.js';

const entryAt = (timeline: Timeline, x: number, y: number) => {
  const old = timeline.current.state;
  const action = { type: 'place', kind: 'F', at: {x,y} } as const;
  return { state: applyAction(old,settings,action), actor: old.turn, action };
};

test('sandbox forks on rewind and retains the entire main line', () => {
  const timeline = new Timeline(openingDemo());
  assert.equal(timeline.cursor,14);
  timeline.move(11);
  const entry = entryAt(timeline,0,1);
  timeline.append(entry,notation(entry.action,settings),true);
  assert.equal(timeline.cursor,12);
  assert.equal(timeline.main.length,15);
  assert.deepEqual(timeline.branches,[{id:1,head:'1. a2'}]);
  const branch = timeline.selected;
  timeline.choose(0);
  assert.equal(timeline.cursor,14);
  const mainBoard = timeline.current.state.board;
  assert.equal(mainBoard['0,1'],undefined);
  timeline.choose(branch);
  const branchBoard = timeline.current.state.board;
  assert.equal(branchBoard['0,1'][0].color,'B');
});

test('new analysis moves never modify the archived main line', () => {
  const timeline = new Timeline(openingDemo());
  timeline.append(entryAt(timeline,0,1),'a2');
  timeline.append(entryAt(timeline,0,2),'a3');
  assert.equal(timeline.main.length,15);
  assert.equal(timeline.entries.length,17);
  timeline.move(0);
  timeline.append(entryAt(timeline,1,0),'b1');
  assert.equal(timeline.entries.length,2);
  timeline.choose(1);
  assert.equal(timeline.entries.length,17);
});

test('notation shows snak paths, wrapping and optional duck targets', () => {
  const torus = {...settings,torus:true};
  assert.equal(notation({type:'spread',from:{x:4,y:0},drops:[{at:{x:0,y:0},count:1},{at:{x:0,y:1},count:1}],duck:{x:1,y:1}},torus),'2e1>1+1 / Db2');
});
