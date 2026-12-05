import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_AREAS,
  DEFAULT_AREA_ID,
  envAreaId,
  envAreas,
  envGroupOfArea,
  resolveSettingsArea,
  sectionOfArea,
} from './settings-areas';

const GROUPS = ['Anthropic', 'GLM / Zhipu', 'Telegram'];

describe('APP_AREAS', () => {
  // Feature: F-SET-01
  it('has unique ids, each with a label, and General first', () => {
    const ids = APP_AREAS.map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const a of APP_AREAS) assert.ok(a.label.trim().length > 0, a.id);
    assert.equal(DEFAULT_AREA_ID, 'general');
  });
});

describe('envAreas', () => {
  // Feature: F-SET-02
  it('lists one area per group, addressed as env:<group>', () => {
    assert.deepEqual(envAreas(GROUPS), [
      { id: 'env:Anthropic', label: 'Anthropic' },
      { id: 'env:GLM / Zhipu', label: 'GLM / Zhipu' },
      { id: 'env:Telegram', label: 'Telegram' },
    ]);
  });

  // Feature: F-SET-02
  it('keeps a single fallback area while loading or after a failed load', () => {
    const fallback = [{ id: 'env:', label: 'Environment' }];
    assert.deepEqual(envAreas(null), fallback);
    assert.deepEqual(envAreas([]), fallback);
  });
});

describe('resolveSettingsArea', () => {
  // Feature: F-SET-03
  it('resolves a known application area to itself', () => {
    for (const a of APP_AREAS) assert.equal(resolveSettingsArea(a.id, GROUPS), a.id);
  });

  // Feature: F-SET-03
  it('falls back to the first area for a missing or unknown id', () => {
    assert.equal(resolveSettingsArea(null, GROUPS), DEFAULT_AREA_ID);
    assert.equal(resolveSettingsArea(undefined, GROUPS), DEFAULT_AREA_ID);
    assert.equal(resolveSettingsArea('', GROUPS), DEFAULT_AREA_ID);
    assert.equal(resolveSettingsArea('vault', GROUPS), DEFAULT_AREA_ID);
  });

  // Feature: F-SET-04
  it('resolves a loaded environment group and rejects an unknown one', () => {
    assert.equal(resolveSettingsArea('env:Telegram', GROUPS), 'env:Telegram');
    assert.equal(resolveSettingsArea('env:Nope', GROUPS), DEFAULT_AREA_ID);
  });

  // Feature: F-SET-04
  it('trusts an env: id until the groups have loaded', () => {
    assert.equal(resolveSettingsArea('env:Telegram', null), 'env:Telegram');
  });

  // Feature: F-SET-04
  it('accepts the fallback environment area only when no group loaded', () => {
    assert.equal(resolveSettingsArea('env:', []), 'env:');
    assert.equal(resolveSettingsArea('env:', GROUPS), DEFAULT_AREA_ID);
  });
});

describe('area id helpers', () => {
  // Feature: F-SET-05
  it('maps an area id to the SettingsForm section it shows', () => {
    assert.equal(sectionOfArea('general'), 'general');
    assert.equal(sectionOfArea('llm'), 'llm');
    assert.equal(sectionOfArea('memory'), 'memory');
    assert.equal(sectionOfArea('confluence'), 'confluence');
    assert.equal(sectionOfArea('database'), null);
    assert.equal(sectionOfArea('env:Telegram'), null);
  });

  // Feature: F-SET-05
  it('round-trips an environment group through its area id', () => {
    assert.equal(envGroupOfArea(envAreaId('GLM / Zhipu')), 'GLM / Zhipu');
    assert.equal(envGroupOfArea('general'), null);
  });
});
