import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseVideoRenderSettings,VideoRenderSettingsError} from './video-render-settings.js';

test('configuration reports all settings to correct',()=>{
  assert.throws(()=>parseVideoRenderSettings({image:'latest',cpu:99,unexpected:true},'/tmp'),error=>error instanceof VideoRenderSettingsError&&error.problems.length>=10&&error.message.includes('image:')&&error.message.includes('cpu:'));
});
