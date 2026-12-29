import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReadablePath, isReadCommand } from '../src/guard.ts';
import { parseShotRequest } from '../src/request.ts';

test('lets through what the frontend reads', () => {
  for (const type of ['get_states', 'subscribe_entities', 'unsubscribe_events', 'lovelace/config', 'config/area_registry/list', 'frontend/get_user_data', 'history/history_during_period', 'history/stream', 'logbook/event_stream', 'weather/subscribe_forecast', 'recorder/statistics_during_period']) {
    assert.equal(isReadCommand(type), true, type);
  }
});

test('refuses commands that change something, and unknown ones', () => {
  for (const type of ['call_service', 'execute_script', 'fire_event', 'lovelace/config/save', 'config/area_registry/delete', 'frontend/set_user_data', 'auth/long_lived_access_token', 'config/auth/create', 'zwave_js/validate_dsk_and_enter_pin', 'some/new_thing', undefined, 7]) {
    assert.equal(isReadCommand(type), false, String(type));
  }
});

test('refuses reads that expose credentials', () => {
  for (const type of ['supervisor/api', 'backup/config/info', 'webhook/list', 'esphome/get_encryption_key']) {
    assert.equal(isReadCommand(type), false, type);
  }
  assert.equal(isReadablePath('/api/hassio/addons'), false);
  assert.equal(isReadablePath('/api/hassio_ingress/x/'), false);
  assert.equal(isReadablePath('/api/%68assio/addons'), false);
  assert.equal(isReadablePath('/auth/token'), false);
  assert.equal(isReadablePath('/api/camera_proxy/camera.door'), true);
  assert.equal(isReadablePath('/lovelace/0'), true);
});

test('a request keeps to Home Assistant and to sane sizes', () => {
  assert.deepEqual(parseShotRequest({ path: '/a/b', width: 5, height: 99999 }), { path: '/a/b', width: 320, height: 2000, dark: false, fullPage: false });
  for (const path of ['//evil.example/', '/\\evil.example', 'https://evil.example', '.evil.example']) {
    assert.throws(() => parseShotRequest({ path }), /must be a path/);
  }
});
